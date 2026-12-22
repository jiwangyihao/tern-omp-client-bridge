// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { z } from "zod";
import { startClientService, type ClientServiceOptions } from "../../src/client.ts";
import { approveClientPaths, ClientPathAclAccess } from "../../src/client-paths.ts";
import { authorized, loadClientIdentity, readEndpoint, verifyIdentity, writePrivateJson, type Endpoint } from "../../src/config.ts";
import { BridgeError, type DeviceDescriptor, type ExecuteRequest, type ToolResult } from "../../src/protocol.ts";
import { DeviceDescriptorSchema, IdentifierSchema, LocalUiStateSchema as UiStateSchema, ToolResultSchema, TransferStatusSchema as TransferSchema, UiIntentReceiptSchema as ReceiptSchema, UiIntentSchema } from "../../src/schemas.ts";
import { UploadStore } from "../../src/uploads.ts";
import { RpcPeer, type RpcContext } from "../../src/wire.ts";

const RegistrationSchema = z.object({ device: DeviceDescriptorSchema, publicKey: z.string(), signature: z.string() });
const RegistrationReplySchema = z.object({ device: DeviceDescriptorSchema, serverName: z.string(), serverInstance: z.string() });
const CaptureSchema = z.object({ id: IdentifierSchema, kind: z.literal("files"), names: z.array(z.string()) });
const BeginSchema = z.object({ viewId: z.string(), sessionId: z.string(), draftToken: z.string(), files: z.array(z.object({ name: z.string(), size: z.number() })) });
const ChunkSchema = z.object({ id: z.string(), index: z.number(), offset: z.number(), data: z.string() });
const FinishSchema = z.object({ id: z.string(), sha256: z.array(z.string()) });
const IdSchema = z.object({ id: z.string() });
const BackgroundSchema = z.object({ requestId: z.string(), result: ToolResultSchema });
interface SocketData { peer?: RpcPeer; nonce: string }
interface FixtureOptions {
	beforeBegin?: () => Promise<void>;
	beforeChunk?: (context: RpcContext) => Promise<void>;
	corruptDigest?: boolean;
	beforeRegister?: (peer: RpcPeer) => Promise<void>;
	cancelTooLate?: boolean;
	readClipboardImage?: ClientServiceOptions["readClipboardImage"];
	readClipboardText?: ClientServiceOptions["readClipboardText"];
	lifecycle?: { instance: string; packageDigest: string; onShutdown: () => void };
	beforeIntentReceipt?: (peer: RpcPeer, input: z.infer<typeof UiIntentSchema>, receipt: z.infer<typeof ReceiptSchema>) => Promise<void>;
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
}, 20_000);

