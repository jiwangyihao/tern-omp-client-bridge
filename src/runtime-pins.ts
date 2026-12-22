// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { installedBridge, verifyBridge } from "./runtime/mac-signature.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.record(z.string().regex(/^(bun|[A-Za-z0-9_-]+\.ts)$/), hash);

export async function checkRuntimePins(root: string, raw: unknown) {
	const pins = manifest.parse(raw);
	for (const key of ["bun", "worker.ts", "mac-computer.ts", "mac-worker.ts", "mac-wire.ts", "mac-signature.ts"]) {
		if (!Object.hasOwn(pins, key)) throw new Error(`Missing signed runtime pin: ${key}`);
	}
	for (const [key, expected] of Object.entries(pins)) {
		const file = key === "bun" ? process.execPath : join(root, "src/runtime", key);
		const sha = createHash("sha256");
		for await (const chunk of createReadStream(file)) sha.update(chunk);
		if (sha.digest("hex") !== expected) throw new Error(`Signed runtime mismatch: ${key}`);
	}
	return pins;
}

export async function installedRuntimePins(root: string) {
	if (process.platform !== "darwin") return null;
	verifyBridge(installedBridge);
	const raw = JSON.parse(await readFile(join(installedBridge, "Contents/Resources/runtime.json"), "utf8"));
	return checkRuntimePins(root, raw);
}
