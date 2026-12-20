// SPDX-License-Identifier: MPL-2.0
import { ClientResumePlanSchema, type ClientResumePlan } from "../../src/route-grant.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, chown, cp, link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { approveClientPaths, ClientPathAclAccess, connectionForPath, disableClientPaths, loadClientPaths, loadOriginalPathTrust, normalizePathInput, originalGrantMatches, setClientPathsPaused, validateClientPathAuthorization, validateClientPathConnection, type ClientPath } from "../../src/client-paths.ts";
import { openClientTransport, type ClientConnection, type ClientTransport } from "../../src/client-transport.ts";
import { writePrivateJson } from "../../src/config.ts";
import { shellArgument } from "../../src/setup-remote.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const rejected = { code: "CLIENT_PATHS_INVALID" };
const configuredAddresses = ["173.231.15.26", "173.231.15.27", "173.231.15.28", "173.231.15.29", "173.231.15.30", "187.52.42.34", "187.52.42.35", "187.52.42.36", "187.52.42.37", "187.52.42.38", "100.67.121.77"];
interface Fixture {
	data: string;
	stateDir: string;
	plan: ClientResumePlan;
	grantFile: string;
	approvalFile: string;
	source: Extract<ClientConnection, { kind: "ssh" }>;
	input: { brokerPublicKey: string; sshHostKey: string; paths: ClientPath[] };
}
function hostKey(key = generateKeyPairSync("ed25519").publicKey): string {
	const bytes = Buffer.from(key.export({ format: "jwk" }).x!, "base64url");
	return `ssh-ed25519 ${Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), bytes]).toString("base64")}`;
}
async function fixture(parent = tmpdir()): Promise<Fixture> {
	const data = await mkdtemp(path.join(parent, "bridge-private-path-"));
	roots.push(data);
	const stateDir = path.join(data, "bridge");
	const plan: ClientResumePlan = { schema: 1, kind: "client-resume", host: "private-approved-alias", remoteCommand: "'/fixture/bun' '/fixture/package/src/cli.ts' relay --state-dir '/fixture/approved-broker'", stateDir, controlFile: path.join(stateDir, "client.json"), packageRoot: path.join(data, "package"), runtime: process.execPath, deviceId: `client_${"a".repeat(32)}`, packageDigest: "b".repeat(64) };
	const grantFile = path.join(data, "client-resume.json");
	await writePrivateJson(grantFile, plan);
	const source: Extract<ClientConnection, { kind: "ssh" }> = { kind: "ssh", host: plan.host, remoteCommand: plan.remoteCommand, sshExecutable: path.join(data, "must-not-launch-ssh") };
	const input = { brokerPublicKey: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString(), sshHostKey: hostKey(), paths: [{ id: "local", ipv4: "127.0.0.1", port: 2222, group: "isolated", priority: 0 }] };
	const f: Fixture = { data, stateDir, plan, grantFile, source, input, approvalFile: path.join(data, "paths-v1.json") };
	if (process.platform !== "win32") f.source = await diagnosticProgram(f, "process.exitCode = 255;");
	return f;
}
async function dialFixture(): Promise<Fixture> {
	const f = await fixture();
	if (process.platform === "win32") f.source = await diagnosticProgram(f, "process.exitCode = 255;");
	return f;
}
async function approved(f: Fixture) {
	await approveClientPaths(f.data, f.input);
	return (await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir))!;
}
function denied(action: () => unknown): void {
	let error: unknown;
	try { action(); } catch (caught) { error = caught; }
	expect(error).toMatchObject(rejected);
}
async function deniedAtSpawn(connection: ClientConnection): Promise<void> {
	let transport: ClientTransport | undefined;
	try { denied(() => { transport = openClientTransport(connection, () => {}, () => {}); }); }
	finally { await transport?.close(); }
}
async function currentPolicy(f: Fixture, acl?: ClientPathAclAccess) { return (await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir, acl))!; }
async function policyOrPinDenied(f: Fixture): Promise<void> {
	let config;
	try { config = await currentPolicy(f); } catch (error) { expect(error).toMatchObject(rejected); return; }
	expect(config).toBeDefined();
	await expect(validateClientPathAuthorization(f.source, config, config.paths[0]!)).rejects.toMatchObject(rejected);
}

test("nothing is enrolled implicitly, including all eleven real configured address literals", async () => {
	const f = await fixture();
	expect(await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir)).toBeUndefined();
	expect(await Bun.file(f.approvalFile).exists()).toBe(false);
	await rm(f.grantFile);
	expect(await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir)).toBeUndefined();
	await expect(approveClientPaths(f.data, f.input)).rejects.toMatchObject(rejected);
	expect(await Bun.file(f.grantFile).exists()).toBe(false);
});

test("explicit eleven-path enrollment preserves exact grant bytes, binds canonical digest, and creates isolated host pins", async () => {
	const f = await dialFixture();
	const shuffled = Object.fromEntries(Object.entries(f.plan).reverse());
	await writePrivateJson(f.grantFile, shuffled);
	const grantBytes = await readFile(f.grantFile, "utf8");
	f.input.paths = configuredAddresses.map((ipv4, index) => ({ id: `path-${index + 1}`, ipv4, port: index === 10 ? 443 : 22, group: index < 5 ? "original" : index < 10 ? "new" : "tailnet", priority: index }));
	const config = await approved(f);
	expect(config.paths.map(item => item.ipv4)).toEqual(configuredAddresses);
	expect(config.grantDigest).toBe(createHash("sha256").update(JSON.stringify(ClientResumePlanSchema.parse(shuffled))).digest("hex"));
	expect(config.relayRoot).toBe("/fixture/approved-broker");
	expect(config.brokerPublicKey).toBe(f.input.brokerPublicKey);
	expect(config.policyDigest).toMatch(/^[a-f0-9]{64}$/);
	expect((await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir))!.policyDigest).toBe(config.policyDigest);
	const files = new Set<string>();
	for (const item of config.paths) {
		const connection = await connectionForPath(f.source, config, item);
		expect(connection.kind).toBe("ssh");
		if (connection.kind !== "ssh") throw Error("Expected approved SSH connection");
		expect(connection.host).toBe(f.source.host);
		expect(connection.remoteCommand).toBe(f.source.remoteCommand);
		expect(connection.sshExecutable).toBe(f.source.sshExecutable);
		files.add(connection.candidate!.knownHostsFile);
		expect(await readFile(connection.candidate!.knownHostsFile, "utf8")).toBe(`${connection.candidate!.hostKeyAlias} ${f.input.sshHostKey}\n`);
		expect(validateClientPathConnection(connection)).toEqual(expect.arrayContaining([
			'User="fixture-user"', `IdentityFile=${JSON.stringify(path.join(f.data, "fixture-identity").replaceAll("%", "%%"))}`, 'IdentityAgent="none"', 'identitiesonly="yes"',
		]));
		if (process.platform !== "win32") {
			expect((await stat(connection.candidate!.knownHostsFile)).mode & 0o777).toBe(0o600);
			expect((await stat(path.dirname(connection.candidate!.knownHostsFile))).mode & 0o777).toBe(0o700);
		}
	}
	expect(files.size).toBe(config.paths.length);
	expect(await readFile(f.grantFile, "utf8")).toBe(grantBytes);
	expect(await Bun.file(path.join(f.stateDir, "identity.json")).exists()).toBe(false);
}, 30_000);

