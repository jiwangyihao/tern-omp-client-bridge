// SPDX-License-Identifier: MPL-2.0
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ResolvedView, UiIntentInput } from "./api.ts";
import type { Endpoint } from "./config.ts";
import { BridgeError, MAX_BOUND_CLIENTS, type BindingState, type DeviceStatus, type SwitchActor } from "./protocol.ts";
import { LocalUiStateSchema, UiIntentReceiptSchema } from "./schemas.ts";

export interface BindingTarget { readonly pane: string; readonly destinationId: string }
export type BindingVerb = "status" | "list" | "sessions" | "bind" | "unbind" | "switch" | "clear";
export interface BindingQuery { readonly verb: BindingVerb; readonly clientId?: string; readonly sessionId?: string }
export interface BindingReport {
	readonly pane: string;
	readonly sessionId: string;
	/** The paired client initiating this request, not necessarily a bound device. */
	readonly device: SwitchActor;
	readonly binding: BindingState;
	readonly devices: readonly DeviceStatus[];
}

// Don't return the local service's transfers, approval prompts, draft tokens or endpoint credentials.
const State = LocalUiStateSchema.pick({ device: true, connected: true, serverInstance: true, views: true, outcomes: true });
type Snapshot = z.infer<typeof State>;
type Intent = Extract<UiIntentInput, {kind: "resolve" | "bind"}>;

async function request<T>(endpoint: Endpoint, signal: AbortSignal, schema: z.ZodType<T>, intent?: Intent): Promise<T> {
	const response = await fetch(endpoint.url + (intent ? "/v1/intents" : "/v1/state"), {
		method: intent ? "POST" : "GET", redirect: "error", proxy: false, signal,
		headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
		body: intent && JSON.stringify(intent),
	});
	const body: unknown = await response.json();
	if (!response.ok) {
		const code = z.object({code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)}).safeParse(body);
		throw new BridgeError(code.success ? code.data.code : "CLIENT_REQUEST_FAILED", `The local Bridge client refused the ${intent?.kind ?? "state"} request (HTTP ${response.status}).`);
	}
	const result = schema.safeParse(body);
	if (!result.success) throw new BridgeError("INCOMPATIBLE_CLIENT", "Expected a protocol 3 Bridge client UI response; check the saved client control file.");
	return result.data;
}

/** Both entry points apply identical membership rules before their single CAS. */
export function desiredBindingClientIds(query: BindingQuery, binding: BindingState, devices: readonly DeviceStatus[]): readonly string[] {
	const { clientIds } = binding;
	if (query.verb === "clear") return [];
	const id = query.clientId;
	if (!id) throw new BridgeError("CLIENT_ID_REQUIRED", "Specify an exact client ID from binding list.");
	const member = clientIds.includes(id);
	const device = devices.find(candidate => candidate.id === id);
	if (!device && !member) throw new BridgeError("UNKNOWN_CLIENT", "Unknown client ID; use binding list, not a display name.");
	if (query.verb === "unbind") return clientIds.filter(current => current !== id);
	if (!member && !device?.online) throw new BridgeError("CLIENT_OFFLINE", "An offline client cannot be newly bound.");
	if (query.verb === "switch") return [id];
	if (member) return clientIds;
	if (clientIds.length >= MAX_BOUND_CLIENTS) throw new BridgeError("BINDING_LIMIT", `A session can bind at most ${MAX_BOUND_CLIENTS} clients.`);
	return [...clientIds, id].sort();
}

