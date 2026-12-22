// SPDX-License-Identifier: MPL-2.0
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import metadata from "../package.json";
import type { InteractionRequest } from "./api.ts";
import { startClientService, type ClientService } from "./client.ts";
import { privateDirectory, readOptionalJson } from "./setup-state.ts";
import { approveClientPaths, disableClientPaths, normalizePathInput, setClientPathsPaused } from "./client-paths.ts";
import { readPathInput } from "./path-input.ts";
import { remotePath } from "./route-grant.ts";
import { assertSupportedRuntime, writePrivateJson } from "./config.ts";
import { BridgeError, PROTOCOL_VERSION } from "./protocol.ts";
import { localPath, openDevice, openLegacyDevice, verifyHost, type StandaloneDevice } from "./standalone-profile.ts";

const version = `bridge-client ${metadata.version} (protocol ${PROTOCOL_VERSION}, ${process.platform}-${process.arch})`;
const help = `${version}
Usage: bridge-client PUBLIC [--state-dir DIR] [--name NAME]
       bridge-client CONNECT --host [USER@]HOST --known-hosts FILE [--port PORT] [--state-dir DIR]
       bridge-client connect --state-dir DIR  (existing legacy standalone profile only)
       bridge-client paths-approve --host [USER@]HOST --known-hosts FILE [--port PORT] [--state-dir DIR] --relay-root PATH --file FILE
       bridge-client paths-pause | paths-resume | paths-revoke [--state-dir DIR]
       bridge-client --version | --help

PUBLIC   Generate or verify a local device and print only its dedicated SSH public key.
         Give that line to your administrator for restricted relay access. No network.
CONNECT  After authorization, use that device and a separately verified SSH host key.
         Trust only a broker administrator you permit to operate this device.
         Foreground only; press Ctrl-C to stop. No automatic session binding.
State: ~/.tern-bridge-client. Use a different empty, private directory per device.
Requires OpenSSH (ssh and ssh-keygen). No server or background installer is included.`;

function options(args: string[], allowed: string[]) {
	try {
		const result = parseArgs({ args, strict: true, allowPositionals: false, tokens: true,
			options: Object.fromEntries(allowed.map(key => [key, { type: "string" as const }])) });
		if (result.tokens.length !== Object.keys(result.values).length || Object.values(result.values).some(value => !value)) throw new Error();
		return result.values as Record<string, string>;
	} catch { throw new BridgeError("USAGE", "Invalid or duplicate option. See --help."); }
}

// Terminal text may include remote tool input; do not interpret controls or let it supply an answer.
function display(value: string): string {
	return JSON.stringify(value).replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

async function connect(stateDir: string, device: StandaloneDevice, host: string, port: number, knownHosts: string, legacy?: { preferredIp?: string }) {
	const stop = new AbortController();
	const interrupt = () => stop.abort();
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	let prompting = false;
	async function onInteraction(request: InteractionRequest, signal: AbortSignal) {
		if (prompting || !process.stdin.isTTY || !process.stderr.isTTY || signal.aborted) return { choice: null };
		const terminal = createInterface({ input: process.stdin, output: process.stderr });
		prompting = true;
		terminal.once("SIGINT", interrupt);
		try {
			console.error(`\n${display(request.title)}\n${display(request.message)}`);
			request.choices.forEach((choice, index) => console.error(`${index + 1}. ${display(choice.label)}`));
			const answer = await terminal.question("Local decision (number, Enter to deny): ", { signal });
			return { choice: /^[1-9]\d*$/.test(answer) ? request.choices[Number(answer) - 1]?.id ?? null : null };
		} finally { terminal.close(); prompting = false; }
	}
	let client: ClientService | undefined;
	try {
		console.error(`Connecting ${device.identity.device.id} to ${host}:${port}. Ctrl-C to stop. No automatic binding.`);
		client = await startClientService({ stateDir, identity: device.identity, serverName: host, onInteraction, pathPluginData: legacy ? undefined : path.join(stateDir, "paths"),
			// An unrestricted SSH login must not start a shell or select a different relay.
			connection: { kind: "ssh", host, remoteCommand: "false", dedicatedKey: { identityFile: device.identityFile, knownHosts, port, preferredIp: legacy?.preferredIp } } });
		await client.waitForConnection(AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]));
		if (!stop.signal.aborted) {
			console.error("Signed registration complete. Reconnects use only authorized paths. Ctrl-C to stop.");
			const stopped = Promise.withResolvers<void>();
			stop.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
			await stopped.promise;
		}
	} catch (error) {
		if (!stop.signal.aborted) {
			if (error instanceof Error && error.name === "TimeoutError") throw new BridgeError("REGISTRATION_TIMEOUT", "Check the host key, restricted relay authorization and protocol-3 broker.");
			throw error;
		}
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		await client?.close();
	}
}

