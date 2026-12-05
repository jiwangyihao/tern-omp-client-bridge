// SPDX-License-Identifier: MPL-2.0
// Private worker of run-binding-cli.ts. Never run directly or against a live Tern.
import { control, executable, privateEnvironment, root, runtime } from "../fixtures/native-binding-environment.ts";
import assert from "node:assert/strict";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { startBroker } from "../../src/broker.ts";
import { BrokerClient } from "../../src/broker-client.ts";
import { startClientService, type ClientService } from "../../src/client.ts";
import { loadClientIdentity } from "../../src/config.ts";
import { BindingChangeSchema, BindingStateSchema, ClientActorSchema, DeviceStatusSchema, ServerAdminActorSchema } from "../../src/schemas.ts";
import type { ToolResult } from "../../src/protocol.ts";
import { ServerPaneIdSchema } from "../../src/admin-protocol.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const pluginData = join(privateEnvironment.TERN_CONFIG_DIR!, "plugin-data", "omp-client-bridge");
const reportSchema = z.object({
	pane: z.string(), sessionId: z.string(), device: z.object({ id: z.string(), name: z.string() }),
	binding: BindingStateSchema, devices: z.array(DeviceStatusSchema),
});
type Report = z.infer<typeof reportSchema>;
const adminSessionSchema = z.object({ sessionId: z.string(), panes: z.array(ServerPaneIdSchema) }).strict();
// The shared viewer schema normalizes a missing administrator kind. Require the
// actual wire field here instead, without weakening paired-client compatibility.
const adminBindingSchema = BindingStateSchema.extend({
	change: BindingChangeSchema.extend({
		actor: z.union([ServerAdminActorSchema.extend({ kind: z.literal("server-admin") }), ClientActorSchema]),
	}).nullable(),
});
const adminReportSchema = adminSessionSchema.extend({
	source: z.literal("server-admin"), binding: adminBindingSchema, devices: z.array(DeviceStatusSchema),
}).strict();
type AdminReport = z.infer<typeof adminReportSchema>;
const sessionSchema = z.object({
	name: z.string(), pid: z.number().int().positive(), sessionId: z.string(), destinationId: z.string(),
	serverPane: ServerPaneIdSchema, termProgram: z.literal("tern"), binding: BindingStateSchema,
	observedSessionId: z.string(), observing: z.literal(true), draft: z.string(), submitted: z.number().int(),
});
type NativeSession = z.infer<typeof sessionSchema>;
const administratorDirectory = join(root, "administrator");
const administratorEnvironment: Record<string, string> = {
	PATH: privateEnvironment.PATH!, LANG: privateEnvironment.LANG!, TERM: privateEnvironment.TERM!,
	HOME: join(administratorDirectory, "home"),
	XDG_CONFIG_HOME: join(administratorDirectory, "config"), XDG_STATE_HOME: join(administratorDirectory, "state"),
	XDG_CACHE_HOME: join(administratorDirectory, "cache"), XDG_DATA_HOME: join(administratorDirectory, "data"),
	XDG_RUNTIME_DIR: join(administratorDirectory, "run"), TERN_CONFIG_DIR: join(administratorDirectory, "tern-config"),
	TERN_OMP_BRIDGE_HOME: join(root, "broker"),
};
const serverActor = { kind: "server-admin", id: "server-admin:local", name: "Local server administrator" } as const;
const stateSchema = z.object({
	focused: z.object({ id: z.number() }).passthrough().nullable(),
	panes: z.array(z.object({ id: z.number() }).passthrough()),
	tabs: z.array(z.object({ active: z.boolean(), panes: z.number() }).passthrough()),
	picker: z.object({ mode: z.string() }).passthrough().nullable(),
}).passthrough();
const evidence: { command: string; stdout: string; stderr: string; status: number; serverPane?: string }[] = [];
const checks: string[] = [];
let native: Bun.Subprocess | undefined;
let daemon: Bun.Subprocess | undefined;

