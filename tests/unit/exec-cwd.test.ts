// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { absoluteCwd } from "../../src/exec-cwd.ts";
import { directClientExec } from "../../src/client-control.ts";
import { parseClientControlArguments } from "../../src/client-control-cli.ts";
import { inspectRuntimeEnvironment, OmpRuntime } from "../../src/runtime/index.ts";

for (const platform of ["linux", "darwin", "win32"] as const) {
	test(`${platform}: preserve absolute client paths through CLI parsing and target validation`, () => {
		const paths = platform === "win32" ? ["D:\\work 目录", "C:/work", "\\\\server\\share\\work"] : ["/tmp/work 目录", "/tmp/trailing "];
		for (const cwd of paths) {
			const parsed = parseClientControlArguments(["exec", "box", "--cwd", cwd, "--", "pwd"]);
			if (parsed.verb !== "exec") throw new Error("Expected exec");
			expect(absoluteCwd(parsed.cwd, platform)).toBe(cwd);
		}
		for (const cwd of ["", "  ", "\t", ".", "../project", "C:relative", "~", "/bad\0path"]) {
			expect(() => absoluteCwd(cwd, platform)).toThrow("cwd");
		}
		if (platform !== "win32") expect(() => absoluteCwd("C:\\work", platform)).toThrow("cwd");
	});
}

test("invalid cwd fails before broker access or native dispatch", async () => {
	const stateDir = join(tmpdir(), crypto.randomUUID());
	const runtime = new OmpRuntime({ stateDir });
	const platform = process.platform;
	if (platform !== "linux" && platform !== "darwin" && platform !== "win32") throw new Error("Unsupported platform");
	const device = { id: "client", name: "Client", platform, arch: process.arch } as const;
	for (const cwd of ["", "   ", "../relative"]) {
		await expect(directClientExec({ stateDir, target: "box", command: "pwd", cwd })).rejects.toThrow("cwd");
		expect(() => new OmpRuntime({ stateDir, cwd })).toThrow("cwd");
		await expect(runtime.execute({ tool: "bash", params: { command: "pwd", cwd },
			target: { sessionId: "session", contextId: "context", requestId: crypto.randomUUID(), bindingRevision: 1, device },
		})).rejects.toThrow("cwd");
	}
	await runtime.close();
	await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

test("unconfigured native contexts receive distinct temporary workspaces and release them", async () => {
	const first = await inspectRuntimeEnvironment();
	const second = await inspectRuntimeEnvironment();
	expect(first.cwd).not.toBe(second.cwd);
	for (const { cwd } of [first, second]) {
		expect(dirname(cwd)).toBe(tmpdir());
		expect(cwd).not.toBe(homedir());
		await expect(stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
	}
}, 60_000);
