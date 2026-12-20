// SPDX-License-Identifier: MPL-2.0
import type { ClientIdentity } from "./config.ts";
import { connectionForPath, loadClientPaths, loadOriginalPathTrust, originalGrantMatches, PathHealth, validateClientPathAuthorization, type ClientPath, type ClientPaths } from "./client-paths.ts";
import { openClientTransport, type ClientConnection, type ClientTransport } from "./client-transport.ts";
import { provePath, samplePathRtt, supportsPathProof } from "./path-proof.ts";
import { BridgeError } from "./protocol.ts";
import { RpcPeer } from "./wire.ts";

export interface DialRoute {
	readonly connection: ClientConnection;
	readonly policy?: ClientPaths;
	readonly candidate?: ClientPath;
	/** An independently validated original grant, but no usable candidate authorization. */
	readonly originalOnly?: boolean;
	readonly originalTrust?: Pick<ClientPaths, "grantDigest" | "brokerPublicKey" | "relayRoot">;
}

const ORIGINAL = "original";
export const PATH_SURVEY_INTERVAL_MS = 30_000;
const trustError = (e: unknown) => e instanceof BridgeError && ["HOST_UNPROVEN", "PATH_PROOF_REQUIRED", "PATH_PROOF_UNAVAILABLE", "BROKER_PROOF_KEY_CHANGED", "BROKER_PROOF_KEY_INVALID", "CLIENT_PATHS_INVALID"].includes(e.code);
const jitter = () => 0.8 + Math.random() * 0.4;

/** One candidate per tick, one short-lived proof socket, at most eight distinct nonce RTTs. */
export class PathSurvey {
	readonly health = new PathHealth();
	#cursor = 0;
	nextProbe(paths: readonly ClientPath[], activeId: string | undefined, now: number): ClientPath | undefined {
		for (let i = 0; i < paths.length; ++i) {
			const path = paths[this.#cursor % paths.length]!;
			this.#cursor = (this.#cursor + 1) % paths.length;
			if (path.id !== activeId && this.health.choose([path], now)) return path;
		}
		return undefined;
	}
	async recordProof(id: string, first: number, nextNonce: () => Promise<number>, current: () => boolean, now = () => performance.now()): Promise<void> {
		let rtt = first;
		for (let n = 0; n < 8; ++n) {
			if (!current()) return;
			this.health.success(id, rtt, now());
			if (n < 7) rtt = await nextNonce();
		}
	}
	/** The approved rescue order is consulted only after measured, eligible paths. */
	afterDisconnect(paths: readonly ClientPath[], now: number, originalWait: number, failedGroup?: string): ClientPath | "original" | number {
		const candidate = this.health.choose(paths, now, failedGroup);
		if (!originalWait && (!candidate || this.health.score(candidate.id, now) === undefined)) return ORIGINAL;
		return candidate ?? Math.max(100, Math.min(PATH_SURVEY_INTERVAL_MS, originalWait, this.health.nextDelay(paths, now)));
	}
}

/** Selects connections, never operations. A probe cannot register or execute. */
export class ClientPathRouter {
	readonly runId = crypto.randomUUID();
	#epoch = 0;
	#policy?: ClientPaths;
	#paused = false;
	#survey = new PathSurvey();
	#legacy = false;
	#requireProof = false;
	#originalQuarantined = false;
	#recovering = false;
	#anchorOnOriginal = false;
	#generation?: string;
	#failures = 0;
	#originalAfter = 0;
	#failedGroup?: string;
	#lastError?: string;
	#timer?: ReturnType<typeof setTimeout>;
	#stopProbe?: () => void;
	#probeTask?: Promise<void>;
	#watch = 0;

	constructor(private readonly pluginData: string, private readonly stateDir: string, private readonly source: Extract<ClientConnection, { kind: "ssh" }>, private readonly identity: ClientIdentity) {}

	async #load(): Promise<ClientPaths | undefined> {
		const next = await loadClientPaths(this.pluginData, this.source, this.identity.device.id, this.stateDir);
		if (this.#policy?.policyDigest !== next?.policyDigest) {
			this.#survey = new PathSurvey();
			this.#legacy = this.#requireProof = this.#originalQuarantined = this.#recovering = this.#anchorOnOriginal = false;
			this.#originalAfter = this.#failures = 0;
			this.#failedGroup = undefined;
		}
		this.#policy = next;
		this.#paused = next?.paused ?? false;
		return next;
	}

