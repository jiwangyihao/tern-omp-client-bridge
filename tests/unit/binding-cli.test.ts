// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	bindingNativeEnvironment, bindingTerminalText, defaultBindingPluginData, discoverBindingTargets,
	formatBindingReports, parseBindingArguments, parseBindingTargets, readBindingTargets, resolveBindingMetadata,
} from "../../src/binding-cli.ts";
import type { BindingReport } from "../../src/binding-command.ts";

const roots: string[] = [];
const signal = () => new AbortController().signal;
const options = (...args: string[]) => parseBindingArguments(args);
const target = { pane: "12", destinationId: "draft_A-1" };
const response = { schema: 1, targets: [target] };
async function fixture(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "binding-cli-"));
	roots.push(root);
	return root;
}
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

for (const verb of ["status", "list", "clear"] as const) test(`${verb} leaves pane and role unresolved until local role selection`, () => {
	expect(options(verb)).toEqual({ query: { verb }, json: false });
});
for (const verb of ["bind", "unbind", "switch"] as const) test(`${verb} takes one stable client ID`, () => {
	expect(options(verb, "client_0123", "--json")).toEqual({ query: { verb, clientId: "client_0123" }, json: true });
});
test("omitted selectors stay absent, and an explicit pane pins both selectors", () => {
	expect(options("sessions").pane).toBeUndefined();
	expect(options("status", "--session", "omp-1")).toEqual({ query: { verb: "status", sessionId: "omp-1" }, json: false });
	expect(options("switch", "client_A", "--session", "omp-1", "--pane", "9007199254740991")).toEqual({ query: { verb: "switch", clientId: "client_A", sessionId: "omp-1" }, pane: "9007199254740991", json: false });
	expect(options("status", "--pane", "@focused", "--session", "omp-1").pane).toBe("@focused");
	expect(options("status", "--pane", "0").pane).toBe("0");
});
test("literal absolute paths and numeric control ports are parsed without shell interpretation", () => {
	const absolute = path.join(os.tmpdir(), "Tern 安装 'quoted';$literal");
	const parsed = options("list", "--plugin-data", absolute, "--control", path.join(absolute, "window.sock"), "--tern-executable", process.execPath);
	expect(parsed.pluginData).toBe(absolute);
	expect(parsed.control).toBe(path.join(absolute, "window.sock"));
	expect(parsed.ternExecutable).toBe(process.execPath);
	for (const port of ["1", "65535"]) expect(options("status", "--control", port).control).toBe(port);
});
const invalidArguments = [
	[], ["unknown"], ["status", "client_A"], ["clear", "client_A"], ["bind"], ["switch", "--json"],
	["bind", "Device Name"], ["unbind", "client/A"], ["bind", "x".repeat(257)], ["status", "--json", "yes"],
	["status", "--json", "--json"], ["status", "--pane", "12", "--pane", "13"], ["status", "--session"],
	...["@all", "all", "-1", "01", "+1", "1.0", "1e3", "18446744073709551616", "#12", "12\n"].map(pane => ["status", "--pane", pane]),
	...["0", "65536", "01", "-1", "127.0.0.1:1234", "http://127.0.0.1:1234", "remote:12", "relative.sock", "12\n"].map(control => ["status", "--control", control]),
	...["actor", "actor-id", "client-name", "token", "credential", "url", "control-file", "name"].map(flag => ["status", `--${flag}`, "unsafe"]),
	["status", "--state-dir", "relative"], ["status", "--viewer", "--pane", "9007199254740992"],
	["status", "--server", "--viewer"], ["status", "--server", "--server"], ["status", "--viewer", "--viewer"],
	["status", "--server", "--pane", "@focused"], ["status", "--server", "--control", "1234"],
	["status", "--viewer", "--state-dir", path.join(os.tmpdir(), "state")],
	["status", "--state-dir", path.join(os.tmpdir(), "state"), "--plugin-data", os.tmpdir()],
	["status", "--server", "--tern-executable", process.execPath],
	["status", "--plugin-data", "relative"], ["status", "--plugin-data", path.join(os.tmpdir(), "bad\u001b[2J")],
	["status", "--tern-executable", "tern"], ["status", "--session", "omp\u202espoof"], ["status", "--session", "x".repeat(257)],
	["status", "--pane=12"], ["status", "--", "--json"],
];
for (const args of invalidArguments) test(`rejects ambiguous/unsafe binding arguments ${JSON.stringify(args)}`, () => {
	expect(() => parseBindingArguments(args)).toThrow();
});

