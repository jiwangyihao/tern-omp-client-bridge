// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adminRequest, startAdminSocket } from "../../src/admin-socket.ts";
import { joinCommandArgs, quotePosixToken, resolveOnlineClient } from "../../src/client-control.ts";
import { formatClientList, formatClientPull, formatClientPush, parseClientControlArguments } from "../../src/client-control-cli.ts";
import type { DeviceStatus } from "../../src/protocol.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const linuxTest = test.skipIf(process.platform !== "linux");
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
	try { for (const close of closers.splice(0).reverse()) await close(); }
	finally { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); }
});

test("parseClientControlArguments parses list, exec, push, and pull with POSIX and Windows paths", () => {
	expect(parseClientControlArguments(["list"])).toEqual({ verb: "list", json: false });
	expect(parseClientControlArguments(["list", "--state-dir", "/tmp/broker", "--json"])).toEqual({
		verb: "list", stateDir: "/tmp/broker", json: true,
	});

	expect(parseClientControlArguments([
		"exec", "client_1", "--cwd", "/tmp/my dir", "--timeout", "5000", "--state-dir", "/tmp/broker", "--json", "--", "sh", "-c", "echo hi; exit 7",
	])).toEqual({
		verb: "exec",
		target: "client_1",
		command: "'sh' '-c' 'echo hi; exit 7'",
		cwd: "/tmp/my dir",
		timeoutMs: 5000,
		stateDir: "/tmp/broker",
		json: true,
	});

	expect(parseClientControlArguments([
		"exec", "--state-dir", "/tmp/broker", "WinBox", "--cwd", "C:\\Users\\Alice\\Work", "--timeout", "0", "--command", "echo hello && pwd",
	])).toEqual({
		verb: "exec",
		target: "WinBox",
		command: "echo hello && pwd",
		cwd: "C:\\Users\\Alice\\Work",
		timeoutMs: 0,
		stateDir: "/tmp/broker",
		json: false,
	});

	expect(parseClientControlArguments([
		"exec", "box", "--", "ls", "--help", "-la",
	])).toEqual({
		verb: "exec",
		target: "box",
		command: "'ls' '--help' '-la'",
		json: false,
	});

	expect(parseClientControlArguments([
		"push", "WinBox", "./report.pdf", "C:\\Users\\Alice\\Downloads\\report.pdf", "--state-dir", "/tmp/broker", "--json",
	])).toEqual({
		verb: "push",
		target: "WinBox",
		localPath: "./report.pdf",
		remotePath: "C:\\Users\\Alice\\Downloads\\report.pdf",
		stateDir: "/tmp/broker",
		json: true,
	});

	expect(parseClientControlArguments([
		"pull", "client_9", "C:\\Users\\Alice\\out.bin", "/tmp/out.bin",
	])).toEqual({
		verb: "pull",
		target: "client_9",
		remotePath: "C:\\Users\\Alice\\out.bin",
		localPath: "/tmp/out.bin",
		json: false,
	});
});

test("parseClientControlArguments rejects invalid, missing, duplicate, or unsafe arguments", () => {
	const invalid: string[][] = [
		["unknown"],
		["list", "extra"],
		["list", "--state-dir", "relative/path"],
		["list", "--json", "--json"],
		["list", "--cwd", "/tmp"],
		["list", "--", "echo"],
		["exec"],
		["exec", "box"],
		["exec", "box", "--"],
		["exec", "box", "--command", "echo hi", "--", "echo", "hi"],
		["exec", "box", "--timeout", "-1", "--", "pwd"],
		["exec", "box", "--timeout", "1.5", "--", "pwd"],
		["exec", "box", "--timeout", "abc", "--", "pwd"],
		["exec", "box", "--timeout", "9999999", "--", "pwd"],
		["exec", "box", "--cwd", "bad\npath", "--", "pwd"],
		["exec", "box", "--cwd", "", "--", "pwd"],
		["exec", "box", "--cwd", "   ", "--", "pwd"],
		["exec", "box", "--cwd", "../project", "--", "pwd"],
		["exec", "box", "--cwd", "C:project", "--command", "pwd"],
		["exec", "box", "--command", "bad\0cmd"],
		["exec", "box", "--", "bad\0arg"],
		["exec", "box", "extra", "--", "pwd"],
		["exec", "box", "--unknown", "x", "--", "pwd"],
		["push", "box", "only-local"],
		["push", "box", "local", "remote", "extra"],
		["push", "box", "local", "bad\nremote"],
		["pull", "box", "only-remote"],
		["pull", "box", "remote", "local", "extra"],
		["pull", "bad\u001bname", "remote", "local"],
	];
	for (const args of invalid) {
		expect(() => parseClientControlArguments(args)).toThrow();
	}
});

