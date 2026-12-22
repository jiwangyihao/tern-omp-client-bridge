// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("desktop-revoke CLI clears only the local remembered grant and is idempotent", () => {
	const home = mkdtempSync(join(tmpdir(), "bridge-cli-revoke-"));
	try {
		const dir = join(home, "Library/Application Support/tern-omp-bridge");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const grant = join(dir, "desktop-grants.json"), other = join(dir, "unrelated");
		writeFileSync(grant, "{}", { mode: 0o600 });
		writeFileSync(other, "retained");
		for (let i = 0; i < 2; i++) {
			const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "desktop-revoke"], {
				env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe",
			});
			expect(result.exitCode).toBe(0);
			expect(result.stdout.toString()).toContain("New sessions require local confirmation");
			expect(existsSync(grant)).toBe(false);
			expect(existsSync(other)).toBe(true);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});
