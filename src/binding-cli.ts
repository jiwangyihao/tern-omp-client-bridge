// SPDX-License-Identifier: MPL-2.0
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { runBinding, type BindingQuery, type BindingReport, type BindingTarget, type BindingVerb } from "./binding-command.ts";
import { parseEndpoint, protectPrivatePath, type Endpoint } from "./config.ts";
import { BridgeError } from "./protocol.ts";
import { ClientIdSchema } from "./schemas.ts";
import { isAbsoluteTernExecutablePath, resolveTernExecutable } from "./tern-executable.ts";
import { ternDirectories } from "./tern-directories.ts";

const VERBS = ["status", "list", "sessions", "bind", "unbind", "switch", "clear"] as const;
const VALUE_FLAGS = ["pane", "session", "control", "plugin-data", "tern-executable"];
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEADLINE_MS = 20_000;

export const BINDING_HELP = `Usage: tern-omp-bridge binding COMMAND [OPTIONS]

  status | list | sessions
  bind CLIENT_ID | unbind CLIENT_ID | switch CLIENT_ID | clear

  --pane ID|@focused       Exact native pane ID, not a title or client name
  --session OMP_ID         Exact OMP conversation ID, not a Tern session name
  --control ENDPOINT       Absolute local socket path or loopback TCP port
  --plugin-data ABS_PATH   This device's omp-client-bridge plugin data directory
  --tern-executable PATH   Absolute native Tern executable path on this device
  --json                  Public report JSON (sessions: array; others: object)

status shows the binding; list also shows paired clients and online state.
bind adds a client, unbind removes one, switch replaces the entire set with one
client, and clear removes all. Client IDs come from list; names are not IDs.
Commands default to @focused; sessions enumerates eligible panes in the selected
window. --session alone searches those panes. --pane plus --session pins both.
An ambiguous session requires --pane. No first-window/global-socket fallback:
run in a local Tern pane, or explicitly supply --control for the intended window.
SSH environments require --control. The saved client.json identifies the actor;
there are no actor, credential, URL, or client-name overrides. The Tern link only
reads pane context; authenticated client intents perform changes without replay.
A deadline or lost outcome is not evidence a change failed: inspect status for
the original session before retrying. No binding request is retried automatically.
`;

export interface BindingCliOptions {
	readonly query: BindingQuery;
	readonly pane: string;
	readonly json: boolean;
	readonly control?: string;
	readonly pluginData?: string;
	readonly ternExecutable?: string;
}

function usage(message: string): never { throw new BridgeError("USAGE", message); }
function paneId(value: string): boolean { return /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value)); }
function absolutePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
	const paths = platform === "win32" ? path.win32 : path.posix;
	return value.length > 0 && value.length <= 32768 && !UNSAFE_TEXT.test(value) && paths.isAbsolute(value)
		&& (platform !== "win32" || paths.parse(value).root.length > 1);
}
function controlEndpoint(value: string): boolean {
	return absolutePath(value) || (/^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535);
}

export function parseBindingArguments(args: readonly string[]): BindingCliOptions {
	const verb = args[0];
	if (!VERBS.includes(verb as BindingVerb)) usage("binding requires status, list, sessions, bind, unbind, switch, or clear; use binding --help");
	let index = 1;
	let clientId: string | undefined;
	if (verb === "bind" || verb === "unbind" || verb === "switch") {
		clientId = args[index++];
		if (!ClientIdSchema.safeParse(clientId).success || clientId!.startsWith("-")) usage(`${verb} requires one exact CLIENT_ID from binding list`);
	}
	const values = new Map<string, string>();
	let json = false;
	while (index < args.length) {
		const flag = args[index++]!;
		if (flag === "--json") {
			if (json) usage("Duplicate --json");
			json = true;
			continue;
		}
		if (!flag.startsWith("--") || !VALUE_FLAGS.includes(flag.slice(2))) usage("Unknown binding argument; use binding --help");
		const key = flag.slice(2);
		if (values.has(key)) usage(`Duplicate --${key}`);
		const value = args[index++];
		if (!value || value.startsWith("-") || UNSAFE_TEXT.test(value)) usage(`--${key} requires a nonempty safe value`);
		values.set(key, value);
	}
	const explicitPane = values.get("pane");
	if (explicitPane !== undefined && explicitPane !== "@focused" && !paneId(explicitPane)) usage("--pane must be @focused or a canonical nonnegative safe-integer pane ID");
	const sessionId = values.get("session");
	if (sessionId !== undefined && sessionId.length > 256) usage("--session is limited to 256 characters");
	const control = values.get("control");
	if (control !== undefined && !controlEndpoint(control)) usage("--control must be an absolute local socket path or a loopback port from 1 to 65535");
	const pluginData = values.get("plugin-data");
	if (pluginData !== undefined && !absolutePath(pluginData)) usage("--plugin-data must be an absolute path on this device");
	const ternExecutable = values.get("tern-executable");
	if (ternExecutable !== undefined && !isAbsoluteTernExecutablePath(ternExecutable)) usage("--tern-executable must be an absolute native executable path on this device");
	return {
		query: { verb: verb as BindingVerb, ...(clientId === undefined ? {} : { clientId }), ...(sessionId === undefined ? {} : { sessionId }) },
		pane: explicitPane ?? (verb === "sessions" || sessionId !== undefined ? "all" : "@focused"), json,
		...(control === undefined ? {} : { control }), ...(pluginData === undefined ? {} : { pluginData }),
		...(ternExecutable === undefined ? {} : { ternExecutable }),
	};
}

