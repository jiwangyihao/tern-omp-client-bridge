// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { connectionForPath, loadClientPaths, validateClientPathConnection } from "../../src/client-paths.ts";
import { openDevice } from "../../src/standalone-profile.ts";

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