/** A real authenticated protocol peer and real file upload store; native runtime is never replaced. */
async function fixture(options: FixtureOptions = {}) {
	const root = await mkdtemp(join(tmpdir(), "client-service-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, ".omp"));
	await writeFile(join(root, ".omp", "config.yml"), Bun.YAML.stringify({
		tools: { approvalMode: "yolo", approval: { read: "allow", write: "allow", edit: "allow", grep: "allow", glob: "allow", bash: "allow", eval: "allow", computer: "prompt", browser: "prompt" } },
		eval: { js: true, py: true }, computer: { enabled: true }, browser: { enabled: true },
	}));
	const identity = await loadClientIdentity(join(root, "identity"), { name: "Synthetic client" });
	const uploads = new UploadStore(join(root, "imports"));
	cleanup.push(() => uploads.close());
	const firstRegistration = Promise.withResolvers<RpcPeer>();
	const nextRegistration = Promise.withResolvers<RpcPeer>();
	const attachment = Promise.withResolvers<z.infer<typeof ReceiptSchema>>();
	const cancelled = Promise.withResolvers<string>();
	const background = Promise.withResolvers<z.infer<typeof BackgroundSchema>>();
	const resultOrder: string[] = [];
	const intentKinds = new Map<string, string>();
	const chunkLengths: number[] = [];
	const sockets = new Set<ServerWebSocket<SocketData>>();
	const token = randomBytes(32).toString("hex");
	let registrations = 0;
	let begins = 0;
	let activePeer: RpcPeer | undefined;
	let serverInstance = crypto.randomUUID();
	const server = Bun.serve<SocketData>({ hostname: "127.0.0.1", port: 0, fetch(request, server) {
		if (!authorized(request, token)) return new Response("unauthorized", { status: 401 });
		if (new URL(request.url).pathname === "/v1/connect" && server.upgrade(request, { data: { nonce: randomBytes(32).toString("hex") } })) return;
		return new Response("not found", { status: 404 });
	}, websocket: {
		open(socket) {
			sockets.add(socket);
			const peer = new RpcPeer(frame => {
				socket.send(JSON.stringify(frame));
				if (frame.kind !== "result" || !frame.ok) return;
				const registration = RegistrationReplySchema.safeParse(frame.body);
				if (registration.success) {
					registrations++;
					activePeer = peer;
					(registrations === 1 ? firstRegistration : nextRegistration).resolve(peer);
				}
				const receipt = ReceiptSchema.safeParse(frame.body);
				if (receipt.success && intentKinds.get(receipt.data.id) === "attach") attachment.resolve(receipt.data);
			}, async (method, body, context) => {
				if (method === "register") {
					const input = RegistrationSchema.parse(body);
					expect(verifyIdentity(socket.data.nonce, input.device, input.publicKey, input.signature)).toBe(true);
					expect<DeviceDescriptor>(input.device).toEqual(identity.device);
					await options.beforeRegister?.(peer);
					return { device: input.device, serverName: "Synthetic server", serverInstance };
				}
				if (method === "ui.intent") {
					const input = UiIntentSchema.parse(body);
					if (input.kind === "attach") {
						const uploaded = uploads.completed(identity.device.id, input.transferId);
						expect(uploaded.sessionId).toBe(input.sessionId);
						expect(uploaded.draftToken).toBe(input.draftToken);
					}
					const id = crypto.randomUUID();
					intentKinds.set(id, input.kind);
					const receipt = { id, expiresAt: Date.now() + 60000 };
					await options.beforeIntentReceipt?.(peer, input, receipt);
					return receipt;
				}
				if (method === "upload.begin") { begins++; await options.beforeBegin?.(); return uploads.begin(identity.device.id, BeginSchema.parse(body)); }
				if (method === "upload.chunk") {
					const input = ChunkSchema.parse(body);
					chunkLengths.push(Buffer.from(input.data, "base64").length);
					await options.beforeChunk?.(context);
					context.signal.throwIfAborted();
					return uploads.chunk(identity.device.id, input, context.signal);
				}
				if (method === "upload.finish") {
					const input = FinishSchema.parse(body);
					const completed = await uploads.finish(identity.device.id, input.id, input.sha256);
					return { files: completed.files.map(file => options.corruptDigest ? { ...file, sha256: "0".repeat(64) } : file) };
				}
				if (method === "upload.cancel") {
					const { id } = IdSchema.parse(body);
					if (options.cancelTooLate) throw new BridgeError("CANCEL_TOO_LATE", "Native handoff may already have occurred; cancellation outcome is uncertain");
					await uploads.cancel(identity.device.id, id); cancelled.resolve(id); return { ok: true };
				}
				throw new BridgeError("UNSUPPORTED_METHOD", method);
			}, (name, body) => {
				if (name === "tool.background") { resultOrder.push("background"); background.resolve(BackgroundSchema.parse(body)); }
			});
			socket.data.peer = peer;
			peer.notify("challenge", { nonce: socket.data.nonce });
		},
		message(socket, data) {
			const value: unknown = JSON.parse(typeof data === "string" ? data : data.toString());
			const result = ResultFrameSchema.safeParse(value);
			if (result.success && result.data.ok && ToolResultSchema.safeParse(result.data.body).success) resultOrder.push("result");
			socket.data.peer!.receive(value);
		},
		close(socket) { sockets.delete(socket); socket.data.peer?.close(); },
	} });
	cleanup.push(async () => { for (const socket of sockets) socket.close(); await server.stop(true); });
	const client = await startClientService({ identity, lifecycle: options.lifecycle, readClipboardImage: options.readClipboardImage ?? (async () => undefined), readClipboardText: options.readClipboardText ?? (async () => undefined), stateDir: join(root, "client"), cwd: root, serverName: "Synthetic server", connection: { kind: "loopback", endpoint: { url: `http://127.0.0.1:${server.port}`, token } } });
	cleanup.push(() => client.close());
	const peer = await firstRegistration.promise;
	await client.waitForConnection();
	async function api(route: string, body?: unknown, signal?: AbortSignal) {
		const response = await fetch(client.endpoint.url + route, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${client.endpoint.token}`, "content-type": "application/json" }, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		const value: unknown = await response.json();
		return { response, value };
	}
	async function resolveView(viewId = "window:host-tagged-pane", sessionId = "conversation", draftToken = "draft", destinationId = "fixture-destination") {
		const { value, response } = await api("/v1/intents", { kind: "resolve", viewId, destinationId });
		expect(response.ok).toBe(true);
		const receipt = ReceiptSchema.parse(value);
		const view = { viewId, resolveIntentId: receipt.id, destinationId, sessionId, draftToken, state: { serverInstance, binding: { sessionId, clientIds: [], revision: 0, change: null }, devices: [{ ...identity.device, online: true }] } };
		if (!activePeer) throw new Error("Fixture connection unavailable");
		activePeer.notify("view.resolved", view);
		await activePeer.request("context.close", { contextId: "view-event-barrier" });
		return { viewId, expectedSessionId: sessionId, expectedDraftToken: draftToken, expectedResolveIntentId: receipt.id };
	}
	function invocation(tool: ExecuteRequest["tool"], params: ExecuteRequest["params"]): ExecuteRequest {
		return { target: { requestId: crypto.randomUUID(), sessionId: "conversation", contextId: "native-context", bindingRevision: 1, device: identity.device }, tool, params };
	}
	return { root, identity, uploads, client, peer, api, resolveView, invocation, attachment, cancelled, background, resultOrder, chunkLengths, get begins() { return begins; }, async reconnect(restarted = false) {
		if (restarted) serverInstance = crypto.randomUUID();
		for (const socket of sockets) socket.close();
		const current = await nextRegistration.promise;
		await client.waitForConnection();
		return current;
	} };
}
const ResultFrameSchema = z.object({ kind: z.literal("result"), ok: z.boolean(), body: z.unknown() });

function text(result: ToolResult): string {
	return result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

test("managed client updates require authenticated ownership and preserve retained execution contexts", async () => {
	const instance = crypto.randomUUID();
	const packageDigest = "a".repeat(64);
	const stopped = Promise.withResolvers<void>();
	const f = await fixture({ lifecycle: { instance, packageDigest, onShutdown: () => { void f.client.close().then(stopped.resolve, stopped.reject); } } });
	const unauthorized = await fetch(f.client.endpoint.url + "/v1/lifecycle");
	expect(unauthorized.status).toBe(401);
	await unauthorized.arrayBuffer();
	const lifecycle = await f.api("/v1/lifecycle");
	expect(lifecycle.response.status).toBe(200);
	expect(lifecycle.value).toMatchObject({ instance, packageDigest, deviceId: f.identity.device.id, busy: false });
	const wrongOwner = await f.api("/v1/lifecycle/shutdown", { instance: crypto.randomUUID(), packageDigest });
	expect(wrongOwner.response.status).toBe(409);
	expect(wrongOwner.value).toMatchObject({ code: "SERVICE_CONFLICT" });
	const first = ToolResultSchema.parse(await f.peer.request("execute", f.invocation("eval", { language: "js", code: "globalThis.maintenanceValue = 41; print(globalThis.maintenanceValue)" })));
	expect(text(first)).toContain("41");
	const busy = await f.api("/v1/lifecycle/shutdown", { instance, packageDigest });
	expect(busy.response.status).toBe(409);
	expect(busy.value).toMatchObject({ code: "CLIENT_UPDATE_BUSY" });
	const retained = ToolResultSchema.parse(await f.peer.request("execute", f.invocation("eval", { language: "js", code: "print(globalThis.maintenanceValue + 1)" })));
	expect(text(retained)).toContain("42");
	await f.peer.request("context.close", { contextId: "native-context" });
	const accepted = await f.api("/v1/lifecycle/shutdown", { instance, packageDigest });
	expect(accepted.response.status).toBe(200);
	expect(accepted.value).toMatchObject({ accepted: true });
	await stopped.promise;
	await expect(fetch(f.client.endpoint.url + "/v1/state", { headers: { authorization: `Bearer ${f.client.endpoint.token}` } })).rejects.toThrow();
}, 60000);

test("managed shutdown waits for path selection until the checked grant settles", async () => {
	const root = await mkdtemp(join(tmpdir(), "client-drain-paths-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "client");
	const identity = await loadClientIdentity(stateDir, { name: "Path owner" });
	const owner = { instance: crypto.randomUUID(), packageDigest: "f".repeat(64) };
	const host = "approved-original", remoteCommand = "'/fixture/bun' '/fixture/package/src/cli.ts' relay --state-dir '/fixture/broker'";
	const grant = join(root, "client-resume.json"), controlFile = join(stateDir, "client.json");
	await writePrivateJson(grant, { schema: 1, kind: "client-resume", host, remoteCommand, stateDir, controlFile,
		packageRoot: join(root, "package"), runtime: process.execPath, deviceId: identity.device.id, packageDigest: owner.packageDigest });
	const hostKey = Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!, "base64url");
	await approveClientPaths(root, {
		brokerPublicKey: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString(),
		sshHostKey: `ssh-ed25519 ${Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), hostKey]).toString("base64")}`,
		paths: [{ id: "local", ipv4: "127.0.0.1", port: 2222, group: "isolated", priority: 0 }],
	});
	const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	const verify = ClientPathAclAccess.prototype.verify;
	// Delay only this grant, after the real ACL batch but before snapshot revalidation.
	ClientPathAclAccess.prototype.verify = async function (files, fingerprint, ancestors) {
		await verify.call(this, files, fingerprint, ancestors);
		if (files.includes(grant)) { entered.resolve(); await release.promise; }
	};
	let shutdowns = 0;
	const starting = startClientService({ identity, stateDir, serverName: "Path fixture", pathPluginData: root,
		connection: { kind: "ssh", host, remoteCommand, sshExecutable: join(root, "must-not-launch") },
		lifecycle: { ...owner, onShutdown: () => { shutdowns++; } } });
	cleanup.push(async () => { await (await starting).close(); });
	try {
		await Promise.race([entered.promise, starting.then(() => { throw new Error("Path selection skipped grant validation"); })]);
		const endpoint = await readEndpoint(controlFile);
		const busy = await fetch(endpoint.url + "/v1/lifecycle/shutdown", { method: "POST", body: JSON.stringify(owner),
			headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" } });
		expect(busy.status).toBe(409);
		expect(await busy.json()).toMatchObject({ code: "CLIENT_UPDATE_BUSY" });
		expect(shutdowns).toBe(0);
		await rm(grant);
	} finally {
		ClientPathAclAccess.prototype.verify = verify;
		release.resolve();
	}
	const { endpoint } = await starting;
	const headers = { authorization: `Bearer ${endpoint.token}` };
	expect(await (await fetch(endpoint.url + "/v1/paths", { headers })).json()).toMatchObject({ lastError: "CLIENT_PATHS_INVALID" });
	expect(await (await fetch(endpoint.url + "/v1/lifecycle", { headers })).json()).toMatchObject({ busy: false, draining: false });
}, 30000);

test("managed shutdown retains a replacement Eval context created during disposal", async () => {
	const owner = { instance: crypto.randomUUID(), packageDigest: "c".repeat(64) };
	let shutdowns = 0;
	const f = await fixture({ lifecycle: { ...owner, onShutdown: () => { shutdowns++; } } });
	const evaluate = (code: string) => f.peer.request("execute", f.invocation("eval", { language: "js", code }));
	await evaluate("globalThis.generation = 1");
	// Ordered frames, deliberately no wait for the old worker's close receipt.
	await Promise.all([f.peer.request("context.close", { contextId: "native-context" }), evaluate("globalThis.generation = 2")]);
	expect((await f.api("/v1/lifecycle/shutdown", owner)).value).toMatchObject({ code: "CLIENT_UPDATE_BUSY" });
	expect(shutdowns).toBe(0);
	expect(text(ToolResultSchema.parse(await evaluate("print(globalThis.generation)")))).toContain("2");
	await f.peer.request("context.close", { contextId: "native-context" });
	expect((await f.api("/v1/lifecycle")).value).toMatchObject({ busy: false });
}, 60000);

test("managed shutdown waits for native reads even after the clipboard caller disconnects", async () => {
	const owner = { instance: crypto.randomUUID(), packageDigest: "d".repeat(64) };
	const entered = Promise.withResolvers<void>();
	const reading = Promise.withResolvers<string>();
	let shutdowns = 0;
	const f = await fixture({ lifecycle: { ...owner, onShutdown: () => { shutdowns++; } }, readClipboardText: () => { entered.resolve(); return reading.promise; } });
	const capture = f.api("/v1/captures/clipboard", { kind: "clipboard" });
	await entered.promise;
	try {
		expect((await f.api("/v1/lifecycle/shutdown", owner)).response.status).toBe(409);
		await f.reconnect();
		expect((await capture).response.ok).toBe(false);
		expect((await f.api("/v1/lifecycle/shutdown", owner)).value).toMatchObject({ code: "CLIENT_UPDATE_BUSY" });
		expect(shutdowns).toBe(0);
	} finally { reading.resolve("discard this late read"); }
	expect((await f.api("/v1/lifecycle")).value).toMatchObject({ busy: false, draining: false });
}, 30000);

test("managed drain waits for admitted intents and rejects new local and broker work after acceptance", async () => {
	const owner = { instance: crypto.randomUUID(), packageDigest: "e".repeat(64) };
	let shutdowns = 0;
	const f = await fixture({ lifecycle: { ...owner, onShutdown: () => { shutdowns++; } } });
	const input = { kind: "resolve", viewId: "managed-view", destinationId: "managed-destination" };
	const receipt = ReceiptSchema.parse((await f.api("/v1/intents", input)).value);
	expect((await f.api("/v1/lifecycle/shutdown", owner)).value).toMatchObject({ code: "CLIENT_UPDATE_BUSY" });
	expect(shutdowns).toBe(0);
	f.peer.notify("intent.finished", { id: receipt.id, viewId: input.viewId, kind: input.kind });
	await f.peer.request("context.close", { contextId: "finish-barrier" });
	expect((await f.api("/v1/lifecycle/shutdown", owner)).value).toMatchObject({ accepted: true });
	expect((await f.api("/v1/lifecycle")).value).toMatchObject({ draining: true });
	expect((await f.api("/v1/intents", input)).value).toMatchObject({ code: "CLIENT_UPDATING" });
	expect((await f.api("/v1/lifecycle/shutdown", owner)).value).toMatchObject({ code: "CLIENT_UPDATING" });
	await expect(f.peer.request("execute", f.invocation("eval", { language: "js", code: "print(1)" }))).rejects.toMatchObject({ code: "CLIENT_UPDATING" });
	expect(shutdowns).toBe(1);
});

test("managed client updates wait for unclaimed human captures", async () => {
	const instance = crypto.randomUUID();
	const packageDigest = "b".repeat(64);
	const stopped = Promise.withResolvers<void>();
	const f = await fixture({ lifecycle: { instance, packageDigest, onShutdown: () => { void f.client.close().then(stopped.resolve, stopped.reject); } } });
	const selected = join(f.root, "selected.txt");
	await writeFile(selected, "human-selected bytes");
	const captured = await f.api("/v1/captures", { kind: "files", paths: [selected] });
	expect(captured.response.status).toBe(200);
	const capture = CaptureSchema.parse(captured.value);
	const busy = await f.api("/v1/lifecycle/shutdown", { instance, packageDigest });
	expect(busy.response.status).toBe(409);
	expect(busy.value).toMatchObject({ code: "CLIENT_UPDATE_BUSY" });
	expect((await f.api("/v1/lifecycle")).value).toMatchObject({ busy: true, draining: false });
	expect((await f.api("/v1/captures/release", { id: capture.id })).response.status).toBe(200);
	expect((await f.api("/v1/lifecycle")).value).toMatchObject({ busy: false });
	const accepted = await f.api("/v1/lifecycle/shutdown", { instance, packageDigest });
	expect(accepted.response.status).toBe(200);
	await stopped.promise;
	expect(await readFile(selected, "utf8")).toBe("human-selected bytes");
}, 30000);

test("local capture rejects clipboard commands and malformed requests before capture or upload", async () => {
	const f = await fixture();
	for (const body of [{ kind: "clipboard" }, { kind: "clipboard", approved: true }, { kind: "clipboard", paths: [] }, {}, null, { kind: "files", paths: [] }, { kind: "files", paths: [null] }, { kind: "files", paths: ["/synthetic/file"], clipboard: true }]) {
		const { response, value } = await f.api("/v1/captures", body);
		expect(response.status).toBe(400);
		expect(value).toMatchObject({ code: "INVALID_INPUT" });
	}
	expect(f.begins).toBe(0);
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).transfers).toEqual([]);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("clipboard capture requires local authentication and rejects flags, obsolete IDs and remote methods", async () => {
	let imageReads = 0;
	let textReads = 0;
	const f = await fixture({ readClipboardImage: async () => { imageReads++; return null; }, readClipboardText: async () => { textReads++; return "private text"; } });
	for (const headers of [new Headers(), new Headers({ authorization: "Bearer invalid" }), new Headers({ authorization: `Bearer ${f.client.endpoint.token}`, origin: "http://127.0.0.1" })]) {
		headers.set("content-type", "application/json");
		const response = await fetch(f.client.endpoint.url + "/v1/captures/clipboard", { method: "POST", headers, body: JSON.stringify({ kind: "clipboard" }) });
		expect(response.status).toBe(401);
	}
	for (const body of [{ kind: "clipboard", approved: true }, { kind: "clipboard", requestId: "obsolete-approval" }, { kind: "image" }, { kind: "clipboard", paths: ["/synthetic/file"] }]) {
		expect((await f.api("/v1/captures/clipboard", body)).value).toMatchObject({ code: "INVALID_INPUT" });
	}
	expect((await f.api("/v1/captures/image", { kind: "image" })).response.status).toBe(404);
	for (const method of ["capture.clipboard", "capture.image"]) await expect(f.peer.request(method, { approved: true })).rejects.toThrow("Only native tool execution");
	expect([imageReads, textReads]).toEqual([0, 0]);
	expect(f.begins).toBe(0);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("one authenticated local paste completes without polling or a second approval", async () => {
	let imageReads = 0;
	let textReads = 0;
	const entered = Promise.withResolvers<void>();
	const image = Promise.withResolvers<null>();
	const f = await fixture({ readClipboardImage: () => { imageReads++; entered.resolve(); return image.promise; }, readClipboardText: async () => { textReads++; return "private text"; } });
	const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" });
	await entered.promise;
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).interactions).toEqual([]);
	image.resolve(null);
	const result = await capturing;
	expect(result.response.ok).toBe(true);
	expect(result.value).toEqual({ kind: "text", text: "private text" });
	expect([imageReads, textReads]).toEqual([1, 1]);
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.interactions).toEqual([]);
	expect(state.transfers).toEqual([]);
	expect(f.begins).toBe(0);
});

test("clipboard image takes precedence over text and uploads while unbound", async () => {
	let imageReads = 0;
	let textReads = 0;
	const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=", "base64");
	const f = await fixture({ readClipboardImage: async () => { imageReads++; return { data: bytes, mimeType: "image/png" }; }, readClipboardText: async () => { textReads++; return "image alt text"; } });
	const destination = await f.resolveView();
	const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" });
	const capture = CaptureSchema.parse((await capturing).value);
	expect(capture.names).toEqual(["clipboard.png"]);
	expect([imageReads, textReads]).toEqual([1, 0]);
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).interactions).toEqual([]);
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	await f.attachment.promise;
	const imported = f.uploads.completed(f.identity.device.id, transfer.id);
	expect(imported.files[0]!.name).toBe("clipboard.png");
	expect(imported.files[0]!.path.endsWith(".png")).toBe(true);
	expect(await readFile(imported.files[0]!.path)).toEqual(bytes);
	expect([imageReads, textReads]).toEqual([1, 0]);
});

test("clipboard text is returned verbatim without uploading path-shaped text", async () => {
	let clipboardText = "";
	let emptyImage = false;
	const reads: string[] = [];
	const f = await fixture({ readClipboardImage: async () => { reads.push("image"); return emptyImage ? { data: new Uint8Array(), mimeType: "image/png" } : null; }, readClipboardText: async () => { reads.push("text"); return clipboardText; } });
	const localPath = join(f.root, "clipboard-path.txt");
	await writeFile(localPath, "Do not upload this file");
	for (const value of ["first line\n第二行\n", localPath, " \t\n"]) {
		clipboardText = value;
		reads.length = 0;
		const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" });
		const result = await capturing;
		expect(result.response.ok).toBe(true);
		expect(result.value).toEqual({ kind: "text", text: value });
		expect(reads).toEqual(["image", "text"]);
		emptyImage = true;
	}
	expect(f.begins).toBe(0);
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).transfers).toEqual([]);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("clipboard images retain the PNG format requirement without falling back to text", async () => {
	let textReads = 0;
	const f = await fixture({ readClipboardImage: async () => ({ data: new Uint8Array([1]), mimeType: "image/jpeg" }), readClipboardText: async () => { textReads++; return "not a fallback"; } });
	const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" });
	expect((await capturing).value).toMatchObject({ code: "CLIPBOARD_IMAGE_FORMAT" });
	expect(textReads).toBe(0);
	expect(f.begins).toBe(0);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("dropped images are admitted as real file uploads independently of session binding", async () => {
	const f = await fixture();
	const path = join(f.root, "dropped.png");
	const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	await writeFile(path, bytes);
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [path] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	await f.attachment.promise;
	expect(await readFile(f.uploads.completed(f.identity.device.id, transfer.id).files[0]!.path)).toEqual(bytes);
	expect(await readFile(path)).toEqual(bytes);
});

test("empty clipboard reports no content without an approval or upload", async () => {
	let imageReads = 0;
	let textReads = 0;
	let clipboardText: string | null | undefined;
	const f = await fixture({ readClipboardImage: async () => { imageReads++; return undefined; }, readClipboardText: async () => { textReads++; return clipboardText; } });
	for (const value of [undefined, null, ""]) {
		clipboardText = value;
		const empty = f.api("/v1/captures/clipboard", { kind: "clipboard" });
		expect((await empty).value).toMatchObject({ code: "EMPTY_CLIPBOARD" });
	}
	expect([imageReads, textReads]).toEqual([3, 3]);
	expect(f.begins).toBe(0);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("disconnect during an image read discards late bytes without reading text or taking a snapshot", async () => {
	const entered = Promise.withResolvers<void>();
	const image = Promise.withResolvers<{ data: Uint8Array; mimeType: string }>();
	let textReads = 0;
	const f = await fixture({ readClipboardImage: () => { entered.resolve(); return image.promise; }, readClipboardText: async () => { textReads++; return "private text"; } });
	const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" });
	await entered.promise;
	await f.reconnect();
	expect((await capturing).response.ok).toBe(false);
	image.resolve({ data: new Uint8Array([137, 80, 78, 71]), mimeType: "image/png" });
	await f.api("/v1/state");
	expect(textReads).toBe(0);
	expect(f.begins).toBe(0);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("disconnect during a text read settles before its late result and never replays it", async () => {
	const entered = Promise.withResolvers<void>();
	const clipboardText = Promise.withResolvers<string>();
	const reads: string[] = [];
	const f = await fixture({ readClipboardImage: async () => { reads.push("image"); return null; }, readClipboardText: () => { reads.push("text"); entered.resolve(); return clipboardText.promise; } });
	const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" });
	await entered.promise;
	await f.reconnect();
	const result = await capturing;
	expect(result.response.ok).toBe(false);
	expect(result.value).not.toHaveProperty("text");
	clipboardText.resolve("private late result");
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.interactions).toEqual([]);
	expect(state.transfers).toEqual([]);
	expect(reads).toEqual(["image", "text"]);
	expect(f.begins).toBe(0);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("clipboard native reader failures propagate without fallback or upload", async () => {
	let failure: "image" | "text" = "image";
	const reads: string[] = [];
	const f = await fixture({
		readClipboardImage: async () => { reads.push("image"); if (failure === "image") throw new Error("Native clipboard image read failed"); return null; },
		readClipboardText: async () => { reads.push("text"); throw new Error("Native clipboard text read failed"); },
	});
	for (const reader of ["image", "text"] as const) {
		failure = reader;
		reads.length = 0;
		const result = await f.api("/v1/captures/clipboard", { kind: "clipboard" });
		expect(result.response.ok).toBe(false);
		expect(result.value).toEqual({ code: "CLIENT_REQUEST_FAILED", error: `Native clipboard ${reader} read failed` });
		expect(reads).toEqual(reader === "image" ? ["image"] : ["image", "text"]);
	}
	expect(f.begins).toBe(0);
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).interactions).toEqual([]);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("cancelling the local paste request discards its late image result without reading text", async () => {
	const entered = Promise.withResolvers<void>();
	const image = Promise.withResolvers<null>();
	let imageReads = 0;
	let textReads = 0;
	const f = await fixture({ readClipboardImage: () => { imageReads++; entered.resolve(); return image.promise; }, readClipboardText: async () => { textReads++; return "private text"; } });
	const controller = new AbortController();
	const capturing = f.api("/v1/captures/clipboard", { kind: "clipboard" }, controller.signal);
	const cancelled = capturing.then(() => false, () => true);
	await entered.promise;
	controller.abort();
	expect(await cancelled).toBe(true);
	await f.api("/v1/state");
	image.resolve(null);
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.connected).toBe(true);
	expect(state.interactions).toEqual([]);
	expect(state.transfers).toEqual([]);
	expect([imageReads, textReads]).toEqual([1, 0]);
	expect(f.begins).toBe(0);
	await expect(stat(join(f.root, "client", "captures"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("releasing a cancelled clipboard snapshot prevents a later upload", async () => {
	const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=", "base64");
	const f = await fixture({ readClipboardImage: async () => ({ data: bytes, mimeType: "image/png" }) });
	const destination = await f.resolveView();
	const capture = CaptureSchema.parse((await f.api("/v1/captures/clipboard", { kind: "clipboard" })).value);
	expect((await f.api("/v1/captures/release", { id: capture.id })).response.ok).toBe(true);
	expect((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value).toMatchObject({ code: "CAPTURE_MISSING" });
	expect(f.begins).toBe(0);
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).transfers).toEqual([]);
});

test("local HTTP is authenticated, rejects browser origins and preserves replacement control metadata", async () => {
	const f = await fixture();
	expect((await fetch(f.client.endpoint.url + "/v1/state")).status).toBe(401);
	expect((await fetch(f.client.endpoint.url + "/v1/state", { headers: { authorization: `Bearer ${f.client.endpoint.token}`, origin: "http://127.0.0.1" } })).status).toBe(401);
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.connected).toBe(true);
	expect(state.device.id).toBe(f.identity.device.id);
	expect(state.views).toEqual({});
	const control = join(f.root, "client", "client.json");
	expect(await readEndpoint(control)).toEqual(f.client.endpoint);
	if (process.platform !== "win32") expect((await stat(control)).mode & 0o777).toBe(0o600);
	const replacement: Endpoint = { url: "http://127.0.0.1:12345", token: "replacement-owned-metadata" };
	await writePrivateJson(control, replacement);
	await f.client.close();
	expect(await readEndpoint(control)).toEqual(replacement);
});

test("signed registration allows pending disposal but rejects execution before registration", async () => {
	let attempted = false;
	await fixture({ beforeRegister: async peer => {
		expect(await peer.request("context.close", { contextId: "offline-closed-context" })).toEqual({ ok: true });
		await expect(peer.request("execute", {})).rejects.toThrow("signed client registration");
		attempted = true;
	} });
	expect(attempted).toBe(true);
});

test("real tools mutate only their client files and duplicate invocation IDs remain rejected after reconnect", async () => {
	const f = await fixture();
	const target = join(f.root, "native 文件.txt");
	const invocation = f.invocation("write", { path: target, content: "first side effect" });
	const result = ToolResultSchema.parse(await f.peer.request("execute", invocation));
	expect(result.isError).not.toBe(true);
	expect(await readFile(target, "utf8")).toBe("first side effect");
	await writeFile(target, "human replacement");
	await f.peer.request("execute", f.invocation("eval", { language: "js", code: "globalThis.retainedAcrossReconnect = 42" }));
	const reconnected = await f.reconnect();
	await expect(reconnected.request("execute", invocation)).rejects.toThrow("cannot be replayed");
	expect(await readFile(target, "utf8")).toBe("human replacement");
	const retained = ToolResultSchema.parse(await reconnected.request("execute", f.invocation("eval", { language: "js", code: "display(retainedAcrossReconnect)" })));
	expect(text(retained)).toContain("42");
	const foreign = f.invocation("write", { path: target, content: "wrong device" });
	await expect(reconnected.request("execute", { ...foreign, target: { ...foreign.target, device: { ...foreign.target.device, id: "another-client" } } })).rejects.toThrow("another client");
	await expect(reconnected.request("capture", { kind: "clipboard" })).rejects.toThrow("Only native tool execution");
}, 90000);

test("without a live local UI, remote approval flags cannot authorize a native desktop prelude", async () => {
	const f = await fixture();
	// Native approval denies before opening a desktop backend. No real desktop is used.
	const result = ToolResultSchema.parse(await f.peer.request("execute", f.invocation("eval", { language: "js", code: "await computer.capabilities()", approved: true, timeout: 15 })));
	expect(result.isError).toBe(true);
	expect(text(result)).toMatch(/denied|approval/i);
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.interactions).toEqual([]);
	expect((await f.api("/v1/interactions/reply", { id: "invented", choice: "yes" })).response.ok).toBe(false);
}, 90000);

test("captured bytes and empty-file digests upload incrementally to the original unbound draft", async () => {
	const f = await fixture();
	const input = join(f.root, "selected 图.bin");
	const empty = join(f.root, "empty file.txt");
	const bytes = randomBytes(768 * 1024 + 19);
	await writeFile(input, bytes); await writeFile(empty, "");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input, empty] })).value);
	await writeFile(input, "later human content");
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	expect(transfer.source.id).toBe(f.identity.device.id);
	const receipt = await f.attachment.promise;
	await f.peer.request("context.close", { contextId: "attachment-reply-barrier" });
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.transfers[0]).toMatchObject({ id: transfer.id, phase: "ready", bytesSent: bytes.length, totalBytes: bytes.length });
	const imported = f.uploads.completed(f.identity.device.id, transfer.id);
	expect(imported.sessionId).toBe(destination.expectedSessionId);
	expect(imported.draftToken).toBe(destination.expectedDraftToken);
	expect(await readFile(imported.files[0]!.path)).toEqual(bytes);
	expect(imported.files[1]!.sha256).toBe(createHash("sha256").digest("hex"));
	expect(f.chunkLengths.length).toBeGreaterThan(1);
	expect(f.chunkLengths.every(size => size > 0 && size <= 256 * 1024)).toBe(true);
	f.peer.notify("intent.finished", { id: receipt.id, viewId: destination.viewId, kind: "attach", error: "Native handoff outcome unknown; do not retry" });
	await f.peer.request("context.close", { contextId: "finished-event-barrier" });
	const failed = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
	expect(failed.phase).toBe("failed"); expect(failed.error).toContain("outcome unknown");
	expect(await readFile(input, "utf8")).toBe("later human content");
	expect(await readFile(imported.files[0]!.path)).toEqual(bytes);
});

for (const replacement of [
	{ name: "survives a same-draft handshake refresh", sessionId: "conversation", draftToken: "draft", allowed: true },
	{ name: "rejects a replacement conversation during initialization", sessionId: "another-conversation", draftToken: "draft", allowed: false },
	{ name: "rejects a replacement draft during initialization", sessionId: "conversation", draftToken: "another-draft", allowed: false },
	{ name: "rejects a replacement channel with the same conversation and draft", sessionId: "conversation", draftToken: "draft", destinationId: "replacement-destination", allowed: false },
]) {
	test(`admitted upload ${replacement.name}`, async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const f = await fixture({ beforeBegin: async () => { entered.resolve(); await release.promise; } });
		cleanup.push(async () => { release.resolve(); });
		const input = join(f.root, "admitted file.txt");
		const bytes = Buffer.from("original destination bytes\n");
		await writeFile(input, bytes);
		const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
		const original = await f.resolveView();
		const starting = f.api("/v1/transfers", { ...original, captureId: capture.id });
		try {
			await entered.promise;
			const refreshed = await f.resolveView(original.viewId, replacement.sessionId, replacement.draftToken, "destinationId" in replacement ? replacement.destinationId : undefined);
			expect(refreshed.expectedResolveIntentId).not.toBe(original.expectedResolveIntentId);
			release.resolve();
			const result = await starting;
			if (replacement.allowed) {
				expect(result.response.ok).toBe(true);
				const transfer = TransferSchema.parse(result.value);
				await f.attachment.promise;
				await f.peer.request("context.close", { contextId: "refreshed-upload-barrier" });
				const imported = f.uploads.completed(f.identity.device.id, transfer.id);
				expect(imported.sessionId).toBe(original.expectedSessionId);
				expect(imported.draftToken).toBe(original.expectedDraftToken);
				expect(await readFile(imported.files[0]!.path)).toEqual(bytes);
				expect(UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]).toMatchObject({ id: transfer.id, phase: "ready", bytesSent: bytes.length });
			} else {
				expect(result.response.status).toBe(400);
				expect(result.value).toMatchObject({ code: "DESTINATION_CHANGED" });
				const cancelled = await f.cancelled.promise;
				expect(UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]).toMatchObject({ id: cancelled, phase: "failed" });
				expect(() => f.uploads.completed(f.identity.device.id, cancelled)).toThrow();
			}
			expect(await readFile(input)).toEqual(bytes);
		} finally { release.resolve(); await starting; }
	});
}

test("stale captured resolve IDs fail before upload and capture release never deletes originals", async () => {
	const f = await fixture();
	const input = join(f.root, "selected.txt"); await writeFile(input, "keep original");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const old = await f.resolveView(); await f.resolveView();
	const rejected = await f.api("/v1/transfers", { ...old, captureId: capture.id });
	expect(rejected.response.ok).toBe(false); expect(f.begins).toBe(0);
	expect((await f.api("/v1/captures/release", { id: capture.id })).response.ok).toBe(true);
	expect(await readFile(input, "utf8")).toBe("keep original");
	const current = await f.resolveView();
	expect((await f.api("/v1/transfers", { ...current, captureId: capture.id })).response.ok).toBe(false);
});

test("destination changes cancel only the owned partial upload before attachment", async () => {
	const chunkStarted = Promise.withResolvers<void>();
	const f = await fixture({ beforeChunk: async context => {
		chunkStarted.resolve();
		const aborted = Promise.withResolvers<void>();
		if (context.signal.aborted) return;
		context.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
	} });
	const input = join(f.root, "selected.bin"); await writeFile(input, randomBytes(300000));
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	await chunkStarted.promise;
	await f.resolveView(destination.viewId, "different-conversation", "different-draft");
	expect(await f.cancelled.promise).toBe(transfer.id);
	await f.peer.request("context.close", { contextId: "cancel-reply-barrier" });
	const item = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
	expect(["failed", "cancelled"]).toContain(item.phase);
	expect((await readdir(join(f.root, "imports"))).some(name => name.startsWith(transfer.id))).toBe(false);
	expect((await stat(input)).size).toBe(300000);
});

test("remote checksum mismatches never produce an attach intent or ready UI", async () => {
	const f = await fixture({ corruptDigest: true });
	const input = join(f.root, "selected.bin"); await writeFile(input, randomBytes(100));
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	expect(await f.cancelled.promise).toBe(transfer.id);
	await f.peer.request("context.close", { contextId: "checksum-failure-barrier" });
	const item = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
	expect(item.phase).toBe("failed"); expect(item.error).toContain("verification");
});

test("native background completion keeps its original invocation after a transport-only reconnect", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<Response>();
	const entered = Promise.withResolvers<void>();
	const fixtureServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { entered.resolve(); return gate.promise; } });
	cleanup.push(async () => { gate.resolve(new Response("released")); await fixtureServer.stop(true); });
	const script = join(f.root, "background-fixture.ts");
	await writeFile(script, `await fetch("http://127.0.0.1:${fixtureServer.port}/"); console.log("owned-background-completion");`);
	const command = `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} ${JSON.stringify(script.replaceAll("\\", "/"))}`;
	const call = f.invocation("bash", { command, async: true, timeout: 30 });
	const result = ToolResultSchema.parse(await f.peer.request("execute", call));
	expect(result.isError).not.toBe(true);
	await entered.promise;
	await f.reconnect();
	gate.resolve(new Response("release"));
	const completion = await f.background.promise;
	expect(completion.requestId).toBe(call.target.requestId);
	expect(text(completion.result)).toContain("owned-background-completion");
	expect(f.resultOrder.indexOf("result")).toBeLessThan(f.resultOrder.indexOf("background"));
}, 90000);

test("service stays available offline and does not queue local intents", async () => {
	const root = await mkdtemp(join(tmpdir(), "client-offline-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("unused") });
	const remote = { url: `http://127.0.0.1:${reservation.port}`, token: randomBytes(32).toString("hex") };
	await reservation.stop(true);
	const identity = await loadClientIdentity(join(root, "identity"), { name: "Offline synthetic client" });
	const client = await startClientService({ identity, stateDir: join(root, "client"), serverName: "Unavailable server", connection: { kind: "loopback", endpoint: remote } });
	cleanup.push(() => client.close());
	const headers = { authorization: `Bearer ${client.endpoint.token}`, "content-type": "application/json" };
	const state = UiStateSchema.parse(await (await fetch(client.endpoint.url + "/v1/state", { headers })).json());
	expect(state.connected).toBe(false);
	const intent = await fetch(client.endpoint.url + "/v1/intents", { method: "POST", headers, body: JSON.stringify({ kind: "resolve", viewId: "offline-view", destinationId: "offline-destination" }) });
	expect(intent.status).toBe(503);
	const controller = new AbortController();
	const aborted = client.waitForConnection(controller.signal);
	controller.abort(new Error("fixture connection wait cancelled"));
	await expect(aborted).rejects.toThrow("fixture connection wait cancelled");
	const closingWait = client.waitForConnection().catch((error: unknown) => error);
	await client.close();
	expect(await closingWait).toMatchObject({ code: "CLIENT_CLOSED" });
	await expect(client.waitForConnection()).rejects.toMatchObject({ code: "CLIENT_CLOSED" });
	await expect(readEndpoint(join(root, "client", "client.json"))).rejects.toMatchObject({ code: "BRIDGE_UNAVAILABLE" });
});

