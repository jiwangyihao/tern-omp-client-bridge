// SPDX-License-Identifier: MPL-2.0
import { loadBrokerProofKey, provisionBrokerProofKey } from "../../src/broker-proof-key.ts";
import { type ClientResumePlan } from "../../src/route-grant.ts";
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerWebSocket } from "bun";
import { z } from "zod";
import { startClientService, type ClientService } from "../../src/client.ts";
import { approveClientPaths, disableClientPaths, loadClientPaths, setClientPathsPaused } from "../../src/client-paths.ts";
import type { ClientConnection } from "../../src/client-transport.ts";
import { loadClientIdentity, verifyIdentity, writePrivateJson } from "../../src/config.ts";
import { BrokerPathProof, PATH_PROOF_CAPABILITY } from "../../src/path-proof.ts";
import { BridgeError, type ExecuteRequest } from "../../src/protocol.ts";
import { CaptureResultSchema, DeviceDescriptorSchema, LocalUiStateSchema, ToolResultSchema, UiIntentReceiptSchema, UiIntentSchema } from "../../src/schemas.ts";
import { shellArgument } from "../../src/setup-remote.ts";
import { RpcPeer } from "../../src/wire.ts";

// This is a POSIX SSH-process substitute, not OpenSSH/host-key platform coverage.
// The exact approved host/relay argv, real route policy, cryptography, Client and
// native OMP runtime remain in use; the subprocess only forwards loopback frames.
const localTest = test.skipIf(process.platform === "win32");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	const failures: unknown[] = [];
	for (const close of cleanup.splice(0).reverse()) { try { await close(); } catch (error) { failures.push(error); } }
	if (failures.length) throw new AggregateError(failures, "Client admission fixture cleanup failed");
}, 20_000);

type Route = "original" | "candidate-a" | "candidate-b";
type Mode = "proof" | "legacy" | "forged-signature" | "malformed-capabilities" | "malformed-protocol";
interface Behavior {
	mode: Mode;
	beforeChallenge?: (channel: Channel) => Promise<void>;
	beforeProofReply?: (channel: Channel, method: string) => Promise<void>;
	beforeRegister?: (channel: Channel) => Promise<void>;
	beforeBusiness?: (channel: Channel, method: string, body: unknown) => Promise<void>;
}
interface SocketData { route: Route; channel?: Channel }
interface Channel {
	id: number;
	route: Route;
	instance: string;
	mode: Mode;
	peer: RpcPeer;
	socket: ServerWebSocket<SocketData>;
	requests: string[];
	purpose?: "probe" | "register";
	registered: boolean;
	closed: boolean;
	samples: number;
	failure?: Error;
}
const RegisterInput = z.object({ device: DeviceDescriptorSchema, publicKey: z.string(), signature: z.string(), pathProof: z.string().optional() });
const RegisterReply = z.object({ device: DeviceDescriptorSchema, serverName: z.string(), serverInstance: z.string() });
const Purpose = z.object({ transcript: z.object({ purpose: z.enum(["probe", "register"]) }) });

function hostKey(): string {
	const key = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
	return "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.from(key.x!, "base64url")]).toString("base64");
}

