// SPDX-License-Identifier: MPL-2.0
import path from "node:path";
import { absoluteCwd } from "./exec-cwd.ts";
import { MAX_ADMIN_EXEC_TIMEOUT_MS } from "./admin-protocol.ts";
import { bindingTerminalText } from "./binding-cli.ts";
import { directClientExec, directClientPull, directClientPush, joinCommandArgs, listOnlineClients, type DirectExecResult, type DirectPullResult, type DirectPushResult } from "./client-control.ts";
import { defaultStateDir } from "./config.ts";
import { BridgeError, type DeviceStatus } from "./protocol.ts";

export const CLIENT_CONTROL_VERBS = ["list", "exec", "push", "pull"] as const;
export type ClientControlVerb = (typeof CLIENT_CONTROL_VERBS)[number];

const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export const CLIENT_CONTROL_HELP = `Usage: tern-omp-bridge client COMMAND [OPTIONS]

Direct server-local control over online Clients (via private 0600 admin.sock,
requiring no OMP session or session binding):

  client list [--state-dir ABS_PATH] [--json]
  client exec <CLIENT_ID_OR_NAME> [--cwd DIR] [--timeout MS] [--state-dir ABS_PATH] [--json] -- <COMMAND...>
  client exec <CLIENT_ID_OR_NAME> [--cwd DIR] [--timeout MS] [--state-dir ABS_PATH] [--json] --command <CMD>
  client push <CLIENT_ID_OR_NAME> <LOCAL_FILE> <REMOTE_PATH> [--state-dir ABS_PATH] [--json]
  client pull <CLIENT_ID_OR_NAME> <REMOTE_PATH> <LOCAL_FILE> [--state-dir ABS_PATH] [--json]

Outbound client daemon (run on the client device):

  client --host SSH_ALIAS [--name NAME] [--state-dir PATH] [--cwd PATH] [--remote-command COMMAND]

Notes:
  - <CLIENT_ID_OR_NAME> matches an exact online client ID first, otherwise a unique online display name.
    Ambiguous duplicate names are rejected; use the exact ID from "client list".
  - --state-dir must be an absolute path on the Linux agent host; omitted uses TERN_OMP_BRIDGE_HOME or default.
  - --cwd must be absolute on the target client. Omit it for a private temporary directory removed after exec.
  - <REMOTE_PATH> is passed to the target client as-is (POSIX or Windows paths supported).
  - --timeout is in milliseconds (0 disables the command deadline; max ${MAX_ADMIN_EXEC_TIMEOUT_MS}ms).
  - client exec forwards stdout/stderr directly and exits with the remote exit code (124 on timeout).
  - client push/pull transfer arbitrary binary files in chunks with end-to-end SHA-256 verification.
  - Native client-local safety policies and OS permissions still apply.
`;

export type ClientControlCliOptions =
	| { readonly verb: "list"; readonly stateDir?: string; readonly json: boolean }
	| { readonly verb: "exec"; readonly target: string; readonly command: string; readonly cwd?: string; readonly timeoutMs?: number; readonly stateDir?: string; readonly json: boolean }
	| { readonly verb: "push"; readonly target: string; readonly localPath: string; readonly remotePath: string; readonly stateDir?: string; readonly json: boolean }
	| { readonly verb: "pull"; readonly target: string; readonly remotePath: string; readonly localPath: string; readonly stateDir?: string; readonly json: boolean };

function usage(message: string): never {
	throw new BridgeError("USAGE", message);
}

export function isClientControlVerb(value: string | undefined): value is ClientControlVerb {
	return value !== undefined && (CLIENT_CONTROL_VERBS as readonly string[]).includes(value);
}

function absoluteLocalPath(value: string): boolean {
	return value.length > 0 && value.length <= 32768 && !UNSAFE_TEXT.test(value) && path.isAbsolute(value);
}

function safePathArg(value: string, label: string): string {
	if (!value || value.length > 32768 || UNSAFE_TEXT.test(value)) usage(`${label} must be a nonempty path without control characters`);
	return value;
}

function safeTargetArg(value: string): string {
	if (!value || value.length > 256 || UNSAFE_TEXT.test(value)) usage("CLIENT_ID_OR_NAME must be a nonempty safe client ID or name");
	return value;
}