test("verified attachment completion becomes attached without removing source or referenced remote bytes", async () => {
	const f = await fixture();
	const input = join(f.root, "attachment.txt"); await writeFile(input, "draft-only attachment");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	const receipt = await f.attachment.promise;
	await f.peer.request("context.close", { contextId: "attachment-ready-barrier" });
	f.peer.notify("intent.finished", { id: receipt.id, viewId: destination.viewId, kind: "attach" });
	await f.peer.request("context.close", { contextId: "attachment-completed-barrier" });
	const item = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
	expect(item.phase).toBe("attached");
	expect((await f.api("/v1/transfers/cancel", { id: transfer.id })).response.ok).toBe(false);
	const remote = f.uploads.completed(f.identity.device.id, transfer.id).files[0]!.path;
	await f.client.close();
	expect(await readFile(input, "utf8")).toBe("draft-only attachment");
	expect(await readFile(remote, "utf8")).toBe("draft-only attachment");
});

test("releasing an uploading capture cancels its own remote partial and preserves selected originals", async () => {
	const entered = Promise.withResolvers<void>();
	const f = await fixture({ beforeChunk: async context => {
		entered.resolve();
		const aborted = Promise.withResolvers<void>();
		if (context.signal.aborted) return;
		context.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
	} });
	const input = join(f.root, "cancelled selection.bin"); await writeFile(input, randomBytes(100));
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	await entered.promise;
	expect((await f.api("/v1/captures/release", { id: capture.id })).response.ok).toBe(true);
	expect(await f.cancelled.promise).toBe(transfer.id);
	const item = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
	expect(item.phase).toBe("cancelled");
	expect((await stat(input)).size).toBe(100);
	expect((await readdir(join(f.root, "imports"))).some(name => name.startsWith(transfer.id))).toBe(false);
});

