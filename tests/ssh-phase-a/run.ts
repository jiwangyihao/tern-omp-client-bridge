// SPDX-License-Identifier: MPL-2.0
// Explicit opt-in entry point; not discovered by `bun test`.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

async function temporaryParent(): Promise<string> {
	const override = process.env.SSH_PHASE_A_TMPDIR;
	const runtime = process.env.XDG_RUNTIME_DIR;
	const selected = override ?? runtime ?? userInfo().homedir;
	assert.ok(isAbsolute(selected), "SSH_PHASE_A_TMPDIR/XDG_RUNTIME_DIR must be absolute");
	const parent = await realpath(selected);
	let info = await stat(parent);
	const uid = process.getuid!();
	assert.ok(info.isDirectory() && info.uid === uid, "The temporary parent must be a directory owned by the current account");
	if (override !== undefined || runtime !== undefined) assert.equal(info.mode & 0o077, 0, "SSH_PHASE_A_TMPDIR/XDG_RUNTIME_DIR must be owner-private (0700)");
	// OpenSSH StrictModes checks authorized_keys ancestors too. Sticky /tmp is
	// still writable by other users and is not a safe parent for this fixture.
	for (let current = parent;;) {
		assert.ok(info.isDirectory() && (info.uid === 0 || info.uid === uid) && (info.mode & 0o022) === 0,
			"Temporary directory ancestry must be root/current-user-owned and not group/world-writable; choose SSH_PHASE_A_TMPDIR under a private runtime directory or account home, not /tmp");
		const next = dirname(current);
		if (next === current) break;
		current = next;
		info = await stat(current);
	}
	await access(parent, constants.W_OK | constants.X_OK);
	return parent;
}

assert.equal(process.platform, "linux", "This acceptance fixture requires Linux OpenSSH; it does not emulate Windows or macOS.");
assert.ok(Bun.semver.satisfies(Bun.version, ">=1.4.3"), "Use the installed Bun 1.4.3 or newer; this runner does not install dependencies.");
const sshd = await realpath(process.env.SSH_PHASE_A_SSHD ?? "/usr/sbin/sshd");
const ssh = await realpath("/usr/bin/ssh");
const keygen = await realpath("/usr/bin/ssh-keygen");
for (const executable of [sshd, ssh, keygen]) await access(executable, constants.X_OK);
const root = await mkdtemp(join(await temporaryParent(), "bridge-ssh-phase-a-"));
const home = join(root, "home");
const env: Record<string, string> = {
	HOME: home,
	PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
	SHELL: "/bin/sh", LANG: "C.UTF-8", TERM: "dumb",
	TMPDIR: join(root, "tmp"),
	XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
	XDG_CACHE_HOME: join(root, "cache"), XDG_DATA_HOME: join(root, "data"), XDG_RUNTIME_DIR: join(root, "run"),
	PI_CODING_AGENT_DIR: join(root, "agent"), PI_CONFIG_DIR: ".omp",
	BASH_ENV: "/dev/null", ENV: "/dev/null", ZDOTDIR: home,
	SSH_PHASE_A_ROOT: root, SSH_PHASE_A_SSHD: sshd, SSH_PHASE_A_SSH: ssh, SSH_PHASE_A_KEYGEN: keygen,
};
let child: ChildProcess | undefined;
let interrupted = false;
let force: NodeJS.Timeout | undefined;
const terminate = () => {
	interrupted = true;
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	force ??= setTimeout(() => {
		if (child?.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
	}, 20_000);
};
process.on("SIGINT", terminate);
process.on("SIGTERM", terminate);
try {
	await chmod(root, 0o700);
	for (const directory of [home, env.TMPDIR!, env.XDG_CONFIG_HOME!, env.XDG_STATE_HOME!, env.XDG_CACHE_HOME!, env.XDG_DATA_HOME!, env.XDG_RUNTIME_DIR!, env.PI_CODING_AGENT_DIR!]) await mkdir(directory, { mode: 0o700 });
	child = spawn(process.execPath, [fileURLToPath(new URL("./scenario.ts", import.meta.url))], {
		cwd: root, env, stdio: "inherit", detached: true,
	});
	const exited = Promise.withResolvers<number>();
	child.once("error", exited.reject);
	child.once("exit", (code, signal) => exited.resolve(signal ? 1 : code ?? 1));
	const code = await exited.promise;
	process.exitCode = interrupted ? 130 : code;
} finally {
	clearTimeout(force);
	process.off("SIGINT", terminate);
	process.off("SIGTERM", terminate);
	await rm(root, { recursive: true, force: true });
}
