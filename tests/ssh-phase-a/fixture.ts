// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { RelayEventSchema, type RelayEvent } from "./evidence.ts";
import { JsonLineDecoder } from "../../src/wire.ts";

export const root = process.env.SSH_PHASE_A_ROOT!;
export const repository = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
export const ssh = process.env.SSH_PHASE_A_SSH!;
const sshd = process.env.SSH_PHASE_A_SSHD!;
const keygen = process.env.SSH_PHASE_A_KEYGEN!;
export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function assertIsolation() {
	assert.ok(isAbsolute(root), "Launch run.ts, not scenario.ts directly");
	assert.equal(await realpath(root), root);
	const info = await lstat(root);
	assert.ok(info.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o777) === 0o700);
	assert.equal(process.cwd(), root);
	for (const key of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "PI_CODING_AGENT_DIR"]) {
		const value = process.env[key]!;
		assert.ok(isAbsolute(value) && relative(root, value) !== "" && !relative(root, value).startsWith(".."), `${key} must be private`);
	}
	for (const key of ["SSH_AUTH_SOCK", "SSH_CONNECTION", "SSH_CLIENT", "TERN_PANE", "TERN_PANE_SOCKET", "TERN_DAEMON_SOCKET", "PI_CONFIG_FILES"]) assert.equal(process.env[key], undefined, `${key} must not be inherited`);
}

export async function deadline<T>(promise: Promise<T>, label: string, timeoutMs = 20_000): Promise<T> {
	const expired = Promise.withResolvers<never>();
	const timer = setTimeout(() => expired.reject(new Error(`Timed out: ${label}`)), timeoutMs);
	try { return await Promise.race([promise, expired.promise]); } finally { clearTimeout(timer); }
}

