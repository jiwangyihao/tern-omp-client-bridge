// SPDX-License-Identifier: MPL-2.0
import { BROKER_PROOF_KEY_FILE, provisionBrokerProofKey } from "../../src/broker-proof-key.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { adminRequest } from "../../src/admin-socket.ts";
import type { AdminRequest } from "../../src/admin-protocol.ts";
import { startBroker } from "../../src/broker.ts";
import { BrokerClient } from "../../src/broker-client.ts";
import { loadClientIdentity, signIdentity, type ClientIdentity, type Endpoint } from "../../src/config.ts";
import { PATH_PROOF_CAPABILITY, provePath, samplePathRtt, supportsPathProof, type PathProofOptions } from "../../src/path-proof.ts";
import { BridgeError, PROTOCOL_VERSION } from "../../src/protocol.ts";
import { RpcPeer, TransportHeartbeatSchema, type RpcHandler, type WireFrame } from "../../src/wire.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const Challenge = z.object({ nonce: z.string(), serverInstance: z.string() });
const Registration = z.object({ serverInstance: z.string(), pathProof: z.object({ capability: z.literal(PATH_PROOF_CAPABILITY), pathId: z.string(), clientRunId: z.string(), epoch: z.number(), purpose: z.literal("register") }).optional() });
interface Connection {
	peer: RpcPeer; challenge: unknown; sent: WireFrame[]; incoming: WireFrame[];
	send(frame: WireFrame): void; close(): Promise<void>;
}
async function connect(endpoint: Endpoint, handler?: RpcHandler, beforeSend?: (frame: WireFrame) => Promise<void>): Promise<Connection> {
	const ready = Promise.withResolvers<unknown>();
	const closed = Promise.withResolvers<void>();
	const sent: WireFrame[] = [];
	const incoming: WireFrame[] = [];
	const url = new URL("/v1/connect", endpoint.url); url.protocol = "ws:";
	const socket = new WebSocket(url, { headers: { authorization: `Bearer ${endpoint.token}` } });
	const send = (frame: WireFrame) => { sent.push(frame); socket.send(JSON.stringify(frame)); };
	const peer = new RpcPeer(frame => beforeSend ? beforeSend(frame).then(() => send(frame)) : send(frame), handler, (name, body) => {
		if (name === "challenge") ready.resolve(body);
		if (name === "transport.ping") peer.notify("transport.pong", TransportHeartbeatSchema.parse(body));
	});
	socket.addEventListener("message", event => {
		try { const frame = JSON.parse(String(event.data)) as WireFrame; incoming.push(frame); peer.receive(frame); }
		catch (error) { ready.reject(error); peer.close(error instanceof Error ? error : new Error(String(error))); socket.close(); }
	});
	socket.addEventListener("error", () => ready.reject(new Error("Proof fixture connection failed")));
	socket.addEventListener("close", () => { peer.close(); ready.reject(new Error("Proof fixture closed before challenge")); closed.resolve(); });
	const close = async () => { peer.close(); socket.close(); await closed.promise; };
	try { return { peer, challenge: await ready.promise, sent, incoming, send, close }; }
	catch (error) { await close(); throw error; }
}
async function fixture(provisioned = true) {
	const root = await mkdtemp(join(tmpdir(), "bridge-proof-"));
	const stateDir = join(root, "server");
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const brokerPublicKey = provisioned ? await provisionBrokerProofKey(stateDir) : "";
	const server = await startBroker({ stateDir });
	cleanup.push(server.close);
	const api = new BrokerClient({ endpoint: server.endpoint });
	cleanup.push(async () => api.close());
	const identity = await loadClientIdentity(join(root, "device"), { name: "Proof owner" });
	const options = (purpose: "probe" | "register" = "register"): PathProofOptions => ({ identity, brokerPublicKey, relayRoot: stateDir, pathId: "path-b", clientRunId: "one-client-run", epoch: 3, purpose });
	const open = async (handler?: RpcHandler, beforeSend?: (frame: WireFrame) => Promise<void>) => { const channel = await connect(server.endpoint, handler, beforeSend); cleanup.push(channel.close); return channel; };
	const admin = (request: AdminRequest) => adminRequest(stateDir, request, AbortSignal.timeout(3000));
	return { root, stateDir, brokerPublicKey, server, api, identity, options, open, admin };
}
function registration(channel: Connection, identity: ClientIdentity, pathProof?: string) {
	return { device: identity.device, publicKey: identity.publicKey, signature: signIdentity(Challenge.parse(channel.challenge).nonce, identity), ...(pathProof === undefined ? {} : { pathProof }) };
}
async function register(channel: Connection, identity: ClientIdentity, pathProof?: string) {
	return Registration.parse(await channel.peer.request("register", registration(channel, identity, pathProof), { timeoutMs: 3000 }));
}
async function watchOwner(endpoint: Endpoint): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const url = new URL("/v1/watch?sessionId=proof-session&owner=main", endpoint.url); url.protocol = "ws:";
	const socket = new WebSocket(url, { headers: { authorization: `Bearer ${endpoint.token}` } });
	socket.addEventListener("message", () => ready.resolve());
	socket.addEventListener("error", () => ready.reject(new Error("Proof watch failed")));
	socket.addEventListener("close", () => closed.resolve());
	cleanup.push(async () => { socket.close(); await closed.promise; });
	await ready.promise;
}

