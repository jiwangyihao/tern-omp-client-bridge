// SPDX-License-Identifier: MPL-2.0
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";

export function launchProbe(app: string, ping: (pid: number) => number) {
	const child = spawn(join(app, "Contents/Helpers/BridgeProbe.app/Contents/MacOS/BridgeProbe"), [], { stdio: ["ignore", "pipe", "ignore"] });
	child.on("error", () => child.stdout.destroy());
	const pid = child.pid;
	if (!pid) throw new Error("Could not launch signed test target");
	process.on("exit", () => child.kill());
	const lines = createInterface({ input: child.stdout });
	let window = 0, status: number | undefined, received = 0, expected = 0;
	const ready = once(lines, "line", { signal: AbortSignal.timeout(5000) }).then(([line]) => {
		window = Number(line);
		if (!Number.isSafeInteger(window) || window <= 0 || child.exitCode !== null || child.signalCode !== null) throw new Error("Invalid test window");
		status = ping(pid);
		lines.on("line", line => {
			if (line === `${received + 1}:${received + 1}`) received++;
		});
	});
	return {
		pid, ready, get status() { return status; }, get window() { return String(window); },
		matches(id: number) { return window === id && child.exitCode === null && child.signalCode === null; },
		async confirm(count: number) {
			expected += count;
			const limit = performance.now() + 500;
			while (received < expected && performance.now() < limit) await Bun.sleep(5);
			if (received !== expected || !this.matches(window)) throw new Error("Unconfirmed keyboard delivery");
		},
	};
}
