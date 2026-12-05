// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync, type BigIntStats } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import { AdminReplySchema, AdminRequestSchema, MAX_ADMIN_EXEC_TIMEOUT_MS, type AdminReply, type AdminRequest } from "./admin-protocol.ts";
import { BridgeError } from "./protocol.ts";

const BASENAME = "admin.sock";
const MAX_PATH_BYTES = 107; // Linux sockaddr_un.sun_path, excluding the terminating NUL.
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_CLIENT_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_REPLY_BYTES = 256 * 1024;
const MAX_CLIENT_REPLY_BYTES = 16 * 1024 * 1024;
const DEADLINE_MS = 10_000;
const CONTEXT_CLOSE_DEADLINE_MS = 20_000;
const DEFAULT_CLIENT_EXEC_TIMEOUT_MS = 300_000;
const CLIENT_EXEC_DEADLINE_SLACK_MS = 30_000;
const MAX_CONNECTIONS = 64;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const O_PATH = 0x200000; // Linux O_PATH: pin a socket inode without opening it as a regular file.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const EnvelopeSchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), reply: AdminReplySchema }).strict(),
	z.object({ ok: z.literal(false), error: z.object({ code: z.string().regex(ERROR_CODE), message: z.string().min(1).max(512).refine(value => !UNSAFE_TEXT.test(value)) }).strict() }).strict(),
]);
type Envelope = z.infer<typeof EnvelopeSchema>;

function maxRequestBytes(op: AdminRequest["op"]): number {
	return op === "client.execute" ? MAX_CLIENT_REQUEST_BYTES : MAX_REQUEST_BYTES;
}

function maxReplyBytes(op: AdminRequest["op"]): number {
	return op === "client.execute" ? MAX_CLIENT_REPLY_BYTES : MAX_REPLY_BYTES;
}

function requestDeadlineMs(request: AdminRequest): number {
	if (request.op === "client.context.close") return CONTEXT_CLOSE_DEADLINE_MS;
	if (request.op !== "client.execute") return DEADLINE_MS;
	if (request.timeoutMs === 0) return MAX_ADMIN_EXEC_TIMEOUT_MS;
	return Math.min(MAX_ADMIN_EXEC_TIMEOUT_MS, Math.max(DEADLINE_MS, (request.timeoutMs ?? DEFAULT_CLIENT_EXEC_TIMEOUT_MS) + CLIENT_EXEC_DEADLINE_SLACK_MS));
}

function unsupported(): BridgeError { return new BridgeError("UNSUPPORTED_PLATFORM", "Local server administration requires a Linux filesystem Unix socket."); }
function unsafe(): BridgeError { return new BridgeError("ADMIN_PATH_UNSAFE", "Local administration requires a real, owner-only 0700 state directory and an owned 0600 Unix socket; unsafe paths are not followed or repaired."); }
function unavailable(): BridgeError { return new BridgeError("ADMIN_UNAVAILABLE", "The local administration socket is unavailable. Start a broker version supporting admin.sock; server.json, HTTP and SSH are not administration fallbacks."); }
function invalidRequest(): BridgeError { return new BridgeError("INVALID_ADMIN_REQUEST", "Invalid local administration request; no operation was dispatched."); }
function invalidReply(): BridgeError { return new BridgeError("INVALID_ADMIN_RESPONSE", "The local administration socket returned an invalid or oversized reply."); }
function unknownOutcome(): BridgeError { return new BridgeError("OUTCOME_UNKNOWN", "The binding result could not be confirmed. Inspect status for the original session before retrying; nothing was replayed."); }
function missing(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
function fdPath(fd: number, name?: string): string { return `/proc/self/fd/${fd}${name === undefined ? "" : `/${name}`}`; }
function sameFile(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function currentUid(): bigint { return BigInt(process.geteuid!()); }

function directorySafe(info: BigIntStats, leaf: boolean): boolean {
	if (!info.isDirectory()) return false;
	if (leaf) return info.uid === currentUid() && (info.mode & 0o7777n) === 0o700n;
	// Root-owned ancestors and sticky /tmp are allowed; an untrusted owner or
	// a non-sticky group/world-writable ancestor could replace the next component.
	return (info.uid === 0n || info.uid === currentUid()) && ((info.mode & 0o022n) === 0n || (info.mode & 0o1000n) !== 0n);
}

/** Walk caller-supplied components without following symlinks; /proc paths below
 * are internal references to already-open descriptors, never caller authority. */
function openStateDirectory(stateDir: string, create = false): number | undefined {
	if (typeof stateDir !== "string" || !path.isAbsolute(stateDir) || path.normalize(stateDir) !== stateDir || stateDir.endsWith("/")
		|| UNSAFE_TEXT.test(stateDir) || Buffer.byteLength(path.join(stateDir, BASENAME)) > MAX_PATH_BYTES) throw unsafe();
	let fd: number | undefined;
	try {
		fd = openSync("/", DIRECTORY_FLAGS);
		if (!directorySafe(fstatSync(fd, { bigint: true }), false)) throw unsafe();
		const parts = stateDir.slice(1).split("/");
		for (let index = 0; index < parts.length; index++) {
			const child = fdPath(fd, parts[index]!);
			let next: number;
			try { next = openSync(child, DIRECTORY_FLAGS); }
			catch (error) {
				if (!create || !missing(error)) throw error;
				try { mkdirSync(child, { mode: 0o700 }); }
				catch (collision) { if (!(collision instanceof Error && "code" in collision && collision.code === "EEXIST")) throw collision; }
				next = openSync(child, DIRECTORY_FLAGS);
			}
			closeSync(fd);
			fd = next;
			if (!directorySafe(fstatSync(fd, { bigint: true }), index === parts.length - 1)) throw unsafe();
		}
		return fd;
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		if (missing(error)) return undefined;
		throw unsafe();
	}
}

/** Before creating server.lock or endpoint metadata, verify or create the Linux
 * directory via trusted parents. Never chmod/adopt an existing unsafe path. */
export function prepareAdminStateDirectory(stateDir: string): void {
	if (process.platform !== "linux") throw unsupported();
	const fd = openStateDirectory(stateDir, true);
	if (fd === undefined) throw unavailable();
	closeSync(fd);
}

function socketSafe(info: BigIntStats): boolean {
	return info.isSocket() && info.uid === currentUid() && (info.mode & 0o7777n) === 0o600n && info.nlink === 1n;
}

function openSocket(directory: number): number | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(fdPath(directory, BASENAME), O_PATH | constants.O_NOFOLLOW);
		if (!socketSafe(fstatSync(fd, { bigint: true }))) throw unsafe();
		return fd;
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		if (missing(error)) return undefined;
		throw unsafe();
	}
}

