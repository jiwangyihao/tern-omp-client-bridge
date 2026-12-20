// SPDX-License-Identifier: MPL-2.0
// sshd's forced command: observe metadata, but execute and forward the real CLI relay unchanged.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { JsonLineDecoder } from "../../src/wire.ts";
import { ProbeEvidenceSchema, RegistrationAckSchema, type ProbeEvidence } from "./evidence.ts";

const root = process.argv[2]!;
const label = z.enum(["primary", "alternate"]).parse(process.argv[3]);
assert.equal(await realpath(root), root);
const info = await lstat(root);
assert.ok(info.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o777) === 0o700);
assert.equal(process.env.HOME, join(root, "home"));
const settings = z.object({
	remoteCommand: z.string(), bun: z.string(), cli: z.string(), stateDir: z.string(), socket: z.string(),
}).strict().parse(JSON.parse(await readFile(join(root, "relay-settings.json"), "utf8")));
// No arbitrary command, shell, forwarding, or alternative state root is accepted by this account.
if (process.env.SSH_ORIGINAL_COMMAND !== settings.remoteCommand) {
	console.error("SSH_PHASE_A_COMMAND_REJECTED");
	process.exit(126);
}
const control = createConnection(settings.socket);
const connected = Promise.withResolvers<void>();
control.once("connect", connected.resolve);
control.once("error", connected.reject);
await connected.promise;
const channel = crypto.randomUUID();
const report = (type: string, fields: Record<string, unknown> = {}) => {
	if (!control.destroyed) control.write(JSON.stringify({ type, label, channel, ...fields }) + "\n");
};
const child = spawn(settings.bun, [settings.cli, "relay", "--state-dir", settings.stateDir], {
	cwd: root, env: process.env, stdio: ["pipe", "pipe", "pipe"],
});
report("open", { pid: child.pid });
const closed = Promise.withResolvers<number>();
let stopping = false;
let force: NodeJS.Timeout | undefined;
const stop = () => {
	if (stopping || child.exitCode !== null || child.signalCode !== null) return;
	stopping = true;
	child.stdin.end();
	child.kill("SIGTERM");
	force = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2000);
};
const commands = new JsonLineDecoder(value => {
	if (z.object({ command: z.literal("stop") }).strict().safeParse(value).success) stop();
});
control.on("data", chunk => { try { commands.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk); } catch { stop(); } });
control.on("close", stop);
control.on("error", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
const Registration = z.object({ kind: z.literal("request"), method: z.literal("register"), id: z.string() });
const Result = z.object({ kind: z.literal("result"), id: z.string(), ok: z.boolean(), body: z.unknown().optional() });
const Execute = z.object({ kind: z.literal("request"), method: z.literal("execute"), body: z.object({ target: z.object({ requestId: z.string() }) }) });
const ProofOffer = z.object({ kind: z.literal("request"), method: z.literal("path.prove"), body: z.object({ transcript: ProbeEvidenceSchema }) });
const ReadyRequest = z.object({ kind: z.literal("request"), method: z.literal("path.ready"), id: z.string(), body: z.object({ nonce: z.string() }) });
const Echo = z.object({ nonce: z.string() });
const registrations = new Set<string>();
const readiness = new Map<string, string>();
let offered: ProbeEvidence | undefined;
const input = new JsonLineDecoder(value => {
	const register = Registration.safeParse(value);
	if (register.success) { registrations.add(register.data.id); report("register"); }
	const offer = ProofOffer.safeParse(value);
	if (offer.success) offered = offer.data.body.transcript;
	const ready = ReadyRequest.safeParse(value);
	if (ready.success) readiness.set(ready.data.id, ready.data.body.nonce);
}, 64 * 1024 * 1024);
const output = new JsonLineDecoder(value => {
	const result = Result.safeParse(value);
	if (result.success) {
		const { id, ok, body } = result.data;
		if (registrations.delete(id) && ok) report("registered", { registration: RegistrationAckSchema.parse(body) });
		const nonce = readiness.get(id);
		readiness.delete(id);
		if (nonce !== undefined && ok && offered) {
			assert.equal(Echo.parse(body).nonce, nonce, "Proof readiness must echo this channel's actual request nonce");
			report("proof-ready", { proof: offered });
		}
	}
	const execute = Execute.safeParse(value);
	if (execute.success) report("execute", { requestId: execute.data.body.target.requestId });
}, 64 * 1024 * 1024);
const observe = (decoder: JsonLineDecoder, chunk: Uint8Array | string) => {
	try { decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk); } catch { report("invalid-frame"); stop(); }
};
process.stdin.on("data", chunk => observe(input, chunk));
child.stdout.on("data", chunk => observe(output, chunk));
// These pipes, not the decoders, carry the original bytes. Nothing is injected or filtered.
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
process.stdin.on("error", stop);
child.stdin.on("error", stop);
process.stdout.on("error", stop);
child.once("error", () => { report("failed"); closed.resolve(1); });
child.once("close", (code, signal) => {
	clearTimeout(force);
	report("closed");
	closed.resolve(signal ? 1 : code ?? 1);
});
process.exitCode = await closed.promise;
clearTimeout(force);
process.stdin.unpipe(child.stdin);
process.stdin.destroy();
control.end();
