// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { Worker } from "node:worker_threads";
import { managedComputer } from "../../src/runtime/mac-computer.ts";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { verifyBridge } from "../../src/runtime/mac-signature.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";

const session = { display: "", cwd: process.cwd(), sessionId: "fixture", readOnly: false, captureMaxWidth: 500, captureMaxHeight: 400 };
test("missing signed host rejects rather than probing locally", async () => {
	expect(() => verifyBridge(join(tmpdir(), crypto.randomUUID(), "Bridge.app"))).toThrow();
	if (process.platform === "darwin") return;
	const controller = managedComputer({} as ToolSession);
	await expect(controller.capabilities(session)).rejects.toThrow("Managed computer unavailable");
	await controller.close();
});

test("real computer worker directs queries, input, AX, captures and clipboard to the managed channel", async () => {
	const worker = new Worker(new URL("../../src/runtime/mac-worker.ts", import.meta.url));
	const calls: string[] = [];
	const values: Record<string, unknown> = {
		capabilities: { backend: "fixture" }, screenState: {}, controlState: { active: false },
		listApplications: [], listWindows: [{ id: "91", app: "Fixture", title: "Test", width: 120, height: 60 }],
		axQuery: [], "clipboard.read": "fixture", listDisplays: [],
	};
	const done = Promise.withResolvers<void>();
	worker.on("error", done.reject);
	worker.on("message", data => {
		if (data.type === "ready") worker.postMessage({ type: "run", id: "1", session, timeoutMs: 5000, code:
			'await desktop.apps.list(); await desktop.windows(); await desktop.clipboard.read(); await desktop.clipboard.write("test"); const w = await desktop.window("91"); await w.find({role:"button"}); await w.type("probe"); await w.press("a"); await w.screenshot();' });
		if (data.type === "native") {
			const { id, method } = data.request;
			calls.push(method);
			const reply = method === "capture" ? { id, error: "fixture capture denied" } : { id, value: values[method] };
			if (data.sync) {
				const bytes = Buffer.from(JSON.stringify(reply));
				new Uint8Array(data.sync.buffer, 4).set(bytes);
				Atomics.store(data.sync, 0, bytes.length);
				Atomics.notify(data.sync, 0);
			} else worker.postMessage({ type: "native", reply });
		}
		if (data.type === "result") {
			if (data.error?.message.includes("fixture capture denied")) done.resolve();
			else done.reject(new Error(JSON.stringify({ data, calls })));
		}
	});
	try {
		await done.promise;
		expect(calls).toEqual(expect.arrayContaining(["init", "listApplications", "listWindows", "clipboard.read", "clipboard.write", "axQuery", "keyChord", "capture", "cancel"]));
		expect(calls.filter(method => method === "typeText")).toHaveLength(1);
	} finally { await worker.terminate(); }
}, 12000);

const target = { id: "91", pid: 44, focused: true, app: "Fixture", title: "Target", width: 120, height: 60 };
const sibling = { ...target, id: "92" };
for (const { name, readOnly = false, ax = true, samples, expected = false } of [
	{ name: "read-only refuses before activation", readOnly: true, samples: [] },
	{ name: "raise alone never implies focus", ax: false, samples: [] },
	{ name: "wrong owner", samples: [[{ ...target, pid: 45 }]] },
	{ name: "first focused sibling wins", samples: [[sibling, target]] },
	{ name: "focus disappears", samples: [[target], []] },
	{ name: "focus moves to sibling", samples: [[target], [sibling]] },
	{ name: "stable focus and independent subsequent read", samples: [[target], [target]], expected: true },
]) {
	test(`managed activation: ${name}`, async () => {
		const worker = new Worker(new URL("../../src/runtime/mac-worker.ts", import.meta.url));
		const done = Promise.withResolvers<void>();
		const requests: unknown[] = [];
		let sample = 0;
		worker.on("error", done.reject);
		worker.on("message", data => {
			if (data.type === "ready") worker.postMessage({ type: "run", id: "1", session: { ...session, readOnly }, timeoutMs: 5000,
				code: `const result = await desktop.activate("91", 44);
					assert(result.raised && result.focused === ${expected});
					assert((await desktop.focusedWindow()).id === "92");` });
			if (data.type === "native") {
				const { id, method, args } = data.request;
				if (!["init", "cancel", "retire", "screenState", "capabilities"].includes(method)) requests.push([method, ...args]);
				const reply = { id, value: method === "listWindows" ? samples[sample++] ?? [sibling] : { id: "91", pid: 44, raised: true, focused: ax } };
				if (data.sync) {
					const bytes = Buffer.from(JSON.stringify(reply));
					new Uint8Array(data.sync.buffer, 4).set(bytes);
					Atomics.store(data.sync, 0, bytes.length);
					Atomics.notify(data.sync, 0);
				} else worker.postMessage({ type: "native", reply });
			}
			if (data.type === "result") {
				if (readOnly ? data.error?.message.includes("read-only run") : !data.error) done.resolve();
				else done.reject(new Error(JSON.stringify(data)));
			}
		});
		try {
			await done.promise;
			expect(requests).toEqual(readOnly ? [] : [["activateWindow", "91", 44], ...samples.map(() => ["listWindows"]), ["listWindows"]]);
		} finally { await worker.terminate(); }
	}, 12000);
}
