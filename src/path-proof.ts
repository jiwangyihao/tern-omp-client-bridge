// SPDX-License-Identifier: MPL-2.0
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { publicKeyId, type ClientIdentity } from "./config.ts";
import { BridgeError, PROTOCOL_VERSION, type DeviceDescriptor } from "./protocol.ts";
import { DeviceDescriptorSchema, IdentifierSchema } from "./schemas.ts";
import type { RpcPeer } from "./wire.ts";

export const PATH_PROOF_CAPABILITY = "path-proof/1";
export const PATH_PROOF_LIFETIME_MS = 15_000;
const MAX_CAPABILITIES = 16;
const MAX_CAPABILITY_LENGTH = 80;
const NonceSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const SignatureSchema = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const BrokerKeyIdSchema = z.string().regex(/^broker_[a-f0-9]{64}$/);
const RootSchema = z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/);
const ChallengeSchema = z.object({
	nonce: NonceSchema, protocol: z.literal(PROTOCOL_VERSION), capabilities: z.array(z.string().min(1).max(MAX_CAPABILITY_LENGTH)).max(MAX_CAPABILITIES),
	serverInstance: IdentifierSchema, brokerKeyId: BrokerKeyIdSchema, relayRoot: RootSchema,
});
const TranscriptSchema = z.object({
	version: z.literal(PROTOCOL_VERSION), capability: z.literal(PATH_PROOF_CAPABILITY),
	brokerNonce: NonceSchema, clientNonce: NonceSchema, brokerKeyId: BrokerKeyIdSchema, clientKeyId: IdentifierSchema,
	device: DeviceDescriptorSchema.strict(), serverInstance: IdentifierSchema, clientRunId: IdentifierSchema,
	pathId: IdentifierSchema, epoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	purpose: z.enum(["probe", "register"]), relayRoot: RootSchema,
}).strict();
export type Transcript = z.infer<typeof TranscriptSchema>;
export type Role = "client" | "broker" | "client-ready" | "broker-ready";
const OfferSchema = z.object({ transcript: TranscriptSchema, publicKey: z.string().min(1).max(4096), signature: SignatureSchema }).strict();
const OfferReplySchema = z.object({ capability: z.literal(PATH_PROOF_CAPABILITY), serverInstance: IdentifierSchema, signature: SignatureSchema }).strict();
const ConfirmationSchema = z.object({ nonce: NonceSchema, signature: SignatureSchema }).strict();
const ReadySchema = OfferReplySchema.extend({ nonce: NonceSchema, registrationProof: NonceSchema }).strict();
const EchoRequestSchema = z.object({ registrationProof: NonceSchema, nonce: NonceSchema }).strict();
const EchoReplySchema = z.object({ nonce: NonceSchema }).strict();
const MAX_EXTRA_SAMPLES = 7;
const SAMPLE_TIMEOUT_MS = 2000;
const probeSamples = new WeakMap<RpcPeer, { ticket: string; deadline: number; remaining: number }>();

