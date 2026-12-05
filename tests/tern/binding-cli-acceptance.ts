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
import { BindingStateSchema, DeviceStatusSchema } from "../../src/schemas.ts";
import type { ToolResult } from "../../src/protocol.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const pluginData = join(privateEnvironment.TERN_CONFIG_DIR!, "plugin-data", "omp-client-bridge");
const reportSchema = z.object({
	pane: z.string(), sessionId: z.string(), device: z.object({ id: z.string(), name: z.string() }),
	binding: BindingStateSchema, devices: z.array(DeviceStatusSchema),
});
type Report = z.infer<typeof reportSchema>;
const sessionSchema = z.object({ name: z.string(), pid: z.number().int().positive(), sessionId: z.string(), destinationId: z.string(), draft: z.string(), submitted: z.number().int() });
const stateSchema = z.object({
	focused: z.object({ id: z.number() }).passthrough().nullable(),
	panes: z.array(z.object({ id: z.number() }).passthrough()),
	tabs: z.array(z.object({ active: z.boolean(), panes: z.number() }).passthrough()),
	picker: z.object({ mode: z.string() }).passthrough().nullable(),
}).passthrough();
const evidence: { command: string; stdout: string; status: number }[] = [];
const checks: string[] = [];
let native: Bun.Subprocess | undefined;
let daemon: Bun.Subprocess | undefined;

async function run(args: string[], deadlineMs = 15_000): Promise<{ stdout: string; stderr: string; status: number }> {
	const child = Bun.spawn(args, { cwd: root, env: privateEnvironment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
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
	evidence.push({ command: `binding ${args.join(" ")}${json ? " --json" : ""}`, stdout: result.stdout, status: result.status });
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
	// Only our private remote-loopback shell receives this launch. Do not inherit
	// its daemon's TERN_PANE or control endpoint as the originating viewer.
	const command = ["/usr/bin/env", "-i", ...Object.entries(privateEnvironment).map(([key, value]) => `${key}=${value}`),
		"TERM_PROGRAM=tern", runtime, join(repo, "tests", "fixtures", "native-binding-session.ts"), name].map(shellQuote).join(" ");
	await ctl("run", JSON.stringify(command));
	const registered = await session(name);
	await visible(`Native DraftBridge ${name}`);
	return registered;
}
function members(value: Report, expected: string[]): void {
	assert.deepEqual([...value.binding.clientIds].sort(), [...expected].sort());
	assert.equal(value.binding.sessionId, value.sessionId);
}
function changed(value: Report, actor: { id: string; name: string }, revision: number, previous: string[], next: string[]): void {
	members(value, next);
	assert.equal(value.binding.revision, revision);
	assert.ok(value.binding.change);
	assert.deepEqual(value.binding.change.actor, actor);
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
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(request) {
	assert.equal(new URL(request.url).pathname, "/gate");
	entered.resolve();
	return release.promise;
} });
let active: Promise<ToolResult> | undefined;
const log = await open(join(root, "logs", "native-window.log"), "w", 0o600);
try {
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
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner), { code: "CLIENT_ID_REQUIRED" });
	await assert.rejects(transport.invoke(alpha.sessionId, context, "eval", checkOwner, { clientId: cId }), { code: "CLIENT_OFFLINE" });
	changed(await report("unbind", cId), actor, 10, [bId, cId], [bId]);
	changed(await report("clear"), actor, 11, [bId], []);
	await visible("Connected · Unbound");
	await transport.closeContext(alpha.sessionId, context);
	checks.push("real native Eval in-flight target/revision survives CLI switch; subsequent singleton target changes; multi-member/offline bindings have no implicit default or failover");

	for (const name of ["alpha", "beta"] as const) {
		const current = await session(name);
		assert.equal(current.submitted, 0, "Binding operations submitted the native draft");
		assert.equal(current.draft, `private unsent ${name}`, "Binding operations changed the native draft");
		assert.equal(current.destinationId, name === "alpha" ? alpha.destinationId : beta.destinationId);
	}
	const final = z.array(reportSchema).parse(JSON.parse((await cli(["sessions"])).stdout));
	for (const value of final) members(value, []);
	assert.equal(final.find(value => value.sessionId === beta.sessionId)?.binding.revision, 2);
	const output = JSON.stringify(evidence);
	for (const secret of [broker.endpoint.token, ...clients.map(client => client.endpoint.token)]) assert.ok(!output.includes(secret), "CLI output leaked a service credential");
	await writeFile(join(root, "evidence.json"), JSON.stringify({
		scope: "Real private Tern desktop on Xvfb + shipped window plugin + genuinely paired loopback clients + real DraftBridge/native OMP editor TSP program; not compiled OMP or physical devices",
		tern: (await run([executable, "--version"])).stdout.trim(), checks, evidence,
	}, null, 2), { mode: 0o600 });
} finally {
	release.resolve(new Response("released during cleanup"));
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
console.log(`PASS: ${checks.length} real native binding acceptance groups; no mocks, live bindings, installed plugin writes or model calls`);
