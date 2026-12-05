// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { adminBindingTarget, runAdminBinding } from "../../src/binding-admin.ts";
import { defaultBindingPluginData, formatAdminBindingReply, parseBindingArguments, resolveBindingRole } from "../../src/binding-cli.ts";
import { desiredBindingClientIds, type BindingQuery } from "../../src/binding-command.ts";
import type { AdminReply, AdminRequest, AdminSnapshot } from "../../src/admin-protocol.ts";
import { startAdminSocket } from "../../src/admin-socket.ts";
import { BridgeError, MAX_BOUND_CLIENTS, type DeviceStatus } from "../../src/protocol.ts";

const roots: string[] = [];
const services: { close(): Promise<void> }[] = [];
const signal = () => new AbortController().signal;
const options = (...args: string[]) => parseBindingArguments(args);
const linuxTest = test.skipIf(process.platform !== "linux");
const instance = "9f0da89e-b408-4a25-9c07-d31dbb86a42f";
const lease = "f7c53af0-42f0-485b-9821-a263096e9878";
const devices: DeviceStatus[] = [
	{ id: "client_A", name: "Viewer", platform: "linux", arch: "x64", online: true },
	{ id: "client_B", name: "Laptop", platform: "darwin", arch: "arm64", online: false },
];
const snapshot: AdminSnapshot = {
	sessionId: "omp-1", panes: ["18446744073709551615"], lease, serverInstance: instance,
	binding: { sessionId: "omp-1", clientIds: ["client_B"], revision: 4, change: {
		revision: 4, actor: { kind: "server-admin", id: "server-admin:local", name: "Local server administrator" },
		previousClientIds: ["client_A"], clientIds: ["client_B"], at: "2026-12-05T12:00:00Z",
	} }, devices,
};

async function fixture() {
	const root = await mkdtemp(path.join(os.tmpdir(), "binding-admin-"));
	roots.push(root);
	const stateDir = path.join(root, "state");
	await mkdir(stateDir, { mode: 0o700 });
	const environment = { TERN_CONFIG_DIR: path.join(root, "profile") };
	return { root, stateDir, environment, pluginData: defaultBindingPluginData(environment) };
}

async function brokerMarker(stateDir: string) {
	await writeFile(path.join(stateDir, "server.lock"), JSON.stringify({ pid: process.pid, instance }), { mode: 0o600 });
}

async function adminFixture(handle: (input: AdminRequest) => AdminReply) {
	const f = await fixture();
	services.push(await startAdminSocket(f.stateDir, handle));
	return f;
}