function unproven(): BridgeError { return new BridgeError("HOST_UNPROVEN", "The path did not prove the pinned broker, device and current connection scope"); }
export function ed25519(publicKey: string): KeyObject {
	const key = createPublicKey(publicKey);
	if (key.asymmetricKeyType !== "ed25519") throw unproven();
	return key;
}
export function brokerKeyId(key: KeyObject): string { return "broker_" + createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex"); }
export function payload(role: Role, t: Transcript, ...extra: string[]): Buffer {
	return Buffer.from(JSON.stringify([
		"tern-omp-client-bridge/path-proof", role, t.version, t.capability, t.brokerNonce, t.clientNonce,
		t.brokerKeyId, t.clientKeyId, t.device.id, t.device.name, t.device.platform, t.device.arch,
		t.serverInstance, t.clientRunId, t.pathId, t.epoch, t.purpose, t.relayRoot, ...extra,
	]));
}
function matchesDevice(a: DeviceDescriptor, b: DeviceDescriptor): boolean { return a.id === b.id && a.name === b.name && a.platform === b.platform && a.arch === b.arch; }

/** Advertisement gate, not authentication: a claimed capability or malformed
 * capability declaration must enter provePath and may never trigger v3 fallback. */
export function supportsPathProof(challenge: unknown): boolean {
	if (typeof challenge !== "object" || challenge === null || !Object.hasOwn(challenge, "capabilities")) return false;
	const capabilities = (challenge as { capabilities: unknown }).capabilities;
	if (!Array.isArray(capabilities) || capabilities.length > MAX_CAPABILITIES) return true;
	for (const capability of capabilities) {
		if (typeof capability !== "string" || capability.length === 0 || capability.length > MAX_CAPABILITY_LENGTH || capability === PATH_PROOF_CAPABILITY) return true;
	}
	return false;
}

export interface PathProofOptions {
	identity: ClientIdentity; brokerPublicKey: string; relayRoot: string; pathId: string; clientRunId: string; epoch: number;
	purpose: "probe" | "register"; expectedInstance?: string;
}

async function pathRequest(peer: RpcPeer, method: string, body: unknown, timeoutMs: number): Promise<unknown> {
	try { return await peer.request(method, body, { timeoutMs }); }
	catch (error) {
		// This verdict controls original-route backoff. Only local verification
		// of a pinned signature may emit it, never a peer's error frame.
		if (error instanceof BridgeError && error.code === "BROKER_GENERATION_CHANGED") throw unproven();
		throw error;
	}
}

/** No register, execution, disposal, lease renewal or fallback occurs here. The
 * caller must keep this peer and explicitly register only after verification. */
export async function provePath(peer: RpcPeer, challenge: unknown, options: PathProofOptions): Promise<{ serverInstance: string; rttMs: number; registrationProof: string }> {
	probeSamples.delete(peer);
	const parsed = ChallengeSchema.safeParse(challenge);
	if (!parsed.success || !parsed.data.capabilities.includes(PATH_PROOF_CAPABILITY)) {
		if (supportsPathProof(challenge)) throw unproven();
		throw new BridgeError("PATH_PROOF_UNAVAILABLE", "The peer did not negotiate path-proof/1; no candidate registration was attempted");
	}
	const offer = parsed.data;
	let brokerKey: KeyObject;
	let transcript: Transcript;
	let clientKey: KeyObject;
	try {
		brokerKey = ed25519(options.brokerPublicKey);
		if (offer.brokerKeyId !== brokerKeyId(brokerKey) || offer.relayRoot !== options.relayRoot) throw unproven();
		if (publicKeyId(options.identity.publicKey) !== options.identity.device.id) throw unproven();
		clientKey = createPrivateKey(options.identity.privateKey);
		if (clientKey.asymmetricKeyType !== "ed25519") throw unproven();
		transcript = TranscriptSchema.parse({
			version: PROTOCOL_VERSION, capability: PATH_PROOF_CAPABILITY, brokerNonce: offer.nonce,
			clientNonce: randomBytes(32).toString("base64url"), brokerKeyId: offer.brokerKeyId, clientKeyId: options.identity.device.id,
			device: options.identity.device, serverInstance: offer.serverInstance, clientRunId: options.clientRunId,
			pathId: options.pathId, epoch: options.epoch, purpose: options.purpose, relayRoot: options.relayRoot,
		});
	} catch { throw unproven(); }
	const started = performance.now();
	const remaining = () => {
		const ms = PATH_PROOF_LIFETIME_MS - (performance.now() - started);
		if (ms <= 0) throw unproven();
		return ms;
	};
	const response = OfferReplySchema.safeParse(await pathRequest(peer, "path.prove", {
		transcript, publicKey: options.identity.publicKey, signature: sign(null, payload("client", transcript), clientKey).toString("base64"),
	}, remaining()));
	if (!response.success || response.data.serverInstance !== transcript.serverInstance || !verify(null, payload("broker", transcript), brokerKey, Buffer.from(response.data.signature, "base64"))) throw unproven();
	remaining();
	if (options.expectedInstance !== undefined && transcript.serverInstance !== options.expectedInstance) throw new BridgeError("BROKER_GENERATION_CHANGED", "The authenticated candidate is not the expected broker generation");
	const nonce = randomBytes(32).toString("base64url");
	const ready = ReadySchema.safeParse(await pathRequest(peer, "path.confirm", {
		nonce, signature: sign(null, payload("client-ready", transcript, response.data.signature, nonce), clientKey).toString("base64"),
	}, remaining()));
	remaining();
	if (!ready.success || ready.data.serverInstance !== transcript.serverInstance || ready.data.nonce !== nonce
		|| !verify(null, payload("broker-ready", transcript, response.data.signature, nonce, ready.data.registrationProof), brokerKey, Buffer.from(ready.data.signature, "base64"))) throw unproven();
	const deadline = started + PATH_PROOF_LIFETIME_MS;
	const rttMs = await nonceRoundTrip(peer, "path.ready", ready.data.registrationProof, deadline);
	if (options.purpose === "probe") probeSamples.set(peer, { ticket: ready.data.registrationProof, deadline, remaining: MAX_EXTRA_SAMPLES });
	return { serverInstance: transcript.serverInstance, rttMs, registrationProof: ready.data.registrationProof };
}

async function nonceRoundTrip(peer: RpcPeer, method: "path.ready" | "path.sample", registrationProof: string, deadline: number): Promise<number> {
	const nonce = randomBytes(32).toString("base64url");
	const started = performance.now();
	if (started >= deadline) throw unproven();
	const reply = EchoReplySchema.safeParse(await pathRequest(peer, method, { registrationProof, nonce }, Math.min(SAMPLE_TIMEOUT_MS, deadline - started)));
	const ended = performance.now();
	if (!reply.success || reply.data.nonce !== nonce || ended >= deadline || ended - started > SAMPLE_TIMEOUT_MS) throw unproven();
	return ended - started;
}

/** Seven extra nonce RTTs on an already verified short-lived probe only. Neither
 * the client nor the broker extends the original fifteen-second deadline. */
export async function samplePathRtt(peer: RpcPeer, registrationProof: string): Promise<number> {
	const samples = probeSamples.get(peer);
	if (!samples || samples.ticket !== registrationProof) throw unproven();
	if (samples.remaining === 0) throw new BridgeError("PATH_SAMPLE_LIMIT", "This probe has already used its seven additional nonce samples");
	samples.remaining--;
	try { return await nonceRoundTrip(peer, "path.sample", registrationProof, samples.deadline); }
	catch (error) { probeSamples.delete(peer); throw error; }
}

/** One instance per socket, not per device: no standby ownership or handoff. */
export class BrokerPathProof {
	readonly #deadline: number;
	#phase: "fresh" | "offered" | "confirmed" | "proved" | "spent" | "failed" = "fresh";
	#transcript?: Transcript;
	#clientKey?: KeyObject;
	#brokerSignature?: string;
	#registrationProof?: string;
	readonly #sampleNonces = new Set<string>();
	#samples = 0;
	constructor(private readonly key: { readonly id: string; sign(role: Role, transcript: Transcript, ...extra: string[]): string; assertUnchanged(): void }, private readonly nonce: string, private readonly serverInstance: string, private readonly relayRoot: string, private readonly now: () => number = () => performance.now()) {
		this.#deadline = now() + PATH_PROOF_LIFETIME_MS;
	}
	challenge(): z.infer<typeof ChallengeSchema> {
		return { nonce: this.nonce, protocol: PROTOCOL_VERSION, capabilities: [PATH_PROOF_CAPABILITY], serverInstance: this.serverInstance, brokerKeyId: this.key.id, relayRoot: this.relayRoot };
	}
	#live(): void { if (this.now() >= this.#deadline) throw unproven(); }
	begin(body: unknown): z.infer<typeof OfferReplySchema> {
		if (this.#phase !== "fresh") throw unproven();
		this.#phase = "failed";
		this.#live();
		const parsed = OfferSchema.safeParse(body);
		if (!parsed.success) throw unproven();
		const { transcript: t, publicKey, signature } = parsed.data;
		if (t.brokerNonce !== this.nonce || t.brokerKeyId !== this.key.id || t.serverInstance !== this.serverInstance || t.relayRoot !== this.relayRoot || t.clientKeyId !== t.device.id) throw unproven();
		let clientKey: KeyObject;
		try {
			clientKey = ed25519(publicKey);
			if (publicKeyId(publicKey) !== t.device.id || !verify(null, payload("client", t), clientKey, Buffer.from(signature, "base64"))) throw unproven();
		} catch { throw unproven(); }
		const brokerSignature = this.key.sign("broker", t);
		this.#transcript = t; this.#clientKey = clientKey; this.#brokerSignature = brokerSignature; this.#phase = "offered";
		return { capability: PATH_PROOF_CAPABILITY, serverInstance: this.serverInstance, signature: brokerSignature };
	}
	confirm(body: unknown): z.infer<typeof ReadySchema> {
		if (this.#phase !== "offered") throw unproven();
		this.#phase = "failed";
		this.#live();
		const parsed = ConfirmationSchema.safeParse(body);
		if (!parsed.success || !verify(null, payload("client-ready", this.#transcript!, this.#brokerSignature!, parsed.data.nonce), this.#clientKey!, Buffer.from(parsed.data.signature, "base64"))) throw unproven();
		const registrationProof = randomBytes(32).toString("base64url");
		const signature = this.key.sign("broker-ready", this.#transcript!, this.#brokerSignature!, parsed.data.nonce, registrationProof);
		this.#registrationProof = registrationProof; this.#phase = "confirmed";
		this.#sampleNonces.add(parsed.data.nonce);
		return { capability: PATH_PROOF_CAPABILITY, serverInstance: this.serverInstance, nonce: parsed.data.nonce, registrationProof, signature };
	}
	#echo(body: unknown): { nonce: string } {
		this.#live();
		const parsed = EchoRequestSchema.safeParse(body);
		if (!parsed.success || parsed.data.registrationProof !== this.#registrationProof || this.#sampleNonces.has(parsed.data.nonce)
			|| parsed.data.nonce === this.#transcript!.brokerNonce || parsed.data.nonce === this.#transcript!.clientNonce) throw unproven();
		this.#sampleNonces.add(parsed.data.nonce);
		return { nonce: parsed.data.nonce };
	}
	ready(body: unknown): { nonce: string } {
		if (this.#phase !== "confirmed") throw unproven();
		this.#phase = "failed";
		const reply = this.#echo(body);
		this.#phase = "proved";
		return reply;
	}
	sample(body: unknown): { nonce: string } {
		if (this.#phase !== "proved" || this.#transcript?.purpose !== "probe") throw unproven();
		this.#live();
		if (this.#samples >= MAX_EXTRA_SAMPLES) throw new BridgeError("PATH_SAMPLE_LIMIT", "This probe has already used its seven additional nonce samples");
		const reply = this.#echo(body);
		this.#samples++;
		return reply;
	}
	consume(device: DeviceDescriptor, registrationProof: string | undefined): { capability: typeof PATH_PROOF_CAPABILITY; clientRunId: string; pathId: string; epoch: number; purpose: "register" } {
		const phase = this.#phase;
		this.#phase = "spent";
		this.#live();
		this.key.assertUnchanged();
		const t = this.#transcript;
		if (phase !== "proved" || !t || t.purpose !== "register" || registrationProof !== this.#registrationProof || !matchesDevice(t.device, device)) throw new BridgeError("PATH_PROOF_REQUIRED", "Registration requires a fresh register-purpose proof for this device on this exact socket");
		this.#registrationProof = undefined;
		return { capability: PATH_PROOF_CAPABILITY, clientRunId: t.clientRunId, pathId: t.pathId, epoch: t.epoch, purpose: "register" };
	}
}
