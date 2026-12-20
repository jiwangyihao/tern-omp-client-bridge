// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { connectionForPath, loadClientPaths, validateClientPathConnection } from "../../src/client-paths.ts";
import { openDevice, openLegacyDevice } from "../../src/standalone-profile.ts";
import { startBroker } from "../../src/broker.ts";

let root: string;
let state: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "bridge-standalone-"));
	state = join(root, "设备 new device");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function cli(...args: string[]) {
	const child = Bun.spawn([process.execPath, fileURLToPath(new URL("../../src/standalone.ts", import.meta.url)), ...args], {
		cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000,
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return { code, stdout, stderr };
}

test("PUBLIC emits only a stable dedicated key; a live owner or missing signing identity blocks replacement", async () => {
	await mkdir(state, { mode: 0o700 });
	const args = ["PUBLIC", "--state-dir", state];
	const first = await cli(...args);
	expect(first.code).toBe(0);
	expect(first.stdout).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]{68}\n$/);
	expect(first.stderr).toBe("");
	expect((await cli(...args)).stdout).toBe(first.stdout);
	expect(await readdir(state)).toEqual(["device"]);
	const current = await openDevice(state, false);
	try {
		expect(current.sshPublicKey).toBe(first.stdout.trim());
		expect((await cli(...args)).code).toBe(1);
	} finally { await current.release(); }
	const signing = join(state, "device", "identity.json");
	await rm(signing);
	expect((await cli(...args)).code).toBe(1);
	expect(await Bun.file(signing).exists()).toBe(false);
}, 30000);

test("CONNECT cannot enroll, change device SSH keys, or trust a different host or port", async () => {
	const first = await cli("PUBLIC", "--state-dir", state);
	expect(first.code).toBe(0);
	const pins = join(root, "verified hosts");
	await writeFile(pins, `test.invalid ${first.stdout}`, { mode: 0o600 });
	const connect = ["CONNECT", "--host", "test.invalid", "--known-hosts", pins, "--state-dir"];
	const missing = join(root, "missing");
	expect((await cli(...connect, missing)).code).toBe(1);
	expect(await readdir(root)).not.toContain("missing");
	expect((await cli("CONNECT", "--host", "other.invalid", "--known-hosts", pins, "--state-dir", state)).stderr).toContain("SSH_KEY_CHECK");
	expect((await cli(...connect, state, "--port", "2222")).stderr).toContain("SSH_KEY_CHECK");
	const other = join(root, "other");
	expect((await cli("PUBLIC", "--state-dir", other)).code).toBe(0);
	await rename(join(other, "device", "id_ed25519"), join(state, "device", "id_ed25519"));
	const result = await cli(...connect, state);
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("PROFILE_CONFLICT");
	expect(await Bun.file(join(state, "client.json")).exists()).toBe(false);
}, 30000);

test("server, implicit credentials and ambiguous options are rejected before creating state", async () => {
	for (const args of [["server"], ["PUBLIC", "--identity-file", "existing"], ["PUBLIC", "--state-dir", "other"], ["CONNECT"], ["CONNECT", "--host", "test.invalid", "--port", "65536", "--known-hosts", "hosts"]]) {
		const result = await cli(...args, "--state-dir", state);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("USAGE:");
	}
	expect(await readdir(root)).toEqual([]);
}, 30000);