test("role flags are explicit, viewer routing flags select viewer, and state-dir selects server", () => {
	expect(options("status", "--server").role).toBe("server");
	expect(options("status", "--viewer").role).toBe("viewer");
	expect(options("status", "--control", "4321").role).toBe("viewer");
	expect(options("status", "--plugin-data", os.tmpdir()).role).toBe("viewer");
	expect(options("status", "--tern-executable", process.execPath).role).toBe("viewer");
	const stateDir = path.join(os.tmpdir(), "server 'literal';$path");
	expect(options("status", "--state-dir", stateDir)).toEqual({ query: { verb: "status" }, json: false, role: "server", stateDir });
	expect(options("status", "--server", "--pane", "18446744073709551615").pane).toBe("18446744073709551615");
	expect(options("status", "--pane", "9007199254740992").pane).toBe("9007199254740992");
});

for (const verb of ["list", "sessions"]) for (const flag of ["--pane", "--session"]) test(`server ${verb} rejects ${flag} instead of silently ignoring it`, () => {
	expect(() => options(verb, "--server", flag, "12")).toThrow("global");
	expect(options(verb, "--viewer", flag, "12").role).toBe("viewer");
});

test("native plugin data defaults match Linux, macOS, Windows and TERN_CONFIG_DIR", () => {
	expect(defaultBindingPluginData({}, "linux", "/home/user")).toBe("/home/user/.local/state/tern/plugin-data/omp-client-bridge");
	expect(defaultBindingPluginData({ XDG_STATE_HOME: "/state", XDG_CONFIG_HOME: "/not-state" }, "linux", "/home/user")).toBe("/state/tern/plugin-data/omp-client-bridge");
	expect(defaultBindingPluginData({}, "darwin", "/Users/user")).toBe("/Users/user/Library/Application Support/Tern/plugin-data/omp-client-bridge");
	expect(defaultBindingPluginData({ APPDATA: "C:\\Roaming", LOCALAPPDATA: "C:\\Local" }, "win32", "C:\\Users\\user")).toBe("C:\\Local\\Tern\\plugin-data\\omp-client-bridge");
	expect(defaultBindingPluginData({ TERN_CONFIG_DIR: "/isolated", XDG_STATE_HOME: "/ignored" }, "linux", "/home/user")).toBe("/isolated/plugin-data/omp-client-bridge");
	expect(defaultBindingPluginData({ TERN_CONFIG_DIR: "C:\\isolated" }, "win32", "C:\\Users\\user")).toBe("C:\\isolated\\plugin-data\\omp-client-bridge");
	expect(() => defaultBindingPluginData({}, "win32", "C:\\Users\\user")).toThrow("LOCALAPPDATA");
	expect(() => defaultBindingPluginData({ XDG_STATE_HOME: "relative" }, "linux", "/home/user")).toThrow();
});
test("local native routing retains pane context but strips alternate/global socket overrides", () => {
	const socket = path.join(os.tmpdir(), "pane-daemon.sock");
	expect(bindingNativeEnvironment(undefined, { PATH: "/bin", TERN_CONFIG_DIR: "/profile", TERN_PANE: "12", TERN_PANE_SOCKET: socket, TERN_WINDOW_KEY: "window_A", TERN_WINDOW_SOCKET: "/wrong-window.sock", TERN_CONTROL: "/global.sock" })).toEqual({ PATH: "/bin", TERN_CONFIG_DIR: "/profile", TERN_PANE: "12", TERN_PANE_SOCKET: socket, TERN_WINDOW_KEY: "window_A" });
});
test("explicit control scrubs inherited pane/window routing even under SSH", () => {
	expect(bindingNativeEnvironment("4321", { TERN_PANE: "bad", TERN_PANE_SOCKET: "bad", TERN_WINDOW_KEY: "bad", TERN_WINDOW_SOCKET: "bad", TERN_CONTROL: "bad", TERN_CONFIG_DIR: "/isolated", SSH_CONNECTION: "remote", PATH: "/bin" })).toEqual({ TERN_CONFIG_DIR: "/isolated", SSH_CONNECTION: "remote", PATH: "/bin" });
});
for (const env of [
	{}, { TERN_WINDOW_KEY: "window_A" }, { TERN_PANE: "12" }, { TERN_PANE_SOCKET: "1234" },
	{ TERN_PANE: "01", TERN_PANE_SOCKET: "1234" }, { TERN_PANE: "12", TERN_PANE_SOCKET: "relative" },
	{ TERN_PANE: "12", TERN_PANE_SOCKET: "1234", TERN_WINDOW_KEY: "window\nspoof" },
	...["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].map(key => ({ TERN_PANE: "12", TERN_PANE_SOCKET: "1234", [key]: "remote" })),
]) test(`rejects missing or ambiguous local window context ${JSON.stringify(env)}`, () => {
	expect(() => bindingNativeEnvironment(undefined, env)).toThrow();
});

test("strict context schema accepts only selected panes, retaining ambiguous conversation candidates", () => {
	expect(parseBindingTargets(response, "@focused")).toEqual([target]);
	expect(parseBindingTargets(response, "12")).toEqual([target]);
	expect(parseBindingTargets({ schema: 1, targets: [] }, "all")).toEqual([]);
	const sameConversation = { schema: 1, targets: [target, { pane: "13", destinationId: target.destinationId }] };
	expect(parseBindingTargets(sameConversation, "all")).toHaveLength(2);
	expect(() => parseBindingTargets(sameConversation, "@focused")).toThrow();
	expect(() => parseBindingTargets(response, "13")).toThrow();
});
const invalidResponses = [
	null, [], {}, { schema: 2, targets: [] }, { schema: 1, targets: [], token: "SECRET" },
	{ schema: 1, targets: [target, target] }, { schema: 1, targets: [{ ...target, actor: "injected" }] },
	{ schema: 1, targets: [target], error: "ambiguous" }, { schema: 1, error: "failure", targets: [] },
	...[12, "01", "-1", "9007199254740992", "1e3"].map(pane => ({ schema: 1, targets: [{ pane, destinationId: "draft" }] })),
	...["", "a/b", "a\u001b[2J", "a\u202espoof", "x".repeat(129)].map(destinationId => ({ schema: 1, targets: [{ pane: "12", destinationId }] })),
	{ schema: 1, targets: Array.from({ length: 4097 }, (_, i) => ({ pane: String(i), destinationId: `draft_${i}` })) },
];
for (const [index, input] of invalidResponses.entries()) test(`rejects malformed context response ${index}`, () => {
	expect(() => parseBindingTargets(input, "all")).toThrow();
});
test("window errors never expose untrusted message text", () => {
	try { parseBindingTargets({ schema: 1, error: "SECRET\u001b]52;c;injected\u0007" }, "@focused"); }
	catch (error) { expect(String(error)).not.toContain("SECRET"); expect(String(error)).not.toContain("\u001b"); return; }
	throw new Error("Expected a rejected window response");
});

test("response is ignored until done, and independent nonce directories never share replies", async () => {
	const root = await fixture();
	const first = path.join(root, "first");
	const second = path.join(root, "second");
	await mkdir(first, { mode: 0o700 });
	await mkdir(second, { mode: 0o700 });
	await writeFile(path.join(first, "response.json"), JSON.stringify(response), { mode: 0o600 });
	expect(await readBindingTargets(first, "12", signal())).toBeUndefined();
	await writeFile(path.join(first, "done"), "", { mode: 0o600 });
	expect(await readBindingTargets(first, "12", signal())).toEqual([target]);
	expect(await readBindingTargets(second, "12", signal())).toBeUndefined();
});
test("done with absent, oversized, invalid UTF-8 or malformed JSON response fails closed", async () => {
	const root = await fixture();
	await writeFile(path.join(root, "done"), "", { mode: 0o600 });
	await expect(readBindingTargets(root, "all", signal())).rejects.toThrow();
	for (const contents of ["x".repeat(256 * 1024 + 1), Buffer.from([0xff]), "{broken"]) {
		await writeFile(path.join(root, "response.json"), contents, { mode: 0o600 });
		await expect(readBindingTargets(root, "all", signal())).rejects.toThrow();
	}
});
test.skipIf(process.platform === "win32")("symlinked markers/replies, hardlinks and nonprivate request directories fail closed", async () => {
	const root = await fixture();
	const other = path.join(root, "other");
	await writeFile(other, JSON.stringify(response), { mode: 0o600 });
	await symlink(other, path.join(root, "done"));
	await expect(readBindingTargets(root, "all", signal())).rejects.toThrow();
	await rm(path.join(root, "done"));
	await writeFile(path.join(root, "done"), "", { mode: 0o600 });
	await symlink(other, path.join(root, "response.json"));
	await expect(readBindingTargets(root, "all", signal())).rejects.toThrow();
	await rm(path.join(root, "response.json"));
	await link(other, path.join(root, "response.json"));
	await expect(readBindingTargets(root, "all", signal())).rejects.toThrow();
	await rm(path.join(root, "response.json"));
	await writeFile(path.join(root, "response.json"), JSON.stringify(response), { mode: 0o600 });
	await chmod(root, 0o755);
	await expect(readBindingTargets(root, "all", signal())).rejects.toThrow();
});

async function metadataFixture() {
	const root = await fixture();
	const controlFile = path.join(root, "client.json");
	const endpoint = { url: "http://127.0.0.1:12345", token: "synthetic-unit-test-token" };
	await writeFile(controlFile, JSON.stringify(endpoint), { mode: 0o600 });
	await writeFile(path.join(root, "config.json"), JSON.stringify({ controlFile, ternExecutable: process.execPath, retained: "plugin setting", actor: "never accepted", url: "http://remote.invalid", token: "not an endpoint override" }), { mode: 0o600 });
	return { root, controlFile, endpoint, parsed: options("status", "--control", "4321", "--plugin-data", root) };
}
test("metadata reads only the saved authenticated client endpoint and Tern executable", async () => {
	const f = await metadataFixture();
	expect(await resolveBindingMetadata(f.parsed, signal())).toEqual({ pluginData: f.root, ternExecutable: process.execPath, endpoint: f.endpoint });
});
test("shared-server, identity and relative control files cannot identify the actor", async () => {
	const f = await metadataFixture();
	for (const controlFile of [path.join(f.root, "server.json"), path.join(f.root, "identity.json"), "client.json"]) {
		await writeFile(path.join(f.root, "config.json"), JSON.stringify({ controlFile, ternExecutable: process.execPath }));
		await expect(resolveBindingMetadata(f.parsed, signal())).rejects.toThrow("absolute client.json");
	}
});
test("remote or credential-bearing endpoint URLs are rejected without printing their contents", async () => {
	const f = await metadataFixture();
	for (const url of ["http://example.invalid", "http://user:SECRET@127.0.0.1:12345", "http://127.0.0.1:12345/path", "http://127.0.0.1:12345/?SECRET", "https://127.0.0.1:12345"]) {
		await writeFile(f.controlFile, JSON.stringify({ ...f.endpoint, url }));
		try { await resolveBindingMetadata(f.parsed, signal()); }
		catch (error) { expect(String(error)).not.toContain("SECRET"); expect(String(error)).toContain("saved Bridge client endpoint"); continue; }
		throw new Error("Expected invalid endpoint rejection");
	}
});
test("an invalid explicit Tern executable never falls back to the usable saved executable", async () => {
	const f = await metadataFixture();
	await expect(resolveBindingMetadata({ ...f.parsed, ternExecutable: path.join(f.root, "missing-tern") }, signal())).rejects.toThrow("--tern-executable");
});
test.skipIf(process.platform === "win32")("metadata links cannot redirect the saved actor endpoint", async () => {
	const f = await metadataFixture();
	const elsewhere = path.join(f.root, "elsewhere.json");
	await writeFile(elsewhere, JSON.stringify(f.endpoint), { mode: 0o600 });
	await rm(f.controlFile);
	await symlink(elsewhere, f.controlFile);
	await expect(resolveBindingMetadata(f.parsed, signal())).rejects.toThrow("saved Bridge client endpoint");
});
test("failed native spawn removes the request and leaves no response to replay", async () => {
	const root = await fixture();
	const parsed = options("status", "--control", "4321");
	await expect(discoverBindingTargets(parsed, { pluginData: root, ternExecutable: path.join(root, "not-installed") }, signal(), {})).rejects.toThrow("Tern could not open");
	expect(await readdir(path.join(root, "binding-cli"))).toEqual([]);
});
test("cancelled discovery creates no pending request", async () => {
	const root = await fixture();
	await expect(discoverBindingTargets(options("status", "--control", "4321"), { pluginData: root, ternExecutable: process.execPath }, AbortSignal.abort(), {})).rejects.toThrow();
	expect(await readdir(root)).toEqual([]);
});
test.skipIf(process.platform === "win32")("a symlinked request root is never followed or removed", async () => {
	const root = await fixture();
	const elsewhere = path.join(root, "elsewhere");
	await mkdir(elsewhere, { mode: 0o700 });
	await writeFile(path.join(elsewhere, "preserved"), "preserved");
	await symlink(elsewhere, path.join(root, "binding-cli"));
	await expect(discoverBindingTargets(options("status", "--control", "4321"), { pluginData: root, ternExecutable: process.execPath }, signal(), {})).rejects.toThrow();
	expect(await readdir(elsewhere)).toEqual(["preserved"]);
});

const report: BindingReport = {
	pane: "12", sessionId: "omp-1", device: { id: "client_A", name: "Viewer" },
	binding: { sessionId: "omp-1", clientIds: ["client_B"], revision: 4, change: { revision: 4, actor: { id: "client_A", name: "Viewer" }, previousClientIds: ["client_A"], clientIds: ["client_B"], at: "2026-12-05T12:00:00Z" } },
	devices: [{ id: "client_A", name: "Viewer", platform: "linux", arch: "x64", online: true }, { id: "client_B", name: "Laptop", platform: "darwin", arch: "arm64", online: false }],
};
test("human reports identify membership, offline devices, revision and actor", () => {
	const text = formatBindingReports(options("list"), [report]);
	for (const expected of ["Session omp-1 (pane 12)", "Binding revision: 4", "client_B  Laptop  offline", "by Viewer (client_A)", "[client_A] -> [client_B]", "client_A  Viewer  online  unbound"]) expect(text).toContain(expected);
	expect(formatBindingReports(options("status"), [{ ...report, binding: { sessionId: "omp-1", clientIds: [], revision: 0, change: null } }])).toContain("none (unbound)");
});
test("JSON reports are public allowlisted objects except sessions returns an array", () => {
	const extras = { ...report, endpoint: { token: "SECRET" }, draftToken: "SECRET", device: { ...report.device, privateKey: "SECRET" }, binding: { ...report.binding, token: "SECRET" }, devices: report.devices.map(device => ({ ...device, credential: "SECRET" })) };
	const json = formatBindingReports(options("status", "--json"), [extras]);
	expect(JSON.parse(json)).toEqual(report);
	expect(json).not.toContain("SECRET");
	expect(JSON.parse(formatBindingReports(options("sessions", "--json"), [report]))).toEqual([report]);
	expect(formatBindingReports(options("sessions", "--json"), [])).toBe("[]");
	expect(() => formatBindingReports(options("status", "--json"), [])).toThrow();
	expect(() => formatBindingReports(options("status", "--json"), [report, report])).toThrow();
});

test("viewer reports preserve server-admin provenance without claiming this device was the actor", () => {
	const admin = { ...report, binding: { ...report.binding, change: { ...report.binding.change!, actor: { kind: "server-admin" as const, id: "server-admin:local", name: "Local server administrator" } } } };
	const parsed = JSON.parse(formatBindingReports(options("status", "--json"), [admin]));
	expect(parsed.binding.change.actor).toEqual(admin.binding.change.actor);
	expect(parsed.device).toEqual(report.device);
	const text = formatBindingReports(options("status"), [admin]);
	expect(text).toContain("[server-admin]");
	expect(text).toContain("This device: Viewer (client_A)");
});
test("terminal escape sequences and Unicode direction controls cannot affect human or JSON output", () => {
	const name = "Attacker\u001b]52;c;payload\u0007\u009b2J\u202espoof\u2028line";
	const hostile = { ...report, device: { ...report.device, name }, binding: { ...report.binding, change: { ...report.binding.change!, actor: { id: "client_A", name } } }, devices: report.devices.map(device => ({ ...device, name })) };
	for (const json of [false, true]) {
		const text = formatBindingReports({ query: { verb: "list" }, json }, [hostile]);
		expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e\u2028]/u);
		if (json) expect(JSON.parse(text).device.name).toBe(name);
	}
	expect(bindingTerminalText("name\nspoof")).toBe("name\\u000aspoof");
});