test("broker instance changes dispose old native contexts and invalidate resolved drafts before readiness", async () => {
	const f = await fixture();
	await f.peer.request("execute", f.invocation("eval", { language: "js", code: "globalThis.oldBrokerState = 91" }));
	const input = join(f.root, "restart selection.txt"); await writeFile(input, "preserve original");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	await f.attachment.promise;
	await f.peer.request("context.close", { contextId: "ready-receipt-barrier" });
	const reconnected = await f.reconnect(true);
	const state = UiStateSchema.parse((await f.api("/v1/state")).value);
	expect(state.connected).toBe(true); expect(state.views).toEqual({});
	expect(state.transfers[0]).toMatchObject({ id: transfer.id, phase: "failed" });
	expect(state.transfers[0]!.error).toContain("broker restarted");
	const fresh = ToolResultSchema.parse(await reconnected.request("execute", f.invocation("eval", { language: "js", code: "display(typeof oldBrokerState)" })));
	expect(text(fresh)).toContain("undefined");
	expect(await readFile(input, "utf8")).toBe("preserve original");
}, 90000);

test("too-late cancellation stays uncertain across repeated clicks and later accepts confirmed handoff", async () => {
	const f = await fixture({ cancelTooLate: true });
	const input = join(f.root, "already claimed.txt"); await writeFile(input, "retain verified asset");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	const destination = await f.resolveView();
	const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...destination, captureId: capture.id })).value);
	const receipt = await f.attachment.promise;
	await f.peer.request("context.close", { contextId: "claim-result-barrier" });
	for (let attempt = 0; attempt < 2; attempt++) {
		const cancellation = await f.api("/v1/transfers/cancel", { id: transfer.id });
		expect(cancellation.response.ok).toBe(false);
		const item = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
		expect(item.phase).toBe("failed"); expect(item.error).toContain("uncertain");
	}
	f.peer.notify("intent.finished", { id: receipt.id, viewId: destination.viewId, kind: "attach" });
	await f.peer.request("context.close", { contextId: "late-handoff-confirmation" });
	const confirmed = UiStateSchema.parse((await f.api("/v1/state")).value).transfers[0]!;
	expect(confirmed.phase).toBe("attached"); expect(confirmed.error).toBeUndefined();
	const imported = f.uploads.completed(f.identity.device.id, transfer.id);
	expect(await readFile(imported.files[0]!.path, "utf8")).toBe("retain verified asset");
});

