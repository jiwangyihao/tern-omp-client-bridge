// SPDX-License-Identifier: MPL-2.0
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { Worker } from "node:worker_threads";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ComputerSupervisor, type ComputerWorkerHandle } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { installedBridge, verifyBridge } from "./mac-signature.ts";
import { receive, send, type Request, type Reply } from "./mac-wire.ts";

export function managedComputer(session: ToolSession) {
	return new ComputerSupervisor(session, launch, { startMs: 90000, closeMs: 1500 }, callSessionTool);
}

function launch(): ComputerWorkerHandle {
	try { verifyBridge(installedBridge); }
	catch (cause) { throw new Error("Managed computer unavailable: install the verified ~/Applications/Bridge.app with computer support.", { cause }); }
	const dir = mkdtempSync("/private/tmp/tern-computer-");
	const nonce = crypto.randomUUID();
	let socket: Socket | undefined, worker: Worker | undefined;
	let stopped = false;
	const failures = new Set<(error: Error) => void>();
	const messages = new Set<Parameters<ComputerWorkerHandle["onMessage"]>[0]>();
	const pending = new Map<number, Int32Array | undefined>();
	function fail() {
		if (!stopped) for (const handler of failures) handler(new Error("Bridge.app unavailable, disconnected or permission denied"));
	}
	const server = createServer(peer => {
		if (socket || stopped) return peer.destroy();
		socket = peer;
		server.close();
		peer.on("error", fail).on("close", fail);
		receive(peer, 96 * 1024 * 1024, (reply: Reply & { nonce?: string }) => {
			if (!worker) {
				if (reply.nonce !== nonce) return fail();
				worker = new Worker(new URL("./mac-worker.ts", import.meta.url));
				worker.on("error", fail).on("exit", fail).on("message", data => {
					if (data.type !== "native") { for (const handler of messages) handler(data); return; }
					const request: Request = data.request;
					pending.set(request.id, data.sync);
					send(peer, request);
				});
				return;
			}
			if (!pending.has(reply.id)) return fail();
			const sync = pending.get(reply.id);
			pending.delete(reply.id);
			if (sync) {
				const bytes = Buffer.from(JSON.stringify(reply));
				new Uint8Array(sync.buffer, 4).set(bytes);
				Atomics.store(sync, 0, bytes.length);
				Atomics.notify(sync, 0);
			} else {
				worker.postMessage({ type: "native", reply });
			}
		});
	});
	server.on("error", fail);
	server.listen(dir + "/session", () => {
		if (stopped) return;
		try {
			writeFileSync(dir + "/request", JSON.stringify({ dir, nonce }), { flag: "wx", mode: 0o600 });
			const child = Bun.spawn(["/usr/bin/open", "-n", "-g", "-W", "-i", dir + "/request", installedBridge, "--args", "--computer"], { stdout: "ignore", stderr: "ignore" });
			void child.exited.then(fail, fail);
		} catch { fail(); }
	});
	return {
		send(message) { worker?.postMessage(message); },
		onMessage(handler) { messages.add(handler); return () => messages.delete(handler); },
		onError(handler) { failures.add(handler); return () => failures.delete(handler); },
		async terminate() {
			stopped = true;
			if (server.listening) server.close();
			socket?.destroy();
			for (const sync of pending.values()) if (sync) { Atomics.store(sync, 0, -1); Atomics.notify(sync, 0); }
			rmSync(dir, { recursive: true, force: true });
			await worker?.terminate();
		},
	};
}