/** Match install-tern's native state roots, not the bridge service's state root. */
export function defaultBindingPluginData(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
	const paths = platform === "win32" ? path.win32 : path.posix;
	const { state: root } = ternDirectories(undefined, environment, platform, home);
	if (!absolutePath(root, platform)) throw new BridgeError("BINDING_CONFIG", "Tern plugin data must resolve to an absolute safe path; pass --plugin-data");
	return paths.join(root, "plugin-data", "omp-client-bridge");
}

/** Never let inherited global/window socket overrides bypass the selected scope. */
export function bindingNativeEnvironment(control: string | undefined, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	if (control !== undefined && !controlEndpoint(control)) usage("Invalid local --control endpoint");
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(environment)) if (!key.toUpperCase().startsWith("TERN_") || key === "TERN_CONFIG_DIR") env[key] = value;
	if (control !== undefined) return env;
	const pane = environment.TERN_PANE;
	const socket = environment.TERN_PANE_SOCKET;
	if (!pane || !paneId(pane) || !socket || !controlEndpoint(socket) || environment.SSH_CONNECTION || environment.SSH_CLIENT || environment.SSH_TTY) {
		throw new BridgeError("WINDOW_REQUIRED", "Run in a local Tern pane or supply --control for the intended local window; no global or first-window fallback is allowed.");
	}
	env.TERN_PANE = pane;
	env.TERN_PANE_SOCKET = socket;
	if (environment.TERN_WINDOW_KEY !== undefined) {
		if (environment.TERN_WINDOW_KEY.length > 256 || UNSAFE_TEXT.test(environment.TERN_WINDOW_KEY)) throw new BridgeError("WINDOW_REQUIRED", "Invalid local Tern window context; supply --control explicitly.");
		env.TERN_WINDOW_KEY = environment.TERN_WINDOW_KEY;
	}
	return env;
}

function channelError(): BridgeError { return new BridgeError("BINDING_CONTEXT_INVALID", "Invalid or unsafe local binding context channel; no binding change was requested."); }
function missing(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
function owned(info: { uid: number; mode: number }): boolean {
	return (typeof process.getuid !== "function" || info.uid === process.getuid()) && (process.platform === "win32" || (info.mode & 0o022) === 0);
}
async function directoryInfo(directory: string, privateOnly = false) {
	const info = await lstat(directory);
	if (!info.isDirectory() || info.isSymbolicLink() || !owned(info) || (privateOnly && process.platform !== "win32" && (info.mode & 0o077) !== 0)) throw channelError();
	return info;
}

async function boundedFile(file: string, limit: number, signal: AbortSignal): Promise<string> {
	signal.throwIfAborted();
	const before = await lstat(file);
	if (!before.isFile() || before.isSymbolicLink() || !owned(before) || before.nlink !== 1 || before.size > limit) throw channelError();
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const info = await handle.stat();
		if (!info.isFile() || !owned(info) || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino || info.size > limit) throw channelError();
		const bytes = Buffer.allocUnsafe(info.size + 1);
		let length = 0;
		while (length < bytes.length) {
			signal.throwIfAborted();
			const read = await handle.read(bytes, length, bytes.length - length, length);
			if (!read.bytesRead) break;
			length += read.bytesRead;
		}
		if (length !== info.size) throw channelError();
		signal.throwIfAborted();
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
	} finally { await handle.close(); }
}

export async function resolveBindingMetadata(options: BindingCliOptions, signal: AbortSignal): Promise<{ pluginData: string; ternExecutable: string; endpoint: Endpoint }> {
	const pluginData = options.pluginData ?? defaultBindingPluginData();
	await directoryInfo(pluginData);
	let saved: { controlFile: string; ternExecutable?: unknown };
	try {
		const schema = z.object({ controlFile: z.string().refine(value => absolutePath(value) && path.basename(value) === "client.json"), ternExecutable: z.unknown().optional() });
		saved = schema.parse(JSON.parse(await boundedFile(path.join(pluginData, "config.json"), 64 * 1024, signal)));
	} catch {
		signal.throwIfAborted();
		throw new BridgeError("BINDING_CONFIG", "Saved plugin config must name an absolute client.json controlFile on this device; run explicit Bridge setup or install-tern first.");
	}
	let endpoint: Endpoint;
	try {
		endpoint = parseEndpoint(await boundedFile(saved.controlFile, 4096, signal));
	} catch {
		signal.throwIfAborted();
		throw new BridgeError("CLIENT_METADATA_UNAVAILABLE", "The saved Bridge client endpoint is unavailable or invalid; start this device's approved client before binding.");
	}
	const ternExecutable = await resolveTernExecutable({ explicit: options.ternExecutable, saved: saved.ternExecutable });
	signal.throwIfAborted();
	return { pluginData, ternExecutable, endpoint };
}

