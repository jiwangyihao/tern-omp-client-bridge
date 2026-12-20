// SPDX-License-Identifier: MPL-2.0
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { BridgeError } from "./protocol.ts";

/** Never echo unvalidated input (an operator might accidentally supply a private key). */
export async function readPathInput(file: string): Promise<string> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const limit = 128 * 1024;
		const info = await handle.stat();
		if (!info.isFile() || info.size < 1 || info.size > limit) throw new BridgeError("USAGE", "Path enrollment expects a bounded regular input file.");
		const bytes = Buffer.alloc(info.size + 1);
		let count = 0;
		while (count < bytes.length) {
			const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count);
			if (!bytesRead) break;
			count += bytesRead;
		}
		if (count !== info.size) throw new BridgeError("USAGE", "Enrollment input changed during the read.");
		return bytes.toString("utf8", 0, count);
	} finally { await handle.close(); }
}