test("strict primitive approval rejects command, identity, endpoint, profile, and trust-option injection", async () => {
	const f = await fixture();
	const candidate = f.input.paths[0]!;
	const inputs: unknown[] = [
		{ ...f.input, host: "other-profile" }, { ...f.input, username: "other-user" }, { ...f.input, identityFile: "/private/key" },
		{ ...f.input, remoteCommand: "private-command" }, { ...f.input, relayRoot: "/other-root" }, { ...f.input, sshOptions: ["StrictHostKeyChecking=no"] },
		{ ...f.input, enabled: true }, { ...f.input, paths: [] }, { ...f.input, paths: Array(33).fill(candidate) },
		{ ...f.input, paths: [candidate, { ...candidate, ipv4: "127.0.0.2" }] },
		{ ...f.input, paths: [candidate, { ...candidate, id: "other" }] },
		...[
			{ id: "../outside" }, { id: "a\nHost *" }, { id: "-oProxyCommand=x" }, { group: "group name" }, { group: "x".repeat(65) },
			{ ipv4: "localhost" }, { ipv4: "127.00.0.1" }, { ipv4: "127.0.0.1 -oUser=root" }, { ipv4: "::1" },
			{ ipv4: "0.0.0.0" }, { ipv4: "224.0.0.1" }, { ipv4: "255.255.255.255" },
			{ port: "22" }, { port: 0 }, { port: 65536 }, { port: 22.5 }, { priority: -1 }, { priority: 65536 }, { priority: NaN },
			{ user: "other-user" }, { sshProfile: "other-profile" }, { remoteCommand: "private-command" }, { knownHostsFile: "/private/pin" },
		].map(patch => ({ ...f.input, paths: [{ ...candidate, ...patch }] })),
	];
	for (const input of inputs) await expect(approveClientPaths(f.data, input)).rejects.toMatchObject(rejected);
	expect(await Bun.file(f.approvalFile).exists()).toBe(false);
	expect(JSON.parse(await readFile(f.grantFile, "utf8"))).toEqual(f.plan);
});

test("broker public keys are independently pinned and malformed, private, or non-Ed25519 keys cannot enroll", async () => {
	const f = await fixture();
	const broker = generateKeyPairSync("ed25519");
	for (const patch of [
		{ brokerPublicKey: "private-profile-secret" },
		{ brokerPublicKey: broker.privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
		{ brokerPublicKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString() },
		{ brokerPublicKey: broker.publicKey.export({ type: "spki", format: "pem" }).toString(), sshHostKey: hostKey(broker.publicKey) },
		{ sshHostKey: "ssh-rsa AAAA" }, { sshHostKey: "ssh-ed25519 AAAA" }, { sshHostKey: f.input.sshHostKey + "\n" + f.input.sshHostKey },
		{ sshHostKey: "@cert-authority * " + f.input.sshHostKey }, { sshHostKey: "* " + f.input.sshHostKey },
	]) await expect(approveClientPaths(f.data, { ...f.input, ...patch })).rejects.toMatchObject(rejected);
	await approveClientPaths(f.data, { ...f.input, sshHostKey: f.input.sshHostKey + " fixture-owner-comment\n" });
	const config = (await loadClientPaths(f.data, f.source, f.plan.deviceId))!;
	expect(config.paths[0]!.ipv4).toBe("127.0.0.1");
	expect(await readFile(f.approvalFile, "utf8")).not.toContain("fixture-owner-comment");
});

test("every grant change and deletion blocks both reload and an already captured candidate before SSH spawn", async () => {
	const f = await dialFixture();
	await approved(f);
	for (const patch of [
		{ host: "private-retargeted-alias" }, { remoteCommand: f.plan.remoteCommand.replace("approved-broker", "different-broker") },
		{ stateDir: path.join(f.data, "other"), controlFile: path.join(f.data, "other", "client.json") },
		{ runtime: path.join(f.data, "different-runtime") }, { packageRoot: path.join(f.data, "different-package") },
		{ packageDigest: "c".repeat(64) }, { deviceId: `client_${"d".repeat(32)}` }, { schema: 2 }, { unexpected: true },
	]) {
		await writePrivateJson(f.grantFile, f.plan);
		const config = await currentPolicy(f);
		const connection = await connectionForPath(f.source, config, config.paths[0]!);
		await writePrivateJson(f.grantFile, { ...f.plan, ...patch });
		await expect(loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir)).rejects.toMatchObject(rejected);
		await deniedAtSpawn(connection);
	}
	await writePrivateJson(f.grantFile, f.plan);
	const config = await currentPolicy(f);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	await rm(f.grantFile);
	await expect(loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir)).rejects.toMatchObject(rejected);
	await expect(approveClientPaths(f.data, f.input)).rejects.toMatchObject(rejected);
	await deniedAtSpawn(connection);
	expect(await Bun.file(f.grantFile).exists()).toBe(false);
}, 30_000);