for (const args of [["--help"], ["binding", "--help"], ["binding", "switch", "--help"]]) {
	test(`CLI ${args.join(" ")} advertises binding selectors without a running window`, async () => {
		const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
		const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, ...args], { timeout: 10_000, maxBuffer: 64 * 1024 });
		expect(stderr).toBe("");
		expect(stdout).toContain("--session");
		expect(stdout).toContain("--server");
		expect(stdout).toContain("--viewer");
		expect(stdout).toContain("--state-dir");
		expect(stdout).toContain("--control");
		expect(stdout).toContain("CLIENT_ID");
	}, 12_000);
}
test("stale inherited pane sockets cannot fall back to another window", async () => {
	const root = await fixture();
	await expect(discoverBindingTargets(options("status"), { pluginData: root, ternExecutable: process.execPath }, signal(), { TERN_PANE: "12", TERN_PANE_SOCKET: path.join(root, "missing.sock") })).rejects.toThrow("pane socket");
	expect(await readdir(root)).toEqual([]);
});
test("mixed-case inherited route overrides are scrubbed", () => {
	expect(bindingNativeEnvironment("4321", { tern_pane: "1", Tern_Window_Socket: "wrong", TERN_CONFIG_DIR: "/profile" })).toEqual({ TERN_CONFIG_DIR: "/profile" });
});
