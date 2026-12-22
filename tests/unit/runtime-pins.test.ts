// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkRuntimePins } from "../../src/runtime-pins.ts";

test("signed runtime requires Bun, every desktop source, and any additional sealed file", async () => {
	const root = resolve(import.meta.dir, "../..");
	const pins: Record<string, string> = {};
	for (const name of ["bun", "worker.ts", "mac-computer.ts", "mac-worker.ts", "mac-wire.ts", "mac-signature.ts", "messages.ts"]) {
		const file = name === "bun" ? process.execPath : join(root, "src/runtime", name);
		pins[name] = createHash("sha256").update(await readFile(file)).digest("hex");
	}
	expect(await checkRuntimePins(root, pins)).toEqual(pins);
	for (const key of ["bun", "worker.ts", "messages.ts"]) {
		await expect(checkRuntimePins(root, { ...pins, [key]: "0".repeat(64) })).rejects.toThrow(`mismatch: ${key}`);
	}
	delete pins["mac-wire.ts"];
	await expect(checkRuntimePins(root, pins)).rejects.toThrow("Missing signed runtime pin");
});