/** Presence is not a liveness probe: a safe stale socket is present and must not
 * be adopted or removed by startup. An unsafe existing path always fails closed. */
export async function hasAdminSocket(stateDir: string): Promise<boolean> {
	if (process.platform !== "linux") return false;
	const directory = openStateDirectory(stateDir);
	if (directory === undefined) return false;
	let socket: number | undefined;
	try { socket = openSocket(directory); return socket !== undefined; }
	finally { if (socket !== undefined) closeSync(socket); closeSync(directory); }
}

function decodeFrame(chunks: readonly Buffer[], length: number): unknown {
	const bytes = Buffer.concat(chunks, length);
	if (bytes.length === 0 || bytes.indexOf(10) !== bytes.length - 1) throw invalidRequest();
	return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, -1)));
}

function errorEnvelope(error: BridgeError): Envelope {
	return { ok: false, error: { code: error.code, message: error.message } };
}

function handlerFailure(error: unknown, mutating: boolean): Envelope {
	if (error instanceof BridgeError && ERROR_CODE.test(error.code)) {
		const message = error.message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 400).trim();
		return errorEnvelope(new BridgeError(error.code, message || "Local administration request failed."));
	}
	return errorEnvelope(mutating ? unknownOutcome() : new BridgeError("ADMIN_FAILED", "Local administration request failed."));
}

export type AdminHandler = (input: AdminRequest, signal: AbortSignal) => AdminReply | Promise<AdminReply>;

