// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import type { ServerState } from "./api.ts";
import type { DeviceStatus } from "./protocol.ts";
import { BindingChangeSchema, BindingStateSchema, ClientActorSchema, ClientIdsSchema, DeviceStatusSchema, IdentifierSchema, ServerAdminActorSchema, ServerPaneIdSchema } from "./schemas.ts";

export { ServerPaneIdSchema };
const selector = z.object({ sessionId: IdentifierSchema.optional(), pane: ServerPaneIdSchema.optional() }).strict()
	.refine(value => value.sessionId !== undefined || value.pane !== undefined, "Specify an OMP session or server pane");

// Private AF_UNIX ABI, not an extension to the protocol-3 TCP/relay API.
export const AdminRequestSchema = z.discriminatedUnion("op", [
	z.object({ op: z.literal("sessions") }).strict(),
	z.object({ op: z.literal("list") }).strict(),
	z.object({ op: z.literal("status"), target: selector }).strict(),
	z.object({ op: z.literal("set"), target: selector, sessionId: IdentifierSchema, serverInstance: z.uuid(), lease: z.uuid(),
		expectedRevision: z.number().int().nonnegative(), clientIds: ClientIdsSchema }).strict(),
]);
export type AdminRequest = z.infer<typeof AdminRequestSchema>;
const session = z.object({ sessionId: IdentifierSchema, panes: z.array(ServerPaneIdSchema) }).strict();
export type AdminSession = z.infer<typeof session>;
export interface AdminSnapshot extends ServerState, AdminSession { readonly lease: string }
const devices = z.array(DeviceStatusSchema.strict());
const change = BindingChangeSchema.extend({ actor: z.union([ServerAdminActorSchema.strict(), ClientActorSchema.strict()]) }).strict();
const binding = BindingStateSchema.extend({ change: change.nullable() }).strict();
const snapshot = session.extend({ lease: z.uuid(), serverInstance: z.uuid(), binding, devices }).strict()
	.refine(value => value.binding.sessionId === value.sessionId, "Binding belongs to a different session");
export type AdminReply = { op: "sessions"; sessions: readonly AdminSession[] } | { op: "list"; devices: readonly DeviceStatus[] }
	| { op: "status" | "set"; snapshot: AdminSnapshot };
export const AdminReplySchema: z.ZodType<AdminReply> = z.discriminatedUnion("op", [
	z.object({ op: z.literal("sessions"), sessions: z.array(session) }).strict(),
	z.object({ op: z.literal("list"), devices: devices.refine(rows => rows.every(device => device.online)) }).strict(),
	z.object({ op: z.enum(["status", "set"]), snapshot }).strict(),
]);
