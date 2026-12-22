// SPDX-License-Identifier: MPL-2.0
import { parentPort } from "node:worker_threads";
import type { NativeDesktopSession } from "@oh-my-pi/pi-coding-agent/tools/computer/worker";
import { surface, type Reply } from "./mac-wire.ts";

// The SDK runs user JavaScript here, outside the signed process. Only this
// dedicated thread waits on synchronous native getters, never the supervisor.
const port = parentPort!;
const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
let serial = 0;
function call(method: string, ...args: unknown[]) {
	const id = ++serial;
	const result = Promise.withResolvers<unknown>();
	pending.set(id, result);
	port.postMessage({ type: "native", request: { id, method, args } });
	return result.promise;
}
function immediate(method: string) {
	const sync = new Int32Array(new SharedArrayBuffer(65536));
	port.postMessage({ type: "native", request: { id: ++serial, method, args: [] }, sync });
	Atomics.wait(sync, 0, 0, 5000);
	const length = Atomics.load(sync, 0);
	if (length <= 0) throw new Error("Bridge.app did not respond");
	const reply: Reply = JSON.parse(Buffer.from(sync.buffer, 4, length).toString());
	if (reply.error) throw new Error(reply.error);
	return reply.value;
}

// SDK 18.10.4 imports clipboard independently from its desktop factory.
// Replace that module only in this private worker; never use pbcopy/pbpaste.
Bun.plugin({ name: "managed-desktop", setup(build) {
	build.onLoad({ filter: /\/utils\/clipboard\.ts$/ }, () => ({ loader: "object", exports: {
		readTextFromClipboard: () => call("clipboard.read"), copyToClipboard: (text: string) => call("clipboard.write", text),
	} }));
	// The pinned SDK has no desktop extension hook. Add the method inside its
	// run facade so captured handles, read-only runs and aborts use SDK guards.
	build.onLoad({ filter: /\/tools\/computer\/worker\.ts$/ }, async ({ path }) => {
		const source = await Bun.file(path).text();
		const marker = "focusedWindow: async (): Promise<Win | null> => {";
		if (source.indexOf(marker) < 0 || source.indexOf(marker) !== source.lastIndexOf(marker)) throw new Error("Unsupported computer SDK");
		return { loader: "ts", contents: source.replace(marker, `activate: async (id, pid) => {
			const context = getContext();
			guardRun(context, "activate");
			const result = await nativeCall(context.signal, () => session.activateWindow(id, pid));
			if (!result.focused) return result;
			// AX can report transient focus. Match focusedWindow's first focused row
			// both now and after the window server has had time to switch again.
			for (let sample = 0; sample < 2; sample++) {
				if (sample) await Bun.sleep(100);
				const windows = await nativeCall(context.signal, () => session.listWindows());
				const focused = windows.find(candidate => candidate.focused);
				if (focused?.id !== id || focused.pid !== pid) return { ...result, focused: false };
			}
			return result;
		}, ${marker}`) };
	});
} });
const { ComputerWorkerCore } = await import("@oh-my-pi/pi-coding-agent/tools/computer/worker");
new ComputerWorkerCore({
	send: message => port.postMessage(message), close: () => port.close(),
	onMessage(handler) {
		function accept(data: any) {
			if (data.type !== "native") return handler(data);
			const reply: Reply = data.reply;
			const result = pending.get(reply.id)!;
			pending.delete(reply.id);
			if (reply.error) result.reject(new Error(reply.error));
			else result.resolve(reply.value);
		}
		port.on("message", accept);
		return () => port.off("message", accept);
	},
}, async options => {
	await call("init", options.display);
	const session = {} as NativeDesktopSession;
	Object.defineProperty(session, "activateWindow", { value: (id: unknown, pid: unknown) => call("activateWindow", id, pid) });
	for (const [method, mode] of Object.entries(surface)) {
		Object.defineProperty(session, method, mode === "get" ? { get: () => immediate(method) } : {
			value: mode === "sync" ? () => immediate(method) : async (...args: unknown[]) => {
				const value: any = await call(method, ...args);
				if (method === "capture" || method === "captureRegion" || method === "observe") {
					const capture = method === "observe" ? value.capture : value;
					capture.data = Buffer.from(capture.data, "base64");
				}
				return value;
			},
		});
	}
	return session;
});
