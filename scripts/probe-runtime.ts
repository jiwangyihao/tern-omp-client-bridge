// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { WorkerInput } from "../src/runtime/messages.ts";
import { inspectSetupPackage } from "../src/setup-payload.ts";

// Use the native worker protocol directly: an inherited client environment or an
// interaction handler would make this a test of the user's profile, not the package.
async function exerciseWorker(workerPath: string, bunPath: string, evalEntry: string, home: string) {
	// This package-loading probe must check the inventory before loading SDK-dependent modules.
	const { WorkerOutputSchema } = await import("../src/runtime/messages.ts");
	const platform = process.platform;
	if (platform !== "linux" && platform !== "darwin" && platform !== "win32") throw new Error("Unsupported runtime platform");
	const cwd = join(home, "workspace");
	const stateDir = join(home, "state");
	const agentDir = join(stateDir, "native", "agent");
	await mkdir(join(cwd, ".omp"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(cwd, ".omp", "config.yml"), Bun.YAML.stringify({
		tools: { approval: { eval: "allow" } }, eval: { js: true, py: false, autoBackground: { enabled: false } },
		computer: { enabled: false }, browser: { enabled: false },
	}));
	const requestId = crypto.randomUUID();
	const contextId = "runtime-probe";
	const init: WorkerInput = { type: "init", cwd, stateDir, owner: contextId, contextId, agentDir, configFiles: [], hasInteractions: false };
	const execute: WorkerInput = {
		type: "execute", request: {
			target: { requestId, contextId, sessionId: contextId, bindingRevision: 1, device: { id: contextId, name: "Runtime probe", platform, arch: process.arch } },
			tool: "eval", params: { language: "js", timeout: 15, code: `
				import p from "node:process";
				console.log(JSON.stringify([${JSON.stringify(requestId)}, p.ppid, p.execPath, p.versions.bun, Bun.main, p.argv[2]]));` },
		},
	};
	let phase: "booted" | "ready" | "result" | "closed" | "done" = "booted";
	let failure: Error | undefined;
	const child = Bun.spawn([bunPath, "--no-install", "--no-env-file", workerPath], {
		cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, serialization: "advanced",
		env: {
			HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PATH: dirname(bunPath),
			SystemRoot: process.env.SystemRoot, APPDATA: join(home, "app"), LOCALAPPDATA: join(home, "local"),
			XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: stateDir,
			PI_CONFIG_DIR: join("state", "native"), PI_CODING_AGENT_DIR: agentDir, BUN_CONFIG_NO_INSTALL: "1",
		},
		ipc(raw, worker) {
			if (failure) return;
			try {
				const message = WorkerOutputSchema.parse(raw);
				if (message.type === "error") throw new Error(`Runtime probe failed: ${message.message}`);
				if ((message.type === "update" || message.type === "released") && message.requestId === requestId) return;
				if (message.type !== phase) throw new Error(`Unexpected runtime probe response: ${message.type}`);
				switch (message.type) {
					case "booted": phase = "ready"; worker.send(init); break;
					case "ready": phase = "result"; worker.send(execute); break;
					case "result": {
						// Bind the SDK Eval subprocess to this exact bridge worker, not a cwd or a PATH lookup.
						const expected = JSON.stringify([requestId, worker.pid, bunPath, Bun.version, evalEntry, "__omp_worker_js_eval_process"]);
						const [block] = message.result.content;
						if (message.requestId !== requestId || message.retain || message.result.isError || message.result.content.length !== 1 || block?.type !== "text" || block.text !== expected) throw new Error("Native Eval worker provenance mismatch");
						phase = "closed";
						worker.send({ type: "close" });
						break;
					}
					case "closed":
						if (message.retainedState || message.errors.length) throw new Error("Runtime probe cleanup failed");
						phase = "done";
				}
			} catch (error) {
				failure = error instanceof Error ? error : new Error(String(error));
				worker.disconnect();
			}
		},
	});
	const deadline = setTimeout(() => {
		// Disconnect requests native cleanup; never remove the home under a live worker.
		if (!failure) {
			failure = new Error("Runtime probe timed out");
			child.disconnect();
		}
	}, 45_000);
	try {
		const code = await child.exited;
		if (failure) throw failure;
		if (code !== 0 || String(phase) !== "done") throw new Error(`Runtime probe exited during ${phase} (${code})`);
	} finally { clearTimeout(deadline); }
}

export async function probeRuntime(expectedDigest: string) {
	const packageRoot = await realpath(resolve(import.meta.dir, ".."));
	const { digest, files } = await inspectSetupPackage(packageRoot);
	if (digest !== expectedDigest || !files.includes("src/runtime/worker.ts") || !files.includes("scripts/probe-runtime.ts")) throw new Error("Runtime package digest or inventory mismatch");
	const bunPath = await realpath(process.execPath);
	const workerPath = join(packageRoot, "src", "runtime", "worker.ts");
	const evalEntry = await realpath(join(packageRoot, "node_modules", "@oh-my-pi", "pi-coding-agent", "src", "cli.ts"));
	// Keep the preflight dependency-free until the expected package has been identified.
	const { assertSupportedRuntime } = await import("../src/config.ts");
	assertSupportedRuntime();
	const home = await mkdtemp(join(tmpdir(), "tern-runtime-probe-"));
	try {
		await exerciseWorker(workerPath, bunPath, evalEntry, home);
		return { digest, packageRoot, workerPath, evalEntry, bunPath, bunVersion: Bun.version, eval: true } as const;
	} finally { await rm(home, { recursive: true, force: true }); }
}

if (import.meta.main) {
	const [expectedDigest, ...extra] = process.argv.slice(2);
	if (!expectedDigest || extra.length) throw new Error("Usage: bun scripts/probe-runtime.ts <expectedDigest>");
	console.log(JSON.stringify(await probeRuntime(expectedDigest)));
}