test("standalone path approval preserves dedicated credentials, exact host pins and revocation", async () => {
	const publicKey = await cli("PUBLIC", "--state-dir", state);
	const pins = join(root, "known hosts"), file = join(root, "review.json"), data = join(state, "paths");
	await writeFile(pins, `test.invalid ${publicKey.stdout}`, { mode: 0o600 });
	await writeFile(file, JSON.stringify({ brokerPublicKey: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }),
		sshHostKey: publicKey.stdout.trim(), paths: [{ id: "local", group: "test", ipv4: "127.0.0.1", port: 2222, priority: 0 }] }));
	const args = ["--state-dir", state];
	expect((await cli("paths-approve", ...args, "--host", "test.invalid", "--known-hosts", pins, "--file", file, "--relay-root", "/test")).code).toBe(0);
	const device = await openDevice(state, false);
	try {
		const source = { kind: "ssh" as const, host: "test.invalid", remoteCommand: "false", dedicatedKey: { identityFile: device.identityFile, knownHosts: pins, port: 22 } };
		const load = () => loadClientPaths(data, source, device.identity.device.id, state);
		const policy = (await load())!;
		const candidate = await connectionForPath(source, policy, policy.paths[0]!);
		if (candidate.kind !== "ssh") throw Error("Expected SSH");
		const options = validateClientPathConnection(candidate);
		expect(options).toContain("IdentityAgent=none");
		expect(options).toContain(`IdentityFile="${device.identityFile.replaceAll("\\", "/")}"`);
		await expect(loadClientPaths(data, { ...source, dedicatedKey: { ...source.dedicatedKey, port: 2222 } }, device.identity.device.id, state)).rejects.toMatchObject({ code: "CLIENT_PATHS_INVALID" });
		for (const action of ["pause", "resume"]) {
			expect((await cli(`paths-${action}`, ...args)).code).toBe(0);
			expect((await load())?.paused).toBe(action === "pause");
		}
		expect((await cli("paths-revoke", ...args)).code).toBe(0);
		expect(await load()).toBeUndefined();
		expect(() => validateClientPathConnection(candidate)).toThrow();
	} finally { await device.release(); }
}, 30000);

async function legacyFixture() {
	const source = join(root, "generated");
	const current = await openDevice(source, true, "Legacy fixture");
	await current.release();
	await mkdir(state, { mode: 0o700 });
	const identityFile = join(root, "external key"), knownHosts = join(root, "verified hosts");
	await rename(current.identityFile, identityFile);
	await rename(join(source, "device", "identity.json"), join(state, "identity.json"));
	const profile = { schema: 1, host: "user@test.invalid", port: 2222, knownHosts, preferredIp: "100.64.0.7", identityFile,
		deviceId: current.identity.device.id, name: current.identity.device.name, sshPublicKey: current.sshPublicKey };
	await writeFile(knownHosts, `[test.invalid]:2222 ${profile.sshPublicKey}\n`, { mode: 0o600 });
	const file = join(state, "standalone-profile.json");
	await writeFile(file, JSON.stringify(profile), { mode: 0o600 });
	return { profile, file };
}

test("legacy task rejects wrong signing and SSH identities, route overrides and conflicting paths without enrollment", async () => {
	const { profile, file } = await legacyFixture();
	const other = await openDevice(join(root, "other"), true);
	await other.release();
	const args = ["connect", "--state-dir", state];
	expect((await cli(...args, "--host", "other.invalid")).stderr).toContain("USAGE");
	for (const patch of [{ deviceId: other.identity.device.id }, { identityFile: other.identityFile }, { name: "wrong" },
		{ preferredIp: "100.128.0.1" }, { preferredIp: "100.64.00.1" }, { port: 22 }, { knownHosts: undefined }, { identityFile: "../external key" }]) {
		await writeFile(file, JSON.stringify({ ...profile, ...patch }));
		await expect(openLegacyDevice(state)).rejects.toBeInstanceOf(Error);
	}
	await writeFile(file, JSON.stringify(profile));
	for (const conflict of ["device", "paths"]) {
		await mkdir(join(state, conflict));
		expect((await cli(...args)).stderr).toContain("PROFILE_CONFLICT");
		await rm(join(state, conflict), { recursive: true });
	}
	const control = join(state, "client.json");
	await writeFile(control, "unrelated", { mode: 0o600 });
	await expect(openLegacyDevice(state)).rejects.toBeInstanceOf(Error);
	expect(await Bun.file(control).text()).toBe("unrelated");
	await rm(control);
	await rm(join(state, "identity.json"));
	expect((await cli(...args)).code).toBe(1);
	expect(await readdir(state)).toEqual(["standalone-profile.json"]);
}, 30000);