test("device, local state directory, SSH source, and candidate values cannot be substituted after load", async () => {
	const f = await dialFixture();
	const config = await approved(f);
	await expect(loadClientPaths(f.data, f.source, `client_${"f".repeat(32)}`, f.stateDir)).rejects.toMatchObject(rejected);
	await expect(loadClientPaths(f.data, f.source, f.plan.deviceId, path.join(f.data, "other-state"))).rejects.toMatchObject(rejected);
	await expect(loadClientPaths(f.data, { ...f.source, host: "other-alias" }, f.plan.deviceId, f.stateDir)).rejects.toMatchObject(rejected);
	await expect(loadClientPaths(f.data, { ...f.source, remoteCommand: "private-command" }, f.plan.deviceId, f.stateDir)).rejects.toMatchObject(rejected);
	await expect(connectionForPath({ ...f.source, host: "other-alias" }, config, config.paths[0]!)).rejects.toMatchObject(rejected);
	await expect(connectionForPath(f.source, { ...config }, config.paths[0]!)).rejects.toMatchObject(rejected);
	await expect(connectionForPath(f.source, config, { ...config.paths[0]!, port: 443 })).rejects.toMatchObject(rejected);
	expect(Reflect.set(config.paths[0]!, "ipv4", "198.51.100.1")).toBe(false);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	if (connection.kind !== "ssh") throw Error("Expected approved SSH connection");
	await deniedAtSpawn({ ...connection, candidate: { ...connection.candidate!, ipv4: "198.51.100.1" } });
	await deniedAtSpawn({ ...connection, host: "other-alias" });
});

test("reapproval changes policy fingerprint and invalidates captured authorization even when addresses stay unchanged", async () => {
	const f = await dialFixture();
	const before = await approved(f);
	const connection = await connectionForPath(f.source, before, before.paths[0]!);
	const after = await approved(f);
	expect(after.policyDigest).not.toBe(before.policyDigest);
	expect(after.grantDigest).toBe(before.grantDigest);
	await deniedAtSpawn(connection);
	const fingerprint = after.policyDigest;
	await approveClientPaths(f.data, { ...f.input, sshHostKey: hostKey() });
	expect((await loadClientPaths(f.data, f.source, f.plan.deviceId))!.policyDigest).not.toBe(fingerprint);
}, 30_000);

test("disable revokes candidate launch without touching grant, device identity, controls, or runtime files", async () => {
	const f = await dialFixture();
	const preserved = [f.grantFile, path.join(f.stateDir, "identity.json"), f.plan.controlFile, path.join(f.stateDir, "runtime-state")];
	await mkdir(f.stateDir, { mode: 0o700 });
	for (const file of preserved.slice(1)) await writeFile(file, "private-business-state", { mode: 0o600 });
	const previous = await Promise.all(preserved.map(file => readFile(file, "utf8")));
	const config = await approved(f);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	await disableClientPaths(f.data);
	await disableClientPaths(f.data);
	expect(await loadClientPaths(f.data, f.source, f.plan.deviceId)).toBeUndefined();
	await deniedAtSpawn(connection);
	expect(await Promise.all(preserved.map(file => readFile(file, "utf8")))).toEqual(previous);
});

test("a changed pin is not repaired or supplemented with another trust source on reload or launch", async () => {
	const f = await dialFixture();
	const config = await approved(f);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	if (connection.kind !== "ssh") throw Error("Expected approved SSH connection");
	const file = connection.candidate!.knownHostsFile;
	const originalPin = await readFile(file, "utf8");
	for (const contents of ["", `* ${hostKey()}\n`, `${connection.candidate!.hostKeyAlias} ${f.input.sshHostKey}\n* ${hostKey()}\n`]) {
		await writeFile(file, originalPin);
		const current = await currentPolicy(f);
		const fresh = await connectionForPath(f.source, current, current.paths[0]!);
		await writeFile(file, contents, { mode: 0o600 });
		expect((await currentPolicy(f)).policyDigest).toBe(config.policyDigest);
		await policyOrPinDenied(f);
		await deniedAtSpawn(fresh);
		expect(await readFile(file, "utf8")).toBe(contents);
	}
}, 30_000);

test.skipIf(process.platform === "win32")("symlinked approval, grant, pin, and pin directory are denied instead of followed", async () => {
	const f = await fixture();
	const config = await approved(f);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	if (connection.kind !== "ssh") throw Error("Expected approved SSH connection");
	for (const file of [f.approvalFile, f.grantFile, connection.candidate!.knownHostsFile, path.dirname(connection.candidate!.knownHostsFile)]) {
		const current = await currentPolicy(f);
		const fresh = await connectionForPath(f.source, current, current.paths[0]!);
		const moved = `${file}.owner-copy`;
		await rename(file, moved);
		await symlink(moved, file);
		await policyOrPinDenied(f);
		await deniedAtSpawn(fresh);
		await rm(file, { force: true });
		await rename(moved, file);
	}
	const alias = path.join(f.data, "root-alias");
	await symlink(f.data, alias);
	await expect(loadClientPaths(alias, f.source, f.plan.deviceId)).rejects.toMatchObject(rejected);
});

test.skipIf(process.platform === "win32")("nonprivate and hardlinked authorization files cannot activate a candidate", async () => {
	const f = await fixture();
	const config = await approved(f);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	if (connection.kind !== "ssh") throw Error("Expected approved SSH connection");
	for (const file of [f.grantFile, f.approvalFile, connection.candidate!.knownHostsFile]) {
		const current = await currentPolicy(f);
		const fresh = await connectionForPath(f.source, current, current.paths[0]!);
		await chmod(file, 0o644);
		await policyOrPinDenied(f);
		await deniedAtSpawn(fresh);
		await chmod(file, 0o600);
		const restored = await currentPolicy(f);
		const beforeLink = await connectionForPath(f.source, restored, restored.paths[0]!);
		const alias = `${file}.hardlink`;
		await link(file, alias);
		await policyOrPinDenied(f);
		await deniedAtSpawn(beforeLink);
		await rm(alias);
	}
	await chmod(f.data, 0o755);
	await expect(loadClientPaths(f.data, f.source, f.plan.deviceId)).rejects.toMatchObject(rejected);
	await chmod(f.data, 0o700);
});

