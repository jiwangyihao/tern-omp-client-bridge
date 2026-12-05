// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { handleAdminBinding, type LiveRegistration } from "../../src/admin-bindings.ts";
import { AdminRequestSchema, ServerPaneIdSchema, type AdminRequest, type AdminSnapshot } from "../../src/admin-protocol.ts";
import { SERVER_ADMIN_ACTOR, type DeviceDescriptor } from "../../src/protocol.ts";
import { BindingStateSchema } from "../../src/schemas.ts";
import { SessionBindings } from "../../src/session-bindings.ts";

const desktop: DeviceDescriptor = { id: "client_A", name: "Local server administrator", platform: "linux", arch: "x64" };
const laptop: DeviceDescriptor = { ...desktop, id: "client_B", name: "Laptop" };
const make = (sessionId: string, pane?: string): LiveRegistration => ({ sessionId, lease: crypto.randomUUID(), pane });
function fixture() {
	const table = new SessionBindings();
	table.connect(desktop); table.connect(laptop);
	const live = [make("conversation", "18446744073709551615"), make("conversation", "2"), make("headless")];
	const updates: string[] = [];
	const instance = crypto.randomUUID();
	const request = (input: AdminRequest) => handleAdminBinding(input, () => live, instance, table, id => updates.push(id));
	function inspect(target: {sessionId?: string; pane?: string}): AdminSnapshot {
		const response = request({ op: "status", target });
		if (response.op !== "status") throw Error("wrong status response");
		return response.snapshot;
	}
	const set = (snap: AdminSnapshot, clientIds: string[], target: {sessionId?: string; pane?: string} = { sessionId: snap.sessionId }) =>
		request({ op: "set", target, sessionId: snap.sessionId, expectedRevision: snap.binding.revision, serverInstance: snap.serverInstance, lease: snap.lease, clientIds });
	return { table, live, updates, request, inspect, set };
}

test("enumeration uses current registrations and connected clients, not historical state or a rendered window ID", () => {
	const f = fixture();
	f.table.state("observed-only"); f.table.disconnect(laptop.id);
	expect(f.request({ op: "sessions" })).toEqual({ op: "sessions", sessions: [
		{ sessionId: "conversation", panes: ["18446744073709551615", "2"] }, { sessionId: "headless", panes: [] },
	] });
	expect(f.request({ op: "list" })).toEqual({ op: "list", devices: [{ ...desktop, online: true }] });
	expect(() => f.inspect({ sessionId: "observed-only" })).toThrow("No live OMP");
	expect(() => f.inspect({ sessionId: "headless", pane: "2" })).toThrow("No live OMP");
	f.live.push(make("another-daemon", "2"));
	expect(() => f.inspect({ pane: "2" })).toThrow("Multiple live OMP");
	expect(f.inspect({ sessionId: "another-daemon", pane: "2" }).sessionId).toBe("another-daemon");
	for (const bad of ["00", "-1", "2.0", "18446744073709551616", "@focused", ""]) expect(ServerPaneIdSchema.safeParse(bad).success).toBe(false);
});

test("a stale lease, changed pane, broker restart or competing viewer cannot be overwritten", () => {
	const f = fixture();
	const old = f.inspect({ pane: "2" });
	f.live.splice(1, 1, make("conversation", "2"));
	expect(() => f.set(old, [desktop.id], { pane: "2" })).toThrow("replaced");
	const next = f.inspect({ pane: "2" });
	expect(() => f.set({ ...next, serverInstance: crypto.randomUUID() }, [], { pane: "2" })).toThrow("restarted");
	f.live.push(make("new-occupant", "2"));
	expect(() => f.set(next, [desktop.id], { pane: "2" })).toThrow("Multiple live OMP");
	f.table.setMembers("conversation", laptop.id, [laptop.id], 0);
	expect(() => f.set(next, [desktop.id], { pane: "2", sessionId: "conversation" })).toThrow("binding changed");
	expect(f.table.state("conversation").change?.actor.id).toBe(laptop.id);
	expect(f.updates).toEqual([]);
});

test("admin and client share revision/target rules, but neither display names nor client input can fabricate an admin actor", () => {
	const f = fixture(); const target = { sessionId: "conversation" };
	f.set(f.inspect(target), [desktop.id]);
	const state = f.table.state("conversation");
	expect(state.change).toMatchObject({ actor: SERVER_ADMIN_ACTOR, revision: 1, previousClientIds: [], clientIds: [desktop.id] });
	const captured = f.table.capture("conversation", "context", "original");
	f.set(f.inspect(target), [desktop.id]);
	expect(f.updates).toEqual(["conversation"]);
	f.table.setMembers("conversation", desktop.id, [laptop.id, desktop.id], 1);
	const clientActor = f.table.state("conversation").change!.actor;
	expect(clientActor).toEqual({ id: desktop.id, name: SERVER_ADMIN_ACTOR.name });
	expect(() => f.table.capture("conversation", "context", "ambiguous")).toThrow("Multiple clients");
	f.table.disconnect(desktop.id); f.set(f.inspect(target), [laptop.id]);
	expect(captured.device.id).toBe(desktop.id); expect(captured.bindingRevision).toBe(1);
	expect(f.table.capture("conversation", "context", "next").device.id).toBe(laptop.id);
	expect(() => f.set(f.inspect(target), [desktop.id])).toThrow("not connected");
	expect(() => f.table.setMembers("conversation", SERVER_ADMIN_ACTOR.id, [], 3)).toThrow("connected client");
	const snap = f.inspect(target);
	expect(AdminRequestSchema.safeParse({ op: "set", target, sessionId: snap.sessionId, lease: snap.lease, serverInstance: snap.serverInstance,
		expectedRevision: 3, clientIds: [], actor: clientActor }).success).toBe(false);
	// A v0.6.4 viewer strips extra keys when forwarding state to its local UI.
	const legacy = { ...state, change: { ...state.change, actor: { id: SERVER_ADMIN_ACTOR.id, name: SERVER_ADMIN_ACTOR.name } } };
	expect(BindingStateSchema.parse(legacy).change?.actor).toEqual(SERVER_ADMIN_ACTOR);
	expect(BindingStateSchema.safeParse({ ...state, change: { ...state.change, actor: { ...clientActor, kind: "server-admin" } } }).success).toBe(false);
});