afterEach(async () => {
	for (const service of services.splice(0)) await service.close();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("server selectors preserve exact uint64 strings and both explicit constraints", () => {
	expect(adminBindingTarget({ verb: "status" }, "18446744073709551615", {})).toEqual({ pane: "18446744073709551615" });
	expect(adminBindingTarget({ verb: "status", sessionId: "omp-headless" }, undefined, { TERN_PANE: "bad" })).toEqual({ sessionId: "omp-headless" });
	expect(adminBindingTarget({ verb: "clear", sessionId: "omp-1" }, "0", { TERN_PANE: "999" })).toEqual({ sessionId: "omp-1", pane: "0" });
	expect(adminBindingTarget({ verb: "status" }, undefined, { TERN_PANE: "9007199254740993", SSH_CONNECTION: "inherited" })).toEqual({ pane: "9007199254740993" });
});

for (const pane of [undefined, "", "01", "-1", "1.0", "1e3", "@focused", "18446744073709551616", "12\n"]) test(`server context rejects invalid or missing native TERN_PANE ${JSON.stringify(pane)}`, () => {
	expect(() => adminBindingTarget({ verb: "status" }, undefined, { ...(pane === undefined ? {} : { TERN_PANE: pane }), TERN_WINDOW_KEY: "12", TERN_WINDOW_SOCKET: "/wrong-window" })).toThrow(expect.objectContaining({ code: "TARGET_REQUIRED" }));
});

for (const pane of ["@focused", "all", "01", "-1", "18446744073709551616"]) test(`explicit server pane is never focus or a coerced number ${pane}`, () => {
	expect(() => adminBindingTarget({ verb: "status" }, pane, { TERN_PANE: "12" })).toThrow(expect.objectContaining({ code: "USAGE" }));
});

for (const verb of ["sessions", "list"] as const) test(`server ${verb} rejects either filter before opening a socket`, async () => {
	const f = await fixture();
	await expect(runAdminBinding({ verb, sessionId: "omp-1" }, undefined, f.stateDir, signal(), {})).rejects.toMatchObject({ code: "USAGE" });
	await expect(runAdminBinding({ verb }, "12", f.stateDir, signal(), {})).rejects.toMatchObject({ code: "USAGE" });
});

test("server reports are public projections with admin provenance and no CAS authority", () => {
	const privateSnapshot = { ...snapshot, token: "SECRET", binding: { ...snapshot.binding, draftToken: "SECRET", change: { ...snapshot.binding.change!, actor: { ...snapshot.binding.change!.actor, credential: "SECRET" } } }, devices: devices.map(device => ({ ...device, privateKey: "SECRET" })) };
	for (const op of ["status", "set"] as const) {
		const json = formatAdminBindingReply(true, { op, snapshot: privateSnapshot });
		expect(JSON.parse(json)).toEqual({ sessionId: snapshot.sessionId, panes: snapshot.panes, source: "server-admin", binding: snapshot.binding, devices });
		for (const hidden of ["SECRET", "lease", lease, "serverInstance", instance, "privateKey"]) expect(json).not.toContain(hidden);
	}
	const text = formatAdminBindingReply(false, { op: "status", snapshot });
	for (const expected of ["server-native panes: 18446744073709551615", "Source: server-admin", "local OS account authorization", "Binding revision: 4", "client_B  Laptop  offline", "[server-admin]"]) expect(text).toContain(expected);
	expect(text).not.toContain("This device:");
});

test("server enumeration and global online roster are arrays, including when empty", () => {
	const sessions = [{ sessionId: "headless", panes: [], lease: "SECRET" }, { sessionId: "omp-1", panes: ["9007199254740993"] }];
	expect(JSON.parse(formatAdminBindingReply(true, { op: "sessions", sessions }))).toEqual([{ sessionId: "headless", panes: [] }, { sessionId: "omp-1", panes: ["9007199254740993"] }]);
	expect(formatAdminBindingReply(true, { op: "sessions", sessions: [] })).toBe("[]");
	expect(formatAdminBindingReply(false, { op: "sessions", sessions: [] })).toContain("no live OMP sessions");
	const roster = devices.map(device => ({ ...device, token: "SECRET" }));
	expect(JSON.parse(formatAdminBindingReply(true, { op: "list", devices: roster }))).toEqual([devices[0]]);
	expect(formatAdminBindingReply(true, { op: "list", devices: [] })).toBe("[]");
	expect(formatAdminBindingReply(false, { op: "list", devices: [] })).toContain("no online registered clients");
	expect(formatAdminBindingReply(false, { op: "list", devices })).toContain("online registered clients");
});

test("server text escapes terminal control sequences while JSON preserves string values", () => {
	const name = "Admin\u001b]52;c;payload\u0007\u009b2J\u202espoof\u2028line";
	const hostile = { ...snapshot, binding: { ...snapshot.binding, change: { ...snapshot.binding.change!, actor: { ...snapshot.binding.change!.actor, name } } }, devices: devices.map(device => ({ ...device, name })) };
	for (const json of [false, true]) {
		const text = formatAdminBindingReply(json, { op: "status", snapshot: hostile });
		expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e\u2028]/u);
		if (json) expect(JSON.parse(text).binding.change.actor.name).toBe(name);
	}
});