function serve(socket: Socket, handle: AdminHandler, peers: Set<Socket>): void {
	if (peers.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
	peers.add(socket);
	const chunks: Buffer[] = [];
	let length = 0;
	let finished = false;
	const abort = new AbortController();
	let deadline = setTimeout(() => {
		finished = true;
		abort.abort(new BridgeError("ADMIN_TIMEOUT", "Local administration timed out; nothing was replayed."));
		socket.destroy();
	}, DEADLINE_MS);
	deadline.unref();
	socket.on("error", () => { socket.destroy(); });
	socket.once("close", () => {
		clearTimeout(deadline);
		peers.delete(socket);
		if (!finished) {
			finished = true;
			abort.abort(new BridgeError("CANCELLED", "The local administration caller disconnected."));
		}
	});
	const respond = (envelope: Envelope) => {
		if (finished) return;
		finished = true;
		clearTimeout(deadline);
		socket.end(`${JSON.stringify(envelope)}\n`);
	};
	socket.on("data", (chunk: Buffer) => {
		if (finished) return;
		length += chunk.length;
		if (length > MAX_CLIENT_REQUEST_BYTES) { respond(errorEnvelope(invalidRequest())); socket.resume(); return; }
		chunks.push(chunk);
	});
	// EOF, not just the first newline, commits the one-request frame. Pipelining,
	// trailing HTTP headers and a second command cannot execute a partial request.
	socket.once("end", () => {
		if (finished) return;
		let input: AdminRequest;
		try { input = AdminRequestSchema.parse(decodeFrame(chunks, length)); }
		catch { respond(errorEnvelope(invalidRequest())); return; }
		if (length > maxRequestBytes(input.op)) { respond(errorEnvelope(invalidRequest())); return; }
		const execDeadline = requestDeadlineMs(input);
		if (execDeadline !== DEADLINE_MS) {
			clearTimeout(deadline);
			deadline = setTimeout(() => {
				finished = true;
				abort.abort(new BridgeError("ADMIN_TIMEOUT", "Local administration timed out; nothing was replayed."));
				socket.destroy();
			}, execDeadline);
			deadline.unref();
		}
		void (async () => {
			let reply: AdminReply;
			try { reply = await handle(input, abort.signal); }
			catch (error) { respond(handlerFailure(error, input.op === "set")); return; }
			if (finished) return;
			try {
				const checked = AdminReplySchema.parse(reply);
				if (checked.op !== input.op) throw invalidReply();
				const encoded = `${JSON.stringify({ ok: true, reply: checked })}\n`;
				if (Buffer.byteLength(encoded) > maxReplyBytes(input.op)) throw invalidReply();
				finished = true;
				clearTimeout(deadline);
				socket.end(encoded);
			} catch { respond(errorEnvelope(input.op === "set" ? unknownOutcome() : invalidReply())); }
		})();
	});
}

// Preserve an already-replaced pathname. Linux has no ordinary atomic
// unlink-if-inode-matches operation: a same-account writer racing these two
// syscalls remains inside the trusted OS-account boundary. Broker startup itself
// never replaces an existing entry; the checks are not a sandbox against other
// processes with authority to mutate the private state directory.
function unlinkOwned(file: string, info: BigIntStats): void {
	try { if (sameFile(lstatSync(file, { bigint: true }), info)) unlinkSync(file); }
	catch (error) { if (!missing(error)) throw unsafe(); }
}

function stopServer(server: Server, peers: Set<Socket>): Promise<void> {
	for (const peer of peers) peer.destroy();
	const { promise, resolve } = Promise.withResolvers<void>();
	server.close(() => resolve());
	return promise;
}

/** Linux filesystem permissions authorize the broker's OS account (and root),
 * not an individual person. There is no bearer, environment-derived credential,
 * HTTP listener, peer-identity claim or remote/forwarding fallback here.
 *
 * Linux assumptions: /proc/self/fd magic links, O_PATH, and same-filesystem hard
 * links to AF_UNIX sockets. Unsupported filesystems fail closed. Bun/node unlink
 * their original listen pathname automatically on close, even if it was replaced.
 * We therefore bind inside a private staging directory, exclusively link the
 * socket to admin.sock, and REMOVE the staging directory before returning. Its
 * retained fd refers to an orphan directory that cannot acquire new entries;
 * the runtime's eventual unlink cannot reach any replacement pathname. */
export async function startAdminSocket(stateDir: string, handle: AdminHandler): Promise<{ close(): Promise<void> }> {
	if (process.platform !== "linux") throw unsupported();
	const directory = openStateDirectory(stateDir);
	if (directory === undefined) throw unavailable();
	const endpoint = fdPath(directory, BASENAME);
	const peers = new Set<Socket>();
	const server = createServer({ allowHalfOpen: true }, socket => serve(socket, handle, peers));
	let stage: number | undefined;
	let stageName: string | undefined;
	let stageInfo: BigIntStats | undefined;
	let socket: number | undefined;
	let socketInfo: BigIntStats | undefined;
	let published = false;
	let closing: Promise<void> | undefined;

	const removeStage = () => {
		if (stage === undefined || stageInfo === undefined || stageName === undefined) return;
		if (socketInfo !== undefined) unlinkOwned(fdPath(stage, BASENAME), socketInfo);
		try {
			if (!sameFile(lstatSync(stageName, { bigint: true }), stageInfo)) throw unsafe();
			rmdirSync(stageName);
			stageName = undefined;
		} catch (error) { if (!missing(error)) throw unsafe(); }
	};
	const close = (): Promise<void> => closing ??= (async () => {
		try {
			await stopServer(server, peers);
			if (published && socketInfo !== undefined) unlinkOwned(endpoint, socketInfo);
		} finally {
			if (socket !== undefined) closeSync(socket);
			if (stage !== undefined) closeSync(stage);
			closeSync(directory);
		}
	})();

	try {
		const existing = openSocket(directory);
		if (existing !== undefined) { closeSync(existing); throw new BridgeError("ADMIN_SOCKET_EXISTS", "admin.sock already exists; do not adopt, replace or delete it. Stop its owner or explicitly inspect stale state before starting a broker."); }
		stageName = fdPath(directory, `.admin-${randomBytes(12).toString("hex")}`);
		mkdirSync(stageName, { mode: 0o700 });
		stage = openSync(stageName, DIRECTORY_FLAGS);
		stageInfo = fstatSync(stage, { bigint: true });
		if (!directorySafe(stageInfo, true)) throw unsafe();
		const bound = fdPath(stage, BASENAME);
		const listening = Promise.withResolvers<void>();
		const onError = (error: Error) => { server.off("listening", onListen); listening.reject(error); };
		const onListen = () => { server.off("error", onError); listening.resolve(); };
		server.once("error", onError);
		server.once("listening", onListen);
		server.listen(bound);
		await listening.promise;
		socket = openSync(bound, O_PATH | constants.O_NOFOLLOW);
		socketInfo = fstatSync(socket, { bigint: true });
		if (!socketInfo.isSocket() || socketInfo.uid !== currentUid()) throw unsafe();
		chmodSync(fdPath(socket), 0o600);
		if (!socketSafe(fstatSync(socket, { bigint: true }))) throw unsafe();
		// link is exclusive: unlike rename, it can never overwrite a raced collision.
		linkSync(bound, endpoint);
		published = true;
		removeStage();
		server.on("error", () => { void close().catch(() => {}); });
		return { close };
	} catch (error) {
		try { removeStage(); }
		finally { await close(); }
		if (error instanceof BridgeError) throw error;
		if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new BridgeError("ADMIN_SOCKET_EXISTS", "admin.sock collided with an existing path; it was not replaced or removed.");
		throw unsafe();
	}
}

/** Exactly one connection and one write attempt. A missing/invalid result after
 * a set write is not evidence that the CAS failed and must never be retried here. */
export async function adminRequest(stateDir: string, input: AdminRequest, signal: AbortSignal, options?: { timeoutMs?: number }): Promise<AdminReply> {
	if (process.platform !== "linux") throw unsupported();
	const cancelled = () => new BridgeError(signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "ADMIN_TIMEOUT" : "CANCELLED", "Local administration stopped before a confirmed result; nothing was replayed.");
	if (signal.aborted) throw cancelled();
	const parsed = AdminRequestSchema.safeParse(input);
	if (!parsed.success) throw invalidRequest();
	const request = parsed.data;
	const encoded = `${JSON.stringify(request)}\n`;
	if (Buffer.byteLength(encoded) > maxRequestBytes(request.op)) throw invalidRequest();
	const replyLimit = maxReplyBytes(request.op);
	const deadlineMs = options?.timeoutMs ?? requestDeadlineMs(request);
	const directory = openStateDirectory(stateDir);
	if (directory === undefined) throw unavailable();
	let pinned: number | undefined;
	try {
		pinned = openSocket(directory);
		if (pinned === undefined) throw unavailable();
		if (signal.aborted) throw cancelled();
		// Connect to the checked inode, not to a second lookup of admin.sock.
		const address = fdPath(pinned);
		const { promise, resolve, reject } = Promise.withResolvers<AdminReply>();
		const socket = createConnection({ path: address });
		const chunks: Buffer[] = [];
		let length = 0;
		let sent = false;
		let settled = false;
		const finish = (error?: BridgeError, reply?: AdminReply) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			signal.removeEventListener("abort", onAbort);
			socket.destroy();
			if (error) reject(error); else resolve(reply!);
		};
		const lost = (error: BridgeError) => finish(sent && request.op === "set" ? unknownOutcome() : error);
		const onAbort = () => lost(cancelled());
		const deadline = setTimeout(() => lost(new BridgeError("ADMIN_TIMEOUT", "Local administration timed out; nothing was replayed.")), deadlineMs);
		deadline.unref();
		socket.once("error", () => lost(unavailable()));
		socket.once("close", () => { if (!settled) lost(unavailable()); });
		socket.once("connect", () => {
			if (settled) return;
			sent = true;
			try { socket.end(encoded); }
			catch { lost(unavailable()); }
		});
		socket.on("data", (chunk: Buffer) => {
			if (settled) return;
			length += chunk.length;
			if (length > replyLimit) { lost(invalidReply()); return; }
			chunks.push(chunk);
		});
		socket.once("end", () => {
			if (settled) return;
			try {
				const envelope = EnvelopeSchema.parse(decodeFrame(chunks, length));
				if (!envelope.ok) { finish(new BridgeError(envelope.error.code, envelope.error.message)); return; }
				if (envelope.reply.op !== request.op) { lost(invalidReply()); return; }
				finish(undefined, envelope.reply);
			} catch { lost(invalidReply()); }
		});
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		return await promise;
	} finally { if (pinned !== undefined) closeSync(pinned); closeSync(directory); }
}