export function parseClientControlArguments(args: readonly string[]): ClientControlCliOptions {
	const verb = args[0];
	if (!isClientControlVerb(verb)) usage("client requires list, exec, push, pull, or --host; use client --help");

	let stateDir: string | undefined;
	let json = false;
	let cwd: string | undefined;
	let timeoutMs: number | undefined;
	let commandString: string | undefined;
	let commandArgs: string[] | undefined;
	const positionals: string[] = [];

	const allowedValueFlags = verb === "exec" ? new Set(["state-dir", "cwd", "timeout", "command"]) : new Set(["state-dir"]);

	for (let index = 1; index < args.length; index++) {
		const token = args[index]!;
		if (token === "--") {
			if (verb !== "exec") usage(`Unexpected "--" for client ${verb}; use client --help`);
			commandArgs = args.slice(index + 1);
			break;
		}
		if (token === "--json") {
			if (json) usage("Duplicate --json");
			json = true;
			continue;
		}
		if (token.startsWith("--")) {
			const key = token.slice(2);
			if (!allowedValueFlags.has(key)) usage(`Unknown option ${token} for client ${verb}; use client --help`);
			const value = args[++index];
			if (value === undefined || value.length === 0) usage(`--${key} requires a nonempty value`);
			if (key === "state-dir") {
				if (stateDir !== undefined) usage("Duplicate --state-dir");
				if (!absoluteLocalPath(value)) usage("--state-dir must be an absolute path on the server");
				stateDir = value;
			} else if (key === "cwd") {
				if (cwd !== undefined) usage("Duplicate --cwd");
				cwd = absoluteCwd(safePathArg(value, "--cwd"));
			} else if (key === "timeout") {
				if (timeoutMs !== undefined) usage("Duplicate --timeout");
				if (!/^(?:0|[1-9][0-9]*)$/.test(value)) usage("--timeout must be a nonnegative integer in milliseconds");
				const parsed = Number(value);
				if (!Number.isSafeInteger(parsed) || parsed > MAX_ADMIN_EXEC_TIMEOUT_MS) usage(`--timeout must be between 0 and ${MAX_ADMIN_EXEC_TIMEOUT_MS} ms`);
				timeoutMs = parsed;
			} else if (key === "command") {
				if (commandString !== undefined) usage("Duplicate --command");
				if (value.includes("\0")) usage("--command cannot contain NUL bytes");
				commandString = value;
			}
			continue;
		}
		if (token.startsWith("-") && token.length > 1) {
			usage(`Unknown option ${token} for client ${verb}; use client --help`);
		}
		positionals.push(token);
	}

	if (verb === "list") {
		if (positionals.length > 0) usage("client list takes no positional arguments; use client --help");
		return { verb, ...(stateDir !== undefined ? { stateDir } : {}), json };
	}

	if (verb === "exec") {
		if (positionals.length !== 1) usage("client exec requires exactly one <CLIENT_ID_OR_NAME> before --; use client --help");
		if (commandString !== undefined && commandArgs !== undefined) usage("Specify either --command <CMD> or -- <COMMAND...>, not both");
		if (commandString === undefined && (commandArgs === undefined || commandArgs.length === 0)) usage("client exec requires -- <COMMAND...> or --command <CMD>");
		if (commandArgs && commandArgs.some(arg => arg.includes("\0"))) usage("Command arguments cannot contain NUL bytes");
		const command = commandString ?? joinCommandArgs(commandArgs!);
		return {
			verb,
			target: safeTargetArg(positionals[0]!),
			command,
			...(cwd !== undefined ? { cwd } : {}),
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			...(stateDir !== undefined ? { stateDir } : {}),
			json,
		};
	}

	if (verb === "push") {
		if (positionals.length !== 3) usage("client push requires <CLIENT_ID_OR_NAME> <LOCAL_FILE> <REMOTE_PATH>; use client --help");
		return {
			verb,
			target: safeTargetArg(positionals[0]!),
			localPath: safePathArg(positionals[1]!, "LOCAL_FILE"),
			remotePath: safePathArg(positionals[2]!, "REMOTE_PATH"),
			...(stateDir !== undefined ? { stateDir } : {}),
			json,
		};
	}

	if (positionals.length !== 3) usage("client pull requires <CLIENT_ID_OR_NAME> <REMOTE_PATH> <LOCAL_FILE>; use client --help");
	return {
		verb,
		target: safeTargetArg(positionals[0]!),
		remotePath: safePathArg(positionals[1]!, "REMOTE_PATH"),
		localPath: safePathArg(positionals[2]!, "LOCAL_FILE"),
		...(stateDir !== undefined ? { stateDir } : {}),
		json,
	};
}

