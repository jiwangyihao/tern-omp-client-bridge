// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { MAX_BOUND_CLIENTS, SERVER_ADMIN_ACTOR } from "./protocol.ts";

export const IdentifierSchema = z.string().min(1).max(256);
export const TailnetIPv4Schema = z.ipv4().refine(ip => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip));
export const ClientIdSchema = IdentifierSchema.regex(/^[A-Za-z0-9_-]+$/);
export const ClientIdsSchema = z.array(ClientIdSchema).max(MAX_BOUND_CLIENTS).refine(ids => new Set(ids).size === ids.length, "Duplicate client IDs");
/** Host-native Tern pane ID: preserve the decimal spelling without JS-number rounding. */
export const ServerPaneIdSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/).refine(id => id.length < 20 || id <= "18446744073709551615");
export const DeviceDescriptorSchema = z.object({
	id: ClientIdSchema,
	name: z.string().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/),
	platform: z.enum(["darwin", "win32", "linux"]),
	arch: z.string().min(1).max(32),
});
export const DeviceStatusSchema = DeviceDescriptorSchema.extend({ online: z.boolean() });
// Older v3 client services discard the extra kind on their local UI snapshots.
export const ServerAdminActorSchema = z.object({ id: z.literal(SERVER_ADMIN_ACTOR.id), name: z.literal(SERVER_ADMIN_ACTOR.name), kind: z.literal("server-admin").default("server-admin") });
export const ClientActorSchema = z.object({ id: ClientIdSchema, name: z.string(), kind: z.literal("client").optional() });
export const BindingChangeSchema = z.object({
	revision: z.number().int().nonnegative(), actor: z.union([ServerAdminActorSchema, ClientActorSchema]),
	previousClientIds: ClientIdsSchema, clientIds: ClientIdsSchema, at: z.string(),
});
export const BindingStateSchema = z.object({ sessionId: IdentifierSchema, clientIds: ClientIdsSchema, revision: z.number().int().nonnegative(), change: BindingChangeSchema.nullable() });
export const ServerStateSchema = z.object({ serverInstance: IdentifierSchema, binding: BindingStateSchema, devices: z.array(DeviceStatusSchema) });
export const ImportedFileSchema = z.object({ name: z.string(), path: z.string(), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const UiClaimSchema = z.object({ id: IdentifierSchema, kind: z.enum(["resolve", "bind", "attach", "paste"]), state: ServerStateSchema, files: z.array(ImportedFileSchema).optional(), text: z.string().optional() });
export const UiIntentSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("resolve"), viewId: IdentifierSchema, destinationId: IdentifierSchema }).strict(),
	z.object({ kind: z.literal("bind"), viewId: IdentifierSchema, sessionId: IdentifierSchema, draftToken: IdentifierSchema, clientIds: ClientIdsSchema, expectedRevision: z.number().int().nonnegative() }).strict(),
	z.object({ kind: z.literal("attach"), viewId: IdentifierSchema, sessionId: IdentifierSchema, draftToken: IdentifierSchema, transferId: IdentifierSchema }).strict(),
	z.object({ kind: z.literal("paste"), viewId: IdentifierSchema, sessionId: IdentifierSchema, draftToken: IdentifierSchema, text: z.string().min(1).max(512 * 1024) }).strict(),
]);
export const ToolNameSchema = z.enum(["read", "write", "edit", "grep", "glob", "bash", "eval"]);
export const InvocationSchema = z.object({
	sessionId: IdentifierSchema, contextId: IdentifierSchema, clientId: ClientIdSchema.optional(), tool: ToolNameSchema,
	params: z.record(z.string(), z.unknown()).refine(params => !Object.hasOwn(params, "clientId"), "clientId belongs on the invocation, not in native tool params"),
}).strict();
export const InvocationTargetSchema = z.object({ requestId: IdentifierSchema, sessionId: IdentifierSchema, contextId: IdentifierSchema, bindingRevision: z.number().int().nonnegative(), device: DeviceDescriptorSchema });
export const ExecuteRequestSchema = z.object({ target: InvocationTargetSchema, tool: ToolNameSchema, params: z.record(z.string(), z.unknown()) });
export const ToolResultSchema = z.object({
	content: z.array(z.union([
		z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
		z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }).passthrough(),
	])),
	details: z.unknown().optional(),
}).passthrough();
export const BackgroundResultSchema = z.object({ target: InvocationTargetSchema, result: ToolResultSchema });
export const EndpointSchema = z.object({ url: z.string().url(), token: z.string().min(16).max(256), pid: z.number().int().positive().optional() });
export const ClientIdentitySchema = z.object({ device: DeviceDescriptorSchema, publicKey: z.string().min(1).max(4096), privateKey: z.string().min(1).max(4096) });
export const UiIntentReceiptSchema = z.object({ id: IdentifierSchema, expiresAt: z.number().finite() }).strict();
export const UiIntentOutcomeSchema = z.object({ id: IdentifierSchema, viewId: IdentifierSchema, kind: z.enum(["resolve", "bind", "attach", "paste"]), error: z.string().optional() });
export const ResolvedViewSchema = z.object({ viewId: IdentifierSchema, resolveIntentId: IdentifierSchema, destinationId: IdentifierSchema, sessionId: IdentifierSchema, draftToken: IdentifierSchema, state: ServerStateSchema });
export const DraftDestinationSchema = z.object({ id: IdentifierSchema, serverInstance: IdentifierSchema, draftToken: IdentifierSchema });
export const DraftIntentSchema = z.object({ id: IdentifierSchema, destinationId: IdentifierSchema, sessionId: IdentifierSchema, draftToken: IdentifierSchema });
export const InteractionRequestSchema = z.object({ id: IdentifierSchema, contextId: IdentifierSchema, title: z.string(), message: z.string(), choices: z.array(z.object({ id: IdentifierSchema, label: z.string() })) });
export const TransferStatusSchema = z.object({ id: IdentifierSchema, viewId: IdentifierSchema, source: DeviceDescriptorSchema, phase: z.enum(["captured", "uploading", "ready", "attached", "failed", "cancelled"]), bytesSent: z.number().int().nonnegative(), totalBytes: z.number().int().nonnegative(), names: z.array(z.string()), error: z.string().optional() });
export const PanelRouteIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/);
const PanelTextSchema = z.string().min(1).max(240).regex(/^[^\x00-\x1f\x7f]*$/);
export const NativePanelSnapshotSchema = z.object({
	owner: PanelRouteIdSchema, panelId: PanelRouteIdSchema,
	source: PanelTextSchema, target: PanelTextSchema, agent: PanelTextSchema, connected: z.boolean(),
	devices: z.array(z.object({ name: PanelTextSchema, platform: PanelTextSchema, online: z.boolean(), bound: z.boolean() }).strict()).max(32),
	transfers: z.array(z.object({ id: PanelTextSchema, name: PanelTextSchema, phase: TransferStatusSchema.shape.phase, bytesSent: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), totalBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), error: z.literal("Transfer failed; open Transfers for details").optional() }).strict()).max(20),
	approvals: z.number().int().min(0).max(9999),
	error: z.literal("Bridge or original OMP target unavailable; see local status").optional(),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value)) <= 65536, "Panel snapshot exceeds 64 KiB");
export const PanelPublishSchema = z.object({ owner: PanelRouteIdSchema, panelId: PanelRouteIdSchema, destinationId: IdentifierSchema, snapshot: NativePanelSnapshotSchema }).strict().refine(value => value.owner === value.snapshot.owner && value.panelId === value.snapshot.panelId, "Snapshot ownership does not match its panel");
export const PanelCloseSchema = z.object({ owner: PanelRouteIdSchema, panelId: PanelRouteIdSchema }).strict();
export const PanelStateSchema = z.object({ owner: PanelRouteIdSchema, panelId: PanelRouteIdSchema, destinationId: IdentifierSchema, phase: z.enum(["waiting", "ready", "closed"]) });
export const LocalUiStateSchema = z.object({ device: DeviceDescriptorSchema, connected: z.boolean(), serverName: z.string(), serverInstance: IdentifierSchema.optional(), views: z.record(z.string(), ResolvedViewSchema), transfers: z.array(TransferStatusSchema), interactions: z.array(InteractionRequestSchema), panels: z.array(PanelStateSchema), outcomes: z.array(UiIntentOutcomeSchema).max(256) });
export const CaptureResultSchema = z.object({ id: IdentifierSchema, kind: z.literal("files"), names: z.array(z.string()) });
