// SPDX-License-Identifier: MPL-2.0
import type { DesktopWindow, PointerOptions } from "@oh-my-pi/pi-natives";

export function permissions(bits: number) {
	return {
		inputPermission: bits & 1 ? "granted" : "denied",
		inputMonitoringPermission: bits & 2 ? "granted" : "denied",
		axPermission: bits & 4 ? "granted" : "denied",
	};
}

export function activateWindow(args: unknown[], activate: (pid: number, id: number) => number) {
	const [id, pid] = args;
	if (args.length !== 2 || typeof id !== "string" || !/^[1-9]\d{0,9}$/.test(id) || Number(id) > 0xffffffff ||
		typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
		throw new Error("Expected a decimal window ID string and positive owner PID");
	}
	const status = activate(pid, Number(id));
	if (status === -1) throw new Error("Window identity changed or unavailable");
	if (status === -2) throw new Error("Window activation requires Accessibility permission");
	if (status !== 1 && status !== 2) throw new Error("Window raise failed");
	return { id, pid, raised: true, focused: status === 2 };
}

/** Only an unambiguous, single-window destination can use PID-directed keys.
 * Never retry after posting: even an absent acknowledgement may mean partial input. */
export async function typeWindow(
	windows: DesktopWindow[], args: unknown[], native: () => Promise<unknown>,
	post: (pid: number, window: number, text: string) => Promise<void>, owned?: number,
) {
	const [id, text, options] = args as [string, string, PointerOptions?];
	const target = windows.find(window => window.id === id);
	if (!target?.pid || !/^[1-9]\d*$/.test(id) || Number(id) > 0xffffffff ||
		options?.takeover || (owned !== undefined && target.pid !== owned)) {
		if (owned !== undefined) throw new Error("Owned input requires the sole test window without takeover");
		return native();
	}
	if (windows.some(window => window !== target && (window.pid === target.pid || window.id === id))) {
		throw new Error("Ambiguous window input destination");
	}
	if (typeof text !== "string" || /[\p{Cc}\p{Cs}]/u.test(text) || options?.keys?.length || options?.modifiers?.length) {
		throw new Error("Expected plain window text");
	}
	if (text) await post(target.pid, Number(id), text);
}
