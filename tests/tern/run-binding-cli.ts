// SPDX-License-Identifier: MPL-2.0
// Run: bun tests/tern/run-binding-cli.ts /absolute/path/to/native/tern [--keep]
// Linux + bubblewrap + Xvfb + private D-Bus only. No unisolated/session fallback.
// This is real desktop Tern + shipped plugin + DraftBridge/TSP acceptance, NOT a compiled
// OMP/model acceptance. Complementary protocol/editor tests remain authoritative.
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const [supplied, keepFlag, ...extra] = process.argv.slice(2);
assert.equal(process.platform, "linux", "Native acceptance requires Linux bubblewrap namespaces");
assert.ok(supplied && isAbsolute(supplied) && (!keepFlag || keepFlag === "--keep") && extra.length === 0,
	"Usage: bun tests/tern/run-binding-cli.ts /absolute/path/to/native/tern [--keep]");
const executable = await realpath(supplied);
const runtime = await realpath(process.execPath);
for (const binary of [executable, runtime]) {
	const bytes = await Bun.file(binary).slice(0, 4).arrayBuffer();
	assert.equal(Buffer.from(bytes).toString("hex"), "7f454c46", `${binary}: require an actual ELF binary, not a shell/telemetry wrapper`);
}
const bubblewrap = Bun.which("bwrap");
assert.ok(bubblewrap, "bubblewrap is required; refusing to use the production network/filesystem namespace");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const sandboxRepo = "/workspace";
const sandboxRuntime = "/opt/binding-runtime/bun";
const sandboxTern = "/opt/binding-runtime/tern";
const root = await mkdtemp("/tmp/bridge-native-binding-");
await chmod(root, 0o700);
let succeeded = false;
try {
	const env: Record<string, string> = {
		HOME: join(root, "home"),
		XDG_CONFIG_HOME: join(root, "xdg-config"),
		XDG_STATE_HOME: join(root, "xdg-state"),
		XDG_CACHE_HOME: join(root, "xdg-cache"),
		XDG_DATA_HOME: join(root, "xdg-data"),
		XDG_RUNTIME_DIR: join(root, "run"),
		TERN_CONFIG_DIR: join(root, "tern-config"),
		TERN_DAEMON_SOCKET: join(root, "run", "daemon.sock"),
		STENCIL_FIXTURE_ROOT: join(root, "crates", "tern"),
		STENCIL_LOG_DIR: join(root, "logs"),
		STENCIL_GPU: "cpu",
		PATH: `${dirname(sandboxRuntime)}:/usr/bin:/bin`,
		SHELL: "/bin/bash",
		TERM: "xterm-256color",
		LANG: "C.UTF-8",
		BINDING_ACCEPTANCE_ROOT: root,
		BINDING_ACCEPTANCE_TERN: sandboxTern,
		BINDING_ACCEPTANCE_BUN: sandboxRuntime,
		BINDING_ACCEPTANCE_CONTROL: join(root, "run", "control.sock"),
		BINDING_ACCEPTANCE_PARENT_NET: await readlink("/proc/self/ns/net"),
	};
	for (const directory of [env.HOME!, env.XDG_CONFIG_HOME!, env.XDG_STATE_HOME!, env.XDG_CACHE_HOME!, env.XDG_DATA_HOME!, env.XDG_RUNTIME_DIR!, env.TERN_CONFIG_DIR!, env.STENCIL_FIXTURE_ROOT!, env.STENCIL_LOG_DIR!, join(root, "reports"), join(root, "shots")]) {
		await mkdir(directory, { recursive: true, mode: 0o700 });
	}
	// A normal window loads this private package copy without installing/linking
	// into the user's plugin directory or modifying the native source tree.
	const plugin = join(env.TERN_CONFIG_DIR!, "plugins", "omp-client-bridge");
	await mkdir(plugin, { recursive: true, mode: 0o700 });
	await cp(join(repo, "plugin.toml"), join(plugin, "plugin.toml"));
	await cp(join(repo, "tern"), join(plugin, "tern"), { recursive: true, dereference: true });
	// A read-only bind of / still exposes pathname Unix sockets and credentials.
	// Start empty: expose only code, binaries, graphics/font/runtime dependencies,
	// and this invocation's private data. Host /run, /tmp and homes never appear.
	const mounts: string[] = [];
	for (const directory of ["/usr/lib", "/usr/lib64", "/lib", "/lib64", "/usr/share/fonts", "/usr/share/fontconfig", "/etc/fonts", "/usr/share/vulkan", "/usr/share/glvnd", "/usr/share/drirc.d", "/usr/share/terminfo", "/usr/share/X11", "/usr/share/glib-2.0/schemas"]) {
		try {
			const source = await realpath(directory);
			assert.ok((await stat(source)).isDirectory(), `Expected a runtime dependency directory: ${directory}`);
			mounts.push("--ro-bind", source, directory);
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	const requiredPrograms = ["bash", "sh", "env", "xvfb-run", "Xvfb", "xauth", "xkbcomp", "dbus-run-session", "dbus-daemon", "stty", "awk", "fmt", "getopt", "mktemp", "mcookie", "touch", "rm"];
	// Newer xkeyboard-config installs /usr/share/X11/xkb as a symlink to
	// a sibling directory; mounting X11 alone leaves Xvfb without a keymap.
	const keyboard = await realpath("/usr/share/X11/xkb");
	if (keyboard !== "/usr/share/X11/xkb") mounts.push("--ro-bind", keyboard, keyboard);
	for (const name of [...requiredPrograms, "git", "tput", "uname", "hostname", "id", "sleep", "cat", "mkdir", "ls", "ps", "readlink", "dirname", "basename", "true", "false"]) {
		let source: string | undefined;
		for (const directory of ["/usr/bin", "/bin"]) {
			try { source = await realpath(join(directory, name)); break; }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
		assert.ok(source || !requiredPrograms.includes(name), `Required native fixture executable is missing: ${name}`);
		if (source) {
			assert.ok((await stat(source)).isFile(), `Expected a regular system executable: ${source}`);
			mounts.push("--ro-bind", source, `/usr/bin/${name}`);
		}
	}
	try {
		const cache = await realpath("/etc/ld.so.cache");
		assert.ok((await stat(cache)).isFile());
		mounts.push("--ro-bind", cache, "/etc/ld.so.cache");
	} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	const system = join(root, "system");
	await mkdir(system, { mode: 0o700 });
	const uid = process.getuid!(), gid = process.getgid!();
	for (const [name, content] of Object.entries({
		passwd: `acceptance:x:${uid}:${gid}:Private native acceptance:${env.HOME}:/bin/bash\n`,
		group: `acceptance:x:${gid}:\n`,
		hosts: "127.0.0.1 localhost binding-acceptance\n::1 localhost\n",
		nsswitch: "passwd: files\ngroup: files\nhosts: files\n",
		"machine-id": `${crypto.randomUUID().replaceAll("-", "")}\n`,
	})) {
		const source = join(system, name);
		await writeFile(source, content, { mode: 0o600 });
		mounts.push("--ro-bind", source, `/etc/${name === "nsswitch" ? "nsswitch.conf" : name}`);
	}
	// No host bus config or activation services: all participants use only this
	// run's pathname socket, and the bus exits with the worker/Xvfb session.
	const busConfig = join(system, "dbus-session.conf");
	await writeFile(busConfig, `<busconfig><type>session</type><listen>unix:path=${join(env.XDG_RUNTIME_DIR!, "session-bus")}</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/></policy></busconfig>\n`, { mode: 0o600 });
	const args = [
		bubblewrap, "--unshare-all", "--die-with-parent", "--new-session", "--hostname", "binding-acceptance",
		"--tmpfs", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/run", "--tmpfs", "/tmp", "--tmpfs", "/home",
		"--dir", "/usr/bin", "--dir", "/var/lib/xkb", "--symlink", "usr/bin", "/bin", ...mounts,
		"--ro-bind", repo, sandboxRepo, "--ro-bind", runtime, sandboxRuntime, "--ro-bind", executable, sandboxTern,
		"--bind", root, root, "--clearenv",
		...Object.entries(env).flatMap(([key, value]) => ["--setenv", key, value]),
		"--chdir", root, "/usr/bin/xvfb-run", "-a", "-s", "-screen 0 1280x900x24 -nolisten tcp",
		"-e", join(root, "logs", "xvfb.log"), "/usr/bin/dbus-run-session", `--config-file=${busConfig}`, "--",
		sandboxRuntime, join(sandboxRepo, "tests", "tern", "binding-cli-acceptance.ts"),
	];
	const child = Bun.spawn(args, { cwd: root, env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
	const stop = () => { child.kill("SIGTERM"); };
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	const deadline = setTimeout(() => child.kill("SIGKILL"), 120_000);
	try { assert.equal(await child.exited, 0, `Native binding acceptance failed; private artifacts: ${root}`); }
	finally { clearTimeout(deadline); process.off("SIGINT", stop); process.off("SIGTERM", stop); }
	succeeded = true;
} finally {
	// Bubblewrap's PID namespace and die-with-parent also contain Tern's shell,
	// loopback daemon and executor grandchildren, including abnormal exits.
	if (succeeded && keepFlag !== "--keep") await rm(root, { recursive: true, force: true });
	else console.error(`Private native acceptance artifacts retained: ${root}`);
}
