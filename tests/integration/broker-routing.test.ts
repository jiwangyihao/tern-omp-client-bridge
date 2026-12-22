// SPDX-License-Identifier: MPL-2.0
import { expect, setSystemTime, test } from "bun:test";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { startBroker } from "../../src/broker.ts";
import { BrokerClient } from "../../src/broker-client.ts";
import { runBinding } from "../../src/binding-command.ts";
import { adminRequest } from "../../src/admin-socket.ts";
import type { AdminRequest, AdminSnapshot } from "../../src/admin-protocol.ts";
import { SERVER_ADMIN_ACTOR } from "../../src/protocol.ts";
import { startClientService, type ClientService } from "../../src/client.ts";
import { loadClientIdentity, signIdentity, type Endpoint } from "../../src/config.ts";
import { CaptureResultSchema, ExecuteRequestSchema, LocalUiStateSchema, NativePanelSnapshotSchema, PanelStateSchema, TransferStatusSchema, UiIntentReceiptSchema } from "../../src/schemas.ts";
import type { BackgroundResult, DraftChannel, DraftDestination, DraftIntent, LocalUiState } from "../../src/api.ts";
import type { ToolResult } from "../../src/protocol.ts";
import { RpcPeer, TransportHeartbeatSchema, type RpcHandler } from "../../src/wire.ts";

const Ok = z.object({ ok: z.literal(true) });
async function ui<T extends z.ZodType>(endpoint: Endpoint, route: string, schema: T, body?: unknown, signal?: AbortSignal): Promise<z.output<T>> {
	const response = await fetch(endpoint.url + route, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal });
	const value: unknown = await response.json();
	if (!response.ok) throw new Error(`UI ${route}: ${JSON.stringify(value)}`);
	return schema.parse(value);
}
async function stateWhen(client: ClientService, predicate: (state: LocalUiState) => boolean): Promise<LocalUiState> {
	const signal = AbortSignal.timeout(20000);
	// Exercise the same state API consumed by Tern; each wait is an actual HTTP response.
	for (;;) {
		const state = await ui(client.endpoint, "/v1/state", LocalUiStateSchema, undefined, signal);
		if (predicate(state)) return state;
		signal.throwIfAborted();
	}
}
function text(result: ToolResult): string { return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"); }

interface DraftFixture {
	channel: DraftChannel;
	destination: DraftDestination;
	update(token: string): Promise<DraftDestination>;
	intent(id?: string): Promise<DraftIntent>;
}
async function openDraft(broker: BrokerClient, sessionId = "conversation", draftToken = "draft"): Promise<DraftFixture> {
	const destinations = new Map<string, DraftDestination>();
	const intents = new Map<string, DraftIntent>();
	const waiters = new Set<() => void>();
	const channel = broker.openDraft(sessionId, draftToken, {
		onDestination(value) { if (value) destinations.set(value.draftToken, value); for (const wake of [...waiters]) wake(); },
		onIntent(value) { intents.set(value.id, value); for (const wake of [...waiters]) wake(); },
		onError() {},
	});
	async function take<T>(read: () => T | undefined): Promise<T> {
		const waiting = Promise.withResolvers<T>();
		const signal = AbortSignal.timeout(15000);
		const abort = () => waiting.reject(signal.reason);
		const wake = () => { const value = read(); if (value !== undefined) waiting.resolve(value); };
		waiters.add(wake); signal.addEventListener("abort", abort, { once: true }); wake();
		try { return await waiting.promise; } finally { waiters.delete(wake); signal.removeEventListener("abort", abort); }
	}
	const destination = await take(() => destinations.get(draftToken));
	return { channel, destination, async update(token: string) { channel.update(token); return take(() => destinations.get(token)); }, intent(id?: string) { return take(() => { const key = id ?? intents.keys().next().value; if (!key) return; const value = intents.get(key); intents.delete(key); return value; }); } };
}
const draftOwners = new WeakMap<BrokerClient, DraftFixture>();

interface PairedFixture { readonly peer: RpcPeer; readonly clientId: string; close(): void }
async function paired(endpoint: Endpoint, stateDir: string, handleRequest?: RpcHandler): Promise<PairedFixture> {
	const identity = await loadClientIdentity(stateDir, { name: "Direct protocol fixture" });
	const ready = Promise.withResolvers<void>();
	const url = new URL("/v1/connect", endpoint.url); url.protocol = "ws:";
	const socket = new WebSocket(url, { headers: { authorization: `Bearer ${endpoint.token}` } });
	const peer = new RpcPeer(frame => { socket.send(JSON.stringify(frame)); }, handleRequest, (name, body) => {
		if (name === "transport.ping") { peer.notify("transport.pong", TransportHeartbeatSchema.parse(body)); return; }
		if (name === "challenge") {
			const { nonce } = z.object({ nonce: z.string() }).parse(body);
			void peer.request("register", { device: identity.device, publicKey: identity.publicKey, signature: signIdentity(nonce, identity) }, { timeoutMs: 15000 }).then(() => ready.resolve(), ready.reject);
		}
	});
	socket.addEventListener("message", event => { try { peer.receive(JSON.parse(String(event.data))); } catch (error) { ready.reject(error); } });
	socket.addEventListener("error", () => ready.reject(new Error("Fixture paired channel failed")));
	socket.addEventListener("close", () => peer.close());
	await ready.promise;
	return { peer, clientId: identity.device.id, close() { peer.close(); socket.close(); } };
}

async function fixture(count: number) {
	const root = await mkdtemp(join(tmpdir(), "bridge-routing-"));
	const server = await startBroker({ stateDir: join(root, "server") });
	const broker = new BrokerClient({ endpoint: server.endpoint });
	const clients: ClientService[] = [];
	try {
		for (let index = 0; index < count; index++) {
			const stateDir = join(root, `client-${index}`);
			const cwd = join(root, `files-${index}`); await mkdir(cwd);
			await mkdir(join(cwd, ".omp"));
			await writeFile(join(cwd, ".omp", "config.yml"), Bun.YAML.stringify({
				tools: { approvalMode: "yolo", approval: { read: "allow", write: "allow", edit: "allow", grep: "allow", glob: "allow", bash: "allow", eval: "allow", computer: "prompt", browser: "prompt" } },
				eval: { js: true, py: true }, computer: { enabled: true }, browser: { enabled: true },
			}));
			const identity = await loadClientIdentity(stateDir, { name: `Synthetic client ${index}` });
			clients.push(await startClientService({ stateDir, cwd, identity, serverName: "Synthetic broker", connection: { kind: "loopback", endpoint: server.endpoint } }));
		}
		await Promise.all(clients.map(client => client.waitForConnection(AbortSignal.timeout(20000))));
		draftOwners.set(broker, await openDraft(broker));
		return { root, server, broker, clients, close: async () => { broker.close(); const results = await Promise.allSettled([server.close()]); results.push(...await Promise.allSettled(clients.map(client => client.close()))); await rm(root, { recursive: true, force: true }); const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []); if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed"); } };
	} catch (error) { broker.close(); await Promise.allSettled([server.close(), ...clients.map(client => client.close())]); await rm(root, { recursive: true, force: true }); throw error; }
}
async function resolveView(client: ClientService, broker: BrokerClient, viewId: string, target = draftOwners.get(broker)!) {
	const receipt = await ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "resolve", viewId, destinationId: target.destination.id });
	const intent = await target.intent(receipt.id);
	await broker.claimIntent(intent.id, intent.sessionId, intent.draftToken, intent.destinationId); await broker.finishIntent(intent.id);
	const state = await stateWhen(client, state => state.views[viewId]?.resolveIntentId === receipt.id);
	return state.views[viewId]!;
}
async function bind(client: ClientService, broker: BrokerClient, viewId: string, clientIds: string[], expectedRevision: number) {
	const view = (await ui(client.endpoint, "/v1/state", LocalUiStateSchema)).views[viewId]!;
	const receipt = await ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "bind", viewId, sessionId: view.sessionId, draftToken: view.draftToken, clientIds, expectedRevision });
	const intent = await draftOwners.get(broker)!.intent(receipt.id);
	const result = await broker.claimIntent(intent.id, intent.sessionId, intent.draftToken, intent.destinationId); await broker.finishIntent(intent.id);
	return result.state;
}

