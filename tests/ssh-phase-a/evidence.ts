// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";

// Only non-secret metadata from actual wire frames crosses the private observer socket.
export const PathProofEvidenceSchema = z.object({
	capability: z.string(), purpose: z.enum(["probe", "register"]), pathId: z.string(),
	clientRunId: z.string(), epoch: z.number().int(),
});
export const ProbeEvidenceSchema = PathProofEvidenceSchema.extend({ serverInstance: z.string() });
export type ProbeEvidence = z.infer<typeof ProbeEvidenceSchema>;
export const RegistrationAckSchema = z.object({
	device: z.object({ id: z.string() }), serverInstance: z.string(), pathProof: PathProofEvidenceSchema.optional(),
});
export const RelayEventSchema = z.object({
	type: z.enum(["open", "register", "registered", "proof-ready", "execute", "invalid-frame", "failed", "closed"]),
	label: z.enum(["primary", "alternate"]), channel: z.string().uuid(), pid: z.number().int().positive().optional(), requestId: z.string().optional(),
	registration: RegistrationAckSchema.optional(), proof: ProbeEvidenceSchema.optional(),
}).strict();
export type RelayEvent = z.infer<typeof RelayEventSchema>;