test.skipIf(process.platform === "win32" || process.getuid?.() !== 0)("authorization owned by another uid cannot be adopted", async () => {
	const f = await fixture();
	await approved(f);
	await chown(f.approvalFile, 1, 1);
	await expect(loadClientPaths(f.data, f.source, f.plan.deviceId)).rejects.toMatchObject(rejected);
	await expect(approveClientPaths(f.data, f.input)).rejects.toMatchObject(rejected);
});

test("malformed, oversized, and unexpected persisted policy errors disclose no private profile content", async () => {
	const f = await fixture();
	await approved(f);
	const policy = JSON.parse(await readFile(f.approvalFile, "utf8"));
	const secret = "private-alias-user-command-bearer-marker";
	for (const text of [`{${secret}`, secret.repeat(4096), JSON.stringify({ ...policy, remoteCommand: secret }), JSON.stringify({ ...policy, relayRoot: "/other-root" }), JSON.stringify({ ...policy, grantDigest: "0".repeat(64) })]) {
		await writeFile(f.approvalFile, text, { mode: 0o600 });
		let error: unknown;
		try { await loadClientPaths(f.data, f.source, f.plan.deviceId); } catch (caught) { error = caught; }
		expect(error).toMatchObject(rejected);
		expect(String(error)).not.toContain(secret);
		expect(String(error)).not.toContain(f.data);
	}
});

async function diagnosticProgram(f: Fixture, contents: string, sshConfig?: string, profileReceipt?: string): Promise<Extract<ClientConnection, { kind: "ssh" }>> {
	const script = path.join(f.data, "ssh-diagnostic.mjs");
	const executable = path.join(f.data, "ssh-diagnostic");
	const profile = `user fixture-user\nhostname 127.0.0.2\nport 22\nidentityfile ${path.join(f.data, "fixture-identity")}\nidentityagent none\nidentitiesonly yes\n`;
	const query = sshConfig === undefined ? `process.stdout.write(${JSON.stringify(profile)});` : `const result = Bun.spawnSync([${JSON.stringify(Bun.which("ssh"))}, "-F", ${JSON.stringify(sshConfig)}, ...process.argv.slice(2)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }); ${profileReceipt === undefined ? "" : `await Bun.write(${JSON.stringify(profileReceipt)}, result.stdout);`} process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.exitCode;`;
	await writeFile(script, `if (process.argv.includes("-G")) { ${query} } else { ${contents} }\n`, { mode: 0o600 });
	if (process.platform === "win32") {
		// execFile needs a native executable for the original profile's -G query.
		const outfile = `${executable}.exe`;
		await Bun.build({ entrypoints: [script], compile: { outfile } });
		return { ...f.source, sshExecutable: outfile };
	}
	await writeFile(executable, `#!/bin/sh\nexec ${shellArgument(process.execPath)} ${shellArgument(script)} "$@"\n`, { mode: 0o700 });
	return { ...f.source, sshExecutable: executable };
}
async function disconnected(connection: ClientConnection): Promise<Error> {
	const done = Promise.withResolvers<Error>();
	const transport = openClientTransport(connection, () => {}, error => done.resolve(error));
	try { return await done.promise; } finally { await transport.close(); }
}

test.skipIf(process.platform === "win32")("only a pinned candidate classifies split SSH host-key diagnostics, without disclosing stderr", async () => {
	const f = await fixture();
	const secret = "private-host-user-command-token";
	const source = await diagnosticProgram(f, `process.stderr.write(${JSON.stringify(secret + "\nREMOTE HOST IDENTIFICATION HAS ")}); setImmediate(() => { process.stderr.write("CHANGED!\\nHost key verification failed.\\n"); process.exitCode = 255; });`);
	const config = await approved(f);
	const connection = await connectionForPath(source, config, config.paths[0]!);
	const error = await disconnected(connection);
	expect(error).toMatchObject({ code: "HOST_UNPROVEN" });
	expect(error.message).not.toContain(secret);
	expect(error.message).not.toContain(f.source.host);
	expect(error.message).not.toContain(f.data);
	expect(await disconnected(source)).toMatchObject({ code: "CONNECTION_LOST" });
});

test.skipIf(process.platform === "win32")("ordinary candidate network failure is not mistaken for a host-key quarantine", async () => {
	const f = await fixture();
	const source = await diagnosticProgram(f, 'process.stderr.write("private-address: Connection refused\\n"); process.exitCode = 255;');
	const config = await approved(f);
	const error = await disconnected(await connectionForPath(source, config, config.paths[0]!));
	expect(error).toMatchObject({ code: "CONNECTION_LOST" });
	expect(error.message).not.toContain("private-address");
});

test("the original route's reserved id cannot be enrolled as a candidate", async () => {
	const f = await fixture();
	await expect(approveClientPaths(f.data, { ...f.input, paths: [{ ...f.input.paths[0]!, id: "original" }] })).rejects.toMatchObject(rejected);
	expect(await Bun.file(f.approvalFile).exists()).toBe(false);
});