function publicDevice(device: DeviceStatus): DeviceStatus {
	return { id: device.id, name: device.name, platform: device.platform, arch: device.arch, online: device.online };
}

export function formatClientList(devices: readonly DeviceStatus[], json: boolean): string {
	const online = devices.filter(device => device.online).map(publicDevice);
	if (json) return bindingTerminalText(JSON.stringify(online));
	if (online.length === 0) return "No online registered clients.";
	const text = bindingTerminalText;
	return `Online registered clients:\n${online.map(device => `  ${text(device.id)}  ${text(device.name)}  online  ${text(device.platform)}/${text(device.arch)}`).join("\n")}`;
}

export function formatClientPush(result: DirectPushResult, json: boolean): string {
	if (json) return JSON.stringify(result);
	const text = bindingTerminalText;
	return `Pushed ${result.bytes} bytes to ${text(result.client.name)} (${text(result.client.id)}): ${text(result.remotePath)} (sha256: ${result.sha256})`;
}

export function formatClientPull(result: DirectPullResult, json: boolean): string {
	if (json) return JSON.stringify(result);
	const text = bindingTerminalText;
	return `Pulled ${result.bytes} bytes from ${text(result.client.name)} (${text(result.client.id)}): ${text(result.remotePath)} -> ${text(result.localPath)} (sha256: ${result.sha256})`;
}

export function emitClientExecResult(result: DirectExecResult, json: boolean, timeoutMs?: number): void {
	if (json) {
		console.log(JSON.stringify(result));
		process.exitCode = result.timedOut ? 124 : (result.exitCode ?? 1);
		return;
	}
	if (result.stdout.length > 0) process.stdout.write(result.stdout);
	if (result.stderr.length > 0) process.stderr.write(result.stderr);
	if (result.timedOut) {
		process.stderr.write(`TIMEOUT: Command timed out${timeoutMs !== undefined ? ` after ${timeoutMs}ms` : ""}\n`);
		process.exitCode = 124;
		return;
	}
	process.exitCode = result.exitCode ?? 0;
}

export async function runClientControlCommand(options: ClientControlCliOptions): Promise<void> {
	const cancelled = new AbortController();
	const interrupt = () => { process.exitCode = 130; cancelled.abort(new BridgeError("CANCELLED", "Client command interrupted; nothing was replayed.")); };
	const terminate = () => { process.exitCode = 143; cancelled.abort(new BridgeError("CANCELLED", "Client command terminated; nothing was replayed.")); };
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", terminate);
	const stateDir = options.stateDir ?? defaultStateDir();
	try {
		switch (options.verb) {
			case "list": {
				const devices = await listOnlineClients(stateDir, AbortSignal.any([cancelled.signal, AbortSignal.timeout(20_000)]));
				console.log(formatClientList(devices, options.json));
				return;
			}
			case "exec": {
				const result = await directClientExec({
					stateDir,
					target: options.target,
					command: options.command,
					...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
					...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
					signal: cancelled.signal,
				});
				emitClientExecResult(result, options.json, options.timeoutMs);
				return;
			}
			case "push": {
				const result = await directClientPush({
					stateDir,
					target: options.target,
					localPath: options.localPath,
					remotePath: options.remotePath,
					signal: cancelled.signal,
				});
				console.log(formatClientPush(result, options.json));
				return;
			}
			case "pull": {
				const result = await directClientPull({
					stateDir,
					target: options.target,
					remotePath: options.remotePath,
					localPath: options.localPath,
					signal: cancelled.signal,
				});
				console.log(formatClientPull(result, options.json));
				return;
			}
		}
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}
