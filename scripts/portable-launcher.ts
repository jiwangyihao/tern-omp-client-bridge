// SPDX-License-Identifier: MPL-2.0
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { installPayload, type PayloadArchive } from "./portable-payload.ts";

export function portableCacheDirectory(): string {
	const home = homedir();
	const base = process.platform === "win32"
		? process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local")
		: process.platform === "darwin" ? path.join(home, "Library", "Caches")
		: process.env.XDG_CACHE_HOME ?? path.join(home, ".cache");
	if (!path.isAbsolute(base)) throw new Error("Portable cache requires an absolute OS cache directory");
	return path.join(base, "bridge-client", "standalone-v1");
}

export async function launchPortable(archives: readonly PayloadArchive[], target: string): Promise<never> {
	const expected = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
	if (target !== expected) throw new Error("Portable payload does not match this operating system");
	const directory = await installPayload(portableCacheDirectory(), archives);
	const executable = process.execPath;
	const args = ["--no-install", "--no-env-file", `--config=${path.join(directory, "bunfig.toml")}`, path.join(directory, "src", "standalone.ts"), ...process.argv.slice(2)];
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	env.BUN_BE_BUN = "1";
	// The SDK is loaded from its real source tree, not Bun's virtual filesystem.
	delete env.PI_COMPILED;
	if (process.platform !== "win32" && !process.send && process.execve) {
		process.execve(executable, [executable, ...args], env);
		throw new Error("Portable process replacement returned unexpectedly");
	}
	// IPC cannot be exec-replaced after Bun has adopted its channel. Relay it
	// explicitly when the launcher itself was started as an IPC child.
	delete env.NODE_CHANNEL_FD;
	delete env.NODE_CHANNEL_SERIALIZATION_MODE;
	// Only Windows needs the platform FFI module to contain the child process tree.
	if (process.platform === "win32") (await import("./portable-windows.ts")).containWindowsProcessTree();
	const child = spawn(executable, args, {
		env, stdio: process.send ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
		serialization: "advanced", windowsHide: false,
	});
	let termination: NodeJS.Signals | undefined;
	let timer: NodeJS.Timeout | undefined;
	const stop = (signal: NodeJS.Signals) => {
		termination ??= signal;
		child.kill(signal);
		timer ??= setTimeout(() => child.kill("SIGKILL"), 10_000);
		timer.unref();
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop(signal));
	process.on("exit", () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
	if (process.send) {
		process.on("message", message => { if (message !== null && child.connected) child.send(message); });
		child.on("message", message => { if (process.connected) process.send?.(message); });
		process.on("disconnect", () => { if (child.connected) child.disconnect(); stop("SIGTERM"); });
		child.on("disconnect", () => { if (process.connected) process.disconnect?.(); });
	}
	const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
	child.once("error", exited.reject);
	child.once("exit", (code, signal) => exited.resolve({ code, signal }));
	const result = await exited.promise;
	if (timer) clearTimeout(timer);
	const signal = result.signal ?? termination;
	if (signal && process.platform !== "win32") {
		process.removeAllListeners(signal);
		process.kill(process.pid, signal);
	}
	process.exit(result.code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1));
}