async function fixture(options: { mode?: Mode; secondAlias?: boolean; optionalManifest?: "invalid" } = {}) {
	const root = await mkdtemp(join(tmpdir(), "client-path-admission-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const pluginData = join(root, "plugin");
	const stateDir = join(root, "client");
	const relayRoot = join(root, "broker");
	await mkdir(pluginData, { mode: 0o700 });
	await mkdir(join(root, ".omp"));
	await writeFile(join(root, ".omp", "config.yml"), Bun.YAML.stringify({
		tools: { approvalMode: "yolo", approval: { read: "allow", write: "allow", edit: "allow", grep: "allow", glob: "allow", bash: "allow", eval: "allow", computer: "prompt", browser: "prompt" } },
		eval: { js: true, py: true }, computer: { enabled: true }, browser: { enabled: true },
	}));
	const identity = await loadClientIdentity(stateDir, { name: "Admission owner" });
	const brokerPublicKey = await provisionBrokerProofKey(relayRoot);
	const brokerKey = (await loadBrokerProofKey(relayRoot))!;
	const packageRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
	const host = "approved-original";
	const remoteCommand = [process.execPath, join(packageRoot, "src", "cli.ts"), "relay", "--state-dir", relayRoot].map(shellArgument).join(" ");
	const plan: ClientResumePlan = {
		schema: 1, kind: "client-resume", host, remoteCommand, stateDir, controlFile: join(stateDir, "client.json"),
		packageRoot, runtime: process.execPath, deviceId: identity.device.id, packageDigest: "a".repeat(64),
	};
	await writePrivateJson(join(pluginData, "client-resume.json"), plan);
	const paths = [{ id: "candidate-a", ipv4: "127.0.0.2", port: 2222, group: "group-a", priority: 0 }];
	if (options.secondAlias) paths.push({ id: "candidate-b", ipv4: "127.0.0.3", port: 2222, group: "group-b", priority: 1 });
	await approveClientPaths(pluginData, { brokerPublicKey, sshHostKey: hostKey(), paths });

	const tokens: Record<Route, string> = { original: randomBytes(32).toString("hex"), "candidate-a": randomBytes(32).toString("hex"), "candidate-b": randomBytes(32).toString("hex") };
	const behaviors: Record<Route, Behavior> = {
		original: { mode: options.mode ?? "proof" }, "candidate-a": { mode: options.mode ?? "proof" }, "candidate-b": { mode: options.mode ?? "proof" },
	};
	let instance = crypto.randomUUID();
	let active: Channel | undefined;
	const channels: Channel[] = [];
	const observers = new Set<() => void>();
	const publish = () => { for (const wake of [...observers]) wake(); };
	function until<T>(read: () => T | undefined, description: string, timeoutMs = 15_000): Promise<T> {
		const found = read();
		if (found !== undefined) return Promise.resolve(found);
		const result = Promise.withResolvers<T>();
		const signal = AbortSignal.timeout(timeoutMs);
		const abort = () => result.reject(new Error(`Admission fixture timed out: ${description}`));
		const wake = () => { const value = read(); if (value !== undefined) result.resolve(value); };
		observers.add(wake); signal.addEventListener("abort", abort, { once: true }); wake();
		return result.promise.finally(() => { observers.delete(wake); signal.removeEventListener("abort", abort); });
	}
	const server = Bun.serve<SocketData>({ hostname: "127.0.0.1", port: 0, fetch(request, server) {
		const route = (Object.keys(tokens) as Route[]).find(route => request.headers.get("authorization") === `Bearer ${tokens[route]}`);
		if (!route || request.headers.has("origin")) return new Response("unauthorized", { status: 401 });
		if (new URL(request.url).pathname === "/v1/connect" && server.upgrade(request, { data: { route } })) return;
		return new Response("not found", { status: 404 });
	}, websocket: {
		open(socket) {
			const nonce = randomBytes(32).toString("base64url");
			const generation = instance;
			const behavior = behaviors[socket.data.route];
			const proof = new BrokerPathProof(brokerKey, nonce, generation, relayRoot);
			const peer = new RpcPeer(frame => {
				socket.send(JSON.stringify(frame));
				if (frame.kind === "result" && frame.ok && RegisterReply.safeParse(frame.body).success) {
					channel.registered = true; publish();
				}
			}, async (method, body) => {
				channel.requests.push(method);
				if (method === "path.prove") channel.purpose = Purpose.parse(body).transcript.purpose;
				publish();
				if (method.startsWith("path.")) {
					await behavior.beforeProofReply?.(channel, method);
					if (method === "path.prove") {
						const reply = proof.begin(body);
						return behavior.mode === "forged-signature" ? { ...reply, signature: Buffer.alloc(64).toString("base64") } : reply;
					}
					if (method === "path.confirm") return proof.confirm(body);
					if (method === "path.ready") return proof.ready(body);
					if (method === "path.sample") { const reply = proof.sample(body); channel.samples++; publish(); return reply; }
				}
				if (method !== "register") {
					if (!channel.registered) throw new BridgeError("NOT_REGISTERED", "Business request preceded registration");
					await behavior.beforeBusiness?.(channel, method, body);
					if (method === "ui.intent") { UiIntentSchema.parse(body); return { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 }; }
					throw new BridgeError("UNSUPPORTED_METHOD", method);
				}
				const input = RegisterInput.parse(body);
				if (!verifyIdentity(nonce, input.device, input.publicKey, input.signature)) throw new BridgeError("INVALID_IDENTITY", "Invalid device proof");
				if (active && active !== channel && !active.closed) throw new BridgeError("DUPLICATE_CLIENT", "The original owner remains active");
				const scope = input.pathProof !== undefined || channel.purpose ? proof.consume(input.device, input.pathProof) : undefined;
				active = channel;
				try { await behavior.beforeRegister?.(channel); }
				catch (error) { if (active === channel) active = undefined; throw error; }
				return { device: input.device, serverName: "Admission fixture", serverInstance: generation, ...(scope ? { pathProof: scope } : {}) };
			});
			const channel: Channel = { id: channels.length + 1, route: socket.data.route, instance: generation, mode: behavior.mode, peer, socket, requests: [], registered: false, closed: false, samples: 0 };
			socket.data.channel = channel; channels.push(channel); publish();
			void (async () => {
				await behavior.beforeChallenge?.(channel);
				let challenge: unknown = proof.challenge();
				if (behavior.mode === "legacy") challenge = { nonce };
				if (behavior.mode === "malformed-capabilities") challenge = { ...proof.challenge(), capabilities: PATH_PROOF_CAPABILITY };
				if (behavior.mode === "malformed-protocol") challenge = { ...proof.challenge(), protocol: 2 };
				peer.notify("challenge", challenge);
			})().catch(error => { channel.failure = error instanceof Error ? error : new Error(String(error)); publish(); socket.close(); });
		},
		message(socket, raw) {
			try { socket.data.channel!.peer.receive(JSON.parse(typeof raw === "string" ? raw : raw.toString())); }
			catch (error) { socket.data.channel!.failure = error instanceof Error ? error : new Error(String(error)); socket.close(); }
		},
		close(socket) {
			const channel = socket.data.channel;
			if (!channel) return;
			channel.closed = true; channel.peer.close(); if (active === channel) active = undefined; publish();
		},
	} });
	cleanup.push(async () => { for (const channel of channels) channel.socket.terminate(); await server.stop(true); });

	const bridge = join(root, "synthetic-ssh.ts");
	const config = join(root, "ssh-fixture.json");
	await writePrivateJson(config, { host, remoteCommand, url: `ws://127.0.0.1:${server.port}/v1/connect`, tokens });
	await writeFile(bridge, `import { JsonLineDecoder } from ${JSON.stringify(new URL("../../src/wire.ts", import.meta.url).href)};
const config = await Bun.file(process.argv[2]).json();
const args = process.argv.slice(3);
if (args[0] === "-G") {
  if (args.at(-2) !== config.host || args.at(-1) !== config.remoteCommand) throw new Error("Original profile query changed the approved host or relay");
  if (args.slice(1, -2).some(value => value.startsWith("-p") || /^(?:-o\\s*)?(?:hostname|port)(?:[=\\s]|$)/i.test(value))) throw new Error("Candidate address or port entered the original profile query");
  // Test control only: never read real SSH configuration, identities or agents.
  process.stdout.write("user fixture-user\\nhostname 127.0.0.1\\nport 22\\nidentityfile none\\nidentityagent none\\nidentitiesonly yes\\n");
  process.exit(0);
}
const prefix = ["-T", "-o", "BatchMode=yes", "-o", "ForwardAgent=no", "-o", "StrictHostKeyChecking=yes"];
if (args.at(-2) !== config.host || args.at(-1) !== config.remoteCommand || prefix.some((value, index) => args[index] !== value)) throw new Error("Unapproved original SSH argv");
const destination = args.find(value => value.startsWith("HostName="));
if (destination === undefined) {
  const original = [...prefix, config.host, config.remoteCommand];
  if (args.length !== original.length || original.some((value, index) => args[index] !== value)) throw new Error("Original SSH argv changed");
}
const route = destination === undefined ? "original" : destination === "HostName=127.0.0.2" ? "candidate-a" : destination === "HostName=127.0.0.3" ? "candidate-b" : undefined;
if (!route) throw new Error("Unapproved candidate address");
const socket = new WebSocket(config.url, { headers: { authorization: "Bearer " + config.tokens[route] } });
const opened = Promise.withResolvers();
void opened.promise.catch(() => {});
socket.addEventListener("open", () => opened.resolve());
socket.addEventListener("message", event => process.stdout.write(String(event.data) + "\\n"));
socket.addEventListener("error", () => { opened.reject(new Error("Fixture socket failed")); process.exit(1); });
socket.addEventListener("close", () => process.exit(0));
const decoder = new JsonLineDecoder(frame => { void opened.promise.then(() => socket.send(JSON.stringify(frame))).catch(() => process.exit(1)); });
process.stdin.on("data", chunk => decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
process.stdin.on("end", () => { decoder.end(); socket.close(); });
process.on("SIGTERM", () => { socket.terminate(); process.exit(0); });
`, { mode: 0o600 });
	const sshExecutable = join(root, "ssh");
	await writeFile(sshExecutable, `#!/bin/sh\nexec ${shellArgument(process.execPath)} ${shellArgument(bridge)} ${shellArgument(config)} "$@"\n`, { mode: 0o700 });
	const source: Extract<ClientConnection, { kind: "ssh" }> = { kind: "ssh", host, remoteCommand, sshExecutable };
	const policy = await loadClientPaths(pluginData, source, identity.device.id, stateDir);
	if (!policy) throw new Error("Missing explicit test route policy");
	if (options.optionalManifest === "invalid") await writeFile(join(pluginData, "paths-v1.json"), "{invalid optional candidate manifest\n");
	const client: ClientService = await startClientService({ identity, serverName: "Admission fixture", stateDir, cwd: root, connection: source, pathPluginData: pluginData, readClipboardImage: async () => undefined, readClipboardText: async () => undefined });
	cleanup.push(() => client.close());

	function invocation(code: string): ExecuteRequest {
		return { target: { requestId: crypto.randomUUID(), sessionId: "admission-session", contextId: "retained-admission-context", bindingRevision: 1, device: identity.device }, tool: "eval", params: { language: "js", code } };
	}
	async function execute(channel: Channel, request: ExecuteRequest): Promise<string> {
		const result = ToolResultSchema.parse(await channel.peer.request("execute", request, { timeoutMs: 20_000 }));
		expect(result.isError).not.toBe(true);
		return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
	}
	async function registered(route: Route, after = 0): Promise<Channel> {
		const channel = await until(() => channels.find(channel => channel.id > after && channel.route === route && channel.registered), `${route} registration`);
		await client.waitForConnection(AbortSignal.timeout(15_000));
		return channel;
	}
	async function local(route: string, body?: unknown) {
		const response = await fetch(client.endpoint.url + route, {
			method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${client.endpoint.token}`, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
		});
		const value: unknown = await response.json();
		return { ok: response.ok, status: response.status, body: value };
	}
	return {
		root, pluginData, identity, client, channels, behaviors, invocation, execute, registered, local,
		get instance() { return instance; },
		restartGeneration() { instance = crypto.randomUUID(); return instance; },
		async closeChannel(channel: Channel) { channel.socket.close(); await until(() => channel.closed ? true : undefined, "old channel close"); },
		async warmAlias(route: Route = "candidate-a", after = 0) { return until(() => channels.find(channel => channel.id > after && channel.route === route && channel.purpose === "probe" && channel.samples === 7 && channel.closed), "eight completed alias probe samples"); },
		async rejected(route: Route, after = 0) { return until(() => channels.find(channel => channel.id > after && channel.route === route && channel.closed && !channel.registered), `${route} rejection`); },
		async state() {
			const response = await fetch(client.endpoint.url + "/v1/state", { headers: { authorization: `Bearer ${client.endpoint.token}` }, signal: AbortSignal.timeout(3000) });
			if (!response.ok) throw new Error("Client state unavailable");
			return LocalUiStateSchema.parse(await response.json());
		},
	};
}

interface InvocationSource { invocation(code: string): ExecuteRequest }
type Outcome = { kind: "rejected"; code: string } | { kind: "accepted"; value: unknown };
async function outcome(request: Promise<unknown>): Promise<Outcome> {
	try { return { kind: "accepted", value: await request }; }
	catch (error) { return { kind: "rejected", code: error instanceof BridgeError ? error.code : "UNEXPECTED_ERROR" }; }
}
function earlyAttack(f: InvocationSource, results: { phase: string; close: Outcome; execute: Outcome }[], phase: string) {
	return async (channel: Channel) => {
		const close = await outcome(channel.peer.request("context.close", { contextId: "retained-admission-context" }, { timeoutMs: 3000 }));
		const execute = await outcome(channel.peer.request("execute", f.invocation('globalThis.admissionMarker = "forged-execution"; print(globalThis.admissionMarker)'), { timeoutMs: 3000 }));
		results.push({ phase, close, execute });
	};
}

localTest.each(["proof", "forged-signature", "legacy", "malformed-capabilities"] as const)("candidate %s cannot close or execute against retained state before proof", async mode => {
	const f = await fixture();
	const original = await f.registered("original");
	const marker = crypto.randomUUID();
	expect(await f.execute(original, f.invocation(`globalThis.admissionMarker = ${JSON.stringify(marker)}; print(globalThis.admissionMarker)`))).toContain(marker);
	const warm = await f.warmAlias();
	const attacks: { phase: string; close: Outcome; execute: Outcome }[] = [];
	f.behaviors["candidate-a"] = {
		mode,
		beforeChallenge: earlyAttack(f, attacks, "before-challenge"),
		beforeProofReply: async (channel, method) => { if (["path.prove", "path.confirm", "path.ready"].includes(method)) await earlyAttack(f, attacks, method)(channel); },
	};
	await f.closeChannel(original);
	let current: Channel;
	if (mode === "proof") current = await f.registered("candidate-a", warm.id);
	else {
		const rejected = await f.rejected("candidate-a", warm.id);
		expect(rejected.requests).not.toContain("register");
		current = await f.registered("original", original.id);
	}
	expect(attacks.map(attack => attack.phase)).toEqual(mode === "proof" ? ["before-challenge", "path.prove", "path.confirm", "path.ready"] : mode === "forged-signature" ? ["before-challenge", "path.prove"] : ["before-challenge"]);
	for (const attack of attacks) {
		expect(attack.close).toEqual({ kind: "rejected", code: "NOT_REGISTERED" });
		expect(attack.execute).toEqual({ kind: "rejected", code: "NOT_REGISTERED" });
	}
	expect(current.instance).toBe(original.instance);
	expect(await f.execute(current, f.invocation("print(globalThis.admissionMarker)"))).toContain(marker);
	expect((await f.state()).serverInstance).toBe(original.instance);
}, 45_000);

localTest("the approved original's genuine legacy register permits pending disposal but not early execution", async () => {
	const f = await fixture({ mode: "legacy" });
	const original = await f.registered("original");
	const marker = crypto.randomUUID();
	await f.execute(original, f.invocation(`globalThis.admissionMarker = ${JSON.stringify(marker)}`));
	const pending = Promise.withResolvers<{ close: unknown; execute: Outcome }>();
	f.behaviors.original = { mode: "legacy", beforeRegister: async channel => {
		const close = await channel.peer.request("context.close", { contextId: "retained-admission-context" }, { timeoutMs: 5000 });
		const execute = await outcome(channel.peer.request("execute", f.invocation('globalThis.admissionMarker = "premature"'), { timeoutMs: 3000 }));
		pending.resolve({ close, execute });
	} };
	await f.closeChannel(original);
	const reconnected = await f.registered("original", original.id);
	expect(await pending.promise).toEqual({ close: { ok: true }, execute: { kind: "rejected", code: "NOT_REGISTERED" } });
	expect(reconnected.instance).toBe(original.instance);
	expect(await f.execute(reconnected, f.invocation("print(typeof globalThis.admissionMarker)"))).toContain("undefined");
	expect(f.channels.every(channel => channel.route === "original")).toBe(true);
}, 45_000);

localTest.each(["malformed-capabilities", "malformed-protocol"] as const)("first original and alias %s advertisements never downgrade to v3 registration", async mode => {
	const f = await fixture({ mode });
	const original = await f.rejected("original");
	const alias = await f.rejected("candidate-a", original.id);
	expect(original.requests).not.toContain("register");
	expect(alias.requests).not.toContain("register");
	expect(f.channels.some(channel => channel.registered)).toBe(false);
	expect((await f.state()).connected).toBe(false);
}, 20_000);

localTest("a signed new generation re-anchors on the original, disposes old native state and cannot revive an old invocation", async () => {
	const f = await fixture({ secondAlias: true });
	const original = await f.registered("original");
	const marker = crypto.randomUUID();
	const oldInvocation = f.invocation(`globalThis.admissionMarker = ${JSON.stringify(marker)}; print(globalThis.admissionMarker)`);
	expect(await f.execute(original, oldInvocation)).toContain(marker);
	const warm = await f.warmAlias();
	const generation = f.restartGeneration();
	await f.closeChannel(original);
	const changedAlias = await f.rejected("candidate-a", warm.id);
	expect(changedAlias.instance).toBe(generation);
	expect(changedAlias.purpose).toBe("register");
	expect(changedAlias.requests).not.toContain("register");
	const reanchored = await f.registered("original", original.id);
	expect(reanchored.instance).toBe(generation);
	expect(f.channels.some(channel => channel.id > changedAlias.id && channel.id < reanchored.id && channel.route === "candidate-b")).toBe(false);
	expect((await f.state()).serverInstance).toBe(generation);
	expect(await f.execute(reanchored, f.invocation("print(typeof globalThis.admissionMarker)"))).toContain("undefined");
	await expect(reanchored.peer.request("execute", oldInvocation, { timeoutMs: 3000 })).rejects.toMatchObject({ code: "DUPLICATE_REQUEST" });
	expect(await f.execute(reanchored, f.invocation("print(typeof globalThis.admissionMarker)"))).toContain("undefined");
}, 45_000);

async function liveCandidate(secondAlias = false) {
	const f = await fixture({ secondAlias });
	const original = await f.registered("original");
	const marker = crypto.randomUUID();
	expect(await f.execute(original, f.invocation(`globalThis.admissionMarker = ${JSON.stringify(marker)}; print(globalThis.admissionMarker)`))).toContain(marker);
	const warm = await f.warmAlias();
	await f.closeChannel(original);
	const active = await f.registered("candidate-a", warm.id);
	return { f, original, active, marker };
}

localTest.each(["intent", "panel", "upload"] as const)("revoked live candidate rejects local %s before dispatch, without erasing retained runtime", async operation => {
	const { f, original, active, marker } = await liveCandidate(true);
	let route: string;
	let body: unknown;
	let method: string;
	if (operation === "intent") {
		route = "/v1/intents"; method = "ui.intent";
		body = { kind: "resolve", viewId: "revoked-intent", destinationId: "fixture-destination" };
	} else if (operation === "panel") {
		route = "/v1/panels/open"; method = "panel.open";
		body = { owner: "admission-panel", panelId: "panel", destinationId: "fixture-destination", snapshot: {
			owner: "admission-panel", panelId: "panel", source: "Fixture client", target: "Fixture server", agent: "Admission test", connected: true,
			devices: [{ name: f.identity.device.name, platform: f.identity.device.platform, online: true, bound: true }], transfers: [], approvals: 0,
		} };
	} else {
		const viewId = "upload-admission-view", destinationId = "fixture-destination", sessionId = "admission-session", draftToken = "upload-draft";
		const resolved = await f.local("/v1/intents", { kind: "resolve", viewId, destinationId });
		expect(resolved.ok).toBe(true);
		const receipt = UiIntentReceiptSchema.parse(resolved.body);
		active.peer.notify("view.resolved", { viewId, resolveIntentId: receipt.id, destinationId, sessionId, draftToken, state: {
			serverInstance: active.instance, binding: { sessionId, clientIds: [f.identity.device.id], revision: 1, change: null }, devices: [{ ...f.identity.device, online: true }],
		} });
		await active.peer.request("context.close", { contextId: "upload-view-event-barrier" }, { timeoutMs: 3000 });
		const selected = join(f.root, "human-selected.txt"); await writeFile(selected, "must not leave the revoked route");
		const captured = await f.local("/v1/captures", { kind: "files", paths: [selected] });
		expect(captured.ok).toBe(true);
		const capture = CaptureResultSchema.parse(captured.body);
		route = "/v1/transfers"; method = "upload.begin";
		body = { viewId, captureId: capture.id, expectedSessionId: sessionId, expectedDraftToken: draftToken, expectedResolveIntentId: receipt.id };
	}
	// Observe a completed live refresh via a real second-alias probe. The next
	// scheduled refresh is distant; the local request itself must detect revocation.
	await f.warmAlias("candidate-b", active.id);
	const dispatched = () => f.channels.reduce((count, channel) => count + channel.requests.filter(request => request === method).length, 0);
	const before = dispatched();
	expect((await f.state()).connected).toBe(true);
	await disableClientPaths(f.pluginData);
	const rejected = await f.local(route, body);
	expect(rejected.ok).toBe(false);
	expect(rejected.body).toMatchObject({ code: "NOT_DISPATCHED" });
	const recovered = await f.registered("original", original.id);
	expect(dispatched()).toBe(before);
	expect(await f.execute(recovered, f.invocation("print(globalThis.admissionMarker)"))).toContain(marker);
}, 45_000);

localTest("a business request received before candidate loss reports unknown, not not-dispatched, and is never replayed", async () => {
	const { f, original, active } = await liveCandidate();
	let received = 0;
	f.behaviors["candidate-a"].beforeBusiness = async (channel, method) => {
		if (method !== "ui.intent") return;
		received++;
		channel.socket.terminate();
		throw new BridgeError("CONNECTION_LOST", "The fixture dropped the accepted request's reply");
	};
	const reply = await f.local("/v1/intents", { kind: "resolve", viewId: "lost-receipt", destinationId: "fixture-destination" });
	expect(received).toBe(1);
	expect(reply.ok).toBe(false);
	expect(reply.body).toMatchObject({ code: "OUTCOME_UNKNOWN" });
	await f.registered("original", original.id);
	expect(f.channels.reduce((count, channel) => count + channel.requests.filter(method => method === "ui.intent").length, 0)).toBe(1);
	expect(active.closed).toBe(true);
}, 45_000);

localTest("pausing elections preserves the active proved candidate and its runtime while suppressing new probes", async () => {
	const { f, active, marker } = await liveCandidate(true);
	await setClientPathsPaused(f.pluginData, true);
	// A real local Eval spans the initial survey opportunity while the Client
	// event loop remains live. Candidate B is eligible but must not be dialed.
	expect(await f.execute(active, f.invocation("await new Promise(resolve => setTimeout(resolve, 1500)); print(globalThis.admissionMarker)"))).toContain(marker);
	const receipt = await f.local("/v1/intents", { kind: "resolve", viewId: "paused-live-path", destinationId: "fixture-destination" });
	expect(receipt.ok).toBe(true);
	expect(UiIntentReceiptSchema.safeParse(receipt.body).success).toBe(true);
	expect(active.closed).toBe(false);
	expect(f.channels.filter(channel => channel.id > active.id)).toEqual([]);
	expect((await f.local("/v1/paths")).body).toMatchObject({ paused: true, active: "candidate-a" });
	expect((await f.state()).connected).toBe(true);
}, 45_000);

localTest.each(["proof", "forged-signature"] as const)("cold invalid optional manifest retains independent original trust for %s", async mode => {
	const f = await fixture({ optionalManifest: "invalid", mode });
	if (mode === "proof") {
		const original = await f.registered("original");
		expect(original.purpose).toBe("register");
		expect(original.requests).toContain("path.ready");
		expect(await f.execute(original, f.invocation('print("independently pinned original")'))).toContain("independently pinned original");
	} else {
		const rejected = await f.rejected("original");
		expect(rejected.requests).not.toContain("register");
		expect((await f.state()).connected).toBe(false);
	}
	expect(f.channels.every(channel => channel.route === "original")).toBe(true);
}, 30_000);

localTest("the same Client accepts a true legacy rollback only on a fresh exact original route and resets the old generation", async () => {
	const f = await fixture();
	const original = await f.registered("original");
	const marker = crypto.randomUUID();
	const oldInvocation = f.invocation(`globalThis.admissionMarker = ${JSON.stringify(marker)}; print(globalThis.admissionMarker)`);
	expect(await f.execute(original, oldInvocation)).toContain(marker);
	// Pending disposal closes a different populated context. Only generation
	// cleanup can remove admissionMarker from the untouched original context.
	const pendingContextId = "legacy-pending-disposal-context";
	const pendingMarker = crypto.randomUUID();
	const pendingInvocation = f.invocation(`globalThis.pendingDisposalMarker = ${JSON.stringify(pendingMarker)}; print(globalThis.pendingDisposalMarker)`);
	expect(await f.execute(original, { ...pendingInvocation, target: { ...pendingInvocation.target, contextId: pendingContextId } })).toContain(pendingMarker);
	const warm = await f.warmAlias();
	const generation = f.restartGeneration();
	const disposed = Promise.withResolvers<unknown>();
	f.behaviors["candidate-a"] = { mode: "legacy" };
	f.behaviors.original = { mode: "legacy", beforeRegister: async channel => {
		disposed.resolve(await channel.peer.request("context.close", { contextId: pendingContextId }, { timeoutMs: 5000 }));
	} };
	await f.closeChannel(original);
	const rejectedAlias = await f.rejected("candidate-a", warm.id);
	expect(rejectedAlias.requests).not.toContain("register");
	const legacy = await f.registered("original", original.id);
	expect(legacy.id).toBeGreaterThan(rejectedAlias.id);
	expect(legacy.requests).toEqual(["register"]);
	expect(await disposed.promise).toEqual({ ok: true });
	expect((await f.state()).serverInstance).toBe(generation);
	expect((await f.local("/v1/paths")).body).toMatchObject({ active: "original", mode: "original-only-legacy" });
	expect(await f.execute(legacy, f.invocation("await new Promise(resolve => setTimeout(resolve, 1500)); print(typeof globalThis.admissionMarker)"))).toContain("undefined");
	await expect(legacy.peer.request("execute", oldInvocation, { timeoutMs: 3000 })).rejects.toMatchObject({ code: "DUPLICATE_REQUEST" });
	expect(f.channels.filter(channel => channel.id > legacy.id)).toEqual([]);
}, 45_000);
