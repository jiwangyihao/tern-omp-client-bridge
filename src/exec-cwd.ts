// SPDX-License-Identifier: MPL-2.0
import { posix, win32 } from "node:path";
import { BridgeError } from "./protocol.ts";

/** The CLI may not know the target OS yet. Never resolve a client path on the broker. */
export function absoluteCwd(value: unknown, platform?: NodeJS.Platform): string {
	const paths = platform === "win32" ? win32 : posix;
	if (typeof value !== "string" || value.includes("\0") ||
		!(paths.isAbsolute(value) || (platform === undefined && win32.isAbsolute(value)))) {
		throw new BridgeError("INVALID_CWD", "cwd must be a nonempty absolute path on the client");
	}
	return value;
}
