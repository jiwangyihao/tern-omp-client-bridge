// SPDX-License-Identifier: MPL-2.0
import { BridgeError } from "./protocol.ts";
import type { RpcOptions, RpcPeer } from "./wire.ts";

// The broker owns these requests until the wire resolves, including time spent
// waiting for a native approval. Neither heartbeats nor completed receipts count.
export class BrokerActivity {
	readonly #running = { session: 0, direct: 0, disposal: 0 };
	#started = 0;
	#uncertain = 0;
	#peak = 0;

	async request(kind: "session" | "direct" | "disposal", peer: RpcPeer, body: unknown, options: RpcOptions): Promise<unknown> {
		this.#started++;
		this.#running[kind]++;
		this.#peak = Math.max(this.#peak, this.#running.session + this.#running.direct + this.#running.disposal);
		try {
			return await peer.request(kind === "disposal" ? "context.close" : "execute", body, options);
		} catch (error) {
			if (error instanceof BridgeError && ["OUTCOME_UNKNOWN", "CANCELLED", "TIMEOUT"].includes(error.code)) this.#uncertain++;
			throw error;
		} finally { this.#running[kind]--; }
	}

	snapshot(serverInstance: string, uploads: number, intents: Iterable<{phase: "pending" | "claimed" | "finished"}>, owners: Iterable<{ awaitingAttachment?: boolean }>) {
		let pending = 0, claimed = 0, awaitingAttachment = 0;
		for (const intent of intents) {
			if (intent.phase === "pending") pending++;
			if (intent.phase === "claimed") claimed++;
		}
		for (const owner of owners) if (owner.awaitingAttachment) awaitingAttachment++;
		const { session, direct, disposal } = this.#running;
		return { op: "activity" as const, serverInstance, session, direct, disposal, uploads, awaitingAttachment, pending, claimed,
			inFlight: session + direct + disposal + uploads + awaitingAttachment + pending + claimed,
			rpcStarted: this.#started, rpcPeak: this.#peak, rpcUncertain: this.#uncertain };
	}
}
