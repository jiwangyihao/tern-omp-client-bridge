// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { adminRequest, hasAdminSocket, prepareAdminStateDirectory, startAdminSocket } from "../../src/admin-socket.ts";
import type { AdminReply, AdminRequest, AdminSnapshot } from "../../src/admin-protocol.ts";
import { BridgeError } from "../../src/protocol.ts";

const linuxTest = test.skipIf(process.platform !== "linux");
const rootTest = test.skipIf(process.platform !== "linux" || process.geteuid?.() !== 0);
const runFile = promisify(execFile);
const transport = new URL("../../src/admin-socket.ts", import.meta.url).href;
const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
const snapshot: AdminSnapshot = {
	sessionId: "session-a", panes: ["18446744073709551615"],
	lease: "11111111-1111-4111-8111-111111111111", serverInstance: "22222222-2222-4222-8222-222222222222",
	binding: { sessionId: "session-a", revision: 1, clientIds: ["device-a"], change: null },
	devices: [{ id: "device-a", name: "Device A", platform: "linux", arch: "x64", online: true }],
};
const setRequest: AdminRequest = {
	op: "set", target: { sessionId: snapshot.sessionId, pane: snapshot.panes[0] }, sessionId: snapshot.sessionId,
	lease: snapshot.lease, serverInstance: snapshot.serverInstance, expectedRevision: 0, clientIds: ["device-a"],
};
function reply(input: AdminRequest): AdminReply {
	if (input.op === "activity") return { op: input.op, serverInstance: snapshot.serverInstance, pathProof: false,
		session: 0, direct: 0, disposal: 0, uploads: 0, awaitingAttachment: 0, pending: 0, claimed: 0,
		inFlight: 0, rpcStarted: 0, rpcPeak: 0, rpcUncertain: 0 };
	if (input.op === "sessions") return { op: input.op, sessions: [{ sessionId: snapshot.sessionId, panes: snapshot.panes }] };
	if (input.op === "list") return { op: input.op, devices: snapshot.devices };
	if (input.op === "client.context.close") return { op: input.op, ok: true };
	if (input.op === "client.execute") return { op: input.op, device: { id: "device-a", name: "Device A", platform: "linux", arch: "x64" }, result: { content: [{ type: "text", text: "ok" }] } };
	return { op: input.op, snapshot };
}
function request(root: string, input: AdminRequest = { op: "sessions" }, signal = AbortSignal.timeout(2000)): Promise<AdminReply> {
	return adminRequest(root, input, signal);
}
async function fixture(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "bridge-admin-"));
	roots.push(root);
	await chmod(root, 0o700);
	return root;
}
async function start(root: string, handle: (input: AdminRequest) => AdminReply = reply) {
	const listener = await startAdminSocket(root, handle);
	closers.push(listener.close);
	return listener;
}
afterEach(async () => {
	try { for (const close of closers.splice(0).reverse()) await close(); }
	finally { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); }
});

async function raw(root: string, parts: readonly (string | Buffer)[]): Promise<Buffer> {
	const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
	const socket = createConnection(path.join(root, "admin.sock"));
	const chunks: Buffer[] = [];
	// Event-driven kernel I/O, not a fixed wait; this watchdog only bounds a broken peer.
	const deadline = setTimeout(() => { socket.destroy(); reject(new Error("Fixture response deadline")); }, 2000);
	socket.on("data", (chunk: Buffer) => chunks.push(chunk));
	socket.once("error", reject);
	socket.once("end", () => resolve(Buffer.concat(chunks)));
	socket.once("close", () => clearTimeout(deadline));
	socket.once("connect", () => { for (const part of parts) socket.write(part); socket.end(); });
	return promise;
}

async function peer(root: string, accept: (socket: Socket) => void): Promise<void> {
	const sockets = new Set<Socket>();
	const server = createServer({ allowHalfOpen: true }, socket => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => sockets.delete(socket));
		accept(socket);
	});
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	server.once("error", reject);
	server.listen(path.join(root, "admin.sock"), resolve);
	await promise;
	await chmod(path.join(root, "admin.sock"), 0o600);
	closers.push(async () => {
		for (const socket of sockets) socket.destroy();
		const stopped = Promise.withResolvers<void>();
		server.close(() => stopped.resolve());
		await stopped.promise;
	});
}