test("resolveOnlineClient prefers exact ID, matches unique online name, and rejects missing or duplicate names", () => {
	const devices: DeviceStatus[] = [
		{ id: "client_1", name: "Studio", platform: "darwin", arch: "arm64", online: true },
		{ id: "client_2", name: "SharedName", platform: "linux", arch: "x64", online: true },
		{ id: "client_3", name: "SharedName", platform: "win32", arch: "x64", online: true },
		{ id: "client_4", name: "OfflineOnly", platform: "linux", arch: "x64", online: false },
		{ id: "client_5", name: "UniqueOnline", platform: "linux", arch: "x64", online: true },
		{ id: "client_6", name: "UniqueOnline", platform: "linux", arch: "x64", online: false },
		{ id: "client_7", name: "client_1", platform: "linux", arch: "x64", online: true },
	];

	// Exact ID wins even if another device uses that string as its display name.
	expect(resolveOnlineClient(devices, "client_1")).toEqual({ id: "client_1", name: "Studio", platform: "darwin", arch: "arm64" });
	expect(resolveOnlineClient(devices, "client_2").id).toBe("client_2");
	expect(resolveOnlineClient(devices, "Studio").id).toBe("client_1");
	// An offline duplicate does not make a unique online device ambiguous.
	expect(resolveOnlineClient(devices, "UniqueOnline").id).toBe("client_5");

	expect(() => resolveOnlineClient(devices, "SharedName")).toThrow(/Multiple online clients.*client_2.*client_3/);
	expect(() => resolveOnlineClient(devices, "OfflineOnly")).toThrow(/No online client matches/);
	expect(() => resolveOnlineClient(devices, "missing")).toThrow(/No online client matches/);
	expect(() => resolveOnlineClient([], "anything")).toThrow(/No online clients are connected/);
});

test("POSIX command quoting handles spaces, quotes, shell metacharacters, and empty strings", () => {
	expect(quotePosixToken("")).toBe("''");
	expect(quotePosixToken("a b")).toBe("'a b'");
	expect(quotePosixToken("it's $HOME")).toBe("'it'\\''s $HOME'");
	expect(joinCommandArgs(["printf", "%s\n", "hello 'world' $USER"])).toBe("'printf' '%s\n' 'hello '\\''world'\\'' $USER'");
});

test("human and JSON formatters sanitize terminal control characters in device names and paths", () => {
	const devices: DeviceStatus[] = [
		{ id: "client_1", name: "Box\u001b[31mEvil", platform: "linux", arch: "x64", online: true },
	];
	expect(formatClientList([], false)).toBe("No online registered clients.");
	expect(formatClientList([], true)).toBe("[]");
	const human = formatClientList(devices, false);
	expect(human).not.toContain("\u001b");
	expect(human).toContain("client_1");
	expect(human).toContain("linux/x64");
	expect(JSON.parse(formatClientList(devices, true))).toEqual(devices);

	const pushHuman = formatClientPush({
		client: { id: "client_1", name: "Box\u001b[31m", platform: "linux", arch: "x64" },
		localPath: "/tmp/a.bin",
		remotePath: "/tmp/b\u001b.bin",
		bytes: 12,
		sha256: "a".repeat(64),
	}, false);
	expect(pushHuman).not.toContain("\u001b");
	expect(pushHuman).toContain("Pushed 12 bytes");

	const pullHuman = formatClientPull({
		client: { id: "client_1", name: "Box", platform: "win32", arch: "x64" },
		remotePath: "C:\\tmp\\b.bin",
		localPath: "/tmp/a.bin",
		bytes: 99,
		sha256: "b".repeat(64),
	}, false);
	expect(pullHuman).toContain("Pulled 99 bytes");
	expect(pullHuman).toContain("C:\\tmp\\b.bin");
});

test("CLI help advertises client list, exec, push, and pull without requiring a running broker", async () => {
	const results = await Promise.all([["--help"], ["client", "--help"], ["client", "exec", "--help"], ["client", "push", "--help"], ["client", "pull", "--help"]].map(async argv => {
		const child = Bun.spawn([process.execPath, cli, ...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return { argv, stdout, stderr, code };
	}));
	for (const { stdout, stderr, code } of results) {
		expect(code).toBe(0);
		expect(stderr).toBe("");
		expect(stdout).toContain("client list");
		expect(stdout).toContain("client exec");
		expect(stdout).toContain("client push");
		expect(stdout).toContain("client pull");
	}
}, 20_000);

linuxTest("admin socket supports async client.execute with large payloads, caller cancel, and shutdown abort", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "bridge-admin-exec-"));
	roots.push(root);
	await chmod(root, 0o700);
	const aborted = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const listener = await startAdminSocket(root, async (input, signal) => {
		if (input.op === "client.context.close") return { op: "client.context.close", ok: true };
		if (input.op === "client.execute") {
			if (input.params.hang === true) {
				entered.resolve();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await new Promise<void>((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}
			const payload = String(input.params.payload ?? "");
			return {
				op: "client.execute",
				device: { id: input.clientId, name: "Mock", platform: "linux", arch: "x64" },
				result: { content: [{ type: "text", text: payload }] },
			};
		}
		return { op: "list", devices: [] };
	});
	closers.push(listener.close);

	// Payloads larger than the 64 KiB / 256 KiB binding limits succeed for client.execute.
	const big = "Z".repeat(400_000);
	const reply = await adminRequest(root, {
		op: "client.execute",
		clientId: "client_1",
		contextId: "ctx-1",
		tool: "eval",
		params: { payload: big },
		timeoutMs: 10_000,
	}, AbortSignal.timeout(5_000));
	expect(reply.op).toBe("client.execute");
	if (reply.op === "client.execute") {
		expect(reply.result.content[0]).toEqual({ type: "text", text: big });
	}

	const closeReply = await adminRequest(root, { op: "client.context.close", clientId: "client_1", contextId: "ctx-1" }, AbortSignal.timeout(5_000));
	expect(closeReply).toEqual({ op: "client.context.close", ok: true });

	// Aborting the caller rejects immediately with CANCELLED, and broker shutdown aborts in-flight handlers.
	const controller = new AbortController();
	const pending = adminRequest(root, {
		op: "client.execute",
		clientId: "client_1",
		contextId: "ctx-2",
		tool: "bash",
		params: { hang: true },
		timeoutMs: 30_000,
	}, controller.signal);
	await entered.promise;
	controller.abort();
	await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
	await listener.close();
	await aborted.promise;
});