const TargetsResponse = z.object({ schema: z.literal(1), targets: z.array(z.object({ pane: z.string().refine(paneId), destinationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict()).max(4096) }).strict();
const ErrorResponse = z.object({ schema: z.literal(1), error: z.string().min(1).max(1024) }).strict();

export function parseBindingTargets(input: unknown, pane: string): BindingTarget[] {
	if (ErrorResponse.safeParse(input).success) throw new BridgeError("BINDING_CONTEXT_UNAVAILABLE", "The selected Tern window could not discover the requested OMP context; check the pane and plugin installation.");
	const result = TargetsResponse.safeParse(input);
	if (!result.success) throw channelError();
	const targets = result.data.targets;
	if (new Set(targets.map(target => target.pane)).size !== targets.length || (pane !== "all" && targets.length > 1)
		|| (pane !== "all" && pane !== "@focused" && (!paneId(pane) || targets.some(target => target.pane !== pane)))) throw channelError();
	return targets;
}

/** Read only a completed response in the caller's private, preexisting nonce directory. */
export async function readBindingTargets(directory: string, pane: string, signal: AbortSignal): Promise<BindingTarget[] | undefined> {
	await directoryInfo(directory, true);
	try { await boundedFile(path.join(directory, "done"), 32, signal); }
	catch (error) { if (missing(error)) return undefined; throw error; }
	let input: unknown;
	try { input = JSON.parse(await boundedFile(path.join(directory, "response.json"), MAX_RESPONSE_BYTES, signal)); }
	catch { signal.throwIfAborted(); throw channelError(); }
	return parseBindingTargets(input, pane);
}

async function openContext(executable: string, control: string | undefined, env: NodeJS.ProcessEnv, nonce: string, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const args = ["ctl", ...(control === undefined ? [] : ["--control", control]), "open-url", `omp-bridge-cli://context/${nonce}`];
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	// No shell or inherited stdio; neither client credentials nor the operation are sent to Tern.
	const child = spawn(executable, args, { env, stdio: "ignore", windowsHide: true });
	const abort = () => { child.kill("SIGKILL"); };
	const finish = (error?: Error) => {
		signal.removeEventListener("abort", abort);
		if (signal.aborted) reject(signal.reason);
		else if (error) reject(error);
		else resolve();
	};
	child.once("error", () => finish(new BridgeError("TERN_CONTROL_FAILED", "Tern could not open the private context request in the selected local window.")));
	child.once("close", code => finish(code === 0 ? undefined : new BridgeError("TERN_CONTROL_FAILED", "Tern rejected the private context request; check the selected local window and plugin.")));
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();
	await promise;
}

export async function discoverBindingTargets(options: BindingCliOptions, metadata: { pluginData: string; ternExecutable: string }, signal: AbortSignal, environment: NodeJS.ProcessEnv = process.env): Promise<BindingTarget[]> {
	const env = bindingNativeEnvironment(options.control, environment);
	signal.throwIfAborted();
	if (options.pane !== "all" && options.pane !== "@focused" && !paneId(options.pane)) throw channelError();
	if (options.control === undefined && absolutePath(env.TERN_PANE_SOCKET!)) {
		let socket;
		try { socket = await lstat(env.TERN_PANE_SOCKET!); } catch { /* Stale context is not permission to use another window. */ }
		if (!socket?.isSocket() || (typeof process.getuid === "function" && socket.uid !== process.getuid())) throw new BridgeError("WINDOW_REQUIRED", "The local Tern pane socket is unavailable or unowned; supply --control for the intended window.");
	}
	await directoryInfo(metadata.pluginData);
	const base = path.join(metadata.pluginData, "binding-cli");
	try {
		await mkdir(base, { mode: 0o700 });
	} catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
	await directoryInfo(base, true);
	await protectPrivatePath(base, true, { signal });
	const nonce = randomBytes(16).toString("hex");
	const directory = path.join(base, nonce);
	signal.throwIfAborted();
	await mkdir(directory, { mode: 0o700 });
	try {
		await protectPrivatePath(directory, true, { signal });
		const initial = await directoryInfo(directory, true);
		const request = path.join(directory, "request.json");
		signal.throwIfAborted();
		await writeFile(request, JSON.stringify({ schema: 1, pane: options.pane }), { flag: "wx", mode: 0o600, signal });
		await protectPrivatePath(request, false, { signal });
		await openContext(metadata.ternExecutable, options.control, env, nonce, signal);
		for (;;) {
			signal.throwIfAborted();
			const current = await directoryInfo(directory, true);
			if (initial.dev !== current.dev || initial.ino !== current.ino) throw channelError();
			const targets = await readBindingTargets(directory, options.pane, signal);
			if (targets !== undefined) return targets;
			await delay(25, undefined, { signal });
		}
	} finally {
		// A late window callback may only read an existing request, never recreate it.
		await rm(directory, { recursive: true, force: true });
	}
}

/** Escape terminal controls without changing the JSON string value they represent. */
export function bindingTerminalText(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character => character.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
}

export function formatBindingReports(options: Pick<BindingCliOptions, "query" | "json">, reports: readonly BindingReport[]): string {
	if (options.query.verb !== "sessions" && reports.length !== 1) throw new BridgeError("INVALID_BINDING_REPORT", "Expected exactly one confirmed session report.");
	// Explicit projection is also a guard against future private engine fields leaking.
	const publicReports = reports.map(report => ({
		pane: report.pane, sessionId: report.sessionId, device: { id: report.device.id, name: report.device.name },
		binding: { sessionId: report.binding.sessionId, clientIds: report.binding.clientIds, revision: report.binding.revision,
			change: report.binding.change === null ? null : { revision: report.binding.change.revision, actor: { id: report.binding.change.actor.id, name: report.binding.change.actor.name }, previousClientIds: report.binding.change.previousClientIds, clientIds: report.binding.change.clientIds, at: report.binding.change.at } },
		devices: report.devices.map(device => ({ id: device.id, name: device.name, platform: device.platform, arch: device.arch, online: device.online })),
	}));
	if (options.json) return bindingTerminalText(JSON.stringify(options.query.verb === "sessions" ? publicReports : publicReports[0]));
	if (!publicReports.length) return "No eligible OMP sessions in the selected window.";
	const text = bindingTerminalText;
	return publicReports.map(report => {
		const lines = [`Session ${text(report.sessionId)} (pane ${text(report.pane)})`, `This device: ${text(report.device.name)} (${text(report.device.id)})`, `Binding revision: ${report.binding.revision}`];
		lines.push(report.binding.clientIds.length ? "Bound clients:" : "Bound clients: none (unbound)");
		for (const id of report.binding.clientIds) {
			const device = report.devices.find(candidate => candidate.id === id);
			lines.push(`  ${text(id)}${device ? `  ${text(device.name)}  ${device.online ? "online" : "offline"}` : "  status unavailable"}`);
		}
		const change = report.binding.change;
		lines.push(change ? `Last change: revision ${change.revision} by ${text(change.actor.name)} (${text(change.actor.id)}) at ${text(change.at)}\n  [${change.previousClientIds.map(text).join(", ")}] -> [${change.clientIds.map(text).join(", ")}]` : "Last change: none");
		if (options.query.verb === "list") {
			lines.push("Paired clients:");
			for (const device of report.devices) lines.push(`  ${text(device.id)}  ${text(device.name)}  ${device.online ? "online" : "offline"}  ${report.binding.clientIds.includes(device.id) ? "bound" : "unbound"}`);
			if (!report.devices.length) lines.push("  none");
		}
		return lines.join("\n");
	}).join("\n\n");
}

export async function bindingCommand(options: BindingCliOptions): Promise<string> {
	// Validate scope before reading credentials or creating a request directory.
	bindingNativeEnvironment(options.control);
	const cancelled = new AbortController();
	const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(DEADLINE_MS)]);
	const interrupt = () => { process.exitCode = 130; cancelled.abort(new BridgeError("CANCELLED", "Binding command interrupted; nothing was replayed.")); };
	const terminate = () => { process.exitCode = 143; cancelled.abort(new BridgeError("CANCELLED", "Binding command terminated; nothing was replayed.")); };
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", terminate);
	try {
		const metadata = await resolveBindingMetadata(options, signal);
		const targets = await discoverBindingTargets(options, metadata, signal);
		return formatBindingReports(options, await runBinding(options.query, targets, metadata.endpoint, signal));
	} catch (error) {
		if (error instanceof BridgeError) throw error;
		if (signal.aborted) throw new BridgeError(cancelled.signal.aborted ? "CANCELLED" : "BINDING_TIMEOUT", "Binding command stopped before a confirmed result; inspect status for the original session before retrying. Nothing was replayed.");
		throw new BridgeError("BINDING_UNAVAILABLE", "Binding command failed; check the local plugin, client connection, and selected window.");
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}