linuxTest("real AF_UNIX socket is owner-only, has no staging pathname, and supports all four strict operations", async () => {
	const root = await fixture();
	const seen: AdminRequest[] = [];
	const listener = await start(root, input => { seen.push(input); return reply(input); });
	const info = await lstat(path.join(root, "admin.sock"));
	expect(info.isSocket()).toBe(true);
	expect(info.uid).toBe(process.geteuid!());
	expect(info.mode & 0o7777).toBe(0o600);
	expect(info.nlink).toBe(1);
	expect((await lstat(root)).mode & 0o7777).toBe(0o700);
	expect(await readdir(root)).toEqual(["admin.sock"]);
	expect(await hasAdminSocket(root)).toBe(true);
	for (const input of [{ op: "sessions" }, { op: "list" }, { op: "status", target: { pane: snapshot.panes[0] } }, setRequest] as AdminRequest[]) {
		expect(await request(root, input)).toEqual(reply(input));
	}
	expect(seen).toHaveLength(4);
	const closing = listener.close();
	expect(listener.close()).toBe(closing);
	await closing;
	expect(await hasAdminSocket(root)).toBe(false);
	expect(await readdir(root)).toEqual([]);
});

linuxTest("absence is the only Linux false result; old brokers have an actionable error and no HTTP fallback", async () => {
	const root = await fixture();
	expect(await hasAdminSocket(root)).toBe(false);
	expect(await hasAdminSocket(path.join(root, "absent"))).toBe(false);
	await writeFile(path.join(root, "server.json"), JSON.stringify({ url: "http://192.0.2.1:9", token: "not-administration-authority" }));
	await writeFile(path.join(root, "client.json"), JSON.stringify({ url: "http://192.0.2.2:9", token: "not-administration-authority" }));
	await expect(request(root)).rejects.toMatchObject({ code: "ADMIN_UNAVAILABLE", message: expect.stringContaining("broker version supporting admin.sock") });
	await expect(startAdminSocket(path.join(root, "absent"), reply)).rejects.toMatchObject({ code: "ADMIN_UNAVAILABLE" });
	expect(await readdir(root)).toEqual(expect.arrayContaining(["server.json", "client.json"]));
});

linuxTest("broker bootstrap creates private missing components but never writes through an ancestor link or tightens someone else's path", async () => {
	const root = await fixture();
	const real = path.join(root, "real");
	await mkdir(real, { mode: 0o700 });
	const alias = path.join(root, "alias");
	await symlink(real, alias);
	expect(() => prepareAdminStateDirectory(path.join(alias, "state"))).toThrow(expect.objectContaining({ code: "ADMIN_PATH_UNSAFE" }));
	expect(await readdir(real)).toEqual([]);
	const groupWritable = path.join(root, "shared");
	await mkdir(groupWritable); await chmod(groupWritable, 0o770);
	expect(() => prepareAdminStateDirectory(path.join(groupWritable, "state"))).toThrow(expect.objectContaining({ code: "ADMIN_PATH_UNSAFE" }));
	expect(await readdir(groupWritable)).toEqual([]);
	const state = path.join(real, "new", "broker");
	prepareAdminStateDirectory(state);
	expect((await lstat(state)).mode & 0o7777).toBe(0o700);
	expect((await lstat(path.dirname(state))).mode & 0o7777).toBe(0o700);
});

