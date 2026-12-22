// SPDX-License-Identifier: MPL-2.0
import type { AdminRequest, BindingAdminReply } from "./admin-protocol.ts";
import { BridgeError } from "./protocol.ts";
import type { SessionBindings } from "./session-bindings.ts";

/** A broker-generated lease for one currently connected main watch or native draft. */
export interface LiveRegistration { sessionId: string; lease: string; pane?: string }

/** Synchronous: no connection lifecycle event or competing write can intervene between selection and CAS. */
export function handleAdminBinding(request: AdminRequest, live: () => Iterable<LiveRegistration>, instance: string,
	bindings: SessionBindings, broadcast: (sessionId: string) => void): BindingAdminReply {
	if (request.op === "activity" || request.op === "client.execute" || request.op === "client.context.close") {
		throw new BridgeError("INVALID_ADMIN_REQUEST", "This operation is not a session binding request.");
	}
	if (request.op === "list") return { op: "list", devices: bindings.devices().filter(device => device.online) };
	if (request.op === "sessions") {
		const sessions = new Map<string, Set<string>>();
		for (const { sessionId, pane } of live()) {
			let panes = sessions.get(sessionId);
			if (!panes) sessions.set(sessionId, panes = new Set());
			if (pane !== undefined) panes.add(pane);
		}
		return { op: "sessions", sessions: [...sessions].map(([sessionId, panes]) => ({ sessionId, panes: [...panes].sort() })) };
	}
	if (request.op === "set" && request.serverInstance !== instance) throw new BridgeError("STALE_ADMIN_TARGET", "The broker restarted; inspect the live binding before retrying.");
	const { target } = request;
	let selected: LiveRegistration | undefined;
	for (const registration of live()) {
		if ((target.sessionId !== undefined && registration.sessionId !== target.sessionId)
			|| (target.pane !== undefined && registration.pane !== target.pane)) continue;
		if (selected && selected.sessionId !== registration.sessionId) throw new BridgeError("AMBIGUOUS_PANE", "Multiple live OMP sessions report this server pane. Supply the exact --session too.");
		selected ??= registration;
	}
	if (!selected) throw new BridgeError("SESSION_NOT_FOUND", "No live OMP registration matches that server session/pane.");
	const { sessionId, lease } = selected;
	const panes = new Set<string>();
	for (const registration of live()) if (registration.sessionId === sessionId && registration.pane !== undefined) panes.add(registration.pane);
	if (request.op === "set" && (request.sessionId !== sessionId || request.lease !== lease)) {
		throw new BridgeError("STALE_ADMIN_TARGET", "The original session registration was replaced; no binding change was made.");
	}
	const binding = request.op === "set" ? bindings.setServerMembers(sessionId, request.clientIds, request.expectedRevision) : bindings.state(sessionId);
	if (request.op === "set" && binding.revision !== request.expectedRevision) broadcast(sessionId);
	return { op: request.op, snapshot: { sessionId, lease, panes: [...panes].sort(), serverInstance: instance, binding, devices: bindings.devices() } };
}