test("closing during a pending WebSocket handshake aborts the owned connection without waiting for the peer", async () => {
	const root = await mkdtemp(join(tmpdir(), "client-pending-handshake-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<Response>();
	const remote = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { entered.resolve(); return release.promise; } });
	cleanup.push(async () => { release.resolve(new Response("handshake ended", { status: 503 })); await remote.stop(true); });
	const identity = await loadClientIdentity(join(root, "identity"), { name: "Handshake fixture" });
	const client = await startClientService({ identity, stateDir: join(root, "client"), serverName: "Pending server", connection: { kind: "loopback", endpoint: { url: `http://127.0.0.1:${remote.port}`, token: randomBytes(32).toString("hex") } } });
	cleanup.push(() => client.close());
	await entered.promise;
	const connection = client.waitForConnection().catch((error: unknown) => error);
	await client.close();
	expect(await connection).toMatchObject({ code: "CLIENT_CLOSED" });
	await expect(readEndpoint(join(root, "client", "client.json"))).rejects.toMatchObject({ code: "BRIDGE_UNAVAILABLE" });
	// The remote handshake was deliberately still pending throughout close().
	release.resolve(new Response("released after client shutdown", { status: 503 }));
});

test("registered broker generation rejects retired view/state events and resets revision ordering", async () => {
	const f = await fixture();
	const destination = await f.resolveView();
	const oldView = UiStateSchema.parse((await f.api("/v1/state")).value).views[destination.viewId]!;
	const selected = { ...oldView.state, binding: { ...oldView.state.binding, clientIds: [f.identity.device.id], revision: 5 } };
	f.peer.notify("state", { sessionId: oldView.sessionId, state: selected });
	await f.peer.request("context.close", { contextId: "selected-state-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views[destination.viewId]!.state).toEqual(selected);
	f.peer.notify("state", { sessionId: oldView.sessionId, state: oldView.state });
	await f.peer.request("context.close", { contextId: "stale-revision-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views[destination.viewId]!.state).toEqual(selected);
	const replacement = await f.reconnect(true);
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views).toEqual({});
	await f.resolveView();
	const freshView = UiStateSchema.parse((await f.api("/v1/state")).value).views[destination.viewId]!;
	expect(freshView.state.serverInstance).not.toBe(oldView.state.serverInstance);
	expect(freshView.state.binding).toMatchObject({ clientIds: [], revision: 0 });
	// Even a late payload on the current channel must belong to its signed registration.
	replacement.notify("state", { sessionId: oldView.sessionId, state: selected });
	replacement.notify("view.resolved", { ...freshView, state: selected });
	await replacement.request("context.close", { contextId: "retired-generation-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views[destination.viewId]).toEqual(freshView);
	const next = { ...freshView.state, binding: { ...freshView.state.binding, clientIds: [f.identity.device.id], revision: 1 } };
	replacement.notify("state", { sessionId: freshView.sessionId, state: next });
	await replacement.request("context.close", { contextId: "replacement-state-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views[destination.viewId]!.state).toEqual(next);
}, 30000);

test("resolve events before receipts preserve their destination and intervening authoritative binding state", async () => {
	let early = false;
	let template: z.infer<typeof UiStateSchema>["views"][string] | undefined;
	const f = await fixture({ beforeIntentReceipt: async (peer, input, receipt) => {
		if (!early || input.kind !== "resolve" || !template) return;
		const view = { ...template, viewId: input.viewId, destinationId: input.destinationId, resolveIntentId: receipt.id };
		peer.notify("view.resolved", view);
		peer.notify("state", { sessionId: view.sessionId, state: { ...view.state, binding: { ...view.state.binding, revision: 3 } } });
		peer.notify("intent.finished", { id: receipt.id, viewId: input.viewId, kind: "resolve" });
		await peer.request("context.close", { contextId: "early-resolve-delivery-barrier" });
	} });
	const base = await f.resolveView("base-view");
	template = UiStateSchema.parse((await f.api("/v1/state")).value).views[base.viewId]!;
	early = true;
	const result = await f.api("/v1/intents", { kind: "resolve", viewId: "early-view", destinationId: "directed-target" });
	expect(result.response.ok).toBe(true);
	const receipt = ReceiptSchema.parse(result.value);
	const view = UiStateSchema.parse((await f.api("/v1/state")).value).views["early-view"]!;
	expect(view).toMatchObject({ destinationId: "directed-target", resolveIntentId: receipt.id, state: { binding: { revision: 3 } } });
	const input = join(f.root, "early-resolve.txt"); await writeFile(input, "captured bytes");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	expect((await f.api("/v1/transfers", { viewId: view.viewId, captureId: capture.id, expectedSessionId: view.sessionId, expectedDraftToken: view.draftToken, expectedResolveIntentId: receipt.id })).response.ok).toBe(true);
	await f.attachment.promise;
});

test("out-of-order resolve receipts and late duplicate events cannot retarget the latest local view", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let template: z.infer<typeof UiStateSchema>["views"][string] | undefined;
	let oldView: z.infer<typeof UiStateSchema>["views"][string] | undefined;
	const f = await fixture({ beforeIntentReceipt: async (peer, input, receipt) => {
		if (!template || input.kind !== "resolve") return;
		const view = { ...template, viewId: input.viewId, destinationId: input.destinationId, resolveIntentId: receipt.id };
		peer.notify("view.resolved", view);
		if (input.destinationId === "slow-target") { oldView = view; entered.resolve(); await release.promise; }
	} });
	cleanup.push(async () => { release.resolve(); });
	const base = await f.resolveView("base-view");
	template = UiStateSchema.parse((await f.api("/v1/state")).value).views[base.viewId]!;
	const slow = f.api("/v1/intents", { kind: "resolve", viewId: "racing-view", destinationId: "slow-target" });
	await entered.promise;
	const latest = ReceiptSchema.parse((await f.api("/v1/intents", { kind: "resolve", viewId: "racing-view", destinationId: "latest-target" })).value);
	release.resolve(); await slow;
	f.peer.notify("view.resolved", oldView);
	await f.peer.request("context.close", { contextId: "late-resolution-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views["racing-view"]).toMatchObject({ destinationId: "latest-target", resolveIntentId: latest.id });
});

test("a draft revoked before its resolve receipt never regains upload admission", async () => {
	let template: z.infer<typeof UiStateSchema>["views"][string] | undefined;
	let revoked: z.infer<typeof UiStateSchema>["views"][string] | undefined;
	const f = await fixture({ beforeIntentReceipt: async (peer, input, receipt) => {
		if (!template || input.kind !== "resolve") return;
		revoked = { ...template, viewId: input.viewId, destinationId: input.destinationId, resolveIntentId: receipt.id };
		peer.notify("view.resolved", revoked);
		peer.notify("intent.finished", { id: receipt.id, viewId: input.viewId, kind: "resolve" });
		peer.notify("view.revoked", { viewId: input.viewId, destinationId: input.destinationId, resolveIntentId: receipt.id });
		await peer.request("context.close", { contextId: "early-revocation-barrier" });
	} });
	const base = await f.resolveView("base-view");
	template = UiStateSchema.parse((await f.api("/v1/state")).value).views[base.viewId]!;
	const receipt = ReceiptSchema.parse((await f.api("/v1/intents", { kind: "resolve", viewId: "revoked-view", destinationId: "revoked-target" })).value);
	f.peer.notify("view.resolved", revoked);
	await f.peer.request("context.close", { contextId: "duplicate-revocation-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).views["revoked-view"]).toBeUndefined();
	const input = join(f.root, "revoked.txt"); await writeFile(input, "never upload");
	const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
	expect((await f.api("/v1/transfers", { viewId: "revoked-view", captureId: capture.id, expectedSessionId: template.sessionId, expectedDraftToken: template.draftToken, expectedResolveIntentId: receipt.id })).value).toMatchObject({ code: "DESTINATION_CHANGED" });
	expect(f.begins).toBe(0);
});

for (const error of [undefined, "Native draft rejected this attachment"]) {
	test(`attachment completion before its receipt is retained exactly once (${error ? "failure" : "success"})`, async () => {
		const f = await fixture({ beforeIntentReceipt: async (peer, input, receipt) => {
			if (input.kind !== "attach") return;
			peer.notify("intent.finished", { id: receipt.id, viewId: input.viewId, kind: "attach", ...(error ? { error } : {}) });
			await peer.request("context.close", { contextId: "early-attachment-barrier" });
		} });
		const input = join(f.root, "early-attachment.txt"); await writeFile(input, "verified native handoff");
		const capture = CaptureSchema.parse((await f.api("/v1/captures", { kind: "files", paths: [input] })).value);
		const view = await f.resolveView();
		const transfer = TransferSchema.parse((await f.api("/v1/transfers", { ...view, captureId: capture.id })).value);
		const receipt = await f.attachment.promise;
		await f.peer.request("context.close", { contextId: "early-receipt-barrier" });
		const state = UiStateSchema.parse((await f.api("/v1/state")).value);
		expect(state.transfers.find(item => item.id === transfer.id)?.phase).toBe(error ? "failed" : "attached");
		expect(state.transfers.find(item => item.id === transfer.id)?.error).toBe(error);
		f.peer.notify("intent.finished", { id: receipt.id, viewId: view.viewId, kind: "attach", ...(error ? {} : { error: "duplicate must not overwrite success" }) });
		await f.peer.request("context.close", { contextId: "duplicate-finish-barrier" });
		expect(UiStateSchema.parse((await f.api("/v1/state")).value).transfers.find(item => item.id === transfer.id)?.phase).toBe(error ? "failed" : "attached");
		expect(await readFile(f.uploads.completed(f.identity.device.id, transfer.id).files[0]!.path, "utf8")).toBe("verified native handoff");
	});
}

for (const kind of ["bind", "paste"] as const) for (const early of [true, false]) {
	test(`${kind} outcome is correlated once when completion is ${early ? "before" : "after"} the receipt`, async () => {
		const failure = `Native ${kind} rejected the captured draft`;
		const f = await fixture({ beforeIntentReceipt: async (peer, input, receipt) => {
			if (input.kind !== kind || !early) return;
			peer.notify("intent.finished", { id: "unadmitted-early-id", viewId: input.viewId, kind, error: "not our receipt" });
			peer.notify("intent.finished", { id: receipt.id, viewId: input.viewId, kind, error: failure });
			await peer.request("context.close", { contextId: "early-outcome-barrier" });
		} });
		const view = await f.resolveView();
		const input = { kind, viewId: view.viewId, sessionId: view.expectedSessionId, draftToken: view.expectedDraftToken, ...(kind === "bind" ? { clientIds: [], expectedRevision: 0 } : { text: "never submit" }) };
		const receipt = ReceiptSchema.parse((await f.api("/v1/intents", input)).value);
		if (!early) {
			f.peer.notify("intent.finished", { id: receipt.id, viewId: "wrong-view", kind, error: "foreign finish" });
			await f.peer.request("context.close", { contextId: "wrong-outcome-barrier" });
			expect(UiStateSchema.parse((await f.api("/v1/state")).value).outcomes.some(item => item.id === receipt.id)).toBe(false);
			f.peer.notify("intent.finished", { id: receipt.id, viewId: view.viewId, kind, error: failure });
		}
		await f.peer.request("context.close", { contextId: "outcome-receipt-barrier" });
		const outcome = { id: receipt.id, viewId: view.viewId, kind, error: failure };
		expect(UiStateSchema.parse((await f.api("/v1/state")).value).outcomes).toContainEqual(outcome);
		f.peer.notify("intent.finished", { id: receipt.id, viewId: view.viewId, kind });
		f.peer.notify("intent.finished", { id: "unadmitted-late-id", viewId: view.viewId, kind });
		await f.peer.request("context.close", { contextId: "duplicate-outcome-barrier" });
		const outcomes = UiStateSchema.parse((await f.api("/v1/state")).value).outcomes;
		expect(outcomes.filter(item => item.id === receipt.id)).toEqual([outcome]);
		expect(outcomes.some(item => item.id.startsWith("unadmitted-"))).toBe(false);
	});
}

test("unconfirmed intent outcomes survive disconnect without replay or late success rewriting uncertainty", async () => {
	let requests = 0;
	const f = await fixture({ beforeIntentReceipt: async (_peer, input) => { if (input.kind === "paste") requests++; } });
	const view = await f.resolveView();
	const receipt = ReceiptSchema.parse((await f.api("/v1/intents", { kind: "paste", viewId: view.viewId, sessionId: view.expectedSessionId, draftToken: view.expectedDraftToken, text: "captured text" })).value);
	const current = await f.reconnect();
	const before = UiStateSchema.parse((await f.api("/v1/state")).value).outcomes.find(item => item.id === receipt.id)!;
	expect(before).toMatchObject({ id: receipt.id, kind: "paste", viewId: view.viewId });
	expect(before.error).toContain("unknown");
	current.notify("intent.finished", { id: receipt.id, viewId: view.viewId, kind: "paste" });
	await current.request("context.close", { contextId: "post-disconnect-outcome-barrier" });
	expect(UiStateSchema.parse((await f.api("/v1/state")).value).outcomes.find(item => item.id === receipt.id)).toEqual(before);
	expect(requests).toBe(1);
}, 30000);

test("completed intent outcome history is bounded without dropping pending receipt correlation", async () => {
	const f = await fixture({ beforeIntentReceipt: async (peer, input, receipt) => {
		if (input.kind !== "paste") return;
		peer.notify("intent.finished", { id: receipt.id, viewId: input.viewId, kind: input.kind });
	} });
	const view = await f.resolveView();
	const ids: string[] = [];
	for (let index = 0; index < 260; index++) ids.push(ReceiptSchema.parse((await f.api("/v1/intents", { kind: "paste", viewId: view.viewId, sessionId: view.expectedSessionId, draftToken: view.expectedDraftToken, text: `capture ${index}` })).value).id);
	await f.peer.request("context.close", { contextId: "bounded-outcomes-barrier" });
	const outcomes = UiStateSchema.parse((await f.api("/v1/state")).value).outcomes;
	expect(outcomes).toHaveLength(256);
	expect(outcomes.map(item => item.id)).toEqual(ids.slice(-256));
	expect(outcomes.every(item => item.error === undefined)).toBe(true);
}, 30000);