for (const provisioned of [false, true]) describe(`v3 device proof (provisioned=${provisioned})`, () => {
	let f: Awaited<ReturnType<typeof fixture>>;
	// Windows starts PowerShell for each private ACL. Keep cold setup outside the protocol deadline.
	beforeEach(async () => {
		const start = performance.now();
		f = await fixture(provisioned);
		if (process.platform === "win32") console.info(`v3 fixture (provisioned=${provisioned}): ${(performance.now() - start).toFixed(1)}ms`);
	}, process.platform === "win32" ? 15_000 : 5_000);

	test("retains registration and duplicate protection", async () => {
		const start = performance.now();
		await checkRegistration(f, provisioned);
		if (process.platform === "win32") console.info(`v3 protocol (provisioned=${provisioned}): ${(performance.now() - start).toFixed(1)}ms`);
	});
});

async function checkRegistration(f: Awaited<ReturnType<typeof fixture>>, provisioned: boolean) {
	const first = await f.open();
	expect(supportsPathProof(first.challenge)).toBe(provisioned);
	const reply = await register(first, f.identity);
	expect(reply.serverInstance).toBe(Challenge.parse(first.challenge).serverInstance);
	expect(reply.pathProof).toBeUndefined();
	const duplicate = await f.open();
	await expect(register(duplicate, f.identity)).rejects.toMatchObject({ code: "DUPLICATE_CLIENT" });
	expect((await f.api.state("proof-session")).devices).toEqual([{ ...f.identity.device, online: true }]);
	if (!provisioned) {
		await expect(lstat(join(f.stateDir, BROKER_PROOF_KEY_FILE))).rejects.toMatchObject({ code: "ENOENT" });
		const unsupported = await f.open();
		await expect(provePath(unsupported.peer, unsupported.challenge, f.options())).rejects.toMatchObject({ code: "PATH_PROOF_UNAVAILABLE" });
		await expect(unsupported.peer.request("path.prove", {})).rejects.toMatchObject({ code: "PATH_PROOF_UNAVAILABLE" });
		await expect(register(unsupported, f.identity)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	}
}

test.skipIf(process.platform !== "linux")("a shadow probe cannot register, execute, dispose, renew the owner, or change its binding", async () => {
	const f = await fixture();
	const actions: string[] = [];
	const active = await f.open(async method => { actions.push(method); return { content: [{ type: "text", text: "original-owner" }] }; });
	await register(active, f.identity);
	await watchOwner(f.server.endpoint);
	const status = await f.admin({ op: "status", target: { sessionId: "proof-session" } });
	if (status.op !== "status") throw new Error("Missing binding status");
	await f.admin({ op: "set", target: { sessionId: "proof-session" }, sessionId: "proof-session", serverInstance: status.snapshot.serverInstance, lease: status.snapshot.lease, expectedRevision: status.snapshot.binding.revision, clientIds: [f.identity.device.id] });
	const before = await f.api.state("proof-session");
	const probe = await f.open();
	const proof = await provePath(probe.peer, probe.challenge, { ...f.options("probe"), expectedInstance: before.serverInstance });
	for (let index = 0; index < 7; index++) expect(await samplePathRtt(probe.peer, proof.registrationProof)).toBeGreaterThanOrEqual(0);
	await expect(samplePathRtt(probe.peer, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_SAMPLE_LIMIT" });
	await expect(register(probe, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	await expect(register(probe, f.identity)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	for (const method of ["execute", "context.close", "ui.intent", "upload.begin", "panel.open"]) await expect(probe.peer.request(method, {})).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
	// An unrelated pong is not a heartbeat for either this socket or the owner.
	probe.peer.notify("transport.pong", { nonce: crypto.randomUUID() });
	await probe.close();
	expect(await f.api.state("proof-session")).toEqual(before);
	const executed = await f.admin({ op: "client.execute", clientId: f.identity.device.id, contextId: "shadow-check", tool: "eval", params: {} });
	expect(executed).toMatchObject({ op: "client.execute", result: { content: [{ type: "text", text: "original-owner" }] } });
	expect(actions).toEqual(["execute"]);
});

test("proof registration requires the same socket, both directions of proof, and a normal v3 signature", async () => {
	const f = await fixture();
	const channel = await f.open();
	const proof = await provePath(channel.peer, channel.challenge, f.options());
	expect((await f.api.state("proof-session")).devices).toEqual([]);
	const stolen = await f.open();
	await expect(register(stolen, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	await expect(register(stolen, f.identity)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	const invalidIdentity = { ...registration(channel, f.identity, proof.registrationProof), signature: Buffer.alloc(64).toString("base64") };
	await expect(channel.peer.request("register", invalidIdentity)).rejects.toMatchObject({ code: "INVALID_IDENTITY" });
	const reply = await register(channel, f.identity, proof.registrationProof);
	expect(reply).toEqual({ serverInstance: proof.serverInstance, pathProof: { capability: PATH_PROOF_CAPABILITY, clientRunId: f.options().clientRunId, pathId: "path-b", epoch: 3, purpose: "register" } });
	await expect(register(channel, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "ALREADY_REGISTERED" });
	await expect(channel.peer.request("path.prove", {})).rejects.toMatchObject({ code: "ALREADY_REGISTERED" });
});

test("a second Client's valid proof cannot preempt an active owner or be retried after the owner leaves", async () => {
	const f = await fixture();
	const active = await f.open();
	await register(active, f.identity);
	const challenger = await f.open();
	const options = { ...f.options(), clientRunId: "different-client-process" };
	const proof = await provePath(challenger.peer, challenger.challenge, options);
	await expect(register(challenger, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "DUPLICATE_CLIENT" });
	await active.close();
	await expect(register(challenger, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	await expect(register(challenger, f.identity)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	const replacement = await f.open();
	const fresh = await provePath(replacement.peer, replacement.challenge, options);
	expect((await register(replacement, f.identity, fresh.registrationProof)).serverInstance).toBe(fresh.serverInstance);
});

test.each(["public-key", "root", "generation"])("candidate with wrong %s stays unregistered", async mismatch => {
	const f = await fixture();
	const other = await fixture();
	const channel = await f.open();
	const options = f.options();
	if (mismatch === "public-key") options.brokerPublicKey = other.brokerPublicKey;
	if (mismatch === "root") options.relayRoot = other.stateDir;
	if (mismatch === "generation") options.expectedInstance = "previous-generation";
	await expect(provePath(channel.peer, channel.challenge, options)).rejects.toMatchObject({ code: mismatch === "generation" ? "BROKER_GENERATION_CHANGED" : "HOST_UNPROVEN" });
	await expect(channel.peer.request("execute", {})).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
	expect((await f.api.state("proof-session")).devices).toEqual([]);
	expect((await other.api.state("proof-session")).devices).toEqual([]);
});

test("proof offer and confirmation replay across sockets fail; failed proofs cannot downgrade", async () => {
	const f = await fixture();
	const first = await f.open();
	const proof = await provePath(first.peer, first.challenge, f.options());
	const offer = first.sent.find(frame => frame.kind === "request" && frame.method === "path.prove");
	const confirmation = first.sent.find(frame => frame.kind === "request" && frame.method === "path.confirm");
	if (offer?.kind !== "request" || confirmation?.kind !== "request") throw new Error("Missing signed exchange");
	const replay = await f.open();
	await expect(replay.peer.request("path.prove", offer.body)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	await expect(register(replay, f.identity)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	const replayConfirmation = await f.open();
	await expect(replayConfirmation.peer.request("path.confirm", confirmation.body)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	await expect(register(replayConfirmation, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	expect((await f.api.state("proof-session")).devices).toEqual([]);
});

test.each(["device", "descriptor", "missing-token", "forged-token"])("a completed proof cannot authorize a changed %s at registration", async change => {
	const f = await fixture();
	const channel = await f.open();
	const proof = await provePath(channel.peer, channel.challenge, f.options());
	const identity = change === "device" ? await loadClientIdentity(join(f.root, "another-device")) : change === "descriptor" ? { ...f.identity, device: { ...f.identity.device, name: "Different name" } } : f.identity;
	const token = change === "missing-token" ? undefined : change === "forged-token" ? randomBytes(32).toString("base64url") : proof.registrationProof;
	await expect(register(channel, identity, token)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	await expect(register(channel, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	expect((await f.api.state("proof-session")).devices).toEqual([]);
});

test.skipIf(process.platform !== "linux")("pending disposal is unreachable until full candidate proof and explicit registration; forged acknowledgement cannot ready it", async () => {
	const f = await fixture();
	await f.admin({ op: "client.context.close", clientId: f.identity.device.id, contextId: "pending-context" });
	const calls: string[] = [];
	const release = Promise.withResolvers<void>();
	const disposing = Promise.withResolvers<void>();
	const channel = await f.open(async (method, body) => {
		calls.push(method);
		if (method !== "context.close" || z.object({ contextId: z.string() }).parse(body).contextId !== "pending-context") throw new Error("Unexpected disposal");
		disposing.resolve(); await release.promise; return {};
	});
	const forged = await f.open(async method => { calls.push("forged:" + method); return {}; });
	await expect(forged.peer.request("path.confirm", { nonce: randomBytes(32).toString("base64url"), signature: Buffer.alloc(64).toString("base64") })).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	await expect(register(forged, f.identity)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	const probe = await f.open(async method => { calls.push("probe:" + method); return {}; });
	const probeProof = await provePath(probe.peer, probe.challenge, f.options("probe"));
	await expect(register(probe, f.identity, probeProof.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	const proof = await provePath(channel.peer, channel.challenge, f.options());
	expect(calls).toEqual([]);
	const registration = register(channel, f.identity, proof.registrationProof);
	try {
		await Promise.race([disposing.promise, registration.then(() => { throw new Error("Registration skipped pending disposal"); })]);
		expect(calls).toEqual(["context.close"]);
		const close = channel.incoming.find(frame => frame.kind === "request" && frame.method === "context.close");
		if (close?.kind !== "request") throw new Error("Missing pending disposal request");
		// The exact pending RPC ID sent by the wrong physical peer has no authority.
		forged.send({ v: PROTOCOL_VERSION, kind: "result", id: close.id, ok: true, body: {} });
		await expect(forged.peer.request("context.close", { contextId: "pending-context" })).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
		await expect(channel.peer.request("ui.intent", {})).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
		await expect(f.admin({ op: "client.execute", clientId: f.identity.device.id, contextId: "not-ready", tool: "eval", params: {} })).rejects.toMatchObject({ code: "CLIENT_OFFLINE" });
		expect((await f.api.state("proof-session")).devices).toEqual([]);
		const contender = await f.open();
		const contenderProof = await provePath(contender.peer, contender.challenge, f.options());
		await expect(register(contender, f.identity, contenderProof.registrationProof)).rejects.toMatchObject({ code: "DUPLICATE_CLIENT" });
		release.resolve();
		expect((await registration).serverInstance).toBe(proof.serverInstance);
		expect((await f.api.state("proof-session")).devices).toEqual([{ ...f.identity.device, online: true }]);
	} finally { release.resolve(); await registration.catch(() => {}); }
});

test.skipIf(process.platform !== "linux")("legacy approved v3 registration still accepts legitimate pending disposal without a proof key", async () => {
	const f = await fixture(false);
	await f.admin({ op: "client.context.close", clientId: f.identity.device.id, contextId: "legacy-pending" });
	const disposed: unknown[] = [];
	const channel = await f.open(async (method, body) => { if (method !== "context.close") throw new Error("Unexpected request"); disposed.push(body); return {}; });
	await register(channel, f.identity);
	expect(disposed).toEqual([{ contextId: "legacy-pending" }]);
	expect((await f.api.state("proof-session")).devices).toEqual([{ ...f.identity.device, online: true }]);
});

test("a restarted broker retains its key but never the previous generation's admission", async () => {
	const f = await fixture();
	const old = await f.open();
	const previous = await provePath(old.peer, old.challenge, f.options());
	await old.close(); await f.server.close();
	const restarted = await startBroker({ stateDir: f.stateDir }); cleanup.push(restarted.close);
	const channel = await connect(restarted.endpoint); cleanup.push(channel.close);
	await expect(provePath(channel.peer, channel.challenge, { ...f.options(), expectedInstance: previous.serverInstance })).rejects.toMatchObject({ code: "BROKER_GENERATION_CHANGED" });
	await expect(register(channel, f.identity, previous.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	const fresh = await connect(restarted.endpoint); cleanup.push(fresh.close);
	const proof = await provePath(fresh.peer, fresh.challenge, f.options());
	expect(proof.serverInstance).not.toBe(previous.serverInstance);
	expect((await register(fresh, f.identity, proof.registrationProof)).serverInstance).toBe(proof.serverInstance);
});

test("loaded key replacement blocks proof registration before any pending disposal", async () => {
	const f = await fixture();
	const calls: string[] = [];
	const channel = await f.open(async method => { calls.push(method); return {}; });
	const proof = await provePath(channel.peer, channel.challenge, f.options());
	if (process.platform === "linux") await f.admin({ op: "client.context.close", clientId: f.identity.device.id, contextId: "must-not-dispose" });
	const file = join(f.stateDir, BROKER_PROOF_KEY_FILE);
	const bytes = await readFile(file);
	await rename(file, file + ".old"); await writeFile(file, bytes, { mode: 0o600 });
	await expect(register(channel, f.identity, proof.registrationProof)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_CHANGED" });
	expect(calls).toEqual([]);
	expect((await f.api.state("proof-session")).devices).toEqual([]);
});

test("the broker acquires its lock before reading a proof key and never repairs an invalid key", async () => {
	const root = await mkdtemp(join(tmpdir(), "bridge-proof-lock-")); cleanup.push(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "server"); await mkdir(stateDir, { mode: 0o700 });
	const file = join(stateDir, BROKER_PROOF_KEY_FILE);
	await writeFile(file, "invalid proof key", { mode: 0o600 });
	const lock = join(stateDir, "server.lock");
	await writeFile(lock, JSON.stringify({ pid: process.pid, instance: "not-this-broker" }), { mode: 0o600 });
	await expect(startBroker({ stateDir })).rejects.toMatchObject({ code: "BROKER_LOCKED" });
	expect(await readFile(file, "utf8")).toBe("invalid proof key");
	await rm(lock);
	await expect(startBroker({ stateDir })).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_INVALID" });
	await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(file, "utf8")).toBe("invalid proof key");
});

test("real probe sockets reject cross-socket tickets, repeated nonces and excess samples", async () => {
	const f = await fixture();
	const first = await f.open();
	const second = await f.open();
	const a = await provePath(first.peer, first.challenge, f.options("probe"));
	const b = await provePath(second.peer, second.challenge, f.options("probe"));
	const nonce = randomBytes(32).toString("base64url");
	await expect(second.peer.request("path.sample", { registrationProof: a.registrationProof, nonce })).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	expect(await second.peer.request("path.sample", { registrationProof: b.registrationProof, nonce })).toEqual({ nonce });
	await expect(second.peer.request("path.sample", { registrationProof: b.registrationProof, nonce })).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	const initial = first.sent.find(frame => frame.kind === "request" && frame.method === "path.ready");
	if (initial?.kind !== "request") throw new Error("Missing initial nonce roundtrip");
	await expect(first.peer.request("path.sample", initial.body)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	for (let index = 0; index < 7; index++) await samplePathRtt(first.peer, a.registrationProof);
	await expect(first.peer.request("path.sample", { registrationProof: a.registrationProof, nonce: randomBytes(32).toString("base64url") })).rejects.toMatchObject({ code: "PATH_SAMPLE_LIMIT" });
	await expect(register(first, f.identity, a.registrationProof)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	expect((await f.api.state("proof-session")).devices).toEqual([]);
});

test.skipIf(process.platform !== "linux").each(["path.confirm", "path.ready"])("registration before %s cannot receive queued disposal", async heldMethod => {
	const f = await fixture();
	await f.admin({ op: "client.context.close", clientId: f.identity.device.id, contextId: "early-disposal" });
	const held = Promise.withResolvers<WireFrame>();
	const release = Promise.withResolvers<void>();
	const calls: string[] = [];
	const channel = await f.open(async method => { calls.push(method); return {}; }, async frame => {
		if (frame.kind === "request" && frame.method === heldMethod) { held.resolve(frame); await release.promise; }
	});
	const proving = provePath(channel.peer, channel.challenge, f.options());
	try {
		const frame = await Promise.race([held.promise, proving.then(() => { throw new Error("Missing proof gate"); })]);
		if (frame.kind !== "request") throw new Error("Missing gated proof request");
		const ticket = heldMethod === "path.ready" ? z.object({ registrationProof: z.string() }).parse(frame.body).registrationProof : randomBytes(32).toString("base64url");
		await expect(register(channel, f.identity, ticket)).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
		expect(calls).toEqual([]);
		expect((await f.api.state("proof-session")).devices).toEqual([]);
	} finally { release.resolve(); await proving.catch(() => {}); }
	expect(calls).toEqual([]);
});

test.skipIf(process.platform !== "linux")("failed pending disposal releases only its unready reservation; its late close cannot drop the replacement", async () => {
	const f = await fixture();
	await f.admin({ op: "client.context.close", clientId: f.identity.device.id, contextId: "retry-disposal" });
	const calls: string[] = [];
	const failed = await f.open(async (method, body) => {
		if (method !== "context.close" || z.object({ contextId: z.string() }).parse(body).contextId !== "retry-disposal") throw new Error("Unexpected request");
		calls.push("failed-disposal");
		throw new BridgeError("DISPOSAL_FAILED", "The original context could not be disposed");
	});
	const failedProof = await provePath(failed.peer, failed.challenge, f.options());
	await expect(register(failed, f.identity, failedProof.registrationProof)).rejects.toMatchObject({ code: "DISPOSAL_FAILED" });
	expect((await f.api.state("proof-session")).devices).toEqual([]);
	const replacement = await f.open(async (method, body) => {
		if (method !== "context.close" || z.object({ contextId: z.string() }).parse(body).contextId !== "retry-disposal") throw new Error("Missing retained disposal");
		calls.push("replacement-disposal"); return {};
	});
	const replacementProof = await provePath(replacement.peer, replacement.challenge, f.options());
	await register(replacement, f.identity, replacementProof.registrationProof);
	await failed.close();
	expect(calls).toEqual(["failed-disposal", "replacement-disposal"]);
	expect((await f.api.state("proof-session")).devices).toEqual([{ ...f.identity.device, online: true }]);
	await expect(register(replacement, f.identity, replacementProof.registrationProof)).rejects.toMatchObject({ code: "ALREADY_REGISTERED" });
});