test("shared membership rules preserve offline members, sort additions and retain no-op CAS input", () => {
	const desired = (verb: BindingQuery["verb"], clientId?: string) => desiredBindingClientIds({ verb, ...(clientId === undefined ? {} : { clientId }) }, snapshot.binding, devices);
	expect(desired("bind", "client_A")).toEqual(["client_A", "client_B"]);
	expect(desired("unbind", "client_B")).toEqual([]);
	expect(desired("unbind", "client_A")).toEqual(["client_B"]);
	expect(desired("switch", "client_A")).toEqual(["client_A"]);
	expect(desired("switch", "client_B")).toEqual(["client_B"]);
	expect(desired("bind", "client_B")).toBe(snapshot.binding.clientIds);
	expect(desired("clear")).toEqual([]);
	expect(() => desired("bind")).toThrow(expect.objectContaining({ code: "CLIENT_ID_REQUIRED" }));
	expect(() => desired("bind", "unknown")).toThrow(expect.objectContaining({ code: "UNKNOWN_CLIENT" }));
	expect(() => desired("unbind", "unknown")).toThrow(expect.objectContaining({ code: "UNKNOWN_CLIENT" }));
	const empty = { ...snapshot.binding, clientIds: [] };
	expect(() => desiredBindingClientIds({ verb: "bind", clientId: "client_B" }, empty, devices)).toThrow(expect.objectContaining({ code: "CLIENT_OFFLINE" }));
	const full = { ...snapshot.binding, clientIds: Array.from({ length: MAX_BOUND_CLIENTS }, (_, index) => `client_${index}`) };
	expect(() => desiredBindingClientIds({ verb: "bind", clientId: "client_A" }, full, devices)).toThrow(expect.objectContaining({ code: "BINDING_LIMIT" }));
});

