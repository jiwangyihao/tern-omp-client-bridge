// SPDX-License-Identifier: MPL-2.0
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "./protocol.ts";

export const AbsolutePathSchema = z.string().min(1).max(32768).refine(value => path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value) && path.resolve(value) === value);
export const ClientResumePlanSchema = z.object({
	schema: z.literal(1), kind: z.literal("client-resume"),
	host: z.string().min(1).max(255), remoteCommand: z.string().min(1).max(32768).refine(value => !/[\x00-\x1f\x7f]/.test(value)),
	stateDir: AbsolutePathSchema, controlFile: AbsolutePathSchema, packageRoot: AbsolutePathSchema, runtime: AbsolutePathSchema,
	deviceId: z.string().regex(/^client_[a-f0-9]{32}$/), packageDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().refine(plan => plan.controlFile === path.join(plan.stateDir, "client.json"));
export type ClientResumePlan = z.infer<typeof ClientResumePlanSchema>;

export function validateHost(host: string): void {
	if (!host || host.length > 255 || host.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(host)) throw new BridgeError("USAGE", "Provide one trusted SSH host alias, without whitespace or SSH options.");
}

export function remotePath(value: string): string {
	const normalized = path.posix.normalize(value);
	if (!value.startsWith("/") || normalized === "/" || /[\x00-\x1f\x7f]/.test(value) || value.split("/").includes("..")) throw new BridgeError("USAGE", "Remote directory overrides must be absolute POSIX paths, not /, shell expressions or parent traversals.");
	return normalized;
}

/** Lex literal POSIX argv only; substitutions, expansion and shell operators are never evaluated. */
export function approvedBrokerRoot(remoteCommand: string): string {
	const invalid = () => new BridgeError("SERVICE_HOST_UNPROVEN", "The saved relay is not a literal managed broker route. Review the original setup before using an alias.");
	if (/[\x00-\x1f\x7f]/.test(remoteCommand)) throw invalid();
	const args: string[] = [];
	let token = "";
	let started = false;
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < remoteCommand.length; i++) {
		const char = remoteCommand[i]!;
		if (quote === "'") {
			if (char === "'") quote = undefined; else token += char;
		} else if (quote === '"') {
			if (char === '"') quote = undefined;
			else if (char === "\\") {
				const next = remoteCommand[++i];
				if (next === undefined || !['"', "\\", "$", "`"].includes(next)) throw invalid();
				token += next;
			} else if (char === "$" || char === "`") throw invalid();
			else token += char;
		} else if (char === " ") {
			if (started) { args.push(token); token = ""; started = false; }
		} else if (char === "'" || char === '"') { quote = char; started = true; }
		else if (char === "\\") {
			const next = remoteCommand[++i];
			if (next === undefined) throw invalid();
			token += next; started = true;
		} else if (/^[A-Za-z0-9_./:@%+=,-]$/.test(char)) { token += char; started = true; }
		else throw invalid();
	}
	if (quote) throw invalid();
	if (started) args.push(token);
	if (args.length !== 5 || args[2] !== "relay" || args[3] !== "--state-dir" || !args[0]!.startsWith("/") || !args[1]!.startsWith("/") || path.posix.basename(args[1]!) !== "cli.ts") throw invalid();
	return remotePath(args[4]!);
}
