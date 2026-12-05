// SPDX-License-Identifier: MPL-2.0
import { ServerPaneIdSchema, type AdminRequest, type BindingAdminReply } from "./admin-protocol.ts";
import { adminRequest } from "./admin-socket.ts";
import { desiredBindingClientIds, type BindingQuery } from "./binding-command.ts";
import { BridgeError } from "./protocol.ts";

type Target = Extract<AdminRequest, { op: "status" }>["target"];

/** Host-native pane strings are selectors, never viewer window IDs or focus requests. */
export function adminBindingTarget(query: BindingQuery, pane: string | undefined, environment: NodeJS.ProcessEnv = process.env): Target {
	if (pane !== undefined && !ServerPaneIdSchema.safeParse(pane).success) throw new BridgeError("USAGE", "Server --pane requires a canonical numeric uint64 server-native pane ID, never @focused.");
	if (query.sessionId !== undefined || pane !== undefined) return { ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }), ...(pane === undefined ? {} : { pane }) };
	const inherited = environment.TERN_PANE;
	if (!ServerPaneIdSchema.safeParse(inherited).success) throw new BridgeError("TARGET_REQUIRED", "Specify --session and/or a numeric server-native --pane, or run in a host pane with a valid TERN_PANE. No focused or first-session fallback is allowed.");
	return { pane: inherited! };
}

function invalidReply(): BridgeError {
	return new BridgeError("INVALID_ADMIN_RESPONSE", "The local administrator socket returned an inconsistent operation or target; no request was retried.");
}

export async function runAdminBinding(query: BindingQuery, pane: string | undefined, stateDir: string, signal: AbortSignal, environment: NodeJS.ProcessEnv = process.env): Promise<BindingAdminReply> {
	if (query.verb === "sessions" || query.verb === "list") {
		if (pane !== undefined || query.sessionId !== undefined) throw new BridgeError("USAGE", "Server sessions and list are global; --pane and --session filters are not supported. Use status for a selected session.");
		const reply = await adminRequest(stateDir, { op: query.verb }, signal);
		if (reply.op !== query.verb) throw invalidReply();
		return reply;
	}
	const target = adminBindingTarget(query, pane, environment);
	const initial = await adminRequest(stateDir, { op: "status", target }, signal);
	if (initial.op !== "status") throw invalidReply();
	if ((target.sessionId !== undefined && initial.snapshot.sessionId !== target.sessionId)
		|| (target.pane !== undefined && !initial.snapshot.panes.includes(target.pane))) throw invalidReply();
	if (query.verb === "status") return initial;
	const { snapshot } = initial;
	// Keep the original selector and exact snapshot authority, including for a no-op.
	// A conflict, changed lease, lost reply or timeout never triggers another read/set.
	const desired = desiredBindingClientIds(query, snapshot.binding, snapshot.devices);
	const result = await adminRequest(stateDir, {
		op: "set", target, sessionId: snapshot.sessionId, lease: snapshot.lease,
		serverInstance: snapshot.serverInstance, expectedRevision: snapshot.binding.revision,
		clientIds: [...desired],
	}, signal);
	if (result.op !== "set" || result.snapshot.sessionId !== snapshot.sessionId || result.snapshot.lease !== snapshot.lease
		|| result.snapshot.serverInstance !== snapshot.serverInstance || result.snapshot.binding.clientIds.length !== desired.length
		|| desired.some((id, i) => result.snapshot.binding.clientIds[i] !== id)) {
		throw new BridgeError("OUTCOME_UNKNOWN", "The response did not confirm the binding on the original session. Inspect status; nothing was replayed.");
	}
	return result;
}