linuxTest("no broker selects viewer, and explicit viewer bypasses even unsafe broker metadata", async () => {
	const f = await fixture();
	expect(await resolveBindingRole(options("status"), f.stateDir, signal(), f.environment)).toBe("viewer");
	await writeFile(path.join(f.stateDir, "server.lock"), "not a broker marker", { mode: 0o600 });
	expect(await resolveBindingRole(options("status", "--viewer"), f.stateDir, signal(), f.environment)).toBe("viewer");
	expect(await resolveBindingRole(options("status", "--control", "4321"), f.stateDir, signal(), f.environment)).toBe("viewer");
	await expect(resolveBindingRole(options("status"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_UNAVAILABLE" });
});

linuxTest("an old broker marker never downgrades to viewer or treats host window config as a client", async () => {
	const f = await fixture();
	await brokerMarker(f.stateDir);
	await mkdir(f.pluginData, { recursive: true, mode: 0o700 });
	await writeFile(path.join(f.pluginData, "config.json"), JSON.stringify({ controlFile: path.join(f.stateDir, "client.json"), ternExecutable: "/not-used" }), { mode: 0o600 });
	for (const args of [["sessions"], ["sessions", "--server"], ["sessions", "--state-dir", f.stateDir]]) await expect(resolveBindingRole(options(...args), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "ADMIN_UNAVAILABLE" });
});

linuxTest("both provisioned roles require explicit choice without reading signing key contents", async () => {
	const f = await fixture();
	await brokerMarker(f.stateDir);
	await writeFile(path.join(f.stateDir, "identity.json"), "not parsed: PRIVATE KEY CONTENTS", { mode: 0o600 });
	await expect(resolveBindingRole(options("status"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_AMBIGUOUS" });
	expect(await resolveBindingRole(options("status", "--viewer"), f.stateDir, signal(), f.environment)).toBe("viewer");
	await expect(resolveBindingRole(options("status", "--server"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "ADMIN_UNAVAILABLE" });
});

linuxTest("saved viewer metadata only counts with a real client provisioning marker", async () => {
	const f = await fixture();
	await brokerMarker(f.stateDir);
	const viewerDir = path.join(f.root, "viewer");
	await mkdir(viewerDir, { mode: 0o700 });
	await mkdir(f.pluginData, { recursive: true, mode: 0o700 });
	await writeFile(path.join(f.pluginData, "config.json"), JSON.stringify({ controlFile: path.join(viewerDir, "client.json") }), { mode: 0o600 });
	await expect(resolveBindingRole(options("list"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "ADMIN_UNAVAILABLE" });
	await writeFile(path.join(viewerDir, "client.json"), "endpoint not read for role selection", { mode: 0o600 });
	await expect(resolveBindingRole(options("list"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_AMBIGUOUS" });
});

linuxTest("malformed saved viewer configuration never promotes an ambiguous machine to server administrator", async () => {
	const f = await adminFixture(input => { if (input.op !== "list") throw Error("unexpected request"); return { op: "list", devices: [] }; });
	await mkdir(f.pluginData, { recursive: true, mode: 0o700 });
	await writeFile(path.join(f.pluginData, "config.json"), JSON.stringify({ controlFile: "invalid-relative-endpoint" }), { mode: 0o600 });
	await expect(resolveBindingRole(options("list"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_UNAVAILABLE" });
	expect(await resolveBindingRole(options("list", "--server"), f.stateDir, signal(), f.environment)).toBe("server");
});

linuxTest("unsafe or linked legacy broker markers cannot silently select viewer", async () => {
	const f = await fixture();
	const marker = path.join(f.stateDir, "server.lock");
	const other = path.join(f.root, "other");
	await writeFile(other, JSON.stringify({ pid: process.pid, instance }), { mode: 0o600 });
	await symlink(other, marker);
	await expect(resolveBindingRole(options("sessions"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_UNAVAILABLE" });
	await rm(marker);
	await brokerMarker(f.stateDir);
	await chmod(marker, 0o666);
	await expect(resolveBindingRole(options("sessions"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_UNAVAILABLE" });
});

linuxTest("standalone CLI reports an old broker without consulting a GUI or saved client endpoint", async () => {
	const f = await fixture();
	await brokerMarker(f.stateDir);
	await mkdir(f.pluginData, { recursive: true, mode: 0o700 });
	await writeFile(path.join(f.pluginData, "config.json"), JSON.stringify({ controlFile: path.join(f.stateDir, "client.json"), ternExecutable: "/not-used" }), { mode: 0o600 });
	const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	const result = await promisify(execFile)(process.execPath, [cli, "binding", "sessions", "--json"], {
		timeout: 5000, env: { ...process.env, ...f.environment, TERN_OMP_BRIDGE_HOME: f.stateDir, TERN_PANE: "12", TERN_PANE_SOCKET: "/not-used", SSH_CONNECTION: "not-authority" },
	}).then(value => ({ ...value, code: 0 }), error => ({ stdout: error.stdout as string, stderr: error.stderr as string, code: error.code as number }));
	expect(result.code).toBe(1);
	expect(result.stdout).toBe("");
	expect(result.stderr).toContain("ADMIN_UNAVAILABLE:");
	expect(result.stderr).toContain("Start or upgrade");
	expect(result.stderr).not.toContain("WINDOW_REQUIRED");
	expect(result.stderr).not.toContain("CLIENT_METADATA_UNAVAILABLE");
}, 7000);

linuxTest("a secure socket selects server without a broker bearer or an actual viewer endpoint", async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => { calls.push(input); return { op: "sessions", sessions: [] }; });
	await mkdir(f.pluginData, { recursive: true, mode: 0o700 });
	await writeFile(path.join(f.pluginData, "config.json"), JSON.stringify({ controlFile: path.join(f.stateDir, "client.json"), ternExecutable: "/not-used" }), { mode: 0o600 });
	expect(await resolveBindingRole(options("sessions"), f.stateDir, signal(), f.environment)).toBe("server");
	expect(await resolveBindingRole(options("sessions", "--server"), f.stateDir, signal(), f.environment)).toBe("server");
	await writeFile(path.join(f.stateDir, "identity.json"), "not parsed: PRIVATE KEY CONTENTS", { mode: 0o600 });
	await expect(resolveBindingRole(options("sessions"), f.stateDir, signal(), f.environment)).rejects.toMatchObject({ code: "BINDING_ROLE_AMBIGUOUS" });
	expect(await resolveBindingRole(options("sessions", "--server"), f.stateDir, signal(), f.environment)).toBe("server");
	expect(await resolveBindingRole(options("sessions", "--viewer"), f.stateDir, signal(), f.environment)).toBe("viewer");
	expect(calls).toEqual([]);
});

linuxTest("global reads ignore inherited pane context and list online clients with zero sessions", async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => {
		calls.push(input);
		if (input.op === "sessions") return { op: "sessions", sessions: [] };
		if (input.op === "list") return { op: "list", devices: [devices[0]!] };
		throw new BridgeError("UNEXPECTED_REQUEST", "Unexpected selected-session request");
	});
	const environment = { TERN_PANE: "@focused", TERN_PANE_SOCKET: "/not-used", SSH_CONNECTION: "not-authority" };
	expect(await runAdminBinding({ verb: "sessions" }, undefined, f.stateDir, signal(), environment)).toEqual({ op: "sessions", sessions: [] });
	expect(await runAdminBinding({ verb: "list" }, undefined, f.stateDir, signal(), environment)).toEqual({ op: "list", devices: [devices[0]!] });
	expect(calls).toEqual([{ op: "sessions" }, { op: "list" }]);
});

linuxTest("headless status sends only its explicit session and never consults inherited focus", async () => {
	const calls: AdminRequest[] = [];
	const headless = { ...snapshot, panes: [] };
	const f = await adminFixture(input => { calls.push(input); return { op: "status", snapshot: headless }; });
	const reply = await runAdminBinding({ verb: "status", sessionId: snapshot.sessionId }, undefined, f.stateDir, signal(), { TERN_PANE: "invalid", TERN_WINDOW_KEY: "spoofed" });
	expect(reply).toEqual({ op: "status", snapshot: headless });
	expect(calls).toEqual([{ op: "status", target: { sessionId: snapshot.sessionId } }]);
});

for (const [query, clientIds] of [
	[{ verb: "bind", clientId: "client_A" }, ["client_A", "client_B"]],
	[{ verb: "unbind", clientId: "client_B" }, []],
	[{ verb: "switch", clientId: "client_A" }, ["client_A"]],
	[{ verb: "clear" }, []],
	[{ verb: "bind", clientId: "client_B" }, ["client_B"]],
] satisfies [BindingQuery, string[]][]) linuxTest(`${query.verb} forwards exactly one snapshot CAS, including unchanged membership`, async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => {
		calls.push(input);
		if (input.op === "status") return { op: "status", snapshot };
		if (input.op === "set") return { op: "set", snapshot: { ...snapshot, binding: { ...snapshot.binding, clientIds: input.clientIds } } };
		throw new BridgeError("UNEXPECTED_REQUEST", "Unexpected enumeration request");
	});
	const target = { sessionId: snapshot.sessionId, pane: snapshot.panes[0]! };
	const reply = await runAdminBinding({ ...query, sessionId: target.sessionId }, target.pane, f.stateDir, signal(), { TERN_PANE: "different" });
	expect(reply.op).toBe("set");
	expect(calls).toEqual([
		{ op: "status", target },
		{ op: "set", target, sessionId: snapshot.sessionId, lease: snapshot.lease, serverInstance: snapshot.serverInstance, expectedRevision: snapshot.binding.revision, clientIds },
	]);
	expect(calls[1]).not.toHaveProperty("actor");
});

for (const code of ["STALE_BINDING", "SESSION_CHANGED", "SERVER_CHANGED", "OUTCOME_UNKNOWN"]) linuxTest(`${code} is returned without rereading or retrying the CAS`, async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => {
		calls.push(input);
		if (input.op === "status") return { op: "status", snapshot };
		throw new BridgeError(code, "The original CAS was not confirmed");
	});
	await expect(runAdminBinding({ verb: "clear", sessionId: snapshot.sessionId }, undefined, f.stateDir, signal(), {})).rejects.toMatchObject({ code });
	expect(calls.map(input => input.op)).toEqual(["status", "set"]);
});

linuxTest("unknown clients and invalid status replies never submit a set", async () => {
	const calls: AdminRequest[] = [];
	let wrongOperation = false;
	const f = await adminFixture(input => {
		calls.push(input);
		return wrongOperation ? { op: "sessions", sessions: [] } : { op: "status", snapshot };
	});
	await expect(runAdminBinding({ verb: "bind", clientId: "unknown", sessionId: snapshot.sessionId }, undefined, f.stateDir, signal(), {})).rejects.toMatchObject({ code: "UNKNOWN_CLIENT" });
	expect(calls.map(input => input.op)).toEqual(["status"]);
	wrongOperation = true;
	await expect(runAdminBinding({ verb: "clear", sessionId: snapshot.sessionId }, undefined, f.stateDir, signal(), {})).rejects.toMatchObject({ code: "INVALID_ADMIN_RESPONSE" });
	expect(calls.map(input => input.op)).toEqual(["status", "status"]);
});

linuxTest("a schema-valid snapshot for another selector cannot authorize a binding", async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => { calls.push(input); return {op: "status", snapshot}; });
	for (const [sessionId, pane] of [["other-session", undefined], [snapshot.sessionId, "998"]] as const) {
		await expect(runAdminBinding({ verb: "clear", sessionId }, pane, f.stateDir, signal())).rejects.toMatchObject({ code: "INVALID_ADMIN_RESPONSE" });
	}
	expect(calls.map(c => c.op)).toEqual(["status", "status"]);
});

linuxTest("a successful-looking set reply for the wrong lease is unconfirmed, never retried", async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => {
		calls.push(input);
		return input.op === "set" ? { op: "set", snapshot: { ...snapshot, lease: crypto.randomUUID() } } : { op: "status", snapshot };
	});
	await expect(runAdminBinding({ verb: "bind", clientId: "client_B", sessionId: snapshot.sessionId }, undefined, f.stateDir, signal())).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
	expect(calls.map(c => c.op)).toEqual(["status", "set"]);
});

linuxTest("bare CLI uses only the private admin socket despite poisoned viewer environment", async () => {
	const calls: AdminRequest[] = [];
	const f = await adminFixture(input => { calls.push(input); return { op: "status", snapshot }; });
	await mkdir(f.pluginData, { recursive: true, mode: 0o700 });
	await writeFile(path.join(f.pluginData, "config.json"), JSON.stringify({ controlFile: path.join(f.stateDir, "client.json"), ternExecutable: "/not-used" }), { mode: 0o600 });
	const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	const result = await promisify(execFile)(process.execPath, [cli, "binding", "status", "--json"], {
		timeout: 5000, env: { ...process.env, ...f.environment, TERN_OMP_BRIDGE_HOME: f.stateDir, TERN_PANE: snapshot.panes[0], TERN_PANE_SOCKET: "/not-used", TERN_WINDOW_SOCKET: "/not-used", TERN_CONTROL: "1234", SSH_CONNECTION: "not-authority" },
	});
	expect(result.stderr).toBe("");
	expect(JSON.parse(result.stdout)).toEqual({ sessionId: snapshot.sessionId, panes: snapshot.panes, source: "server-admin", binding: snapshot.binding, devices });
	expect(calls).toEqual([{ op: "status", target: { pane: snapshot.panes[0] } }]);
}, 7000);
