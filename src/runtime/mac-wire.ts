// SPDX-License-Identifier: MPL-2.0
import type { NativeDesktopSession } from "@oh-my-pi/pi-coding-agent/tools/computer/worker";
import type { Socket } from "node:net";

// The signed process accepts data, never a worker script, module path or tool callback.
export const surface = {
	capabilities: "get", screenState: "get", controlState: "sync", cancel: "sync", retire: "sync", releaseControl: "sync",
	listDisplays: "async", listWindows: "async", listApplications: "async", openApplication: "async",
	capture: "async", captureRegion: "async", observe: "async", menuItems: "async", menuSelect: "async",
	acquireControl: "async", bringToCurrentSpace: "async", raiseWindow: "async", holdKeys: "async", holdMouse: "async",
	click: "async", moveMouse: "async", drag: "async", scroll: "async", typeText: "async", keyChord: "async",
	axSnapshot: "async", axQuery: "async", axElementAt: "async", axFocused: "async", axNode: "async",
	axAttributes: "async", axChildren: "async", axParent: "async", axPerform: "async", axSetValue: "async",
	axFocus: "async", axClick: "async", close: "async",
} satisfies Record<keyof NativeDesktopSession, "get" | "sync" | "async">;

export interface Request { id: number; method: string; args: unknown[] }
export interface Reply { id: number; value?: unknown; error?: string }

// Newline framed JSON. Only capture payloads have binary data; do not deserialize arbitrary objects.
export function send(socket: Socket, data: unknown) {
	socket.write(JSON.stringify(data, function (key, value) {
		if (key === "data" && this[key] instanceof Uint8Array) return Buffer.from(this[key]).toString("base64");
		return value;
	}) + "\n");
}
export function receive(socket: Socket, limit: number, handle: (message: any) => void) {
	let tail = "";
	socket.setEncoding("utf8");
	socket.on("data", chunk => {
		try {
			const lines = (tail + chunk).split("\n");
			tail = lines.pop()!;
			if (tail.length > limit) throw new Error("Oversized frame");
			for (const line of lines) {
				if (line.length > limit) throw new Error("Oversized frame");
				handle(JSON.parse(line));
			}
		} catch { socket.destroy(new Error("Invalid Bridge.app frame")); }
	});
}