export interface CommandResult { code: number; stdout: string; stderr: string }
export async function command(executable: string, args: string[], timeoutMs = 10_000): Promise<CommandResult> {
	const child = Bun.spawn([executable, ...args], { cwd: root, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
	try {
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		return { code, stdout, stderr };
	} finally { clearTimeout(timer); }
}

interface RelayChannel { label: RelayEvent["label"]; socket: Socket; closed: Promise<void> }

export class RelayMonitor {
	readonly events: RelayEvent[] = [];
	readonly #channels = new Map<string, RelayChannel>();
	readonly #sockets = new Set<Socket>();
	readonly #waiters = new Set<() => void>();
	#failure?: Error;
	readonly #server = createServer(socket => {
		this.#sockets.add(socket);
		const closed = Promise.withResolvers<void>();
		const decoder = new JsonLineDecoder(value => {
			const event = RelayEventSchema.parse(value);
			if (event.type === "open") this.#channels.set(event.channel, { label: event.label, socket, closed: closed.promise });
			if (event.type === "failed" || event.type === "invalid-frame") this.#failure = new Error(`Real relay failed: ${event.label}/${event.type}`);
			this.events.push(event);
			for (const wake of this.#waiters) wake();
		});
		socket.on("data", chunk => { try { decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk); } catch (error) { this.#failure = error as Error; for (const wake of this.#waiters) wake(); } });
		socket.on("error", error => { this.#failure = error; for (const wake of this.#waiters) wake(); });
		socket.on("close", () => { this.#sockets.delete(socket); closed.resolve(); });
	});

	async listen(path: string) {
		const ready = Promise.withResolvers<void>();
		this.#server.once("error", ready.reject);
		this.#server.listen(path, ready.resolve);
		await ready.promise;
		await chmod(path, 0o600);
	}

	async wait(predicate: (event: RelayEvent) => boolean, start = 0, timeoutMs = 20_000): Promise<RelayEvent> {
		const ready = Promise.withResolvers<RelayEvent>();
		const wake = () => {
			if (this.#failure) { ready.reject(this.#failure); return; }
			for (let index = start; index < this.events.length; index++) if (predicate(this.events[index]!)) { ready.resolve(this.events[index]!); return; }
		};
		this.#waiters.add(wake); wake();
		try { return await deadline(ready.promise, "real SSH relay event", timeoutMs); } finally { this.#waiters.delete(wake); }
	}

	async stop(label?: RelayEvent["label"]) {
		const channels = [...this.#channels.values()].filter(channel => (label === undefined || channel.label === label) && !channel.socket.destroyed);
		for (const channel of channels) channel.socket.write('{"command":"stop"}\n');
		await deadline(Promise.all(channels.map(channel => channel.closed)), "owned relay shutdown", 10_000);
	}

	async close() {
		try { await this.stop(); }
		finally {
			for (const socket of this.#sockets) socket.destroy();
			const closed = Promise.withResolvers<void>();
			this.#server.close(error => error ? closed.reject(error) : closed.resolve());
			await closed.promise;
		}
	}
}

export interface Listener {
	label: RelayEvent["label"];
	port: number;
	child: ChildProcessWithoutNullStreams;
	stop(): Promise<void>;
}

async function availablePorts(): Promise<[number, number]> {
	// Keep both reservations on the same address until both ports are selected, so
	// the two real listeners get distinct ports even though they bind different IPs.
	const reservations = [createServer(), createServer()];
	const ports: [number, number] = [0, 0];
	try {
		for (const [index, server] of reservations.entries()) {
			const ready = Promise.withResolvers<void>();
			server.once("error", ready.reject);
			server.listen(0, "127.0.0.1", ready.resolve);
			await ready.promise;
			const address = server.address();
			assert.ok(address && typeof address !== "string");
			assert.ok(address.port > 1024, "The fixture never binds privileged ports");
			ports[index] = address.port;
		}
		return ports;
	} finally {
		await Promise.all(reservations.map(server => {
			if (!server.listening) return;
			const closed = Promise.withResolvers<void>();
			server.close(error => error ? closed.reject(error) : closed.resolve());
			return closed.promise;
		}));
	}
}

async function listener(label: RelayEvent["label"], ipv4: string, port: number, hostKey: string, authorizedKeys: string, username: string): Promise<Listener> {
	const script = join(root, `force-${label}.sh`);
	const helper = fileURLToPath(new URL("./forced-relay.ts", import.meta.url));
	const privateEnv = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
	await writeFile(script, `#!/bin/sh\ncd ${quote(root)} || exit 125\nexec /usr/bin/env -i ${privateEnv.map(([key, value]) => quote(`${key}=${value}`)).join(" ")} SSH_ORIGINAL_COMMAND="$SSH_ORIGINAL_COMMAND" ${quote(process.execPath)} ${quote(helper)} ${quote(root)} ${quote(label)}\n`, { mode: 0o700 });
	const config = join(root, `sshd-${label}.conf`);
	await writeFile(config, [
		`ListenAddress ${ipv4}`, `Port ${port}`, `HostKey ${JSON.stringify(hostKey)}`, `PidFile ${JSON.stringify(join(root, `${label}.pid`))}`,
		`AuthorizedKeysFile ${JSON.stringify(authorizedKeys)}`, `AllowUsers ${username}`, "StrictModes yes",
		"AuthenticationMethods publickey", "PubkeyAuthentication yes", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "PermitEmptyPasswords no",
		"PermitRootLogin prohibit-password", "HostbasedAuthentication no", "IgnoreRhosts yes", "IgnoreUserKnownHosts yes",
		"AllowAgentForwarding no", "AllowTcpForwarding no", "AllowStreamLocalForwarding no", "X11Forwarding no", "PermitTunnel no", "GatewayPorts no", "PermitTTY no",
		"PermitUserRC no", "PermitUserEnvironment no", "PrintMotd no", "PrintLastLog no", "UseDNS no", "LoginGraceTime 10", "MaxAuthTries 2", "MaxSessions 1", "LogLevel VERBOSE",
		// Protect shell startup too, before the forced script's clean environment takes effect.
		`SetEnv ${JSON.stringify(`HOME=${process.env.HOME}`)} BASH_ENV=/dev/null ENV=/dev/null ${JSON.stringify(`ZDOTDIR=${process.env.HOME}`)}`,
		`ForceCommand /bin/sh ${quote(script)}`, "",
	].join("\n"), { mode: 0o600 });
	const valid = await command(sshd, ["-t", "-f", config]);
	assert.equal(valid.code, 0, `Private sshd configuration failed (no system configuration was changed): ${valid.stderr}`);
	const child = spawn(sshd, ["-D", "-e", "-f", config], { cwd: root, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
	child.stdin.end(); child.stdout.resume();
	const ready = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<void>();
	let stderr = "";
	child.stderr.on("data", chunk => {
		stderr = (stderr + String(chunk)).slice(-8192);
		if (stderr.includes(`Server listening on ${ipv4} port ${port}.`)) ready.resolve();
	});
	child.once("error", error => { ready.reject(error); exited.resolve(); });
	child.once("exit", (code, signal) => { ready.reject(new Error(`Isolated sshd ${label} exited (${code ?? signal}): ${stderr}`)); exited.resolve(); });
	let closing: Promise<void> | undefined;
	const stop = () => closing ??= (async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		const force = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2000);
		try { await deadline(exited.promise, "owned sshd exit", 5000); } finally { clearTimeout(force); }
	})();
	try { await deadline(ready.promise, "isolated sshd readiness", 10_000); } catch (error) { await stop(); throw error; }
	return { label, port, child, stop };
}

export interface SshFixture {
	monitor: RelayMonitor;
	primary: Listener;
	alternate: Listener;
	config: string;
	launcher: string;
	wrongHostPublicKey: string;
	hostPublicKey: string;
	remoteCommand: string;
	close(): Promise<void>;
}

export async function startSshFixture(stateDir: string): Promise<SshFixture> {
	// Bun may report "unknown" for a real uid in the clean env. Use the same NSS
	// account lookup as OpenSSH; do not inherit USER/LOGNAME from a caller.
	const lookup = await command("/usr/bin/id", ["-un"]);
	assert.equal(lookup.code, 0, "The fixture needs the current uid's local OpenSSH account");
	const username = lookup.stdout.trim();
	assert.match(username, /^[A-Za-z0-9_.-]+\$?$/, "A local OpenSSH account name is required");
	await mkdir(join(root, "keys"), { mode: 0o700 });
	const hostKey = join(root, "keys", "host");
	const userKey = join(root, "keys", "user");
	const wrongKey = join(root, "keys", "wrong-host");
	for (const file of [hostKey, userKey, wrongKey]) {
		const result = await command(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "ssh-phase-a-temporary", "-f", file]);
		assert.equal(result.code, 0, `Temporary ssh-keygen failed: ${result.stderr}`);
	}
	const hostPublicKey = (await readFile(`${hostKey}.pub`, "utf8")).trim().split(/\s+/).slice(0, 2).join(" ");
	const wrongHostPublicKey = (await readFile(`${wrongKey}.pub`, "utf8")).trim().split(/\s+/).slice(0, 2).join(" ");
	const authorizedKeys = join(root, "authorized_keys");
	await writeFile(authorizedKeys, `restrict ${await readFile(`${userKey}.pub`, "utf8")}`, { mode: 0o600 });
	const [primaryPort, alternatePort] = await availablePorts();
	const hostnames = `phase-a-broker,[127.0.0.1]:${primaryPort},[127.0.0.2]:${alternatePort}`;
	const knownHosts = join(root, "known_hosts");
	await writeFile(knownHosts, `${hostnames} ${hostPublicKey}\n`, { mode: 0o600 });
	const config = join(root, "ssh_config");
	await writeFile(config, [
		"Host phase-a-original", "  HostName 127.0.0.1", `  Port ${primaryPort}`,
		"Host phase-a-alternate", "  HostName 127.0.0.2", `  Port ${alternatePort}`,
		"Host *", `  User ${username}`, `  IdentityFile ${JSON.stringify(userKey)}`, "  IdentityAgent none", "  IdentitiesOnly yes", "  CertificateFile none",
		`  UserKnownHostsFile ${JSON.stringify(knownHosts)}`, "  GlobalKnownHostsFile /dev/null", "  HostKeyAlias phase-a-broker", "  StrictHostKeyChecking yes", "  UpdateHostKeys no", "  VerifyHostKeyDNS no", "  KnownHostsCommand none",
		"  BatchMode yes", "  PasswordAuthentication no", "  KbdInteractiveAuthentication no", "  PreferredAuthentications publickey", "  NumberOfPasswordPrompts 0",
		"  ConnectTimeout 3", "  ConnectionAttempts 1", "  ControlMaster no", "  ControlPath none", "  ControlPersist no", "  ForwardAgent no", "  ClearAllForwardings yes", "  RequestTTY no",
		"  ProxyCommand none", "  ProxyJump none", "  CanonicalizeHostname no", "  LogLevel ERROR", "",
	].join("\n"), { mode: 0o600 });
	const launcher = join(root, "ssh-launcher");
	await writeFile(launcher, `#!/bin/sh\nexec ${quote(ssh)} -F ${quote(config)} "$@"\n`, { mode: 0o700 });
	const cli = join(repository, "src", "cli.ts");
	const remoteCommand = `${quote(process.execPath)} ${quote(cli)} relay --state-dir ${quote(stateDir)}`;
	const socket = join(root, "relay-observer.sock");
	await writeFile(join(root, "relay-settings.json"), JSON.stringify({ remoteCommand, bun: process.execPath, cli, stateDir, socket }), { mode: 0o600 });
	const monitor = new RelayMonitor();
	await monitor.listen(socket);
	let primary: Listener | undefined;
	let alternate: Listener | undefined;
	try {
		primary = await listener("primary", "127.0.0.1", primaryPort, hostKey, authorizedKeys, username);
		alternate = await listener("alternate", "127.0.0.2", alternatePort, hostKey, authorizedKeys, username);
	} catch (error) {
		await Promise.allSettled([primary?.stop(), alternate?.stop(), monitor.close()]);
		throw error;
	}
	const first = primary, second = alternate;
	return { monitor, primary, alternate, config, launcher, wrongHostPublicKey, hostPublicKey, remoteCommand, async close() {
		const results = await Promise.allSettled([first.stop(), second.stop(), monitor.close()]);
		const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
		if (errors.length) throw new AggregateError(errors, "Isolated SSH cleanup failed");
	} };
}
