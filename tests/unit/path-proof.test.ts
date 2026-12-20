// SPDX-License-Identifier: MPL-2.0
import { BROKER_PROOF_KEY_FILE, loadBrokerProofKey, provisionBrokerProofKey } from "../../src/broker-proof-key.ts";
import { afterEach, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmod, link, lstat, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { publicKeyId, type ClientIdentity } from "../../src/config.ts";
import { BrokerPathProof, PATH_PROOF_CAPABILITY, PATH_PROOF_LIFETIME_MS, provePath, samplePathRtt, supportsPathProof, type PathProofOptions } from "../../src/path-proof.ts";
import { RpcPeer } from "../../src/wire.ts";
import { BridgeError } from "../../src/protocol.ts";

const roots: string[] = [];
const peers: RpcPeer[] = [];
afterEach(async () => {
	for (const peer of peers.splice(0)) peer.close();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function directory(): Promise<string> { const root = await mkdtemp(join(tmpdir(), "bridge-proof-unit-")); roots.push(root); return root; }
function identity(): ClientIdentity {
	const pair = generateKeyPairSync("ed25519");
	const publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
	return { device: { id: publicKeyId(publicKey), name: "Proof device", platform: "linux", arch: "x64" }, publicKey, privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
const RecordSchema = z.record(z.string(), z.unknown());
const WireOfferSchema = z.object({ transcript: RecordSchema, publicKey: z.string(), signature: z.string() });
async function fixture(options: {
	purpose?: "probe" | "register"; now?: () => number;
	request?: (method: string, body: unknown) => unknown; reply?: (method: string, body: unknown) => unknown;
} = {}) {
	const root = await directory();
	const brokerPublicKey = await provisionBrokerProofKey(root);
	const key = (await loadBrokerProofKey(root))!;
	const device = identity();
	const proof = new BrokerPathProof(key, randomBytes(32).toString("base64url"), crypto.randomUUID(), root, options.now);
	const challenge = proof.challenge();
	const requests: { method: string; body: unknown }[] = [];
	const server = new RpcPeer(frame => client.receive(frame), async (method, original) => {
		const body = options.request ? options.request(method, original) : original;
		const result = method === "path.prove" ? proof.begin(body) : method === "path.confirm" ? proof.confirm(body) : method === "path.ready" ? proof.ready(body) : proof.sample(body);
		return options.reply ? options.reply(method, result) : result;
	});
	const client = new RpcPeer(frame => {
		if (frame.kind === "request") requests.push({ method: frame.method, body: frame.body });
		server.receive(frame);
	});
	peers.push(server, client);
	const input: PathProofOptions = { identity: device, brokerPublicKey, relayRoot: root, pathId: "approved-path", clientRunId: crypto.randomUUID(), epoch: 7, purpose: options.purpose ?? "register" };
	return { root, key, proof, challenge, client, requests, input };
}

// Deliberately independent wire encoding for a malicious *validly signed* offer:
// the server must check its own root/generation, not merely verify client bytes.
function resign(offer: z.infer<typeof WireOfferSchema>, device: ClientIdentity): unknown {
	const t = offer.transcript;
	const d = z.object({ id: z.string(), name: z.string(), platform: z.string(), arch: z.string() }).parse(t.device);
	return { ...offer, signature: sign(null, Buffer.from(JSON.stringify([
		"tern-omp-client-bridge/path-proof", "client", t.version, t.capability, t.brokerNonce, t.clientNonce,
		t.brokerKeyId, t.clientKeyId, d.id, d.name, d.platform, d.arch,
		t.serverInstance, t.clientRunId, t.pathId, t.epoch, t.purpose, t.relayRoot,
	])), createPrivateKey(device.privateKey)).toString("base64") };
}

test("loading never provisions; explicit provisioning preserves a private, independent key", async () => {
	const root = await directory();
	expect(await loadBrokerProofKey(root)).toBeUndefined();
	await expect(lstat(join(root, BROKER_PROOF_KEY_FILE))).rejects.toMatchObject({ code: "ENOENT" });
	const publicKey = await provisionBrokerProofKey(root);
	const original = await readFile(join(root, BROKER_PROOF_KEY_FILE));
	expect(publicKey.startsWith("-----BEGIN PUBLIC KEY-----\n")).toBe(true);
	expect(publicKey).not.toContain("PRIVATE");
	expect(publicKey).not.toBe(identity().publicKey);
	expect(await provisionBrokerProofKey(root)).toBe(publicKey);
	expect(await readFile(join(root, BROKER_PROOF_KEY_FILE))).toEqual(original);
	expect((await loadBrokerProofKey(root))!.publicKey).toBe(publicKey);
	if (process.platform !== "win32") {
		expect((await lstat(root)).mode & 0o7777).toBe(0o700);
		expect((await lstat(join(root, BROKER_PROOF_KEY_FILE))).mode & 0o7777).toBe(0o600);
	}
});

test("concurrent explicit provisioning cannot overwrite the published key", async () => {
	const root = await directory();
	const attempts = await Promise.allSettled([provisionBrokerProofKey(root), provisionBrokerProofKey(root)]);
	const published = (await loadBrokerProofKey(root))!.publicKey;
	expect(attempts.some(attempt => attempt.status === "fulfilled")).toBe(true);
	for (const attempt of attempts) {
		if (attempt.status === "fulfilled") expect(attempt.value).toBe(published);
		// A concurrent reader may see the temporary publication hard link. It
		// must reject that unsafe snapshot, never repair or replace the winner.
		else expect(["EEXIST", "BROKER_PROOF_KEY_INVALID"]).toContain(z.object({ code: z.string() }).parse(attempt.reason).code);
	}
	expect(await readdir(root)).toEqual([BROKER_PROOF_KEY_FILE]);
});

test.each(["malformed", "mismatched", "oversized"])("%s existing key is rejected without repair or reprovision", async kind => {
	const root = await directory();
	await provisionBrokerProofKey(root);
	const key = join(root, BROKER_PROOF_KEY_FILE);
	const original = z.object({ version: z.number(), publicKey: z.string(), privateKey: z.string() }).parse(JSON.parse(await readFile(key, "utf8")));
	const contents = kind === "malformed" ? "{broken" : kind === "oversized" ? "x".repeat(20_000) : JSON.stringify({ ...original, privateKey: identity().privateKey });
	await writeFile(key, contents);
	await expect(loadBrokerProofKey(root)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_INVALID" });
	await expect(provisionBrokerProofKey(root)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_INVALID" });
	expect(await readFile(key, "utf8")).toBe(contents);
});

test.skipIf(process.platform === "win32")("key symlinks, extra hard links and exposed permissions fail closed", async () => {
	const root = await directory();
	await provisionBrokerProofKey(root);
	const key = join(root, BROKER_PROOF_KEY_FILE);
	const saved = join(root, "original");
	await rename(key, saved);
	await symlink(saved, key);
	await expect(provisionBrokerProofKey(root)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_INVALID" });
	await rm(key); await link(saved, key);
	await expect(loadBrokerProofKey(root)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_INVALID" });
	await rm(saved); await chmod(key, 0o644);
	await expect(loadBrokerProofKey(root)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_INVALID" });
	expect((await lstat(key)).mode & 0o777).toBe(0o644);
});

test.each(["replaced", "modified", "removed"])("a loaded key refuses %s storage rather than silently adopting it", async kind => {
	const f = await fixture();
	const file = join(f.root, BROKER_PROOF_KEY_FILE);
	const contents = await readFile(file);
	if (kind === "replaced") { await rename(file, file + ".old"); await writeFile(file, contents, { mode: 0o600 }); }
	else if (kind === "modified") await writeFile(file, "{}\n");
	else await rm(file);
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "BROKER_PROOF_KEY_CHANGED" });
});

test("capability selection is explicit and malformed advertisements are not legacy success", async () => {
	const f = await fixture();
	expect(supportsPathProof(f.challenge)).toBe(true);
	for (const challenge of [undefined, null, {}, { nonce: f.challenge.nonce }, { ...f.challenge, capabilities: [] }, { ...f.challenge, capabilities: ["unrelated/1"] }]) expect(supportsPathProof(challenge)).toBe(false);
	await expect(provePath(f.client, { nonce: f.challenge.nonce }, f.input)).rejects.toMatchObject({ code: "PATH_PROOF_UNAVAILABLE" });
	for (const challenge of [{ capabilities: [PATH_PROOF_CAPABILITY] }, { ...f.challenge, protocol: 2 }, { ...f.challenge, brokerKeyId: "made-up" }, { ...f.challenge, nonce: "invalid" }]) {
		expect(supportsPathProof(challenge)).toBe(true);
		await expect(provePath(f.client, challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	}
	expect(f.requests).toEqual([]);
});

test("both signatures and a fresh nonce roundtrip authorize exactly one same-device registration", async () => {
	const f = await fixture();
	const result = await provePath(f.client, f.challenge, { ...f.input, expectedInstance: f.challenge.serverInstance });
	expect(result.serverInstance).toBe(f.challenge.serverInstance);
	expect(Number.isFinite(result.rttMs) && result.rttMs >= 0).toBe(true);
	expect(f.proof.consume(f.input.identity.device, result.registrationProof)).toEqual({ capability: PATH_PROOF_CAPABILITY, pathId: f.input.pathId, clientRunId: f.input.clientRunId, epoch: f.input.epoch, purpose: "register" });
	await expect(Promise.resolve().then(() => f.proof.consume(f.input.identity.device, result.registrationProof))).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
});

test.each(["broker-pin", "root", "generation", "device-private-key"])("wrong %s cannot complete the helper", async mismatch => {
	const f = await fixture();
	const input = { ...f.input };
	if (mismatch === "broker-pin") input.brokerPublicKey = identity().publicKey;
	if (mismatch === "root") input.relayRoot += "/another-root";
	if (mismatch === "generation") input.expectedInstance = crypto.randomUUID();
	if (mismatch === "device-private-key") input.identity = { ...input.identity, privateKey: identity().privateKey };
	await expect(provePath(f.client, f.challenge, input)).rejects.toMatchObject({ code: mismatch === "generation" ? "BROKER_GENERATION_CHANGED" : "HOST_UNPROVEN" });
});

const corruptions: [string, unknown][] = [
	["version", 4], ["capability", "path-handoff/1"], ["brokerNonce", randomBytes(32).toString("base64url")], ["clientNonce", randomBytes(32).toString("base64url")],
	["brokerKeyId", "broker_" + "0".repeat(64)], ["clientKeyId", "another-device"], ["serverInstance", "old-generation"],
	["clientRunId", "another-run"], ["pathId", "another-path"], ["epoch", 8], ["purpose", "probe"], ["relayRoot", "/other-root"],
];
test.each(corruptions)("a client signature cannot be reused after changing %s", async (field, value) => {
	const f = await fixture({ request(method, body) {
		if (method !== "path.prove") return body;
		const offer = WireOfferSchema.parse(body);
		return { ...offer, transcript: { ...offer.transcript, [field]: value } };
	} });
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("the descriptor is signed, not just the client ID", async () => {
	const f = await fixture({ request(method, body) {
		if (method !== "path.prove") return body;
		const offer = WireOfferSchema.parse(body);
		return { ...offer, transcript: { ...offer.transcript, device: { ...RecordSchema.parse(offer.transcript.device), name: "Renamed by relay" } } };
	} });
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test.each(["relayRoot", "serverInstance"])("even a valid device signature cannot choose the broker's %s", async field => {
	let device: ClientIdentity;
	const f = await fixture({ request(method, body) {
		if (method !== "path.prove") return body;
		const offer = WireOfferSchema.parse(body);
		offer.transcript[field] = "attacker-selected-value";
		return resign(offer, device);
	} });
	device = f.input.identity;
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test.each(["clientRunId", "pathId", "epoch", "purpose"])("the client checks broker signatures against its own %s", async field => {
	let device: ClientIdentity;
	const f = await fixture({ request(method, body) {
		if (method !== "path.prove") return body;
		const offer = WireOfferSchema.parse(body);
		offer.transcript[field] = field === "epoch" ? 99 : field === "purpose" ? "probe" : "another-scope";
		return resign(offer, device);
	} });
	device = f.input.identity;
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test.each(["broker-role", "ready-nonce", "ready-token", "ready-generation", "ready-signature"])("a forged %s response cannot produce a trusted disposition", async forgery => {
	let clientSignature = "";
	let brokerSignature = "";
	const f = await fixture({ request(method, body) {
		if (method === "path.prove") clientSignature = WireOfferSchema.parse(body).signature;
		return body;
	}, reply(method, body) {
		const response = RecordSchema.parse(body);
		if (method === "path.prove") {
			brokerSignature = z.string().parse(response.signature);
			return forgery === "broker-role" ? { ...response, signature: clientSignature } : response;
		}
		if (forgery === "ready-nonce") return { ...response, nonce: randomBytes(32).toString("base64url") };
		if (forgery === "ready-token") return { ...response, registrationProof: randomBytes(32).toString("base64url") };
		if (forgery === "ready-generation") return { ...response, serverInstance: "old-generation" };
		return { ...response, signature: brokerSignature };
	} });
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("confirmation must prove possession, cannot be replayed, and is not the client's first signature", async () => {
	let firstSignature = "";
	const f = await fixture({ request(method, body) {
		if (method === "path.prove") firstSignature = WireOfferSchema.parse(body).signature;
		return method === "path.confirm" ? { ...RecordSchema.parse(body), signature: firstSignature } : body;
	} });
	await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	const g = await fixture();
	await provePath(g.client, g.challenge, g.input);
	await expect(g.client.request("path.confirm", g.requests.find(request => request.method === "path.confirm")!.body)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test.each(["before-offer", "before-confirm", "before-register"])("proof lifetime is bounded %s without wall-clock sleeps", async stage => {
	let now = 0;
	const f = await fixture({ now: () => now, request(method, body) {
		if (stage === "before-confirm" && method === "path.confirm") now = PATH_PROOF_LIFETIME_MS;
		return body;
	} });
	if (stage === "before-offer") now = PATH_PROOF_LIFETIME_MS;
	if (stage !== "before-register") await expect(provePath(f.client, f.challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	else {
		const result = await provePath(f.client, f.challenge, f.input);
		now = PATH_PROOF_LIFETIME_MS;
		await expect(Promise.resolve().then(() => f.proof.consume(f.input.identity.device, result.registrationProof))).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	}
});

test.each(["probe-purpose", "wrong-device", "changed-descriptor", "wrong-token"])("%s proof cannot be consumed for registration", async invalid => {
	const f = await fixture({ purpose: invalid === "probe-purpose" ? "probe" : "register" });
	const result = await provePath(f.client, f.challenge, f.input);
	const device = invalid === "wrong-device" ? identity().device : invalid === "changed-descriptor" ? { ...f.input.identity.device, name: "Changed" } : f.input.identity.device;
	await expect(Promise.resolve().then(() => f.proof.consume(device, invalid === "wrong-token" ? "not-the-proof" : result.registrationProof))).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
	await expect(Promise.resolve().then(() => f.proof.consume(f.input.identity.device, result.registrationProof))).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
});

test("a verified probe provides eight independent nonce samples total and no registration permission", async () => {
	const f = await fixture({ purpose: "probe" });
	const proof = await provePath(f.client, f.challenge, f.input);
	for (let index = 0; index < 7; index++) expect(await samplePathRtt(f.client, proof.registrationProof)).toBeGreaterThanOrEqual(0);
	await expect(samplePathRtt(f.client, proof.registrationProof)).rejects.toMatchObject({ code: "PATH_SAMPLE_LIMIT" });
	await expect(f.client.request("path.sample", { registrationProof: proof.registrationProof, nonce: randomBytes(32).toString("base64url") })).rejects.toMatchObject({ code: "PATH_SAMPLE_LIMIT" });
	await expect(Promise.resolve().then(() => f.proof.consume(f.input.identity.device, proof.registrationProof))).rejects.toMatchObject({ code: "PATH_PROOF_REQUIRED" });
});

test("sample helpers reject wrong tickets, unproved peers and register-purpose proofs", async () => {
	const f = await fixture({ purpose: "probe" });
	await expect(samplePathRtt(f.client, "unproved-ticket")).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	const proof = await provePath(f.client, f.challenge, f.input);
	await expect(samplePathRtt(f.client, randomBytes(32).toString("base64url"))).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	const g = await fixture();
	await expect(samplePathRtt(g.client, proof.registrationProof)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	const registration = await provePath(g.client, g.challenge, g.input);
	await expect(samplePathRtt(g.client, registration.registrationProof)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	await expect(g.client.request("path.sample", { registrationProof: registration.registrationProof, nonce: randomBytes(32).toString("base64url") })).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("server sample nonce replay and wrong tickets cannot create extra measurements", async () => {
	const f = await fixture({ purpose: "probe" });
	const proof = await provePath(f.client, f.challenge, f.input);
	const nonce = randomBytes(32).toString("base64url");
	await expect(f.client.request("path.sample", { registrationProof: "wrong-ticket", nonce })).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	expect(await f.client.request("path.sample", { registrationProof: proof.registrationProof, nonce })).toEqual({ nonce });
	await expect(f.client.request("path.sample", { registrationProof: proof.registrationProof, nonce })).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	const initial = f.requests.find(request => request.method === "path.ready")!;
	await expect(f.client.request("path.sample", initial.body)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("a replayed sample response is not counted by the helper", async () => {
	let previous: unknown;
	const f = await fixture({ purpose: "probe", reply(method, body) {
		if (method !== "path.sample") return body;
		if (previous !== undefined) return previous;
		previous = body; return body;
	} });
	const proof = await provePath(f.client, f.challenge, f.input);
	await samplePathRtt(f.client, proof.registrationProof);
	await expect(samplePathRtt(f.client, proof.registrationProof)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("sampling does not extend the original proof deadline", async () => {
	let now = 0;
	const f = await fixture({ purpose: "probe", now: () => now });
	const proof = await provePath(f.client, f.challenge, f.input);
	now = PATH_PROOF_LIFETIME_MS - 1;
	await samplePathRtt(f.client, proof.registrationProof);
	now = PATH_PROOF_LIFETIME_MS;
	await expect(samplePathRtt(f.client, proof.registrationProof)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("an unresponsive sample has a two-second deadline rather than holding the probe open", async () => {
	const release = Promise.withResolvers<unknown>();
	const f = await fixture({ purpose: "probe", reply(method, body) { return method === "path.sample" ? release.promise : body; } });
	const proof = await provePath(f.client, f.challenge, f.input);
	try { await expect(samplePathRtt(f.client, proof.registrationProof)).rejects.toMatchObject({ code: "TIMEOUT" }); }
	finally { release.resolve({ nonce: "late-response" }); }
});

test.each(["unsigned-instance", "wrong-key-and-instance", "invalid-broker-signature"])("%s cannot impersonate an authenticated generation change", async forgery => {
	const f = await fixture({ reply(method, body) {
		return forgery === "invalid-broker-signature" && method === "path.prove" ? { ...RecordSchema.parse(body), signature: Buffer.alloc(64).toString("base64") } : body;
	} });
	const challenge = forgery === "unsigned-instance" ? { ...f.challenge, serverInstance: "unsigned-new-generation" } : f.challenge;
	const input = { ...f.input, expectedInstance: "previous-generation", ...(forgery === "wrong-key-and-instance" ? { brokerPublicKey: identity().publicKey } : {}) };
	await expect(provePath(f.client, challenge, input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

test("a fresh pinned broker signature authenticates a genuinely new generation", async () => {
	const f = await fixture();
	await expect(provePath(f.client, f.challenge, { ...f.input, expectedInstance: "previous-generation" })).rejects.toMatchObject({ code: "BROKER_GENERATION_CHANGED" });
});

test.each(["path.prove", "path.confirm", "path.ready", "path.sample"])("a peer's %s error cannot impersonate the local generation verdict", async method => {
	const f = await fixture({ purpose: "probe", request(name, body) {
		if (name === method) throw new BridgeError("BROKER_GENERATION_CHANGED", "Unauthenticated peer assertion");
		return body;
	} });
	const proving = provePath(f.client, f.challenge, { ...f.input, expectedInstance: method === "path.prove" ? "previous-generation" : f.challenge.serverInstance });
	if (method === "path.sample") {
		const result = await proving;
		await expect(samplePathRtt(f.client, result.registrationProof)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	} else await expect(proving).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
});

const malformedCapabilities: [string, unknown][] = [
	["string", PATH_PROOF_CAPABILITY], ["object", { [PATH_PROOF_CAPABILITY]: true }], ["number", 1], ["null", null], ["undefined", undefined],
	["mixed declared capability", [PATH_PROOF_CAPABILITY, null]], ["mixed unrelated capability", ["unrelated/1", false]],
	["oversized list", Array.from({ length: 17 }, (_, index) => `other/${index}`)], ["oversized name", ["x".repeat(81)]], ["empty name", [""]],
];
test.each(malformedCapabilities)("malformed %s capability declarations cannot enable legacy fallback", async (_kind, capabilities) => {
	const f = await fixture();
	const challenge = { ...f.challenge, capabilities };
	expect(supportsPathProof(challenge)).toBe(true);
	await expect(provePath(f.client, challenge, f.input)).rejects.toMatchObject({ code: "HOST_UNPROVEN" });
	expect(f.requests).toEqual([]);
});
