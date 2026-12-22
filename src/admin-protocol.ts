// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import type { ServerState } from "./api.ts";
import type { DeviceDescriptor, DeviceStatus, ToolResult } from "./protocol.ts";
import { BindingChangeSchema, BindingStateSchema, ClientActorSchema, ClientIdSchema, ClientIdsSchema, DeviceDescriptorSchema, DeviceStatusSchema, IdentifierSchema, ServerAdminActorSchema, ServerPaneIdSchema, ToolNameSchema, ToolResultSchema } from "./schemas.ts";

export { ServerPaneIdSchema };
const selector = z.object({ sessionId: IdentifierSchema.optional(), pane: ServerPaneIdSchema.optional() }).strict()
	.refine(value => value.sessionId !== undefined || value.pane !== undefined, "Specify an OMP session or server pane");

export const MAX_ADMIN_EXEC_TIMEOUT_MS = 3_600_000;

// Private AF_UNIX ABI, not an extension to the protocol-3 TCP/relay API.
export const AdminRequestSchema = z.discriminatedUnion("op", [
	z.object({ op: z.literal("activity") }).strict(),
	z.object({ op: z.literal("sessions") }).strict(),
	z.object({ op: z.literal("list") }).strict(),
	z.object({ op: z.literal("status"), target: selector }).strict(),
	z.object({ op: z.literal("set"), target: selector, sessionId: IdentifierSchema, serverInstance: z.uuid(), lease: z.uuid(),
		expectedRevision: z.number().int().nonnegative(), clientIds: ClientIdsSchema }).strict(),
	z.object({
		op: z.literal("client.execute"),
		clientId: ClientIdSchema,
		contextId: IdentifierSchema,
		tool: ToolNameSchema,
		params: z.record(z.string(), z.unknown()),
		timeoutMs: z.number().int().min(0).max(MAX_ADMIN_EXEC_TIMEOUT_MS).optional(),
	}).strict(),
	z.object({
		op: z.literal("client.context.close"),
		clientId: ClientIdSchema,
		contextId: IdentifierSchema,
	}).strict(),
]);
export type AdminRequest = z.infer<typeof AdminRequestSchema>;
export type BindingAdminRequest = Extract<AdminRequest, { op: "sessions" | "list" | "status" | "set" }>;
const session = z.object({ sessionId: IdentifierSchema, panes: z.array(ServerPaneIdSchema) }).strict();
export type AdminSession = z.infer<typeof session>;
export interface AdminSnapshot extends ServerState, AdminSession { readonly lease: string }
const devices = z.array(DeviceStatusSchema.strict());
const change = BindingChangeSchema.extend({ actor: z.union([ServerAdminActorSchema.strict(), ClientActorSchema.strict()]) }).strict();
const binding = BindingStateSchema.extend({ change: change.nullable() }).strict();
const snapshot = session.extend({ lease: z.uuid(), serverInstance: z.uuid(), binding, devices }).strict()
	.refine(value => value.binding.sessionId === value.sessionId, "Binding belongs to a different session");
export type BindingAdminReply = { op: "sessions"; sessions: readonly AdminSession[] } | { op: "list"; devices: readonly DeviceStatus[] }
	| { op: "status" | "set"; snapshot: AdminSnapshot };
const count = z.number().int().nonnegative();
const activity = z.object({ op: z.literal("activity"), serverInstance: z.uuid(), pathProof: z.boolean(), session: count, direct: count, disposal: count,
	uploads: count, awaitingAttachment: count, pending: count, claimed: count, inFlight: count, rpcStarted: count, rpcPeak: count, rpcUncertain: count }).strict();
export type AdminReply = BindingAdminReply
	| z.infer<typeof activity>
	| { op: "client.execute"; device: DeviceDescriptor; result: ToolResult }
	| { op: "client.context.close"; ok: true };
export const AdminReplySchema: z.ZodType<AdminReply> = z.discriminatedUnion("op", [
	activity,
	z.object({ op: z.literal("sessions"), sessions: z.array(session) }).strict(),
	z.object({ op: z.literal("list"), devices: devices.refine(rows => rows.every(device => device.online)) }).strict(),
	z.object({ op: z.enum(["status", "set"]), snapshot }).strict(),
	z.object({ op: z.literal("client.execute"), device: DeviceDescriptorSchema.strict(), result: ToolResultSchema }).strict(),
	z.object({ op: z.literal("client.context.close"), ok: z.literal(true) }).strict(),
]);