// -G only evaluates an isolated fixture config: no socket, DNS, credentials, or real user SSH config.
test.skipIf(process.platform === "win32" || !Bun.which("ssh"))("candidate options suppress inherited unsafe SSH behavior while retaining the original identity profile", async () => {
	const f = await fixture();
	const identity = path.join(f.data, "fixture-identity");
	const sshConfig = path.join(f.data, "ssh_config");
	await writeFile(sshConfig, `Match host 127.0.0.1
 User unapproved-candidate-user
 IdentityFile ${path.join(f.data, "unapproved-candidate-key")}
 CertificateFile ${path.join(f.data, "unapproved-candidate-certificate")}
 IdentityAgent ${path.join(f.data, "unapproved-candidate-agent")}
Host ${f.source.host}
 HostName 127.0.0.2
 User fixture-user
 IdentityFile ${identity}
 CertificateFile ${path.join(f.data, "fixture-certificate")}
 IdentityAgent ${path.join(f.data, "fixture-agent")}
 StrictHostKeyChecking no
 UserKnownHostsFile ${path.join(f.data, "other-user-pins")}
 GlobalKnownHostsFile ${path.join(f.data, "other-global-pins")}
 KnownHostsCommand echo unapproved-key
 HostKeyAlgorithms +ssh-rsa
 VerifyHostKeyDNS yes
 UpdateHostKeys yes
 ControlMaster auto
 ControlPath ${path.join(f.data, "shared-master")}
 ControlPersist yes
 ProxyCommand echo unapproved-proxy
 LocalForward 127.0.0.1:31337 127.0.0.1:31338
 RemoteForward 127.0.0.1:31339 127.0.0.1:31340
 DynamicForward 127.0.0.1:31341
 ForwardAgent yes
 ForwardX11 yes
 ForwardX11Trusted yes
 Tunnel point-to-point
 PermitLocalCommand yes
 LocalCommand echo unapproved-command
 RequestTTY force
 AddKeysToAgent yes
 ForkAfterAuthentication yes
`, { mode: 0o600 });
	const source = await diagnosticProgram(f, `const result = Bun.spawnSync([${JSON.stringify(Bun.which("ssh"))}, "-G", "-F", ${JSON.stringify(sshConfig)}, ...process.argv.slice(2)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
if (result.exitCode !== 0) { process.stderr.write(result.stderr); process.exitCode = result.exitCode; }
else console.log(JSON.stringify({ v: 3, kind: "event", name: "ssh.configuration", body: result.stdout.toString() }));`, sshConfig);
	const config = await approved(f);
	const connection = await connectionForPath(source, config, config.paths[0]!);
	if (connection.kind !== "ssh") throw Error("Expected approved SSH connection");
	const ready = Promise.withResolvers<string>();
	const transport = openClientTransport(connection, frame => {
		if (frame && typeof frame === "object" && "body" in frame && typeof frame.body === "string") ready.resolve(frame.body);
	}, error => ready.reject(error));
	try {
		const output = await ready.promise;
		const settings = new Map(output.trim().split("\n").map(line => { const space = line.indexOf(" "); return [line.slice(0, space), line.slice(space + 1)] as const; }));
		expect(settings.get("hostname")).toBe("127.0.0.1");
		expect(settings.get("port")).toBe("2222");
		expect(settings.get("user")).toBe("fixture-user");
		expect(settings.get("identityfile")).toBe(identity);
		expect(settings.get("certificatefile")).toBe(path.join(f.data, "fixture-certificate"));
		expect(settings.get("identityagent")).toBe(path.join(f.data, "fixture-agent"));
		expect(output).not.toContain("unapproved-candidate");
		expect(settings.get("hostkeyalias")).toBe(connection.candidate!.hostKeyAlias);
		expect(settings.get("userknownhostsfile")).toBe(connection.candidate!.knownHostsFile);
		expect(settings.get("globalknownhostsfile")).toBe("/dev/null");
		expect(settings.get("hostkeyalgorithms")).toBe("ssh-ed25519");
		expect(["true", "yes"]).toContain(settings.get("stricthostkeychecking")!);
		for (const key of ["verifyhostkeydns", "updatehostkeys", "controlmaster", "controlpersist", "forwardagent", "forwardx11", "forwardx11trusted", "tunnel", "permitlocalcommand", "requesttty", "addkeystoagent", "forkafterauthentication"]) expect(["false", "no", "none", "0"]).toContain(settings.get(key)!);
		for (const key of ["knownhostscommand", "controlpath", "proxycommand", "proxyjump", "localcommand", "remotecommand"]) expect(["none", undefined]).toContain(settings.get(key));
		for (const key of ["localforward", "remoteforward", "dynamicforward"]) expect(settings.has(key)).toBe(false);
	} finally { await transport.close(); }
});

test("normalization never returns private PEM or comment payloads", async () => {
	const f = await fixture();
	expect(normalizePathInput({ ...f.input, sshHostKey: f.input.sshHostKey + " private-owner-comment\n" }).sshHostKey).toBe(f.input.sshHostKey);
	const secret = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
	denied(() => normalizePathInput({ ...f.input, brokerPublicKey: secret }));
});

test("Windows ACL adapter: no opt-in performs zero ACL work, including a missing grant or root", async () => {
	const f = await fixture();
	let inspections = 0;
	const acl = new ClientPathAclAccess(async () => { inspections++; throw Error("Unexpected ACL request"); });
	expect(await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir, acl)).toBeUndefined();
	await rm(f.grantFile);
	expect(await loadClientPaths(f.data, f.source, f.plan.deviceId, f.stateDir, acl)).toBeUndefined();
	expect(await loadClientPaths(path.join(f.data, "missing"), f.source, f.plan.deviceId, f.stateDir, acl)).toBeUndefined();
	expect(await loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir, acl)).toBeUndefined();
	expect(inspections).toBe(0);
});

test("Windows ACL adapter: concurrent delayed loads share one complete batch and do not block other work", async () => {
	const f = await fixture();
	await approved(f);
	const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
	let inspections = 0, unrelatedWork = 0;
	const acl = new ClientPathAclAccess(async (files, ancestors) => {
		inspections++;
		expect(files).toEqual(expect.arrayContaining([f.data, f.grantFile, f.approvalFile, path.join(f.data, "paths-paused")]));
		expect(ancestors).toContain(path.dirname(f.data));
		entered.resolve(); await gate.promise;
	});
	const pending = Promise.all([currentPolicy(f, acl), currentPolicy(f, acl)]);
	try {
		await entered.promise;
		await Promise.resolve().then(() => { unrelatedWork++; });
		expect(unrelatedWork).toBe(1);
		expect(inspections).toBe(1);
	} finally { gate.resolve(); }
	const [first, second] = await pending;
	expect(first.policyDigest).toBe(second.policyDigest);
	await currentPolicy(f, acl);
	expect(inspections).toBe(2);
});