test("manual binding enables native execution without grants and unbinding rejects new invocations", async () => {
	const f = await fixture(1);
	const client = f.clients[0]!;
	try {
		await resolveView(client, f.broker, "view");
		const state = await ui(client.endpoint, "/v1/state", LocalUiStateSchema);
		expect(state.device).not.toHaveProperty("capabilities");
		const params = { language: "js", code: 'print("BOUND_NATIVE_EXECUTION");' };
		await expect(f.broker.invoke("conversation", "execution-root", "eval", params)).rejects.toMatchObject({ code: "UNBOUND" });
		await expect(f.broker.invoke("conversation", "execution-root", "eval", params, { clientId: state.device.id })).rejects.toMatchObject({ code: "UNBOUND" });
		await bind(client, f.broker, "view", [state.device.id], 0);
		const result = await f.broker.invoke("conversation", "execution-root", "eval", params);
		expect(result.isError).not.toBe(true);
		expect(text(result)).toContain("BOUND_NATIVE_EXECUTION");
		expect(result.details).toMatchObject({ clientBridge: { target: { device: { id: state.device.id }, bindingRevision: 1 } } });
		await bind(client, f.broker, "view", [], 1);
		await expect(f.broker.invoke("conversation", "execution-root", "eval", params)).rejects.toMatchObject({ code: "UNBOUND" });
	} finally { await f.close(); }
}, 60000);

test("an older broker cannot silently ignore the clientId or receive a replay on its legacy invoke route", async () => {
	const requests: { path: string; body: unknown }[] = [];
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		requests.push({ path: new URL(request.url).pathname, body: await request.json() });
		return new Response("Not found", { status: 404 });
	} });
	const broker = new BrokerClient({ endpoint: { url: server.url.origin, token: "protocol-fixture" } });
	try {
		const input = { sessionId: "session", contextId: "context", tool: "bash", params: { command: "echo ok" } } as const;
		for (const options of [{ clientId: "selected" }, {}]) {
			await expect(broker.invoke(input.sessionId, input.contextId, input.tool, input.params, options)).rejects.toMatchObject({ code: "BROKER_INCOMPATIBLE" });
		}
		expect(requests).toEqual([{ path: "/v2/invoke", body: { ...input, clientId: "selected" } }, { path: "/v2/invoke", body: input }]);
	} finally { broker.close(); await server.stop(true); }
});