	/** No candidate is dialed until the original has been tried. Numbers are delays, not network attempts. */
	async next(): Promise<DialRoute | number> {
		let policy: ClientPaths | undefined;
		try { policy = await this.#load(); }
		catch (e) {
			this.#lastError = "CLIENT_PATHS_INVALID";
			if (!(await originalGrantMatches(this.pluginData, this.source, this.identity.device.id, this.stateDir, this.#policy?.grantDigest))) throw e;
			const wait = this.#originalQuarantined ? PATH_SURVEY_INTERVAL_MS : Math.min(PATH_SURVEY_INTERVAL_MS, this.#originalAfter - performance.now());
			if (wait > 0) return wait;
			const originalTrust = await loadOriginalPathTrust(this.pluginData, this.source, this.identity.device.id, this.stateDir);
			return { connection: this.source, originalTrust, originalOnly: true };
		}
		if (!policy) {
			// Revoking alternates does not erase an independently enrolled original broker pin.
			const originalTrust = await loadOriginalPathTrust(this.pluginData, this.source, this.identity.device.id, this.stateDir);
			return { connection: this.source, originalTrust, originalOnly: !!originalTrust };
		}
		const now = performance.now(), original = { connection: this.source, policy };
		const originalWait = this.#originalQuarantined ? Infinity : Math.max(0, this.#originalAfter - now);
		if (!this.#recovering || this.#legacy || this.#anchorOnOriginal || policy.paused) return originalWait ? Math.min(PATH_SURVEY_INTERVAL_MS, originalWait) : original;
		const choice = this.#survey.afterDisconnect(policy.paths, now, originalWait, this.#failedGroup);
		if (choice === ORIGINAL) return original;
		if (typeof choice === "number") return choice;
		try { return { connection: await connectionForPath(this.source, policy, choice), policy, candidate: choice }; }
		catch (e) {
			this.#survey.health.failure(choice.id, performance.now(), trustError(e));
			this.#lastError = "CLIENT_PATHS_INVALID";
			return originalWait ? 100 : original;
		}
	}

	/** Pause suppresses new elections, not an authorized active connection. Revocation stops new work. */
	async check(route: DialRoute, alreadyActive = true): Promise<void> {
		if (!route.candidate) return;
		if (!route.policy) throw new BridgeError("CLIENT_PATHS_CHANGED", "Candidate authorization is missing.");
		// The captured grant, manifest and this pin are rechecked in one batch. A pause
		// is a scheduling decision, not revocation of a healthy active channel.
		this.#paused = await validateClientPathAuthorization(this.source, route.policy, route.candidate, !alreadyActive);
	}

	async authenticate(route: DialRoute, peer: RpcPeer, challenge: unknown, previousInstance?: string) {
		const offered = supportsPathProof(challenge), trust = route.policy ?? route.originalTrust;
		if (!trust) {
			if (route.originalOnly && offered) throw new BridgeError("HOST_UNPROVEN", "No trusted broker pin is available for the advertised path proof.");
			return undefined;
		}
		if (!offered) {
			// Only the independent original SSH authorization can speak genuine legacy v3,
			// including after an operator rolls its broker binary back. No same-attempt retry.
			if (route.candidate || this.#originalQuarantined || (typeof challenge === "object" && challenge !== null && ("brokerKeyId" in challenge || "relayRoot" in challenge))) throw new BridgeError("PATH_PROOF_UNAVAILABLE", "This route did not negotiate the required broker proof.");
			this.#legacy = true;
			this.#requireProof = false;
			return undefined;
		}
		const epoch = ++this.#epoch, pathId = route.candidate?.id ?? ORIGINAL;
		const result = await provePath(peer, challenge, { identity: this.identity, brokerPublicKey: trust.brokerPublicKey,
			relayRoot: trust.relayRoot, clientRunId: this.runId, pathId, epoch, purpose: "register",
			expectedInstance: route.candidate ? previousInstance : undefined }).catch(error => {
			// provePath masks remote errors of this name; only a valid pinned broker signature gets here.
			if (route.candidate && error instanceof BridgeError && error.code === "BROKER_GENERATION_CHANGED") {
				this.#anchorOnOriginal = true;
				this.#originalAfter = 0;
			}
			throw error;
		});
		if (route.originalOnly) {
			const pinned = await loadOriginalPathTrust(this.pluginData, this.source, this.identity.device.id, this.stateDir);
			if (!pinned || pinned.grantDigest !== trust.grantDigest || pinned.brokerPublicKey !== trust.brokerPublicKey || pinned.relayRoot !== trust.relayRoot) throw new BridgeError("HOST_UNPROVEN", "The independent original proof approval changed.");
		}
		await this.check(route, false);
		return { ...result, epoch, pathId, clientRunId: this.runId };
	}

	failed(route: DialRoute, error: Error): void {
		this.#lastError = error instanceof BridgeError ? error.code : "CONNECTION_LOST";
		if (!route.originalOnly && (!route.policy || route.policy.policyDigest !== this.#policy?.policyDigest)) return;
		this.#recovering = true;
		const now = performance.now();
		if (route.candidate) {
			this.#failedGroup = route.candidate.group;
			this.#survey.health.failure(route.candidate.id, now, trustError(error));
		} else {
			if (trustError(error)) this.#originalQuarantined = true;
			this.#originalAfter = now + Math.min(300_000, 5_000 * 2 ** Math.min(this.#failures++, 6) * jitter());
		}
	}

	registered(route: DialRoute, proofRtt: number | undefined, serverInstance: string, onRevoked: (error: Error) => void): void {
		if (this.#generation !== undefined && this.#generation !== serverInstance) this.#survey.health.resetMeasurements();
		this.#generation = serverInstance;
		this.#recovering = this.#anchorOnOriginal = false;
		this.#lastError = this.#failedGroup = undefined;
		if (proofRtt !== undefined) {
			this.#requireProof = true;
			this.#legacy = false;
			if (route.candidate) this.#survey.health.success(route.candidate.id, proofRtt, performance.now());
		}
		if (!route.candidate) this.#failures = 0;
		if (!route.policy) return;
		const watch = ++this.#watch;
		const tick = async () => {
			try {
				if (route.candidate) await this.check(route);
				const policy = route.candidate ? route.policy : await this.#load();
				if (watch !== this.#watch || !policy || this.#paused || policy.policyDigest !== route.policy?.policyDigest || this.#legacy || proofRtt === undefined) return;
				const next = this.#survey.nextProbe(policy.paths, route.candidate?.id, performance.now());
				if (next) await this.#probe(policy, next, serverInstance, watch);
			} catch (e) {
				if (watch === this.#watch && route.candidate) onRevoked(e instanceof Error ? e : new Error("Local path approval unavailable"));
			} finally { if (watch === this.#watch) schedule(PATH_SURVEY_INTERVAL_MS); }
		};
		const schedule = (delay: number) => { this.#timer = setTimeout(() => { this.#probeTask = tick(); }, delay * jitter()); };
		schedule(750);
	}

	async #probe(policy: ClientPaths, candidate: ClientPath, serverInstance: string, watch: number): Promise<void> {
		let connection: ClientConnection;
		try { connection = await connectionForPath(this.source, policy, candidate); }
		catch (e) { if (watch === this.#watch) this.#survey.health.failure(candidate.id, performance.now(), trustError(e)); return; }
		if (watch !== this.#watch) return;
		const finished = Promise.withResolvers<void>();
		let channel: ClientTransport | undefined, challenged = false, live = true;
		const peer = new RpcPeer(frame => channel!.send(frame), undefined, (name, challenge) => {
			if (name !== "challenge" || challenged) { finished.reject(new BridgeError("HOST_UNPROVEN", "Invalid shadow challenge")); return; }
			challenged = true;
			void provePath(peer, challenge, { identity: this.identity, brokerPublicKey: policy.brokerPublicKey, relayRoot: policy.relayRoot,
				pathId: candidate.id, clientRunId: this.runId, epoch: ++this.#epoch, purpose: "probe", expectedInstance: serverInstance })
				.then(proof => this.#survey.recordProof(candidate.id, proof.rttMs, () => samplePathRtt(peer, proof.registrationProof), () => live && watch === this.#watch))
				.then(finished.resolve, finished.reject);
		});
		const timer = setTimeout(() => finished.reject(new BridgeError("TIMEOUT", "Shadow SSH proof timed out")), 15_000);
		this.#stopProbe = () => finished.reject(new BridgeError("CANCELLED", "Active connection retired"));
		try {
			channel = openClientTransport(connection, value => {
				try { peer.receive(value); } catch (e) { finished.reject(e); }
			}, finished.reject);
			await finished.promise;
		} catch (e) {
			if (watch === this.#watch) this.#survey.health.failure(candidate.id, performance.now(), trustError(e));
		} finally { live = false; clearTimeout(timer); this.#stopProbe = undefined; peer.close(); await channel?.close(); }
	}

	async stopObserving(): Promise<void> {
		++this.#watch;
		clearTimeout(this.#timer);
		this.#stopProbe?.();
		await this.#probeTask;
	}

	status(active?: DialRoute) {
		const now = performance.now();
		return { enabled: !!this.#policy, paused: this.#paused, active: active ? (active.candidate?.id ?? ORIGINAL) : null,
			mode: this.#legacy ? "original-only-legacy" : this.#requireProof ? "path-proof/1" : "original",
			lastError: this.#lastError, paths: this.#policy?.paths.map(p => ({ id: p.id, group: p.group, scoreMs: this.#survey.health.score(p.id, now) ?? null })) ?? [] };
	}
}