test("legacy task reopens the original private profile exclusively without converting it", async () => {
	const { profile, file } = await legacyFixture();
	const device = await openLegacyDevice(state);
	try {
		expect(device.identity.device.id).toBe(profile.deviceId);
		expect(device.identityFile).toBe(profile.identityFile);
		await expect(openLegacyDevice(state)).rejects.toMatchObject({ code: "SETUP_BUSY" });
	} finally { await device.release(); }
	expect(await Bun.file(file).text()).toBe(JSON.stringify(profile));
	expect((await readdir(state)).sort()).toEqual(["identity.json", "standalone-profile.json"]);
}, 30000);

test("scheduled connect preserves pins through TCP fallback and signs registration with the legacy device", async () => {
	const { profile, file } = await legacyFixture();
	const files = [file, join(state, "identity.json"), profile.identityFile, profile.knownHosts];
	const snapshot = () => Promise.all(files.map(path => Bun.file(path).text()));
	const before = await snapshot();
	const serverDir = join(root, "server");
	const ssh = Bun.which("ssh")!;
	// Inspect OpenSSH's effective options offline, then run a real local relay instead of contacting a device.
	const windows = process.platform === "win32";
	if (windows) {
		const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
		const source = fileURLToPath(new URL("./offline-ssh.cs", import.meta.url));
		const build = Bun.spawn([compiler, "/nologo", "/out:ssh.exe", source], { cwd: root, stdout: "inherit", stderr: "inherit" });
		expect(await build.exited).toBe(0);
	} else await writeFile(join(root, "ssh"), `#!/bin/sh
set -eu
if [ ! -e preferred ]; then
  "$SSH_BIN" -G "$@" > preferred
  echo 'ssh: connect to host 100.64.0.7 port 2222: Connection refused' >&2
  exit 255
fi
"$SSH_BIN" -G "$@" > original
exec "$BUN_BIN" "$CLI" relay --state-dir "$SERVER_DIR"
`, { mode: 0o700 });
	const server = await startBroker({ stateDir: serverDir });
	const exe = process.env.TEST_STANDALONE_EXE;
	const command = exe ? [exe] : [process.execPath, fileURLToPath(new URL("../../src/standalone.ts", import.meta.url))];
	const child = Bun.spawn([...command, "connect", "--state-dir", state], {
		cwd: root, stdin: "ignore", stderr: "pipe", timeout: 60000,
		env: { ...process.env, PATH: `${root}${windows ? ";" : ":"}${process.env.PATH}`, SSH_BIN: ssh, BUN_BIN: process.execPath,
			CLI: fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), SERVER_DIR: serverDir },
	});
	try {
		let output = "";
		for await (const chunk of child.stderr) {
			output += Buffer.from(chunk).toString();
			if (output.includes("Signed registration complete")) break;
		}
		expect(output).toContain(profile.deviceId);
		expect(output).toContain("Signed registration complete");
		const preferred = await Bun.file(join(root, "preferred")).text();
		expect(preferred).toContain("hostname 100.64.0.7");
		expect(preferred).toContain("hostkeyalias [test.invalid]:2222");
		const original = await Bun.file(join(root, "original")).text();
		expect(original).toContain("hostname test.invalid");
		for (const route of [preferred, original]) {
			expect(route).toContain("stricthostkeychecking true");
			expect(route).toContain(`identityfile ${profile.identityFile.replaceAll("\\", "/")}`);
			expect(route).toContain(`userknownhostsfile ${profile.knownHosts.replaceAll("\\", "/")}`);
		}
	} finally { child.kill("SIGTERM"); await child.exited; await server.close(); }
	// TerminateProcess bypasses finally. Reopening must reclaim only dead ownership.
	const reopened = await openLegacyDevice(state);
	try { expect(reopened.identity.device.id).toBe(profile.deviceId); }
	finally { await reopened.release(); }
	expect(await snapshot()).toEqual(before);
	expect((await readdir(state)).filter(name => !windows || name !== "client.json").sort()).toEqual(["identity.json", "standalone-profile.json"]);
}, 90000);