test("Windows ACL adapter: an ACL-only denial is never hidden by a previously successful metadata snapshot", async () => {
	const f = await fixture();
	await approved(f);
	let allowed = true, inspections = 0;
	const acl = new ClientPathAclAccess(async () => { inspections++; if (!allowed) throw Error("Private owner changed"); });
	const config = await currentPolicy(f, acl);
	await validateClientPathAuthorization(f.source, config, config.paths[0]!);
	allowed = false;
	await expect(validateClientPathAuthorization(f.source, config, config.paths[0]!)).rejects.toMatchObject(rejected);
	await expect(currentPolicy(f, acl)).rejects.toMatchObject(rejected);
	expect(inspections).toBe(4);
});

for (const changed of ["root", "pin"] as const) test(`Windows ACL adapter: replacing the same-name ${changed} while validation is pending blocks activation`, async () => {
	const f = await fixture();
	await approved(f);
	const policy = JSON.parse(await readFile(f.approvalFile, "utf8"));
	const pin = path.join(f.data, "paths-known-hosts", policy.approvalId, "local.known_hosts");
	let delayed = false;
	const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
	const acl = new ClientPathAclAccess(async () => { if (delayed) { entered.resolve(); await gate.promise; } });
	const config = await currentPolicy(f, acl);
	delayed = true;
	const pending = validateClientPathAuthorization(f.source, config, config.paths[0]!).then(() => undefined, error => error);
	await entered.promise;
	try {
		if (changed === "root") {
			const previous = `${f.data}-original`;
			roots.push(previous);
			await rename(f.data, previous);
			await cp(previous, f.data, { recursive: true });
		} else {
			const replacement = `${pin}.replacement`;
			await writeFile(replacement, await readFile(pin), { mode: 0o600 });
			await rename(replacement, pin);
		}
	} finally { gate.resolve(); }
	expect(await pending).toMatchObject(rejected);
});

test.skipIf(process.platform === "win32")("delayed or denied candidate ACL checks leave the original live process and its state untouched", async () => {
	const f = await fixture();
	const source = await diagnosticProgram(f, `let counter = 0, input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", chunk => { input += chunk; let at; while ((at = input.indexOf("\\n")) >= 0) { JSON.parse(input.slice(0, at)); input = input.slice(at + 1); console.log(JSON.stringify({ v: 3, kind: "event", name: "counter", body: ++counter })); } });`);
	await approved(f);
	let delayed = false, inspections = 0, disconnects = 0;
	const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
	const acl = new ClientPathAclAccess(async () => { inspections++; if (delayed) { entered.resolve(); await gate.promise; } });
	const config = await currentPolicy(f, acl);
	const replies: Array<(value: number) => void> = [];
	const original = openClientTransport(source, frame => { if (frame && typeof frame === "object" && "body" in frame && typeof frame.body === "number") replies.shift()!(frame.body); }, () => { disconnects++; });
	const increment = async () => { const reply = Promise.withResolvers<number>(); replies.push(reply.resolve); await original.send({ v: 3, kind: "event", name: "increment", body: {} }); return reply.promise; };
	try {
		expect(await increment()).toBe(1);
		delayed = true;
		const failed = Promise.allSettled([validateClientPathAuthorization(source, config, config.paths[0]!), validateClientPathAuthorization(source, config, config.paths[0]!)]);
		await entered.promise;
		expect(await increment()).toBe(2);
		expect(inspections).toBe(2);
		gate.reject(Error("Private ACL rejected"));
		for (const result of await failed) { expect(result.status).toBe("rejected"); if (result.status === "rejected") expect(result.reason).toMatchObject(rejected); }
		expect(await increment()).toBe(3);
		expect(disconnects).toBe(0);
	} finally { gate.resolve(); await original.close(); }
});

test("pause toggles its owner marker without reenrollment, changing the policy digest, or invalidating permission", async () => {
	const f = await fixture();
	const initial = await approved(f);
	const before = await readFile(f.approvalFile, "utf8");
	const grant = await readFile(f.grantFile, "utf8");
	const rootInfo = await stat(f.data, { bigint: true });
	let inspections = 0;
	const acl = new ClientPathAclAccess(async () => { inspections++; });
	expect(initial.paused).toBe(false);
	for (const paused of [true, true, false]) {
		await setClientPathsPaused(f.data, paused, acl);
		const current = await currentPolicy(f, acl);
		expect(current.paused).toBe(paused);
		expect(current.policyDigest).toBe(initial.policyDigest);
		await validateClientPathAuthorization(f.source, initial, initial.paths[0]!);
	}
	expect(inspections).toBe(6);
	expect((await stat(f.data, { bigint: true })).ctimeNs).toBe(rootInfo.ctimeNs);
	expect(await readFile(f.approvalFile, "utf8")).toBe(before);
	expect(await readFile(f.grantFile, "utf8")).toBe(grant);
	expect(await readFile(path.join(f.data, "paths-paused"), "utf8")).toBe("0\n");
});

test.skipIf(process.platform === "win32")("pause preserves live authorization but blocks a pending new socket without an ACL subprocess at spawn", async () => {
	const f = await fixture();
	await approved(f);
	let inspections = 0;
	const acl = new ClientPathAclAccess(async () => { inspections++; });
	const config = await currentPolicy(f, acl);
	const connection = await connectionForPath(f.source, config, config.paths[0]!);
	await setClientPathsPaused(f.data, true);
	await validateClientPathAuthorization(f.source, config, config.paths[0]!);
	let failure: unknown;
	try { openClientTransport(connection, () => {}, () => {}); } catch (error) { failure = error; }
	expect(failure).toMatchObject({ code: "CLIENT_PATHS_PAUSED" });
	expect(inspections).toBe(3);
	await deniedAtSpawn(connection);
});

test("one corrupted candidate pin does not remove the policy or deny an independently valid candidate", async () => {
	const f = await fixture();
	f.input.paths.push({ id: "other", ipv4: "127.0.0.2", port: 2222, group: "other", priority: 1 });
	const config = await approved(f);
	const policy = JSON.parse(await readFile(f.approvalFile, "utf8"));
	await writeFile(path.join(f.data, "paths-known-hosts", policy.approvalId, "local.known_hosts"), `* ${hostKey()}\n`);
	const loaded = await currentPolicy(f);
	expect(loaded.policyDigest).toBe(config.policyDigest);
	await expect(validateClientPathAuthorization(f.source, loaded, loaded.paths[0]!)).rejects.toMatchObject(rejected);
	await validateClientPathAuthorization(f.source, loaded, loaded.paths[1]!);
	expect(await originalGrantMatches(f.data, f.source, f.plan.deviceId, f.stateDir, config.grantDigest)).toBe(true);
});