linuxTest("unsafe caller paths, URL schemes, overlong paths and path normalization tricks fail closed", async () => {
	const root = await fixture();
	for (const unsafe of ["", "relative", "http://127.0.0.1:9", "unix:///tmp/admin.sock", "file:///tmp", `${root}/../elsewhere`, `${root}//child`, `${root}/`, `${root}/bad\0path`, `${root}/${"x".repeat(108)}`]) {
		await expect(hasAdminSocket(unsafe)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(startAdminSocket(unsafe, reply)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(request(unsafe)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	}
});

linuxTest("state and ancestor symlinks are never followed, even when their targets are private", async () => {
	const root = await fixture();
	const real = path.join(root, "real");
	await mkdir(real, { mode: 0o700 });
	await mkdir(path.join(real, "child"), { mode: 0o700 });
	await symlink(real, path.join(root, "alias"));
	for (const target of [path.join(root, "alias"), path.join(root, "alias", "child")]) {
		await expect(hasAdminSocket(target)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(startAdminSocket(target, reply)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(request(target)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	}
	expect(await readdir(real)).toEqual(["child"]);
});

linuxTest("state-directory and ancestor permissions are validated without chmod repair", async () => {
	const root = await fixture();
	const state = path.join(root, "state");
	await mkdir(state, { mode: 0o700 });
	for (const mode of [0o755, 0o770, 0o777, 0o1700]) {
		await chmod(state, mode);
		await expect(hasAdminSocket(state)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(startAdminSocket(state, reply)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		expect((await lstat(state)).mode & 0o7777).toBe(mode);
	}
	await chmod(state, 0o700);
	await chmod(root, 0o777);
	await expect(hasAdminSocket(state)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	await chmod(root, 0o700);
});

for (const kind of ["file", "directory", "symlink", "dangling-symlink", "fifo"] as const) {
	linuxTest(`existing ${kind} at admin.sock is neither followed nor replaced`, async () => {
		const root = await fixture();
		const endpoint = path.join(root, "admin.sock");
		const victim = path.join(root, "victim");
		await writeFile(victim, "preserve victim", { mode: 0o600 });
		if (kind === "file") await writeFile(endpoint, "preserve collision", { mode: 0o600 });
		if (kind === "directory") await mkdir(endpoint, { mode: 0o700 });
		if (kind === "symlink") await symlink(victim, endpoint);
		if (kind === "dangling-symlink") await symlink(path.join(root, "missing"), endpoint);
		if (kind === "fifo") await runFile("mkfifo", [endpoint], { timeout: 2000 });
		const before = await lstat(endpoint, { bigint: true });
		await expect(hasAdminSocket(root)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(startAdminSocket(root, reply)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		await expect(request(root)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
		expect((await lstat(endpoint, { bigint: true })).ino).toBe(before.ino);
		expect(await readFile(victim, "utf8")).toBe("preserve victim");
		expect((await readdir(root)).sort()).toEqual(["admin.sock", "victim"]);
	});
}

linuxTest("an existing live socket is not adopted and unsafe socket permissions are not repaired", async () => {
	const root = await fixture();
	await start(root);
	const endpoint = path.join(root, "admin.sock");
	const before = await lstat(endpoint, { bigint: true });
	await expect(startAdminSocket(root, reply)).rejects.toMatchObject({ code: "ADMIN_SOCKET_EXISTS" });
	expect(await request(root)).toEqual(reply({ op: "sessions" }));
	await chmod(endpoint, 0o660);
	await expect(hasAdminSocket(root)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	await expect(request(root)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	await expect(startAdminSocket(root, reply)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	expect((await lstat(endpoint)).mode & 0o7777).toBe(0o660);
	expect((await lstat(endpoint, { bigint: true })).ino).toBe(before.ino);
});

rootTest("wrong directory/socket ownership fails closed even for a root caller", async () => {
	const root = await fixture();
	const state = path.join(root, "state");
	await mkdir(state, { mode: 0o700 });
	await chown(state, 65534, 65534);
	await expect(hasAdminSocket(state)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	await expect(startAdminSocket(state, reply)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	await chown(state, 0, 0);
	await start(state);
	await chown(path.join(state, "admin.sock"), 65534, 65534);
	await expect(hasAdminSocket(state)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
	await expect(request(state)).rejects.toMatchObject({ code: "ADMIN_PATH_UNSAFE" });
});

rootTest("Linux denies another OS account both private-directory traversal and 0600 socket access", async () => {
	const root = await fixture();
	await chmod(root, 0o755);
	const state = path.join(root, "state");
	await mkdir(state, { mode: 0o700 });
	let calls = 0;
	await start(state, input => { calls++; return reply(input); });
	const code = `import { createConnection } from "node:net";
process.setgroups([]); process.setgid(65534); process.setuid(65534);
const socket = createConnection(${JSON.stringify(path.join(state, "admin.sock"))});
socket.once("connect", () => { console.log("UNEXPECTED_CONNECT"); socket.destroy(); });
socket.once("error", error => console.log(error.code));`;
	for (const mode of [0o700, 0o711]) {
		await chmod(state, mode);
		const result = await runFile(process.execPath, ["--eval", code], { cwd: root, timeout: 2000 });
		expect(result.stdout.trim()).toBe("EACCES");
	}
	await chmod(state, 0o700);
	expect(calls).toBe(0);
});

linuxTest("HTTP origins, unexpected commands, forged actors, incomplete CAS and pipelined frames cannot dispatch", async () => {
	const root = await fixture();
	let calls = 0;
	await start(root, input => { calls++; return reply(input); });
	const frame = JSON.stringify(setRequest);
	const invalid = [
		`POST / HTTP/1.1\r\nOrigin: https://untrusted.invalid\r\nContent-Length: ${frame.length}\r\n\r\n${frame}\n`,
		`${JSON.stringify({ op: "shutdown" })}\n`,
		`${JSON.stringify({ ...setRequest, actor: { kind: "server-admin", id: "forged", name: "forged" } })}\n`,
		`${JSON.stringify({ ...setRequest, lease: undefined })}\n`,
		`${JSON.stringify({ ...setRequest, expectedRevision: undefined })}\n`,
		`${JSON.stringify({ op: "status", target: { pane: "@focused" } })}\n`,
		`${JSON.stringify({ op: "sessions", origin: "https://untrusted.invalid" })}\n`,
		`${frame}\n${frame}\n`, frame, Buffer.from([0xff, 0x0a]),
	];
	for (const input of invalid) {
		const response = JSON.parse((await raw(root, [input])).toString());
		expect(response).toMatchObject({ ok: false, error: { code: "INVALID_ADMIN_REQUEST" } });
	}
	const response = JSON.parse((await raw(root, ["x".repeat(64 * 1024 + 1), "\n"])).toString());
	expect(response).toMatchObject({ ok: false, error: { code: "INVALID_ADMIN_REQUEST" } });
	expect(calls).toBe(0);
});

linuxTest("fragmented input dispatches exactly once after EOF; local invalid inputs dispatch nothing", async () => {
	const root = await fixture();
	let calls = 0;
	await start(root, input => { calls++; return reply(input); });
	const encoded = JSON.stringify(setRequest);
	const response = JSON.parse((await raw(root, [encoded.slice(0, 20), encoded.slice(20), "\n"])).toString());
	expect(response).toEqual({ ok: true, reply: reply(setRequest) });
	expect(calls).toBe(1);
	await expect(request(root, { ...setRequest, actor: "forged" } as AdminRequest)).rejects.toMatchObject({ code: "INVALID_ADMIN_REQUEST" });
	expect(calls).toBe(1);
});

linuxTest("definite server errors propagate once with sanitized bounded messages; arbitrary exceptions do not leak", async () => {
	const root = await fixture();
	let calls = 0;
	let failure: unknown = new BridgeError("BINDING_CONFLICT", `Conflict\n\u001b[31m${"x".repeat(1000)}`);
	await start(root, () => { calls++; throw failure; });
	const error = await request(root, setRequest).catch(error => error as BridgeError);
	expect(error).toBeInstanceOf(BridgeError);
	expect(error).toMatchObject({ code: "BINDING_CONFLICT" });
	expect((error as BridgeError).message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
	expect((error as BridgeError).message.length).toBeLessThanOrEqual(400);
	expect(calls).toBe(1);
	failure = new Error("private path and synthetic credential MUST_NOT_LEAK");
	await expect(request(root)).rejects.toMatchObject({ code: "ADMIN_FAILED", message: "Local administration request failed." });
	await expect(request(root, setRequest)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
	expect(calls).toBe(3);
});

linuxTest("oversized and invalid handler replies cannot be reported as a confirmed mutation", async () => {
	const root = await fixture();
	await start(root, input => input.op === "sessions" ? {
		op: "sessions", sessions: Array.from({ length: 1200 }, (_, index) => ({ sessionId: String(index).padEnd(256, "s"), panes: ["1"] })),
	} : { op: "sessions", sessions: [] });
	await expect(request(root)).rejects.toMatchObject({ code: "INVALID_ADMIN_RESPONSE" });
	await expect(request(root, setRequest)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
});

for (const [name, response] of [
	["invalid JSON", "not-json\n"],
	["invalid UTF-8", Buffer.from([0xff, 0x0a])],
	["wrong operation", `${JSON.stringify({ ok: true, reply: { op: "list", devices: [] } })}\n`],
	["unknown envelope field", `${JSON.stringify({ ok: true, reply: { op: "sessions", sessions: [] }, actor: "forged" })}\n`],
	["unknown nested field", `${JSON.stringify({ ok: true, reply: { op: "sessions", sessions: [{ sessionId: "s", panes: [], actor: "forged" }] } })}\n`],
	["second frame", "{}\n{}\n"],
	["unframed EOF", JSON.stringify({ ok: true, reply: { op: "sessions", sessions: [] } })],
	["oversized response", "x".repeat(256 * 1024 + 1)],
] as const) {
	linuxTest(`${name} after a set write is OUTCOME_UNKNOWN and is never replayed`, async () => {
		const root = await fixture();
		let attempts = 0;
		await peer(root, socket => {
			socket.resume();
			socket.once("end", () => { attempts++; socket.end(response); });
		});
		await expect(request(root, setRequest)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
		expect(attempts).toBe(1);
		await expect(request(root)).rejects.toMatchObject({ code: "INVALID_ADMIN_RESPONSE" });
		expect(attempts).toBe(2);
	});
}

linuxTest("a lost set result is unknown while a well-formed error remains definite", async () => {
	const root = await fixture();
	let attempts = 0;
	await peer(root, socket => {
		socket.resume();
		socket.once("end", () => {
			attempts++;
			if (attempts === 1) socket.destroy();
			else socket.end(`${JSON.stringify({ ok: false, error: { code: "BINDING_CONFLICT", message: "Refresh the original session." } })}\n`);
		});
	});
	await expect(request(root, setRequest)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
	expect(attempts).toBe(1);
	await expect(request(root, setRequest)).rejects.toMatchObject({ code: "BINDING_CONFLICT" });
	expect(attempts).toBe(2);
});

linuxTest("cancellation before dispatch is definite, and cancellation/deadline after a set write is unknown", async () => {
	const root = await fixture();
	const received = Promise.withResolvers<void>();
	let onReceived = received.resolve;
	let attempts = 0;
	await peer(root, socket => {
		socket.resume();
		socket.once("end", () => { attempts++; onReceived(); });
	});
	await expect(request(root, setRequest, AbortSignal.abort(new Error("DO_NOT_LEAK")))).rejects.toMatchObject({ code: "CANCELLED" });
	expect(attempts).toBe(0);
	const abort = new AbortController();
	const pending = request(root, setRequest, abort.signal);
	await received.promise;
	abort.abort(new Error("DO_NOT_LEAK"));
	await expect(pending).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
	for (const [input, code] of [[setRequest, "OUTCOME_UNKNOWN"], [{ op: "sessions" }, "ADMIN_TIMEOUT"]] as const) {
		const observed = Promise.withResolvers<void>();
		onReceived = observed.resolve;
		const controller = new AbortController();
		const timed = request(root, input, controller.signal);
		await observed.promise;
		// Exercise the real platform timeout reason only AFTER the kernel delivered
		// the request: fake clocks cannot establish that a Unix write was attempted.
		const deadline = AbortSignal.timeout(1);
		deadline.addEventListener("abort", () => controller.abort(deadline.reason), { once: true });
		await expect(timed).rejects.toMatchObject({ code });
	}
	expect(attempts).toBe(3);
});

linuxTest("close destroys unfinished peers and never executes an unterminated request", async () => {
	const root = await fixture();
	let calls = 0;
	const listener = await start(root, input => { calls++; return reply(input); });
	const socket = createConnection(path.join(root, "admin.sock"));
	const connected = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	socket.once("connect", () => { socket.write(`${JSON.stringify(setRequest)}\n`); connected.resolve(); });
	socket.on("error", () => {});
	socket.once("close", () => closed.resolve());
	await connected.promise;
	await listener.close();
	await closed.promise;
	expect(calls).toBe(0);
	expect(await hasAdminSocket(root)).toBe(false);
});

for (const replacement of ["file", "symlink", "socket"] as const) {
	linuxTest(`shutdown never unlinks a replacement ${replacement} at admin.sock`, async () => {
		const root = await fixture();
		const listener = await start(root);
		const endpoint = path.join(root, "admin.sock");
		await unlink(endpoint);
		if (replacement === "file") await writeFile(endpoint, "replacement", { mode: 0o600 });
		if (replacement === "symlink") {
			await writeFile(path.join(root, "victim"), "victim", { mode: 0o600 });
			await symlink(path.join(root, "victim"), endpoint);
		}
		if (replacement === "socket") await start(root, () => ({ op: "sessions", sessions: [] }));
		const before = await lstat(endpoint, { bigint: true });
		await listener.close();
		await listener.close();
		expect((await lstat(endpoint, { bigint: true })).ino).toBe(before.ino);
		if (replacement === "file") expect(await readFile(endpoint, "utf8")).toBe("replacement");
		if (replacement === "symlink") expect(await readFile(path.join(root, "victim"), "utf8")).toBe("victim");
		if (replacement === "socket") expect(await request(root)).toEqual({ op: "sessions", sessions: [] });
	});
}

linuxTest("shutdown uses the original directory inode and leaves a replaced directory entirely alone", async () => {
	const root = await fixture();
	const state = path.join(root, "state");
	const moved = path.join(root, "old-state");
	await mkdir(state, { mode: 0o700 });
	const listener = await start(state);
	await rename(state, moved);
	await mkdir(state, { mode: 0o700 });
	await writeFile(path.join(state, "admin.sock"), "replacement", { mode: 0o600 });
	await listener.close();
	expect(await readFile(path.join(state, "admin.sock"), "utf8")).toBe("replacement");
	expect(await readdir(moved)).toEqual([]);
});

linuxTest("an abruptly killed owner leaves a stale socket that startup refuses to reclaim", async () => {
	const root = await fixture();
	const child = spawn(process.execPath, ["--eval", `import { startAdminSocket } from ${JSON.stringify(transport)};
await startAdminSocket(${JSON.stringify(root)}, () => ({op:"sessions",sessions:[]})); console.log("READY");`], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
	const ready = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<void>();
	let output = "";
	// Readiness comes from stdout; this watchdog bounds a failed real child, not a wait.
	const deadline = setTimeout(() => ready.reject(new Error("Fixture broker startup deadline")), 2000);
	child.stdout.on("data", chunk => { output += chunk.toString(); if (output.includes("READY")) ready.resolve(); });
	child.once("error", ready.reject);
	child.once("close", () => { exited.resolve(); ready.reject(new Error("Fixture broker exited before ready")); });
	try {
		await ready.promise;
		child.kill("SIGKILL");
		await exited.promise;
		expect(await readdir(root)).toEqual(["admin.sock"]);
		expect(await hasAdminSocket(root)).toBe(true);
		const before = await lstat(path.join(root, "admin.sock"), { bigint: true });
		await expect(startAdminSocket(root, reply)).rejects.toMatchObject({ code: "ADMIN_SOCKET_EXISTS" });
		await expect(request(root, setRequest)).rejects.toMatchObject({ code: "ADMIN_UNAVAILABLE" });
		expect((await lstat(path.join(root, "admin.sock"), { bigint: true })).ino).toBe(before.ino);
	} finally { clearTimeout(deadline); child.kill("SIGKILL"); await exited.promise; }
});

linuxTest("proxy/SSH/bearer environment and endpoint JSON are not admin authority", async () => {
	const root = await fixture();
	let calls = 0;
	await start(root, input => { calls++; return reply(input); });
	for (const basename of ["server.json", "client.json"]) await writeFile(path.join(root, basename), JSON.stringify({ url: "http://192.0.2.1:9", token: "not-admin-authority" }));
	const code = `import { adminRequest } from ${JSON.stringify(transport)}; console.log(JSON.stringify(await adminRequest(${JSON.stringify(root)}, {op:"sessions"}, AbortSignal.timeout(1000))));`;
	const result = await runFile(process.execPath, ["--eval", code], {
		cwd: root, timeout: 2000,
		env: { ...process.env, HTTP_PROXY: "http://192.0.2.1:9", HTTPS_PROXY: "http://192.0.2.1:9", ALL_PROXY: "http://192.0.2.1:9", NO_PROXY: "", SSH_CONNECTION: "not-admin-authority", TERN_OMP_BRIDGE_TOKEN: "not-admin-authority" },
	});
	expect(JSON.parse(result.stdout)).toEqual(reply({ op: "sessions" }));
	expect(calls).toBe(1);
});

test("non-Linux discovery is false and start/request reject without touching a caller path", async () => {
	const root = await fixture();
	const code = `import { hasAdminSocket, startAdminSocket, adminRequest } from ${JSON.stringify(transport)};
Object.defineProperty(process, "platform", {value:"darwin"});
const root=${JSON.stringify(root)}; const result=[await hasAdminSocket(root)];
for (const action of [()=>startAdminSocket(root,()=>({op:"sessions",sessions:[]})),()=>adminRequest(root,{op:"sessions"},AbortSignal.timeout(1000))]) {
try { await action(); result.push("UNEXPECTED_SUCCESS"); } catch(error) { result.push(error.code); }
} console.log(JSON.stringify(result));`;
	const result = await runFile(process.execPath, ["--eval", code], { cwd: root, timeout: 2000 });
	expect(JSON.parse(result.stdout)).toEqual([false, "UNSUPPORTED_PLATFORM", "UNSUPPORTED_PLATFORM"]);
	expect(await readdir(root)).toEqual([]);
});