test("paired peers keep call receipts, handles, updates and disposal on their original devices", async () => {
	const f = await fixture(1);
	const actor = f.clients[0]!;
	const actions: string[] = [];
	const release = Promise.withResolvers<void>();
	const progress = Promise.withResolvers<ToolResult>();
	const result = (text: string) => ({ content: [{ type: "text" as const, text }] });
	const owner = await paired(f.server.endpoint, join(f.root, "owner"), async (method, body, context) => {
		if (method === "context.close") { actions.push("owner:close"); return {}; }
		if (method !== "execute") throw new Error(`Unexpected method ${method}`);
		const { tool, params } = ExecuteRequestSchema.parse(body);
		actions.push(`owner:${tool}:${params.path ?? ""}`);
		if (tool === "bash") {
			context.update({ ...result("started"), details: { async: { jobId: "owned-job" } } });
			await release.promise;
		}
		return result("owner");
	});
	const other = await paired(f.server.endpoint, join(f.root, "other"), async (method, body) => {
		if (method === "context.close") { actions.push("other:close"); return {}; }
		if (method !== "execute") throw new Error(`Unexpected method ${method}`);
		actions.push(`other:${ExecuteRequestSchema.parse(body).tool}`);
		return result("other");
	});
	try {
		const view = await resolveView(actor, f.broker, "view");
		await bind(actor, f.broker, "view", [owner.clientId, other.clientId], 0);
		const ready = Promise.withResolvers<void>();
		const background = Promise.withResolvers<BackgroundResult>();
		f.broker.watch(view.sessionId, () => ready.resolve(), ready.reject, event => background.resolve(event));
		await ready.promise;
		const owned = { clientId: owner.clientId };
		const foreign = { clientId: other.clientId };
		const active = f.broker.invoke(view.sessionId, "ctx", "bash", { command: "foreground" }, { ...owned, onUpdate: progress.resolve });
		const update = await Promise.race([progress.promise, active.then(() => { throw new Error("Missing in-flight update"); })]);
		const issued = z.object({ async: z.object({ jobId: z.string() }), clientBridge: z.object({ target: z.object({ requestId: z.string(), device: z.object({ id: z.string() }) }) }) }).parse(update.details);
		expect(issued.clientBridge.target.device.id).toBe(owner.clientId);
		if (process.platform === "linux") {
			const activity = await adminRequest(join(f.root, "server"), { op: "activity" }, AbortSignal.timeout(5000));
			expect(activity).toMatchObject({ session: 1, direct: 0, disposal: 0, inFlight: 1, rpcStarted: 1, rpcPeak: 1 });
		}
		const handle = `proc://${issued.async.jobId}`;
		const receipt = `proc://client-bridge-call/${issued.clientBridge.target.requestId}`;
		expect(text(await f.broker.invoke(view.sessionId, "ctx", "eval", {}, foreign))).toContain("other");
		for (const path of [`${handle}/kill`, `${receipt}/cancel`]) {
			await expect(f.broker.invoke(view.sessionId, "ctx", "write", { path })).rejects.toMatchObject({ code: "CLIENT_ID_REQUIRED" });
			await expect(f.broker.invoke(view.sessionId, "ctx", "write", { path }, foreign)).rejects.toMatchObject({ code: "CLIENT_ID_MISMATCH" });
		}
		await expect(f.broker.invoke("other-session", "ctx", "read", { path: receipt }, owned)).rejects.toMatchObject({ code: "CALL_UNAVAILABLE" });
		expect((await f.broker.invoke(view.sessionId, "ctx", "read", { path: receipt }, owned)).details).toMatchObject({ phase: "running" });
		expect(actions).toEqual(["owner:bash:", "other:eval"]);

		await bind(actor, f.broker, "view", [other.clientId], 1);
		const input = { sessionId: view.sessionId, contextId: "ctx", tool: "eval", params: { clientId: owner.clientId } };
		const post = { method: "POST", headers: { authorization: `Bearer ${f.server.endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify(input) };
		const retired = await fetch(f.server.endpoint.url + "/v1/invoke", post);
		expect(retired.status).toBe(404);
		await retired.body?.cancel();
		const misplaced = await fetch(f.server.endpoint.url + "/v2/invoke", post);
		expect(await misplaced.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
		await expect(f.broker.invoke(view.sessionId, "ctx", "write", { path: `${handle}/kill` }, foreign)).rejects.toMatchObject({ code: "CLIENT_ID_MISMATCH" });
		await expect(f.broker.invoke(view.sessionId, "ctx", "write", { path: `${receipt}/cancel` }, foreign)).rejects.toMatchObject({ code: "CLIENT_ID_MISMATCH" });
		expect(text(await f.broker.invoke(view.sessionId, "ctx", "read", { path: handle }))).toContain("owner");
		const actorId = (await ui(actor.endpoint, "/v1/state", LocalUiStateSchema)).device.id;
		await bind(actor, f.broker, "view", [actorId, other.clientId], 2);
		await expect(f.broker.invoke(view.sessionId, "ctx", "read", { path: handle })).rejects.toMatchObject({ code: "CLIENT_ID_REQUIRED" });
		expect(text(await f.broker.invoke(view.sessionId, "ctx", "read", { path: handle }, owned))).toContain("owner");
		owner.peer.notify("tool.background", { requestId: issued.clientBridge.target.requestId, result: result("late output") });
		expect(await background.promise).toMatchObject({ target: { device: { id: owner.clientId }, bindingRevision: 1 }, result: { details: { clientBridge: { target: { device: { id: owner.clientId } } } } } });
		await f.broker.invoke(view.sessionId, "ctx", "write", { path: `${receipt}/cancel` }, owned);
		await expect(active).rejects.toMatchObject({ code: "CANCELLED" });
		release.resolve();
		expect(actions).toEqual(["owner:bash:", "other:eval", "owner:read:proc://owned-job", "owner:read:proc://owned-job"]);
		actions.length = 0;
		await f.broker.closeContext(view.sessionId, "ctx");
		expect(actions.sort()).toEqual(["other:close", "owner:close"]);
	} finally { release.resolve(); try { await f.close(); } finally { owner.close(); other.close(); } }
}, 30000);

test.skipIf(process.platform !== "linux")("the private admin listener and paired viewer share one CAS, one watch stream, and distinct audit actors", async () => {
	const f = await fixture(2);
	const call = (input: AdminRequest) => adminRequest(join(f.root, "server"), input, AbortSignal.timeout(5000));
	const target = { sessionId: "conversation" };
	const inspect = async () => {
		const r = await call({ op: "status", target });
		if (r.op !== "status") throw Error("missing admin status");
		return r.snapshot;
	};
	const set = (s: AdminSnapshot, clientIds: string[]): AdminRequest => ({ op: "set", target, sessionId: target.sessionId,
		expectedRevision: s.binding.revision, serverInstance: s.serverInstance, lease: s.lease, clientIds });
	let other: PairedFixture | undefined;
	try {
		const [viewer, laptop] = f.clients;
		const view = await resolveView(viewer!, f.broker, "real-viewer");
		const a = (await ui(viewer!.endpoint, "/v1/state", LocalUiStateSchema)).device.id;
		const b = (await ui(laptop!.endpoint, "/v1/state", LocalUiStateSchema)).device.id;
		const stale = await inspect();
		await bind(viewer!, f.broker, view.viewId, [a], 0);
		await expect(call(set(stale, [b]))).rejects.toMatchObject({ code: "STALE_BINDING" });
		const next = await inspect();
		expect(next.binding.change?.actor).toMatchObject({ id: a });
		const write = set(next, [a, b]);
		// Even a holder of the normal server bearer or a genuinely signed client cannot route this command there.
		const tcp = await fetch(f.server.endpoint.url + "/v1/admin", { method: "POST", headers: { authorization: `Bearer ${f.server.endpoint.token}` }, body: JSON.stringify(write) });
		expect(tcp.status).toBe(404);
		other = await paired(f.server.endpoint, join(f.root, "other-peer"));
		await expect(other.peer.request("admin.set", write)).rejects.toMatchObject({ code: "UNSUPPORTED_METHOD" });
		expect((await inspect()).binding.revision).toBe(1);
		const changed = Promise.withResolvers<void>();
		const unwatch = f.broker.watch(target.sessionId, state => { if (state.binding.change?.actor.kind === "server-admin") changed.resolve(); });
		try {
			const result = await call(write);
			expect(result).toMatchObject({ op: "set", snapshot: { binding: { revision: 2, change: { actor: SERVER_ADMIN_ACTOR, previousClientIds: [a] } } } });
			await changed.promise;
			const uiState = await stateWhen(viewer!, s => s.views[view.viewId]?.state.binding.revision === 2);
			expect(uiState.views[view.viewId]!.state.binding.change?.actor).toEqual(SERVER_ADMIN_ACTOR);
			await bind(viewer!, f.broker, view.viewId, [b], 2);
			expect((await inspect()).binding).toMatchObject({ revision: 3, clientIds: [b], change: { actor: { id: a }, previousClientIds: [a, b].sort() } });
		} finally { unwatch(); }
	} finally { other?.close(); await f.close(); }
}, 15000);

test.skipIf(process.platform !== "linux")("only live main sessions are addressable: aliases, passive observers and prior broker generations grant nothing", async () => {
	const root = await mkdtemp(join(tmpdir(), "admin-broker-"));
	let server = await startBroker({ stateDir: root });
	let host = new BrokerClient({ endpoint: server.endpoint });
	let peer: PairedFixture | undefined;
	const call = (input: AdminRequest) => adminRequest(root, input, AbortSignal.timeout(5000));
	async function watch(id: string, main: boolean) {
		const ready = Promise.withResolvers<void>();
		const stop = host.watch(id, () => ready.resolve(), undefined, undefined, main);
		await ready.promise;
		return stop;
	}
	try {
		await host.state("http-read");
		await watch("passive-only", false);
		await expect(call({op: "sessions"})).resolves.toEqual({op: "sessions", sessions: []});
		for (const id of ["http-read", "passive-only"]) await expect(call({op: "status", target: {sessionId: id}})).rejects.toMatchObject({code: "SESSION_NOT_FOUND"});
		await watch("headless", true);
		const result = await call({op: "status", target: {sessionId: "headless"}});
		if (result.op !== "status") throw Error("live main session not found");
		peer = await paired(server.endpoint, join(root, "paired"));
		const write = { op: "set", target: {sessionId: "headless"}, sessionId: "headless", serverInstance: result.snapshot.serverInstance,
			lease: result.snapshot.lease, expectedRevision: 0, clientIds: [peer.clientId] } satisfies AdminRequest;
		await call(write);
		host.close(); peer.close(); peer = undefined; await server.close();
		server = await startBroker({ stateDir: root }); host = new BrokerClient({ endpoint: server.endpoint });
		await watch("headless", true);
		await expect(call(write)).rejects.toMatchObject({code: "STALE_ADMIN_TARGET"});
		expect(await call({op: "status", target: {sessionId: "headless"}})).toMatchObject({ snapshot: {binding: {revision: 0, clientIds: [], change: null}} });
		peer = await paired(server.endpoint, join(root, "paired"));
		expect(write.clientIds).toEqual([peer.clientId]);
		expect((await host.state("headless")).binding.clientIds).toEqual([]); // Reconnecting an identity is not reauthorization.
	} finally { host.close(); peer?.close(); await server.close(); await rm(root, {recursive: true, force: true}); }
}, 15000);

async function finishNextResolve(broker: BrokerClient, draft: DraftFixture): Promise<void> {
	const intent = await draft.intent();
	const claim = await broker.claimIntent(intent.id, intent.sessionId, intent.draftToken, intent.destinationId);
	expect(claim.kind).toBe("resolve");
	await broker.finishIntent(intent.id);
}

test("a CLI bind racing a different viewer's accepted change cannot overwrite it", async () => {
	const f = await fixture(2);
	try {
		const [cli, viewer] = f.clients;
		const draft = draftOwners.get(f.broker)!;
		await resolveView(viewer!, f.broker, "picker", draft);
		const actor = (await ui(cli!.endpoint, "/v1/state", LocalUiStateSchema)).device;
		const other = (await ui(viewer!.endpoint, "/v1/state", LocalUiStateSchema)).device;
		const command = runBinding({ verb: "bind", clientId: actor.id }, [{ pane: "13", destinationId: draft.destination.id }], cli!.endpoint)
			.then(value => ({ value }), error => ({ error }));
		await finishNextResolve(f.broker, draft);
		const proposed = await draft.intent(); // CLI has captured revision 0; the picker wins revision 1.
		await bind(viewer!, f.broker, "picker", [other.id], 0);
		await expect(f.broker.claimIntent(proposed.id, proposed.sessionId, proposed.draftToken, proposed.destinationId)).rejects.toMatchObject({ code: "STALE_BINDING" });
		expect(await command).toMatchObject({ error: { code: "BINDING_NOT_CONFIRMED" } });
		expect((await f.broker.state("conversation")).binding).toMatchObject({ revision: 1, clientIds: [other.id], change: { actor: { id: other.id } } });
	} finally { await f.close(); }
}, 10_000);

test("a CLI mutation with a lost completion is unknown even when the requested membership is already visible", async () => {
	const f = await fixture(1);
	const stop = new AbortController();
	try {
		const client = f.clients[0]!;
		const draft = draftOwners.get(f.broker)!;
		const { device } = await ui(client.endpoint, "/v1/state", LocalUiStateSchema);
		const command = runBinding({ verb: "switch", clientId: device.id }, [{ pane: "7", destinationId: draft.destination.id }], client.endpoint, stop.signal);
		await finishNextResolve(f.broker, draft);
		const writing = await draft.intent();
		await f.broker.claimIntent(writing.id, writing.sessionId, writing.draftToken, writing.destinationId);
		await stateWhen(client, state => Object.values(state.views).some(v => v.state.binding.change?.actor.id === device.id));
		// No intent.finished yet. Neither an admission receipt nor matching state proves this command completed.
		stop.abort();
		await expect(command).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
		expect((await f.broker.state(writing.sessionId)).binding).toMatchObject({ revision: 1, clientIds: [device.id] });
		await f.broker.finishIntent(writing.id);
	} finally { stop.abort(); await f.close(); }
}, 10_000);

test("CLI session selectors reject two live panes for the same conversation; an explicit pane never follows a replacement draft", async () => {
	const f = await fixture(1);
	try {
		const client = f.clients[0]!;
		const first = draftOwners.get(f.broker)!;
		const second = await openDraft(f.broker, "conversation", "sibling-draft");
		const targets = [first, second].map((draft, i) => ({ pane: String(i + 1), destinationId: draft.destination.id }));
		const { device } = await ui(client.endpoint, "/v1/state", LocalUiStateSchema);
		const query = { verb: "bind", sessionId: "conversation", clientId: device.id } as const;
		const ambiguous = runBinding(query, targets, client.endpoint).then(value => ({ value }), error => ({ error }));
		await Promise.all([finishNextResolve(f.broker, first), finishNextResolve(f.broker, second)]);
		expect(await ambiguous).toMatchObject({ error: { code: "AMBIGUOUS_PANE" } });
		const pinned = runBinding(query, [targets[0]!], client.endpoint).then(value => ({ value }), error => ({ error }));
		await finishNextResolve(f.broker, first);
		await first.intent(); // The write was admitted but the original OMP draft has not claimed it.
		await first.update("replacement-draft");
		expect(await pinned).toMatchObject({ error: { code: "BINDING_NOT_CONFIRMED" } });
		expect((await f.broker.state("conversation")).binding).toMatchObject({ revision: 0, clientIds: [] });
	} finally { await f.close(); }
}, 10_000);

test("three real helpers converge on a binding set and named native Eval calls overlap on distinct devices", async () => {
	const f = await fixture(3);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<Response>();
	const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => { entered.resolve(); return release.promise; } });
	try {
		const [a, b, c] = f.clients;
		const views = await Promise.all(f.clients.map((client, index) => resolveView(client, f.broker, `view-${index}`)));
		for (const view of views) expect(view.state.binding.clientIds).toEqual([]);
		const identities = await Promise.all(f.clients.map(client => ui(client.endpoint, "/v1/state", LocalUiStateSchema)));
		const [actorId, bId, cId] = [identities[0]!.device.id, identities[1]!.device.id, identities[2]!.device.id];
		const members = [bId, cId].sort();
		const stale = await ui(b!.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "bind", viewId: "view-1", sessionId: "conversation", draftToken: views[1]!.draftToken, clientIds: [cId], expectedRevision: 0 });
		await bind(a!, f.broker, "view-0", members, 0);
		await expect(f.broker.claimIntent(stale.id, "conversation", "draft", views[1]!.destinationId)).rejects.toMatchObject({ code: "STALE_BINDING" });
		for (const [index, client] of f.clients.entries()) {
			const state = await stateWhen(client, state => state.views[`view-${index}`]?.state.binding.revision === 1);
			expect(state.views[`view-${index}`]!.state.binding.clientIds).toEqual(members);
			expect(state.views[`view-${index}`]!.state.binding.change?.actor.id).toBe(actorId);
		}
		const checkOwner = { language: "js", code: 'print(typeof globalThis.bridgeOwner === "undefined" ? "C_ISOLATED" : "WRONG_OWNER");' };
		expect((await f.broker.state("other-conversation")).binding.clientIds).toEqual([]);
		await expect(f.broker.invoke("other-conversation", "other-context", "eval", checkOwner, { clientId: cId })).rejects.toMatchObject({ code: "UNBOUND" });
		await expect(f.broker.invoke("conversation", "execution-root", "eval", checkOwner)).rejects.toMatchObject({ code: "CLIENT_ID_REQUIRED" });
		await expect(f.broker.invoke("conversation", "execution-root", "eval", checkOwner, { clientId: actorId })).rejects.toMatchObject({ code: "CLIENT_NOT_BOUND" });
		const updates: ToolResult[] = [];
		const active = f.broker.invoke("conversation", "execution-root", "eval", { language: "js", code: `globalThis.bridgeOwner = "PINNED_B"; await fetch("http://127.0.0.1:${gate.port}/gate"); print(globalThis.bridgeOwner);`, timeout: 60 }, { clientId: bId, onUpdate: result => updates.push(result) });
		await Promise.race([entered.promise, active.then(result => { throw new Error(`Native Eval finished before reaching its gate: ${text(result)}`); })]);
		const concurrent = await f.broker.invoke("conversation", "execution-root", "eval", checkOwner, { clientId: cId });
		expect(text(concurrent)).toContain("C_ISOLATED");
		expect(concurrent.details).toMatchObject({ clientBridge: { target: { device: { id: cId }, bindingRevision: 1 } } });
		await bind(a!, f.broker, "view-0", [cId], 1);
		release.resolve(new Response("released"));
		const completed = await active;
		expect(text(completed)).toContain("PINNED_B");
		const originalTarget = { device: { id: bId }, bindingRevision: 1, sessionId: "conversation", contextId: "execution-root" };
		expect(completed.details).toMatchObject({ clientBridge: { target: originalTarget } });
		for (const update of updates) expect(update.details).toMatchObject({ clientBridge: { target: originalTarget } });
		const next = await f.broker.invoke("conversation", "execution-root", "eval", checkOwner);
		expect(text(next)).toContain("C_ISOLATED");
		expect(next.details).toMatchObject({ clientBridge: { target: { device: { id: cId }, bindingRevision: 2 } } });
		await expect(f.broker.invoke("conversation", "execution-root", "eval", checkOwner, { clientId: bId })).rejects.toMatchObject({ code: "CLIENT_NOT_BOUND" });
		await bind(a!, f.broker, "view-0", members, 2);
		await c!.close();
		await stateWhen(a!, state => state.views["view-0"]?.state.devices.some(device => device.id === cId && !device.online) === true);
		await expect(f.broker.invoke("conversation", "execution-root", "eval", checkOwner)).rejects.toMatchObject({ code: "CLIENT_ID_REQUIRED" });
		await expect(f.broker.invoke("conversation", "execution-root", "eval", checkOwner, { clientId: cId })).rejects.toMatchObject({ code: "CLIENT_OFFLINE" });
		await bind(a!, f.broker, "view-0", [bId], 3);
		expect(text(await f.broker.invoke("conversation", "execution-root", "eval", { language: "js", code: "print(globalThis.bridgeOwner);" }))).toContain("PINNED_B");
		await f.broker.closeContext("conversation", "execution-root");
	} finally { release.resolve(new Response("released")); await gate.stop(true); await f.close(); }
}, 120000);

test("unbound human uploads preserve bytes and cancellation cannot claim a native handoff was undone", async () => {
	const f = await fixture(1);
	const client = f.clients[0]!;
	try {
		const view = await resolveView(client, f.broker, "view");
		const source = join(f.root, "图片 with spaces.bin");
		const bytes = Buffer.alloc(1048593, 0x35); await writeFile(source, bytes);
		const start = async () => {
			const captured = await ui(client.endpoint, "/v1/captures", CaptureResultSchema, { kind: "files", paths: [source] });
			const transfer = await ui(client.endpoint, "/v1/transfers", TransferStatusSchema, { viewId: "view", captureId: captured.id, expectedSessionId: view.sessionId, expectedDraftToken: view.draftToken, expectedResolveIntentId: view.resolveIntentId });
			const state = await stateWhen(client, state => state.transfers.some(item => item.id === transfer.id && (item.phase === "ready" || item.phase === "failed")));
			const ready = state.transfers.find(item => item.id === transfer.id)!;
			if (ready.phase !== "ready") throw new Error(ready.error ?? "No attachment intent was prepared");
			const intent = await draftOwners.get(f.broker)!.intent();
			return { transfer: ready, intentId: intent.id };
		};
		const first = await start();
		expect((await f.broker.state("conversation")).binding.clientIds).toEqual([]);
		const destination = join(f.root, "server", "imports", first.transfer.id);
		const filename = (await readdir(destination)).find(name => name !== "README");
		expect(await readFile(join(destination, filename!))).toEqual(bytes);
		await ui(client.endpoint, "/v1/transfers/cancel", Ok, { id: first.transfer.id });
		await expect(f.broker.claimIntent(first.intentId, "conversation", "draft", view.destinationId)).rejects.toMatchObject({ code: "INTENT_CONSUMED" });
		const second = await start();
		const claimed = await f.broker.claimIntent(second.intentId, "conversation", "draft", view.destinationId);
		expect(await readFile(claimed.files![0]!.path)).toEqual(bytes);
		await expect(ui(client.endpoint, "/v1/transfers/cancel", Ok, { id: second.transfer.id })).rejects.toThrow("CANCEL_TOO_LATE");
		await f.broker.finishIntent(second.intentId);
		await stateWhen(client, state => state.transfers.some(item => item.id === second.transfer.id && item.phase === "attached"));
		expect(await readFile(source)).toEqual(bytes);
	} finally { await f.close(); }
}, 120000);

test("unbound image transfer preserves native image format and bytes through the real broker", async () => {
	const f = await fixture(1);
	const client = f.clients[0]!;
	try {
		const view = await resolveView(client, f.broker, "image-view");
		const path = join(f.root, "synthetic image.png");
		const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
		await writeFile(path, bytes);
		const capture = await ui(client.endpoint, "/v1/captures", CaptureResultSchema, { kind: "files", paths: [path] });
		const started = await ui(client.endpoint, "/v1/transfers", TransferStatusSchema, { viewId: "image-view", captureId: capture.id, expectedSessionId: view.sessionId, expectedDraftToken: view.draftToken, expectedResolveIntentId: view.resolveIntentId });
		const state = await stateWhen(client, state => state.transfers.some(item => item.id === started.id && (item.phase === "ready" || item.phase === "failed")));
		const ready = state.transfers.find(item => item.id === started.id)!;
		expect(ready.phase).toBe("ready");
		const { id: intentId } = await draftOwners.get(f.broker)!.intent();
		const claimed = await f.broker.claimIntent(intentId, view.sessionId, view.draftToken, view.destinationId);
		expect(claimed.state.binding.clientIds).toEqual([]);
		expect(claimed.files).toHaveLength(1);
		const file = claimed.files![0]!;
		expect(file.name).toBe("synthetic image.png");
		expect(Bun.file(file.path).type).toBe("image/png");
		expect(await readFile(file.path)).toEqual(bytes);
		await f.broker.finishIntent(intentId);
		await stateWhen(client, state => state.transfers.some(item => item.id === started.id && item.phase === "attached"));
		expect(await readFile(path)).toEqual(bytes);
	} finally { await f.close(); }
}, 60000);

test("directed intents require the exact live channel and draft, never a sibling with matching session", async () => {
	const f = await fixture(2);
	try {
		const original = draftOwners.get(f.broker)!;
		const sibling = await openDraft(f.broker);
		const client = f.clients[0]!;
		const receipt = await ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "resolve", viewId: "owned-view", destinationId: original.destination.id });
		const intent = await original.intent(receipt.id);
		expect(intent).toMatchObject({ id: receipt.id, destinationId: original.destination.id, sessionId: "conversation", draftToken: "draft" });
		for (const [session, token, destination] of [["other-session", "draft", original.destination.id], ["conversation", "other-draft", original.destination.id], ["conversation", "draft", sibling.destination.id]]) {
			await expect(f.broker.claimIntent(receipt.id, session!, token!, destination!)).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
		}
		await f.broker.claimIntent(receipt.id, "conversation", "draft", original.destination.id);
		await f.broker.finishIntent(receipt.id);
		await expect(f.broker.claimIntent(receipt.id, "conversation", "draft", original.destination.id)).rejects.toMatchObject({ code: "INTENT_CONSUMED" });
		await expect(f.broker.finishIntent(receipt.id)).rejects.toMatchObject({ code: "INTENT_CONSUMED" });
		await stateWhen(client, state => !!state.views["owned-view"]);
		await expect(ui(f.clients[1]!.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "paste", viewId: "owned-view", sessionId: "conversation", draftToken: "draft", text: "foreign" })).rejects.toThrow("DESTINATION_CHANGED");
		const text = "first line\n第二行\n/tmp/not-an-upload";
		const paste = await ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "paste", viewId: "owned-view", sessionId: "conversation", draftToken: "draft", text });
		await original.intent(paste.id);
		expect(await f.broker.claimIntent(paste.id, "conversation", "draft", original.destination.id)).toMatchObject({ kind: "paste", text });
		await f.broker.finishIntent(paste.id);
		const pending = await ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "bind", viewId: "owned-view", sessionId: "conversation", draftToken: "draft", clientIds: [], expectedRevision: 0 });
		const updated = await original.update("submitted-draft");
		expect(updated.id).toBe(original.destination.id);
		await stateWhen(client, state => !state.views["owned-view"]);
		await expect(f.broker.claimIntent(pending.id, "conversation", "draft", updated.id)).rejects.toMatchObject({ code: "INTENT_CONSUMED" });
		await expect(ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "paste", viewId: "owned-view", sessionId: "conversation", draftToken: "draft", text: "stale" })).rejects.toThrow("DESTINATION_CHANGED");
		const fresh = await resolveView(client, f.broker, "owned-view");
		expect(fresh.draftToken).toBe("submitted-draft");
		await expect(ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "bind", viewId: "owned-view", sessionId: "conversation", draftToken: "draft", clientIds: [], expectedRevision: 0 })).rejects.toThrow("DESTINATION_CHANGED");
		original.channel.close();
		await stateWhen(client, state => !state.views["owned-view"]);
		await expect(ui(client.endpoint, "/v1/intents", UiIntentReceiptSchema, { kind: "resolve", viewId: "owned-view", destinationId: original.destination.id })).rejects.toThrow("DESTINATION_CHANGED");
		const replacement = await openDraft(f.broker, "conversation", "submitted-draft");
		expect(replacement.destination.id).not.toBe(original.destination.id);
		expect((await resolveView(client, f.broker, "owned-view", replacement)).destinationId).toBe(replacement.destination.id);
	} finally { await f.close(); }
}, 60000);

test.skipIf(process.platform !== "linux")("admin activity counts the upload-to-attachment handoff once, even after finish retries", async () => {
	const f = await fixture(0);
	const writer = await paired(f.server.endpoint, join(f.root, "writer"));
	const activity = () => adminRequest(join(f.root, "server"), { op: "activity" }, AbortSignal.timeout(5000));
	try {
		const draft = draftOwners.get(f.broker)!;
		const view = { viewId: "view", sessionId: "conversation", draftToken: "draft" };
		const resolve = UiIntentReceiptSchema.parse(await writer.peer.request("ui.intent", { kind: "resolve", viewId: view.viewId, destinationId: draft.destination.id }));
		await draft.intent(resolve.id);
		await f.broker.claimIntent(resolve.id, view.sessionId, view.draftToken, draft.destination.id);
		await f.broker.finishIntent(resolve.id);
		const idle = await activity();
		expect(idle).toMatchObject({ op: "activity", inFlight: 0, rpcStarted: 0, rpcUncertain: 0 });
		const { id } = z.object({ id: z.string() }).parse(await writer.peer.request("upload.begin", { ...view, files: [{ name: "empty", size: 0 }] }));
		expect(await activity()).toMatchObject({ uploads: 1, inFlight: 1 });
		const finish = () => writer.peer.request("upload.finish", { id, sha256: [new Bun.CryptoHasher("sha256").digest("hex")] });
		await finish();
		const waiting = await activity();
		expect(waiting).toMatchObject({ uploads: 0, awaitingAttachment: 1, inFlight: 1 });
		expect(await activity()).toEqual(waiting);
		const attach = UiIntentReceiptSchema.parse(await writer.peer.request("ui.intent", { ...view, kind: "attach", transferId: id }));
		await draft.intent(attach.id);
		await finish();
		expect(await activity()).toMatchObject({ awaitingAttachment: 0, pending: 1, inFlight: 1 });
		await f.broker.claimIntent(attach.id, view.sessionId, view.draftToken, draft.destination.id);
		expect(await activity()).toMatchObject({ pending: 0, claimed: 1, inFlight: 1 });
		await f.broker.finishIntent(attach.id);
		expect(await activity()).toEqual(idle);
	} finally { writer.close(); await f.close(); }
}, 30000);

test("broker rejects upload admission and every continuation after native draft revocation", async () => {
	const f = await fixture(0);
	const writer = await paired(f.server.endpoint, join(f.root, "direct-client"));
	const sibling = await paired(f.server.endpoint, join(f.root, "other-direct-client"));
	try {
		const draft = draftOwners.get(f.broker)!;
		const receipt = UiIntentReceiptSchema.parse(await writer.peer.request("ui.intent", { kind: "resolve", viewId: "direct-view", destinationId: draft.destination.id }));
		await draft.intent(receipt.id);
		await f.broker.claimIntent(receipt.id, "conversation", "draft", draft.destination.id);
		await f.broker.finishIntent(receipt.id);
		const input = { viewId: "direct-view", sessionId: "conversation", draftToken: "draft", files: [{ name: "partial.txt", size: 2 }] };
		const upload = z.object({ id: z.string() }).parse(await writer.peer.request("upload.begin", input));
		await expect(sibling.peer.request("upload.cancel", { id: upload.id })).rejects.toMatchObject({ code: "UPLOAD_UNAVAILABLE" });
		await writer.peer.request("upload.chunk", { id: upload.id, index: 0, offset: 0, data: Buffer.from("a").toString("base64") });
		await draft.update("new-draft");
		await expect(writer.peer.request("upload.begin", input)).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
		await expect(writer.peer.request("upload.chunk", { id: upload.id, index: 0, offset: 1, data: Buffer.from("b").toString("base64") })).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
		await expect(writer.peer.request("upload.finish", { id: upload.id, sha256: ["0".repeat(64)] })).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
		await expect(writer.peer.request("ui.intent", { kind: "attach", viewId: "direct-view", sessionId: "conversation", draftToken: "draft", transferId: upload.id })).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
	} finally { writer.close(); sibling.close(); await f.close(); }
}, 30000);

test("panel records are authenticated writer-owned, display-only, bounded and permanently closed per instance", async () => {
	const f = await fixture(2);
	const writer = await paired(f.server.endpoint, join(f.root, "panel-direct-client"));
	try {
		const [a, b] = f.clients;
		const draft = draftOwners.get(f.broker)!;
		const clientId = (await ui(a!.endpoint, "/v1/state", LocalUiStateSchema)).device.id;
		const snapshot = { owner: "window-a", panelId: "panel-a", source: "Synthetic client", target: "Synthetic OMP", agent: "Unbound", connected: true, devices: [], transfers: [], approvals: 0 };
		const publish = { owner: snapshot.owner, panelId: snapshot.panelId, destinationId: draft.destination.id, snapshot };
		const route = `/v1/panels?clientId=${encodeURIComponent(clientId)}&owner=${snapshot.owner}&panelId=${snapshot.panelId}`;
		const PanelRead = z.object({ closed: z.boolean(), snapshot: NativePanelSnapshotSchema.optional() });
		expect((await fetch(f.server.endpoint.url + route)).status).toBe(401);
		expect((await fetch(f.server.endpoint.url + route, { headers: { authorization: `Bearer ${f.server.endpoint.token}`, origin: "https://example.invalid" } })).status).toBe(401);
		await expect(writer.peer.request("panel.open", { ...publish, clientId })).rejects.toThrow();
		for (const invalid of [{ ...publish, destinationId: "missing" }, { ...publish, owner: "bad/owner" }, { ...publish, snapshot: { ...snapshot, token: "private-token" } }, { ...publish, snapshot: { ...snapshot, error: "raw private /path and bearer" } }, { ...publish, snapshot: { ...snapshot, target: "x".repeat(65537) } }, { ...publish, snapshot: { ...snapshot, devices: Array.from({ length: 33 }, () => ({ name: "device", platform: "linux", online: true, bound: false })) } }]) {
			await expect(ui(a!.endpoint, "/v1/panels/open", PanelStateSchema, invalid)).rejects.toThrow();
		}
		const wide = "界".repeat(240);
		await expect(ui(a!.endpoint, "/v1/panels/open", PanelStateSchema, { ...publish, snapshot: { ...snapshot, devices: Array.from({ length: 32 }, () => ({ name: wide, platform: wide, online: true, bound: false })), transfers: Array.from({ length: 20 }, () => ({ id: wide, name: wide, phase: "ready", bytesSent: 0, totalBytes: 0 })) } })).rejects.toThrow();
		await expect(ui(a!.endpoint, "/v1/panels/publish", PanelStateSchema, publish)).rejects.toThrow("PANEL_CLOSED");
		expect(await ui(a!.endpoint, "/v1/panels/open", PanelStateSchema, publish)).toMatchObject({ phase: "waiting", destinationId: draft.destination.id });
		const siblingClientId = (await ui(b!.endpoint, "/v1/state", LocalUiStateSchema)).device.id;
		await ui(b!.endpoint, "/v1/panels/open", PanelStateSchema, { ...publish, snapshot: { ...snapshot, source: "Other authenticated writer" } });
		expect((await ui(f.server.endpoint, route.replace(clientId, siblingClientId), PanelRead)).snapshot?.source).toBe("Other authenticated writer");
		await ui(b!.endpoint, "/v1/panels/close", Ok, { owner: snapshot.owner, panelId: snapshot.panelId });
		expect(await ui(f.server.endpoint, route, PanelRead)).toEqual({ closed: false, snapshot });
		await stateWhen(a!, state => state.panels.some(panel => panel.panelId === snapshot.panelId && panel.phase === "ready"));
		expect(await ui(a!.endpoint, "/v1/panels/publish", PanelStateSchema, publish)).toMatchObject({ phase: "ready" });
		await ui(b!.endpoint, "/v1/panels/open", PanelStateSchema, { ...publish, panelId: "disconnect-panel", snapshot: { ...snapshot, panelId: "disconnect-panel" } });
		await b!.close();
		const disconnectedRoute = route.replace(clientId, siblingClientId).replace("panel-a", "disconnect-panel");
		const disconnectedSignal = AbortSignal.timeout(5000);
		while (!(await ui(f.server.endpoint, disconnectedRoute, PanelRead, undefined, disconnectedSignal)).closed) disconnectedSignal.throwIfAborted();
		await ui(f.server.endpoint, "/v1/panels/closed", Ok, { clientId, owner: snapshot.owner, panelId: "missing-panel" });
		expect((await ui(f.server.endpoint, route, PanelRead)).closed).toBe(false);
		await ui(f.server.endpoint, "/v1/panels/closed", Ok, { clientId, owner: snapshot.owner, panelId: snapshot.panelId });
		await stateWhen(a!, state => state.panels.some(panel => panel.panelId === snapshot.panelId && panel.phase === "closed"));
		expect(await ui(f.server.endpoint, route, PanelRead)).toEqual({ closed: true });
		await expect(ui(a!.endpoint, "/v1/panels/publish", PanelStateSchema, publish)).rejects.toThrow("PANEL_CLOSED");
		await expect(ui(a!.endpoint, "/v1/panels/open", PanelStateSchema, publish)).rejects.toThrow("PANEL_CLOSED");
		const reopened = { ...publish, panelId: "panel-b", snapshot: { ...snapshot, panelId: "panel-b" } };
		await ui(a!.endpoint, "/v1/panels/open", PanelStateSchema, reopened);
		draft.channel.close();
		await stateWhen(a!, state => state.panels.some(panel => panel.panelId === "panel-b" && panel.phase === "closed"));
		expect(await ui(f.server.endpoint, route.replace("panel-a", "panel-b"), PanelRead)).toEqual({ closed: true });
	} finally { writer.close(); await f.close(); }
}, 60000);

test("native panel heartbeat expiry closes a record without cancelling an owned transfer", async () => {
	const f = await fixture(1);
	try {
		const client = f.clients[0]!;
		const view = await resolveView(client, f.broker, "panel-upload-view");
		const source = join(f.root, "panel-upload.txt"); await writeFile(source, "retained upload");
		const capture = await ui(client.endpoint, "/v1/captures", CaptureResultSchema, { kind: "files", paths: [source] });
		const transfer = await ui(client.endpoint, "/v1/transfers", TransferStatusSchema, { viewId: view.viewId, captureId: capture.id, expectedSessionId: view.sessionId, expectedDraftToken: view.draftToken, expectedResolveIntentId: view.resolveIntentId });
		await stateWhen(client, state => state.transfers.some(item => item.id === transfer.id && item.phase === "ready"));
		const intent = await draftOwners.get(f.broker)!.intent();
		const snapshot = { owner: "expiry-owner", panelId: "expiry-panel", source: "Client", target: "OMP", agent: "Unbound", connected: true, devices: [], transfers: [], approvals: 0 };
		const publishedAt = Date.now();
		await ui(client.endpoint, "/v1/panels/open", PanelStateSchema, { owner: snapshot.owner, panelId: snapshot.panelId, destinationId: view.destinationId, snapshot });
		// Expiry is wall-clock based; the authenticated host read drives the real sweep.
		setSystemTime(new Date(Date.now() + 15001));
		await ui(f.server.endpoint, `/v1/panels?clientId=${view.state.devices[0]!.id}&owner=${snapshot.owner}&panelId=${snapshot.panelId}`, z.object({ closed: z.literal(true) }));
		const state = await stateWhen(client, state => state.panels.some(panel => panel.panelId === snapshot.panelId && panel.phase === "closed"));
		expect(Date.now() - publishedAt).toBeGreaterThanOrEqual(15000);
		expect(state.transfers.find(item => item.id === transfer.id)?.phase).toBe("ready");
		const claim = await f.broker.claimIntent(intent.id, view.sessionId, view.draftToken, view.destinationId);
		expect(await readFile(claim.files![0]!.path, "utf8")).toBe("retained upload");
		await f.broker.finishIntent(intent.id);
		await stateWhen(client, state => state.transfers.some(item => item.id === transfer.id && item.phase === "attached"));
	} finally { setSystemTime(); await f.close(); }
}, 45000);

test("owned draft channels reconnect with a new locator and retain only the current token", async () => {
	const root = await mkdtemp(join(tmpdir(), "draft-channel-reconnect-"));
	let server = await startBroker({ stateDir: root });
	const broker = new BrokerClient({ stateDir: root });
	const first = Promise.withResolvers<DraftDestination>();
	const replacement = Promise.withResolvers<DraftDestination>();
	const revoked = Promise.withResolvers<void>();
	const delivered = Promise.withResolvers<DraftIntent>();
	const destinations: DraftDestination[] = [];
	const channel = broker.openDraft("native-session", "initial-token", {
		onDestination(value) {
			if (!value) { if (destinations.length) revoked.resolve(); return; }
			destinations.push(value); (destinations.length === 1 ? first : replacement).resolve(value);
		},
		onIntent(intent) { delivered.resolve(intent); },
		onError() {},
	});
	channel.update("current-token");
	let writer: PairedFixture | undefined;
	try {
		const initial = await first.promise;
		expect(initial.draftToken).toBe("current-token");
		await server.close(); await revoked.promise;
		server = await startBroker({ stateDir: root });
		const current = await replacement.promise;
		expect(current.id).not.toBe(initial.id);
		expect(current.serverInstance).not.toBe(initial.serverInstance);
		expect(current.draftToken).toBe("current-token");
		writer = await paired(server.endpoint, join(root, "reconnected-client"));
		await expect(writer.peer.request("ui.intent", { kind: "resolve", viewId: "reconnected-view", destinationId: initial.id })).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
		const receipt = UiIntentReceiptSchema.parse(await writer.peer.request("ui.intent", { kind: "resolve", viewId: "reconnected-view", destinationId: current.id }));
		const intent = await delivered.promise;
		expect(intent).toMatchObject({ id: receipt.id, destinationId: current.id, draftToken: "current-token" });
		await broker.claimIntent(intent.id, intent.sessionId, intent.draftToken, intent.destinationId);
		await broker.finishIntent(intent.id);
	} finally { writer?.close(); channel.close(); broker.close(); await server.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);

test("panel capacity is reclaimed and only explicit open can create after closure quarantine", async () => {
	const f = await fixture(0);
	const writer = await paired(f.server.endpoint, join(f.root, "capacity-client"));
	try {
		setSystemTime(new Date());
		const destinationId = draftOwners.get(f.broker)!.destination.id;
		const input = (panelId: string) => ({ owner: "capacity-owner", panelId, destinationId, snapshot: { owner: "capacity-owner", panelId, source: "Client", target: "OMP", agent: "Unbound", connected: true, devices: [], transfers: [], approvals: 0 } });
		for (let index = 0; index < 4096; index++) await writer.peer.request("panel.open", input(`panel-${index}`));
		await expect(writer.peer.request("panel.open", input("overflow"))).rejects.toMatchObject({ code: "BUSY" });
		await writer.peer.request("panel.close", { owner: "capacity-owner", panelId: "panel-0" });
		expect(PanelStateSchema.parse(await writer.peer.request("panel.open", input("overflow"))).phase).toBe("waiting");
		await expect(writer.peer.request("panel.publish", input("panel-0"))).rejects.toMatchObject({ code: "PANEL_CLOSED" });
		await expect(writer.peer.request("panel.open", input("panel-0"))).rejects.toMatchObject({ code: "PANEL_CLOSED" });
		setSystemTime(new Date(Date.now() + 15001));
		await expect(writer.peer.request("panel.publish", input("panel-1"))).rejects.toMatchObject({ code: "PANEL_CLOSED" });
		expect(PanelStateSchema.parse(await writer.peer.request("panel.open", input("after-expiry"))).phase).toBe("waiting");
		setSystemTime(new Date(Date.now() + 60001));
		await expect(writer.peer.request("panel.publish", input("panel-0"))).rejects.toMatchObject({ code: "PANEL_CLOSED" });
		expect(PanelStateSchema.parse(await writer.peer.request("panel.open", input("panel-0"))).phase).toBe("waiting");
	} finally { setSystemTime(); writer.close(); await f.close(); }
}, 120000);