test("original-grant-only admission stays independent of corrupt path policy but rejects changed or revoked original consent", async () => {
	const f = await fixture();
	const config = await approved(f);
	await writeFile(f.approvalFile, "broken private path policy");
	expect(await originalGrantMatches(f.data, f.source, f.plan.deviceId, f.stateDir, config.grantDigest)).toBe(true);
	expect(await originalGrantMatches(f.data, { ...f.source, host: "other-host" }, f.plan.deviceId, f.stateDir)).toBe(false);
	expect(await originalGrantMatches(f.data, f.source, f.plan.deviceId, path.join(f.data, "other-state"))).toBe(false);
	await writePrivateJson(f.grantFile, { ...f.plan, packageDigest: "e".repeat(64) });
	expect(await originalGrantMatches(f.data, f.source, f.plan.deviceId, f.stateDir, config.grantDigest)).toBe(false);
	await rm(f.grantFile);
	expect(await originalGrantMatches(f.data, f.source, f.plan.deviceId, f.stateDir)).toBe(false);
});

test.skipIf(process.platform === "win32")("writable nonsticky ancestors cannot authorize candidates, while safe sticky and root-owned ancestors can", async () => {
	const parent = await mkdtemp(path.join(tmpdir(), "bridge-path-parent-")); roots.push(parent);
	const f = await fixture(parent);
	await chmod(parent, 0o777);
	await expect(approveClientPaths(f.data, f.input)).rejects.toMatchObject(rejected);
	expect(await originalGrantMatches(f.data, f.source, f.plan.deviceId, f.stateDir)).toBe(false);
	expect(Bun.spawnSync(["chmod", "1777", parent]).exitCode).toBe(0);
	const config = await approved(f);
	await validateClientPathAuthorization(f.source, config, config.paths[0]!);
	await chmod(parent, 0o755);
	const fresh = await currentPolicy(f);
	await validateClientPathAuthorization(f.source, fresh, fresh.paths[0]!);
});

test.skipIf(process.platform === "win32" || process.getuid?.() !== 0)("another account's ancestor remains unsafe even with the sticky bit", async () => {
	const parent = await mkdtemp(path.join(tmpdir(), "bridge-path-foreign-parent-")); roots.push(parent);
	const f = await fixture(parent);
	await chown(parent, 1, 1); expect(Bun.spawnSync(["chmod", "1777", parent]).exitCode).toBe(0);
	await expect(approveClientPaths(f.data, f.input)).rejects.toMatchObject(rejected);
});

test("owner-enrolled original broker trust survives optional manifest corruption and explicit candidate revocation", async () => {
	const f = await fixture();
	expect(await loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).toBeUndefined();
	const config = await approved(f);
	const expected = { grantDigest: config.grantDigest, brokerPublicKey: config.brokerPublicKey, relayRoot: config.relayRoot };
	expect(await loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).toEqual(expected);
	await writeFile(f.approvalFile, "malformed optional candidates");
	expect(await loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).toEqual(expected);
	await disableClientPaths(f.data);
	expect(await loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).toEqual(expected);
	await writePrivateJson(f.grantFile, { ...f.plan, packageDigest: "e".repeat(64) });
	await expect(loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).rejects.toMatchObject(rejected);
});

test("missing, malformed, mismatched, or foreign-device original broker trust never becomes a usable pin", async () => {
	const f = await fixture();
	await approved(f);
	const file = path.join(f.data, "paths-original-trust-v1.json");
	const original = JSON.parse(await readFile(file, "utf8"));
	for (const patch of [{ deviceId: `client_${"e".repeat(32)}` }, { grantDigest: "e".repeat(64) }, { relayRoot: "/wrong-root" }, { brokerPublicKey: "not-a-public-key" }]) {
		await writePrivateJson(file, { ...original, ...patch });
		await expect(loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).rejects.toMatchObject(rejected);
	}
	await rm(file);
	expect(await loadOriginalPathTrust(f.data, f.source, f.plan.deviceId, f.stateDir)).toBeUndefined();
}, 30_000);

test("pause racing asynchronous admission preserves live validation while stopping new activation", async () => {
	const f = await fixture();
	await approved(f);
	let delayed = false;
	const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
	const acl = new ClientPathAclAccess(async () => { if (delayed) { entered.resolve(); await gate.promise; } });
	const config = await currentPolicy(f, acl);
	delayed = true;
	const live = validateClientPathAuthorization(f.source, config, config.paths[0]!);
	const dial = connectionForPath(f.source, config, config.paths[0]!).then(() => undefined, error => error);
	await entered.promise;
	try { await setClientPathsPaused(f.data, true); } finally { gate.resolve(); }
	await live;
	expect(await dial).toMatchObject({ code: "CLIENT_PATHS_PAUSED" });
	expect((await currentPolicy(f)).paused).toBe(true);
});

test("pause changes and unrelated directory writes during load do not turn scheduling controls into revocation", async () => {
	const f = await fixture();
	await approved(f);
	const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
	const acl = new ClientPathAclAccess(async () => { entered.resolve(); await gate.promise; });
	const pending = currentPolicy(f, acl);
	await entered.promise;
	try {
		await setClientPathsPaused(f.data, true);
		await writeFile(path.join(f.data, "unrelated-owner-state"), "state", { mode: 0o600 });
	} finally { gate.resolve(); }
	const config = await pending;
	expect(config.paused).toBe(true);
	await validateClientPathAuthorization(f.source, config, config.paths[0]!);
});