/** Read-only window locators select candidates. Only this client service's signed connection can act. */
export async function runBinding(query: BindingQuery, targets: readonly BindingTarget[], endpoint: Endpoint,
	signal = AbortSignal.timeout(20_000)): Promise<BindingReport[]> {
	if (targets.length === 0 && query.verb === "sessions") return [];
	if (targets.length === 0) throw new BridgeError("NO_OMP_PANE", "No eligible remote OMP pane in the selected window.");
	const readState = () => request(endpoint, signal, State);
	const post = (intent: Intent) => request(endpoint, signal, UiIntentReceiptSchema, intent);
	const initial = await readState();
	if (!initial.connected || !initial.serverInstance) throw new BridgeError("CLIENT_OFFLINE", "The originating Bridge client has no signed connection.");
	const device = { id: initial.device.id, name: initial.device.name };
	async function waitFor<T>(read: (snapshot: Snapshot) => T | undefined): Promise<T> {
		for (;;) {
			const snapshot = await readState();
			if (!snapshot.connected || snapshot.device.id !== device.id || snapshot.serverInstance !== initial.serverInstance) {
				throw new BridgeError("CONNECTION_CHANGED", "The originating client or broker connection changed.");
			}
			const value = read(snapshot);
			if (value !== undefined) return value;
			await delay(75, undefined, { signal });
		}
	}
	const report = (pane: string, view: ResolvedView): BindingReport => ({ pane, sessionId: view.sessionId, device, binding: view.state.binding, devices: view.state.devices });
	// Keep at most one CLI view per live destination and paired actor. Never replace a GUI view's handshake.
	// The broker revokes these IDs when the draft rotates or its client disconnects.
	const receipts = new Map<string, string>();
	for (const { destinationId } of targets) {
		if (receipts.has(destinationId)) continue;
		const viewId = `binding-cli:${destinationId}`;
		try { receipts.set(destinationId, (await post({ kind: "resolve", destinationId, viewId })).id); }
		catch (err) {
			// A window may also show panes on other brokers. A refused locator is not a session match.
			if (!(err instanceof BridgeError && err.code === "DESTINATION_CHANGED" && (query.verb === "sessions" || query.sessionId))) throw err;
		}
	}
	const matches = await waitFor(snapshot => {
		const found: { pane: string; view: ResolvedView }[] = [];
		for (const { pane, destinationId } of targets) {
			const id = receipts.get(destinationId);
			if (!id) continue;
			const viewId = `binding-cli:${destinationId}`;
			const view = snapshot.views[viewId];
			if (!view || view.resolveIntentId !== id) {
				if (snapshot.outcomes.some(done => done.id === id && done.viewId === viewId && done.kind === "resolve")) {
					throw new BridgeError("DESTINATION_CHANGED", "The selected OMP draft was revoked or its handshake superseded. Run the command again for the intended pane.");
				}
				return undefined;
			}
			if (view.viewId !== viewId || view.destinationId !== destinationId || view.sessionId !== view.state.binding.sessionId || view.state.serverInstance !== initial.serverInstance) {
				throw new BridgeError("INVALID_VIEW", "The handshake does not belong to the selected OMP destination.");
			}
			if (query.sessionId === undefined || view.sessionId === query.sessionId) found.push({ pane, view });
		}
		return found;
	});
	if (query.verb === "sessions") return matches.map(({pane, view}) => report(pane, view));
	if (!matches.length) throw new BridgeError("SESSION_NOT_FOUND", "No live OMP pane in this window matches the requested conversation.");
	if (matches.length !== 1) throw new BridgeError("AMBIGUOUS_PANE", "More than one pane matches. Select an exact --pane from binding sessions.");
	const { pane, view } = matches[0]!;
	if (query.verb === "status" || query.verb === "list") return [report(pane, view)];
	const clientIds = desiredBindingClientIds(query, view.state.binding, view.state.devices);
	const { viewId, sessionId, draftToken, destinationId } = view;
	try {
		// One CAS even for a no-op. A stale revision is not permission to recompute and retry.
		const receipt = await post({ kind: "bind", viewId, sessionId, draftToken, expectedRevision: view.state.binding.revision, clientIds });
		return await waitFor(snapshot => {
			const outcome = snapshot.outcomes.find(done => done.id === receipt.id && done.viewId === viewId && done.kind === "bind");
			if (!outcome) return undefined;
			if (outcome.error) throw new BridgeError("BINDING_NOT_CONFIRMED", `Binding not confirmed: ${outcome.error.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 400)}. Check binding status; nothing was replayed.`);
			const latest = snapshot.views[viewId];
			if (!latest || latest.destinationId !== destinationId || latest.draftToken !== draftToken || latest.sessionId !== sessionId
				|| latest.state.serverInstance !== initial.serverInstance || latest.state.binding.sessionId !== sessionId) {
				throw new BridgeError("DESTINATION_CHANGED", "The committed binding's original draft is no longer available.");
			}
			return [report(pane, latest)]; // A subsequent writer may already have advanced this revision.
		});
	} catch (err) {
		if (err instanceof BridgeError && err.code === "BINDING_NOT_CONFIRMED") throw err;
		throw new BridgeError("OUTCOME_UNKNOWN", "The binding result could not be confirmed. Inspect binding status for the original session before retrying; nothing was replayed.");
	}
}