async function main([command, ...args]: string[]) {
	if (!args.length && (!command || command === "--help" || command === "-h")) { console.log(help); return; }
	if (!args.length && command === "--version") { console.log(version); return; }
	if (command === "connect") {
		const dir = options(args, ["state-dir"])["state-dir"];
		if (!dir) throw new BridgeError("USAGE", "Legacy connect requires --state-dir DIR.");
		assertSupportedRuntime();
		const stateDir = localPath(dir);
		const device = await openLegacyDevice(stateDir);
		try { await connect(stateDir, device, device.host, device.port, device.knownHosts, device); }
		finally { await device.release(); }
		return;
	}
	const approve = command === "paths-approve";
	const control = command === "paths-pause" || command === "paths-resume" || command === "paths-revoke";
	if (!approve && !control && command !== "PUBLIC" && command !== "CONNECT") throw new BridgeError("USAGE", "Expected PUBLIC or CONNECT. See --help.");
	assertSupportedRuntime();
	const initialize = command === "PUBLIC";
	const flags = options(args, control ? ["state-dir"] : initialize ? ["state-dir", "name"] : ["state-dir", "host", "known-hosts", "port", ...(approve ? ["file", "relay-root"] : [])]);
	const stateDir = localPath(flags["state-dir"] ?? path.join(homedir(), ".tern-bridge-client"));
	const data = path.join(stateDir, "paths");
	if (control) {
		if (command === "paths-revoke") await disableClientPaths(data);
		else await setClientPathsPaused(data, command === "paths-pause");
		return;
	}
	if (initialize) {
		const device = await openDevice(stateDir, true, flags.name);
		try { console.log(device.sshPublicKey); } finally { await device.release(); }
		return;
	}
	const host = flags.host;
	const port = flags.port ?? "22";
	if (!host || !flags["known-hosts"] || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new BridgeError("USAGE", "CONNECT requires --host, --known-hosts and a valid port (default 22).");
	const knownHosts = localPath(flags["known-hosts"]);
	await verifyHost(host, Number(port), knownHosts);
	const device = await openDevice(stateDir, false);
	try {
		if (!approve) return await connect(stateDir, device, host, Number(port), knownHosts);
		if (!flags.file || !flags["relay-root"]) throw new BridgeError("USAGE", "Approval requires --file and --relay-root.");
		const input = normalizePathInput(JSON.parse(await readPathInput(flags.file)));
		const grant = { schema: 1, kind: "standalone-paths", host, remoteCommand: "false", deviceId: device.identity.device.id,
			stateDir, relayRoot: remotePath(flags["relay-root"]), dedicatedKey: { identityFile: device.identityFile, knownHosts, port: Number(port) } };
		await privateDirectory(data);
		const file = path.join(data, "client-resume.json");
		const prior = await readOptionalJson(file);
		if (prior === undefined) await writePrivateJson(file, grant);
		else if (JSON.stringify(prior) !== JSON.stringify(grant)) throw new BridgeError("PROFILE_CONFLICT", "Keep the original approved host, port, pins and relay root.");
		await approveClientPaths(data, input);
	} finally { await device.release(); }
}

if (import.meta.main) {
	try { await main(process.argv.slice(2)); }
	catch (error) {
		console.error(error instanceof BridgeError ? `${error.code}: ${error.message}` : "Cannot open this profile or host pin. Run PUBLIC first; check permissions and the original keys.");
		process.exitCode = 1;
	}
}