test.skipIf(process.platform === "win32" || !Bun.which("ssh"))("canonicalization and final-match credentials of the original profile survive candidate freezing", async () => {
	const f = await fixture();
	const sshConfig = path.join(f.data, "canonical-ssh-config"), receipt = path.join(f.data, "original-profile-receipt");
	// Numeric loopback names exercise OpenSSH final processing without DNS or a socket.
	await writeFile(sshConfig, `Host ${f.source.host}
 HostName 127.0.0.2
 CanonicalizeHostname always
Match final host 127.0.0.2
 User final-approved-owner
 IdentityFile ${f.data}/%h-%r-key
 CertificateFile ${f.data}/%h-%r-certificate
 IdentityAgent none
 IdentitiesOnly yes
`, { mode: 0o600 });
	const source = await diagnosticProgram(f, `const result = Bun.spawnSync([${JSON.stringify(Bun.which("ssh"))}, "-G", "-F", ${JSON.stringify(sshConfig)}, ...process.argv.slice(2)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }); if (result.exitCode !== 0) { process.stderr.write(result.stderr); process.exitCode = result.exitCode; } else console.log(JSON.stringify({ v: 3, kind: "event", name: "configuration", body: result.stdout.toString() }));`, sshConfig, receipt);
	const config = await approved(f);
	const connection = await connectionForPath(source, config, config.paths[0]!);
	const original = await readFile(receipt, "utf8");
	expect(original).toContain("canonicalizehostname always\n");
	expect(original).toContain("user final-approved-owner\n");
	const ready = Promise.withResolvers<string>();
	const transport = openClientTransport(connection, frame => { if (frame && typeof frame === "object" && "body" in frame && typeof frame.body === "string") ready.resolve(frame.body); }, error => ready.reject(error));
	try {
		const actual = await ready.promise;
		expect(actual).toContain("hostname 127.0.0.1\n");
		expect(actual).toContain("user final-approved-owner\n");
		expect(actual).toContain(`identityfile ${f.data}/127.0.0.2-final-approved-owner-key\n`);
		expect(actual).toContain(`certificatefile ${f.data}/127.0.0.2-final-approved-owner-certificate\n`);
	} finally { await transport.close(); }
});

test.skipIf(process.platform === "win32" || !Bun.which("ssh"))("an original profile that cannot be equivalently resolved refuses the candidate rather than dropping original settings", async () => {
	const f = await fixture();
	const sshConfig = path.join(f.data, "conflicting-ssh-config");
	await writeFile(sshConfig, `Host ${f.source.host}\n HostName 127.0.0.2\n RemoteCommand unapproved-conflicting-command\n`, { mode: 0o600 });
	const source = await diagnosticProgram(f, "process.exitCode = 255;", sshConfig);
	const config = await approved(f);
	await expect(connectionForPath(source, config, config.paths[0]!)).rejects.toMatchObject(rejected);
	await validateClientPathAuthorization(source, config, config.paths[0]!);
});

test("live single-pass validation ignores pause but a new-dial check observes it in the same ACL batch", async () => {
	const f = await fixture();
	await approved(f);
	let inspections = 0;
	const acl = new ClientPathAclAccess(async () => { inspections++; });
	const config = await currentPolicy(f, acl);
	expect(await validateClientPathAuthorization(f.source, config, config.paths[0]!)).toBe(false);
	await setClientPathsPaused(f.data, true);
	expect(await validateClientPathAuthorization(f.source, config, config.paths[0]!)).toBe(true);
	await expect(validateClientPathAuthorization(f.source, config, config.paths[0]!, true)).rejects.toMatchObject({ code: "CLIENT_PATHS_PAUSED" });
	expect(inspections).toBe(4);
});

for (const variant of [
	{ name: "original command-line alias", hostKeyAlias: undefined, userPrefix: false },
	{ name: "explicit original HostKeyAlias", hostKeyAlias: "approved-credential-alias", userPrefix: false },
	{ name: "original alias with an explicit user", hostKeyAlias: undefined, userPrefix: true },
]) test.skipIf(process.platform === "win32" || !Bun.which("ssh"))(`credential %k preserves the ${variant.name}, not the resolved or candidate hostname`, async () => {
	const f = await fixture();
	const alias = f.source.host;
	if (variant.userPrefix) {
		f.plan.host = `fixture-user@${alias}`;
		f.source = { ...f.source, host: f.plan.host };
		await writePrivateJson(f.grantFile, f.plan);
	}
	const sshConfig = path.join(f.data, "host-key-alias-ssh-config");
	await writeFile(sshConfig, `Host ${alias}
 HostName 127.0.0.2
 User fixture-user
 IdentityFile ${f.data}/%k-key
 CertificateFile ${f.data}/%k-certificate
 IdentityAgent ${f.data}/%k-agent
${variant.hostKeyAlias === undefined ? "" : ` HostKeyAlias ${variant.hostKeyAlias}\n`}`, { mode: 0o600 });
	const source = await diagnosticProgram(f, `const result = Bun.spawnSync([${JSON.stringify(Bun.which("ssh"))}, "-G", "-F", ${JSON.stringify(sshConfig)}, ...process.argv.slice(2)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }); if (result.exitCode !== 0) { process.stderr.write(result.stderr); process.exitCode = result.exitCode; } else console.log(JSON.stringify({ v: 3, kind: "event", name: "configuration", body: result.stdout.toString() }));`, sshConfig);
	const config = await approved(f);
	const connection = await connectionForPath(source, config, config.paths[0]!);
	const ready = Promise.withResolvers<string>();
	const transport = openClientTransport(connection, frame => { if (frame && typeof frame === "object" && "body" in frame && typeof frame.body === "string") ready.resolve(frame.body); }, error => ready.reject(error));
	try {
		const actual = await ready.promise;
		const credentialAlias = variant.hostKeyAlias ?? alias;
		expect(actual).toContain("hostname 127.0.0.1\n");
		expect(actual).toContain(`identityfile ${f.data}/${credentialAlias}-key\n`);
		expect(actual).toContain(`certificatefile ${f.data}/${credentialAlias}-certificate\n`);
		expect(actual).toContain(`identityagent ${f.data}/${credentialAlias}-agent\n`);
		expect(actual).not.toContain(`${f.data}/127.0.0.2-key`);
	} finally { await transport.close(); }
});