async function run(args: string[], deadlineMs = 15_000, environment = privateEnvironment): Promise<{ stdout: string; stderr: string; status: number }> {
	const child = Bun.spawn(args, { cwd: root, env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const deadline = setTimeout(() => child.kill("SIGKILL"), deadlineMs);
	try {
		const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return { stdout, stderr, status };
	} finally { clearTimeout(deadline); }
}
async function ctl(...words: string[]): Promise<unknown> {
	const result = await run([executable, "ctl", "--control", control, ...words]);
	assert.equal(result.status, 0, `tern ctl ${words.join(" ")}: ${result.stderr || result.stdout}`);
	const value: unknown = JSON.parse(result.stdout);
	assert.ok(value && typeof value === "object" && "ok" in value && value.ok === true, `Native command failed: ${result.stdout}`);
	return value;
}
async function cli(args: string[], json = true, expectedError?: string) {
	const words = [runtime, join(repo, "src", "cli.ts"), "binding", ...args,
		"--control", control, "--plugin-data", pluginData, "--tern-executable", executable, ...(json ? ["--json"] : [])];
	const result = await run(words, 25_000);
	evidence.push({ command: `viewer-client binding ${args.join(" ")}${json ? " --json" : ""}`, ...result });
	if (!expectedError) assert.equal(result.status, 0, `binding ${args.join(" ")}: ${result.stderr || result.stdout}`);
	else {
		assert.equal(result.status, 1, `Expected a CLI rejection: ${result.stderr}`);
		assert.ok(result.stderr.startsWith(expectedError + ":"), `Expected ${expectedError}, got ${result.stderr}`);
	}
	return result;
}
async function report(...args: string[]): Promise<Report> {
	return reportSchema.parse(JSON.parse((await cli(args)).stdout));
}
async function admin(args: string[], host?: Pick<NativeSession, "serverPane" | "termProgram">, json = true, expectedError?: string) {
	// No --server override: exercise bare role auto-discovery. This environment
	// has no viewer/plugin/control routing and no paired client's control file.
	const environment = { ...administratorEnvironment, ...(host ? { TERN_PANE: host.serverPane, TERM_PROGRAM: host.termProgram } : {}) };
	const result = await run([runtime, join(repo, "src", "cli.ts"), "binding", ...args, ...(json ? ["--json"] : [])], 25_000, environment);
	evidence.push({ command: `server-auto binding ${args.join(" ")}${json ? " --json" : ""}`, ...result, ...(host ? { serverPane: host.serverPane } : {}) });
	if (!expectedError) assert.equal(result.status, 0, `server binding ${args.join(" ")}: ${result.stderr || result.stdout}`);
	else {
		assert.equal(result.status, 1, `Expected an administrator CLI rejection: ${result.stderr}`);
		assert.ok(result.stderr.startsWith(expectedError + ":"), `Expected ${expectedError}, got ${result.stderr}`);
	}
	return result;
}
async function adminReport(host: NativeSession | undefined, ...args: string[]): Promise<AdminReport> {
	return adminReportSchema.parse(JSON.parse((await admin(args, host)).stdout));
}
async function adminSessions() {
	return z.array(adminSessionSchema).parse(JSON.parse((await admin(["sessions"])).stdout));
}
async function adminDevices() {
	return z.array(DeviceStatusSchema).parse(JSON.parse((await admin(["list"])).stdout));
}
async function waitFor<T>(label: string, get: () => Promise<T>, ready: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
	const until = Date.now() + timeoutMs;
	let last: T | undefined;
	while (Date.now() < until) {
		if (native?.exitCode !== null && native?.exitCode !== undefined) throw new Error(`Tern exited while waiting for ${label}`);
		last = await get();
		if (ready(last)) return last;
		await Bun.sleep(50);
	}
	throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
}
function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
async function state() { return stateSchema.parse(await ctl("state")); }
function treeTexts(value: unknown): string[] {
	if (!value || typeof value !== "object") return [];
	if (Array.isArray(value)) return value.flatMap(treeTexts);
	const object = value as Record<string, unknown>;
	return [...(typeof object.text === "string" ? [object.text] : []), ...treeTexts(object.children), ...treeTexts(object.tree)];
}
async function visible(text: string): Promise<string[]> {
	return waitFor(`native visible text ${text}`, async () => { await ctl("wait", "50"); return treeTexts(await ctl("tree")); }, rows => rows.some(row => row.includes(text)));
}
async function layout() {
	const current = await state();
	return { focus: current.focused?.id, panes: current.panes.map(pane => pane.id), tabs: current.tabs.map(tab => ({ active: tab.active, panes: tab.panes })) };
}
async function session(name: "alpha" | "beta") {
	return waitFor(`genuine ${name} draft registration`, async () => {
		try { return sessionSchema.safeParse(JSON.parse(await readFile(join(root, "reports", `${name}.json`), "utf8"))); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
	}, value => value?.success === true).then(value => { assert.ok(value?.success); return value.data; });
}
async function launchSession(name: "alpha" | "beta") {
	// The actual private remote shell supplies its host-native pane number. Keep
	// that separate from the viewer's window pane ID, and strip every other Tern
	// routing variable before launching the real OMP editor/TSP fixture.
	const environment = ["/usr/bin/env", "-i", ...Object.entries(privateEnvironment).map(([key, value]) => `${key}=${value}`)].map(shellQuote).join(" ");
	const program = [runtime, join(repo, "tests", "fixtures", "native-binding-session.ts"), name].map(shellQuote).join(" ");
	const command = `if [[ "\${TERN_PANE-}" =~ ^(0|[1-9][0-9]*)$ && "\${TERM_PROGRAM-}" == tern ]]; then ${environment} "TERN_PANE=$TERN_PANE" "TERM_PROGRAM=$TERM_PROGRAM" ${program}; else printf '%s\\n' 'Missing actual private native Tern pane'; fi`;
	await ctl("run", JSON.stringify(command));
	const registered = await session(name);
	await visible(`Native DraftBridge ${name}`);
	return registered;
}
function members(value: Report | AdminReport, expected: string[]): void {
	assert.deepEqual([...value.binding.clientIds].sort(), [...expected].sort());
	assert.equal(value.binding.sessionId, value.sessionId);
}
function changed(value: Report | AdminReport, actor: { id: string; name: string; kind?: "server-admin" }, revision: number, previous: string[], next: string[]): void {
	members(value, next);
	assert.equal(value.binding.revision, revision);
	assert.ok(value.binding.change);
	const actual = value.binding.change.actor;
	assert.deepEqual({ id: actual.id, name: actual.name }, { id: actor.id, name: actor.name });
	if (actor.kind === "server-admin") {
		// An older viewer may omit the discriminant; new administrator reports
		// must preserve it, and must never impersonate a paired client.
		if ("source" in value) assert.equal(actual.kind, "server-admin");
		else assert.ok(actual.kind === undefined || actual.kind === "server-admin");
	} else assert.notEqual(actual.kind, "server-admin", "A signed client mutation was relabeled as administrator authority");
	assert.equal(value.binding.change.revision, revision);
	assert.deepEqual([...value.binding.change.previousClientIds].sort(), [...previous].sort());
	assert.deepEqual([...value.binding.change.clientIds].sort(), [...next].sort());
	assert.ok(Number.isFinite(Date.parse(value.binding.change.at)));
}
function resultText(result: ToolResult): string { return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"); }
function owner(result: ToolResult) {
	return z.object({ clientBridge: z.object({ target: z.object({ device: z.object({ id: z.string() }), bindingRevision: z.number(), sessionId: z.string() }) }) }).parse(result.details).clientBridge.target;
}

const broker = await startBroker({ stateDir: join(root, "broker") });
const transport = new BrokerClient({ endpoint: broker.endpoint });
const clients: ClientService[] = [];
const release = Promise.withResolvers<Response>();
const entered = Promise.withResolvers<void>();
const adminRelease = Promise.withResolvers<Response>();
const adminEntered = Promise.withResolvers<void>();
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(request) {
	const path = new URL(request.url).pathname;
	assert.ok(path === "/gate" || path === "/admin-gate");
	if (path === "/admin-gate") { adminEntered.resolve(); return adminRelease.promise; }
	entered.resolve();
	return release.promise;
} });
let active: Promise<ToolResult> | undefined;
const log = await open(join(root, "logs", "native-window.log"), "w", 0o600);
try {
	for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "TERN_CONFIG_DIR"]) {
		await mkdir(administratorEnvironment[key]!, { recursive: true, mode: 0o700 });
	}
	for (const directory of [administratorEnvironment.HOME!, administratorEnvironment.XDG_CONFIG_HOME!, administratorEnvironment.TERN_CONFIG_DIR!, join(root, "broker")]) {
		await assert.rejects(stat(join(directory, "client.json")), { code: "ENOENT" });
	}
	assert.deepEqual(await adminSessions(), [], "A broker without a live main host must not invent an eligible OMP session");
	for (const name of ["actor", "B", "C"]) {
		const directory = join(root, `client-${name}`);
		await mkdir(join(directory, ".omp"), { recursive: true, mode: 0o700 });
		await writeFile(join(directory, ".omp", "config.yml"), Bun.YAML.stringify({
			tools: { approvalMode: "yolo", approval: { eval: "allow", read: "allow", bash: "allow" } }, eval: { js: true, py: false },
		}), { mode: 0o600 });
		const identity = await loadClientIdentity(directory, { name: name === "C" ? "Native C Quartz-7" : `Native ${name}` });
		const service = await startClientService({ stateDir: directory, cwd: directory, identity, serverName: "Private native acceptance", connection: { kind: "loopback", endpoint: broker.endpoint } });
		clients.push(service);
		await service.waitForConnection(AbortSignal.timeout(10_000));
	}
	async function clientState(client: ClientService) {
		const response = await fetch(`${client.endpoint.url}/v1/state`, { headers: { authorization: `Bearer ${client.endpoint.token}` }, signal: AbortSignal.timeout(5_000) });
		assert.equal(response.status, 200);
		return z.object({ device: DeviceStatusSchema.omit({ online: true }) }).parse(await response.json());
	}
	const [a, b, c] = await Promise.all(clients.map(clientState));
	assert.ok(a && b && c);
	const actor = { id: a.device.id, name: a.device.name };
	const bId = b.device.id;
	const cId = c.device.id;
	assert.notEqual(actor.id, bId);
	assert.notEqual(actor.id, cId);
	await mkdir(pluginData, { recursive: true, mode: 0o700 });
	await writeFile(join(pluginData, "config.json"), JSON.stringify({ controlFile: join(root, "client-actor", "client.json") }), { mode: 0o600 });
	// Explicitly revoke auto-maintenance in this fixture. The genuine paired
	// Client already runs; the plugin must never launch setup/install/recovery.
	await writeFile(join(pluginData, "client-resume-initialized.json"), JSON.stringify({ schema: 1 }), { mode: 0o600 });
	daemon = Bun.spawn([executable, "daemon", "--socket", privateEnvironment.TERN_DAEMON_SOCKET!], {
		cwd: root, env: privateEnvironment, stdin: "ignore", stdout: log.fd, stderr: log.fd,
	});
	await waitFor("private Tern daemon", () => stat(privateEnvironment.TERN_DAEMON_SOCKET!).then(info => info.isSocket(), () => false), Boolean);
	// The desktop runs ordinary asynchronous window callbacks; no test plugin or
	// simulated window scheduler stands in for the shipped frontend.
	native = Bun.spawn([executable, "--control", control, root], {
		cwd: root, env: privateEnvironment, stdin: "ignore", stdout: log.fd, stderr: log.fd,
	});
	await waitFor("private native control socket", () => stat(control).then(info => info.isSocket(), () => false), Boolean, 20_000);
	// The socket starts listening before a software-rendered X11 desktop presents
	// its first frame. Let the window actually answer before issuing UI actions.
	const ready = await run([executable, "ctl", "--control", control, "state"], 75_000);
	assert.equal(ready.status, 0, "Private desktop did not process its first control request");
	assert.equal(JSON.parse(ready.stdout).ok, true);
	await ctl("block", "shell");
	await ctl("widgets", "classic");
	await cli(["status"], true, "NO_OMP_PANE"); // ordinary local shell is never an OMP target
	await ctl("remote", "loopback", "bridge@binding-acceptance");
	const alpha = await launchSession("alpha");
	const first = await report("status");
	assert.equal(first.sessionId, alpha.sessionId);
	assert.equal(first.device.id, actor.id);
	members(first, []);
	assert.equal(first.binding.revision, 0);
	assert.equal(first.binding.change, null);
	assert.deepEqual(first.devices.map(device => device.id).sort(), [actor.id, bId, cId].sort());
	for (const device of first.devices) { assert.equal(device.online, true); assert.ok(device.platform && device.arch && device.name); }
	const paneA = first.pane;
	assert.match(paneA, /^(0|[1-9][0-9]*)$/);
	assert.deepEqual(await report("status", "--pane", "@focused"), first);
	await ctl("split", "right");
	const beta = await launchSession("beta");
	const second = await report("status");
	assert.equal(second.sessionId, beta.sessionId);
	assert.notEqual(second.sessionId, alpha.sessionId);
	const paneB = second.pane;
	assert.notEqual(paneA, paneB);
	const focusedBeta = await layout();
	const all = z.array(reportSchema).parse(JSON.parse((await cli(["sessions"])).stdout));
	assert.deepEqual(all.map(value => value.sessionId).sort(), [alpha.sessionId, beta.sessionId].sort());
	assert.deepEqual(all.map(value => value.pane).sort(), [paneA, paneB].sort());
	for (const args of [["status", "--pane", paneA], ["list", "--session", alpha.sessionId], ["status", "--pane", paneA, "--session", alpha.sessionId]]) {
		const selected = await report(...args);
		assert.equal(selected.sessionId, alpha.sessionId);
		assert.equal(selected.pane, paneA);
	}
	assert.deepEqual(await layout(), focusedBeta, "Read-only CLI discovery must not change focus, panes or tabs");
	const listing = (await cli(["list", "--pane", paneA], false)).stdout;
	for (const text of [alpha.sessionId, actor.id, actor.name, bId, b.device.name, cId, c.device.name]) assert.ok(listing.includes(text), `Rich list omitted ${text}`);
	checks.push("default/@focused, numeric pane, session search, sessions enumeration, rich status/list; discovery preserves native focus/layout");

	const serverSessions = await adminSessions();
	assert.deepEqual(serverSessions.map(value => value.sessionId).sort(), [alpha.sessionId, beta.sessionId].sort());
	assert.deepEqual(serverSessions.find(value => value.sessionId === alpha.sessionId)?.panes, [alpha.serverPane]);
	assert.deepEqual(serverSessions.find(value => value.sessionId === beta.sessionId)?.panes, [beta.serverPane]);
	assert.notEqual(alpha.serverPane, beta.serverPane, "The two private native shells must have distinct host pane IDs");
	const initialAdmin = await adminReport(alpha, "status");
	assert.equal(initialAdmin.sessionId, alpha.sessionId);
	assert.deepEqual(initialAdmin.panes, [alpha.serverPane]);
	members(initialAdmin, []);
	assert.equal(initialAdmin.binding.revision, 0);
	await admin(["status", "--pane", "@focused"], alpha, true, "USAGE");
	for (const args of [["status", "--pane", alpha.serverPane], ["status", "--pane", alpha.serverPane, "--session", alpha.sessionId]]) {
		assert.deepEqual(await adminReport(alpha, ...args), initialAdmin);
	}
	assert.deepEqual(await adminReport(beta, "status", "--session", alpha.sessionId), initialAdmin,
		"An explicit session must override the inherited native pane, not retarget to it");
	const available = await adminDevices();
	assert.deepEqual(available.map(device => device.id).sort(), [actor.id, bId, cId].sort());
	for (const device of available) assert.equal(device.online, true);
	const serverListing = (await admin(["list"], undefined, false)).stdout;
	for (const text of [actor.id, actor.name, bId, b.device.name, cId, c.device.name]) assert.ok(serverListing.includes(text), `Server list omitted ${text}`);
	// Window IDs and server IDs are separate namespaces. If their numeric values
	// happen to overlap, the administrator must select the actual host owner, not
	// translate through the viewer or assume equality (or inequality).
	for (const windowPane of [paneA, paneB]) {
		const host = [alpha, beta].find(value => value.serverPane === windowPane);
		if (host) assert.equal((await adminReport(undefined, "status", "--pane", windowPane)).sessionId, host.sessionId);
		else await admin(["status", "--pane", windowPane], undefined, true, "SESSION_NOT_FOUND");
	}
	assert.deepEqual(await layout(), focusedBeta, "Administrator discovery must not use or change native viewer focus/layout");
	checks.push("bare server-auto sessions/list/status use only the private broker and empty administrator HOME/config; host TERN_PANE and viewer window pane IDs stay distinct");

	await admin(["status"], undefined, true, "TARGET_REQUIRED");
	await admin(["bind", bId], { serverPane: "01", termProgram: alpha.termProgram }, true, "TARGET_REQUIRED");
	await admin(["status", "--pane", "18446744073709551616"], undefined, true, "USAGE");
	const unknownPane = "18446744073709551615";
	assert.ok(![alpha.serverPane, beta.serverPane].includes(unknownPane));
	await admin(["bind", bId, "--pane", unknownPane], beta, true, "SESSION_NOT_FOUND");
	await admin(["clear", "--pane", alpha.serverPane, "--session", beta.sessionId], beta, true, "SESSION_NOT_FOUND");
	await admin(["bind", bId, "--session", "native-fabricated-session"], alpha, true, "SESSION_NOT_FOUND");
	await admin(["bind", "unregistered-device", "--pane", alpha.serverPane], undefined, true, "UNKNOWN_CLIENT");
	for (const host of [alpha, beta]) {
		assert.ok(!serverSessions.some(value => value.sessionId === host.observedSessionId));
		await admin(["status", "--session", host.observedSessionId], host, true, "SESSION_NOT_FOUND");
		await admin(["bind", bId, "--session", host.observedSessionId], host, true, "SESSION_NOT_FOUND");
	}
	assert.equal((await transport.state(alpha.sessionId)).binding.revision, 0);
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 0);
	assert.deepEqual(await layout(), focusedBeta);
	checks.push("server selectors reject mismatch, missing/invalid/unknown panes, fabricated IDs, unknown clients and genuine observational-only sessions without creating or switching targets");

	await cli(["clear", "--pane", paneA, "--session", beta.sessionId], true, "SESSION_NOT_FOUND");
	await cli(["bind", bId, "--session", "missing-session"], true, "SESSION_NOT_FOUND");
	await cli(["bind", "unregistered-device", "--pane", paneA], true, "UNKNOWN_CLIENT");
	assert.equal((await transport.state(alpha.sessionId)).binding.revision, 0);
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 0);
	changed(await report("bind", bId), actor, 1, [], [bId]);
	assert.equal((await transport.state(alpha.sessionId)).binding.revision, 0, "Default mutation retargeted an unfocused session");
	changed(await report("clear", "--session", beta.sessionId), actor, 2, [bId], []);
	changed(await report("bind", bId, "--pane", paneA), actor, 1, [], [bId]);
	changed(await report("bind", cId, "--pane", paneA, "--session", alpha.sessionId), actor, 2, [bId], [bId, cId]);
	const context = "native-binding-acceptance";
	const checkOwner = { language: "js", code: 'print(typeof globalThis.bindingOwner === "undefined" ? "C_ISOLATED" : globalThis.bindingOwner);' };
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner), { code: "CLIENT_ID_REQUIRED" });
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner, { clientId: actor.id }), { code: "CLIENT_NOT_BOUND" });
	changed(await report("switch", bId, "--session", alpha.sessionId), actor, 3, [bId, cId], [bId]);
	changed(await report("unbind", bId, "--pane", paneA), actor, 4, [bId], []);
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner), { code: "UNBOUND" });
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 2);
	assert.deepEqual(await layout(), focusedBeta, "Explicit mutations must not steal native focus");
	checks.push("bind adds, switch replaces, unbind removes, clear removes all; revisions/old/new/actor are genuine and actor differs from targets; mismatches never retarget");

	changed(await report("bind", bId, "--pane", paneA), actor, 5, [], [bId]);
	await ctl("focus", "left");
	assert.equal((await report("status")).sessionId, alpha.sessionId);
	await visible("Connected · Native B");
	await ctl("plugins", "run", "plugin.omp-client-bridge.devices");
	await waitFor("real shipped native device picker", state, value => value.picker?.mode === "pick");
	const chooserBefore = await visible("Native C");
	assert.ok(chooserBefore.some(row => row.includes("This device")), "Native picker lost local actor labeling");
	// This picker fuzzy-matches: “Native C” can select “Native actor”. Filter
	// by a token unique to the intended target before accepting the highlighted row.
	await ctl("type", "Quartz-7");
	await waitFor("unique device choice", async () => treeTexts(await ctl("tree")), rows =>
		rows.join(" ").includes("Add · Native C Quartz-7") && !rows.some(row => row.includes("Add · Native actor")));
	await ctl("picker", "enter");
	await waitFor("native UI bind reached real broker", async () => { await ctl("wait", "50"); return transport.state(alpha.sessionId); }, value => value.binding.revision === 6);
	changed(await report("status"), actor, 6, [bId], [bId, cId]);
	await ctl("shot", "ui-to-cli");
	checks.push("CLI→shipped native status refresh and native picker→CLI convergence via broker watch; native screenshot retained");

	changed(await report("switch", bId), actor, 7, [bId, cId], [bId]);
	const updates: ToolResult[] = [];
	active = transport.invoke(alpha.sessionId, context, "eval", {
		language: "js", code: `globalThis.bindingOwner = "PINNED_B"; await fetch("http://127.0.0.1:${gate.port}/gate"); print(globalThis.bindingOwner);`, timeout: 20,
	}, { onUpdate: value => updates.push(value) });
	const gateDeadline = setTimeout(() => entered.reject(new Error("Native execution did not enter its private gate")), 15_000);
	try { await Promise.race([entered.promise, active.then(value => { throw new Error(`Native execution ended before its gate: ${resultText(value)}`); })]); }
	finally { clearTimeout(gateDeadline); }
	changed(await report("switch", cId), actor, 8, [bId], [cId]);
	await visible("Connected · Native C");
	await ctl("shot", "cli-to-ui");
	release.resolve(new Response("released"));
	const completed = await active;
	assert.notEqual(completed.isError, true);
	assert.ok(resultText(completed).includes("PINNED_B"));
	assert.equal(owner(completed).device.id, bId);
	assert.equal(owner(completed).bindingRevision, 7);
	for (const update of updates) { assert.equal(owner(update).device.id, bId); assert.equal(owner(update).bindingRevision, 7); }
	const next = await transport.invoke(alpha.sessionId, context, "eval", checkOwner);
	assert.ok(resultText(next).includes("C_ISOLATED"));
	assert.equal(owner(next).device.id, cId);
	assert.equal(owner(next).bindingRevision, 8);
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner, { clientId: bId }), { code: "CLIENT_NOT_BOUND" });
	changed(await report("bind", bId), actor, 9, [cId], [bId, cId]);
	await clients[2]!.close();
	await waitFor("real disconnected client status", () => transport.state(alpha.sessionId), value => value.devices.some(device => device.id === cId && !device.online));
	const offline = await report("list");
	members(offline, [bId, cId]);
	assert.equal(offline.devices.find(device => device.id === cId)?.online, false);
	const serverOnline = await adminDevices();
	assert.deepEqual(serverOnline.map(device => device.id).sort(), [actor.id, bId].sort(), "Server list must omit the disconnected paired client");
	assert.ok(serverOnline.every(device => device.online));
	const serverOffline = await adminReport(alpha, "status");
	members(serverOffline, [bId, cId]);
	assert.equal(serverOffline.devices.find(device => device.id === cId)?.online, false, "Status must retain an offline bound member");
	await admin(["bind", cId, "--session", beta.sessionId], alpha, true, "CLIENT_OFFLINE");
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 2);
	checks.push("server list is globally online-only while status retains offline binding membership; an offline client cannot be newly bound");
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner), { code: "CLIENT_ID_REQUIRED" });
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner, { clientId: cId }), { code: "CLIENT_OFFLINE" });
	changed(await report("unbind", cId), actor, 10, [bId, cId], [bId]);
	changed(await report("clear"), actor, 11, [bId], []);
	await visible("Connected · Unbound");
	await transport.closeContext(alpha.sessionId, context);
	checks.push("real native Eval in-flight target/revision survives CLI switch; subsequent singleton target changes; multi-member/offline bindings have no implicit default or failover");

	await ctl("focus", "right");
	assert.equal((await report("status")).sessionId, beta.sessionId);
	const adminFocus = await layout();
	changed(await adminReport(alpha, "bind", bId), serverActor, 12, [], [bId]);
	await waitFor("host watch receives administrator binding", () => session("alpha"), value => value.binding.revision === 12);
	assert.deepEqual(await layout(), adminFocus, "Native TERN_PANE must not follow or steal viewer focus");
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 2);
	await ctl("focus", "left");
	await visible("Connected · Native B");
	changed(await report("status"), serverActor, 12, [], [bId]);
	assert.equal((await report("status")).device.id, actor.id, "Administrator changes must not replace the viewer's paired identity");
	await ctl("plugins", "run", "plugin.omp-client-bridge.devices");
	await waitFor("real native picker after administrator mutation", state, value => value.picker?.mode === "pick");
	await ctl("type", "actor");
	// Search highlighting splits the name across native text nodes. Check the
	// option detail, then confirm the actual member ID and signed actor below.
	await waitFor("native picker isolates the signed actor device", async () => treeTexts(await ctl("tree")), rows => {
		const devices = rows.filter(row => row.includes(" · Online") || row.includes(" · Offline"));
		return devices.length === 1 && devices[0]!.includes("Not joined") && devices[0]!.includes("This device");
	});
	await ctl("picker", "enter");
	await waitFor("native UI change reaches the host watch", () => session("alpha"), value => value.binding.revision === 13);
	changed(await adminReport(undefined, "status", "--session", alpha.sessionId), actor, 13, [bId], [actor.id, bId]);
	await ctl("shot", "admin-to-picker-to-admin");
	checks.push("server-admin audit kind/id is distinct from the real signed viewer; admin→native host watch/status and actual picker→admin converge without changing viewer identity");

	changed(await adminReport(beta, "unbind", bId, "--session", alpha.sessionId), serverActor, 14, [actor.id, bId], [actor.id]);
	changed(await adminReport(undefined, "bind", bId, "--pane", alpha.serverPane, "--session", alpha.sessionId), serverActor, 15, [actor.id], [actor.id, bId]);
	changed(await adminReport(undefined, "switch", bId, "--session", alpha.sessionId), serverActor, 16, [actor.id, bId], [bId]);
	const adminContext = "native-binding-admin-acceptance";
	const adminUpdates: ToolResult[] = [];
	active = transport.invoke(alpha.sessionId, adminContext, "eval", {
		language: "js", code: `globalThis.bindingAdminOwner = "ADMIN_PINNED_B"; await fetch("http://127.0.0.1:${gate.port}/admin-gate"); print(globalThis.bindingAdminOwner);`, timeout: 20,
	}, { onUpdate: value => adminUpdates.push(value) });
	const adminGateDeadline = setTimeout(() => adminEntered.reject(new Error("Native execution did not enter its private administrator gate")), 15_000);
	try { await Promise.race([adminEntered.promise, active.then(value => { throw new Error(`Native execution ended before its administrator gate: ${resultText(value)}`); })]); }
	finally { clearTimeout(adminGateDeadline); }
	changed(await adminReport(alpha, "switch", actor.id), serverActor, 17, [bId], [actor.id]);
	await visible("Connected · Native actor");
	await waitFor("host watch receives administrator switch", () => session("alpha"), value => value.binding.revision === 17);
	await ctl("shot", "admin-switch-in-flight");
	adminRelease.resolve(new Response("administrator switch completed"));
	const adminCompleted = await active;
	assert.notEqual(adminCompleted.isError, true);
	assert.ok(resultText(adminCompleted).includes("ADMIN_PINNED_B"));
	assert.equal(owner(adminCompleted).device.id, bId);
	assert.equal(owner(adminCompleted).bindingRevision, 16);
	for (const update of adminUpdates) { assert.equal(owner(update).device.id, bId); assert.equal(owner(update).bindingRevision, 16); }
	const adminCheckOwner = { language: "js", code: 'print(typeof globalThis.bindingAdminOwner === "undefined" ? "ADMIN_ACTOR_ISOLATED" : globalThis.bindingAdminOwner);' };
	const adminNext = await transport.invoke(alpha.sessionId, adminContext, "eval", adminCheckOwner);
	assert.ok(resultText(adminNext).includes("ADMIN_ACTOR_ISOLATED"));
	assert.equal(owner(adminNext).device.id, actor.id);
	assert.equal(owner(adminNext).bindingRevision, 17);
	await assert.rejects(transport.invoke(alpha.sessionId, adminContext, "eval", adminCheckOwner, { clientId: bId }), { code: "CLIENT_NOT_BOUND" });
	changed(await adminReport(undefined, "bind", bId, "--session", alpha.sessionId), serverActor, 18, [actor.id], [actor.id, bId]);
	await assert.rejects(transport.invoke(alpha.sessionId, adminContext, "eval", adminCheckOwner), { code: "CLIENT_ID_REQUIRED" });
	changed(await adminReport(undefined, "clear", "--session", alpha.sessionId), serverActor, 19, [actor.id, bId], []);
	await assert.rejects(transport.invoke(alpha.sessionId, adminContext, "eval", adminCheckOwner), { code: "UNBOUND" });
	changed(await adminReport(alpha, "bind", bId), serverActor, 20, [], [bId]);
	changed(await adminReport(alpha, "unbind", bId), serverActor, 21, [bId], []);
	changed(await adminReport(alpha, "switch", actor.id, "--pane", alpha.serverPane), serverActor, 22, [], [actor.id]);
	changed(await adminReport(alpha, "clear"), serverActor, 23, [actor.id], []);
	await visible("Connected · Unbound");
	await transport.closeContext(alpha.sessionId, adminContext);
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 2);
	checks.push("server bind/unbind/switch/clear by actual native pane and explicit session preserve CAS history, no-default semantics, other sessions and native Eval in-flight ownership");

	for (const name of ["alpha", "beta"] as const) {
		const current = await session(name);
		assert.equal(current.submitted, 0, "Binding operations submitted the native draft");
		assert.equal(current.draft, `private unsent ${name}`, "Binding operations changed the native draft");
		assert.equal(current.destinationId, name === "alpha" ? alpha.destinationId : beta.destinationId);
		assert.equal(current.serverPane, name === "alpha" ? alpha.serverPane : beta.serverPane);
	}
	const final = z.array(reportSchema).parse(JSON.parse((await cli(["sessions"])).stdout));
	for (const value of final) members(value, []);
	assert.equal(final.find(value => value.sessionId === beta.sessionId)?.binding.revision, 2);
	process.kill(alpha.pid, "SIGTERM");
	const remaining = await waitFor("closed main host disappears from server sessions", adminSessions, rows => !rows.some(value => value.sessionId === alpha.sessionId));
	assert.deepEqual(remaining, [{ sessionId: beta.sessionId, panes: [beta.serverPane] }]);
	for (const args of [["status", "--session", alpha.sessionId], ["bind", bId, "--session", alpha.sessionId], ["clear", "--pane", alpha.serverPane]]) {
		await admin(args, beta, true, "SESSION_NOT_FOUND");
	}
	await admin(["status"], alpha, true, "SESSION_NOT_FOUND");
	await admin(["bind", bId], alpha, true, "SESSION_NOT_FOUND");
	await admin(["bind", bId], undefined, true, "TARGET_REQUIRED");
	assert.equal((await transport.state(alpha.sessionId)).binding.revision, 23, "Historical state was mutated after its main host closed");
	assert.equal((await transport.state(beta.sessionId)).binding.revision, 2, "A stale or missing target silently switched to the remaining session");
	assert.deepEqual(await adminSessions(), remaining, "Reading retained binding history must not resurrect a closed administrator target");
	checks.push("closed/historical main sessions and their old native pane IDs are not administrator targets; no implicit switch to the one remaining live session");
	const output = JSON.stringify(evidence);
	for (const secret of [broker.endpoint.token, ...clients.map(client => client.endpoint.token)]) assert.ok(!output.includes(secret), "CLI output leaked a service credential");
	await writeFile(join(root, "evidence.json"), JSON.stringify({
		scope: "Real private Tern desktop on Xvfb + shipped window plugin + three genuinely paired loopback clients + real DraftBridge/native OMP editor TSP programs + isolated same-account administrator; not compiled OMP or physical devices",
		tern: (await run([executable, "--version"])).stdout.trim(), checks, evidence,
		panes: [{ sessionId: alpha.sessionId, serverNativePane: alpha.serverPane, viewerWindowPane: paneA }, { sessionId: beta.sessionId, serverNativePane: beta.serverPane, viewerWindowPane: paneB }],
		administrator: { home: administratorEnvironment.HOME, config: administratorEnvironment.XDG_CONFIG_HOME, broker: administratorEnvironment.TERN_OMP_BRIDGE_HOME },
	}, null, 2), { mode: 0o600 });
} finally {
	release.resolve(new Response("released during cleanup"));
	adminRelease.resolve(new Response("released during cleanup"));
	await active?.catch(() => {});
	await gate.stop(true);
	if (native && native.exitCode === null) {
		await ctl("quit").catch(() => { native?.kill("SIGTERM"); });
		const deadline = setTimeout(() => native?.kill("SIGKILL"), 3_000);
		try { await native.exited; } finally { clearTimeout(deadline); }
	}
	if (daemon && daemon.exitCode === null) { daemon.kill("SIGTERM"); await daemon.exited; }
	transport.close();
	await Promise.allSettled(clients.map(client => client.close()));
	await broker.close();
	await log.close();
	await writeFile(join(root, "commands.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
}
console.log(`PASS: ${checks.length} real native binding acceptance groups; no mocks, production bindings, installed plugin writes or model calls`);
