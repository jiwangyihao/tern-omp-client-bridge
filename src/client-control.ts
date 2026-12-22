// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { absoluteCwd } from "./exec-cwd.ts";
import { adminRequest } from "./admin-socket.ts";
import { isRecord } from "./json.ts";
import { BridgeError, type DeviceDescriptor, type DeviceStatus, type ToolName, type ToolParameters, type ToolResult } from "./protocol.ts";

const PUSH_CHUNK_BYTES = 1024 * 1024; // 1 MiB raw (~1.33 MiB base64)
const PULL_INITIAL_CHUNK_BYTES = 32 * 1024; // 32 KiB raw (~43.8 KiB wrapped base64 < 50 KiB default OutputSink cap)
const PULL_MIN_CHUNK_BYTES = 2 * 1024;
const INLINE_EXEC_MAX_BYTES = 28 * 1024; // stdout + stderr combined inline threshold
const BASE64_LINE_WIDTH = 512;
const DEFAULT_EXEC_TIMEOUT_MS = 300_000;
const EVAL_STEP_TIMEOUT_SEC = 60;
const EVAL_STEP_TIMEOUT_MS = 90_000;

export interface DirectExecOptions {
	readonly stateDir: string;
	readonly target: string;
	readonly command: string;
	readonly cwd?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface DirectExecResult {
	readonly client: DeviceDescriptor;
	readonly command: string;
	readonly cwd?: string;
	readonly exitCode: number | null;
	readonly timedOut: boolean;
	readonly stdout: string;
	readonly stderr: string;
}

export interface DirectPushOptions {
	readonly stateDir: string;
	readonly target: string;
	readonly localPath: string;
	readonly remotePath: string;
	readonly signal?: AbortSignal;
}

export interface DirectPushResult {
	readonly client: DeviceDescriptor;
	readonly localPath: string;
	readonly remotePath: string;
	readonly bytes: number;
	readonly sha256: string;
}

export interface DirectPullOptions {
	readonly stateDir: string;
	readonly target: string;
	readonly remotePath: string;
	readonly localPath: string;
	readonly signal?: AbortSignal;
}

export interface DirectPullResult {
	readonly client: DeviceDescriptor;
	readonly remotePath: string;
	readonly localPath: string;
	readonly bytes: number;
	readonly sha256: string;
}

/** Single-quote one token for POSIX shell (embedded brush on Linux, macOS, and Windows). */
export function quotePosixToken(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Join argv tokens into a literal POSIX shell command line. */
export function joinCommandArgs(argv: readonly string[]): string {
	return argv.map(quotePosixToken).join(" ");
}

/** Match an exact online client ID first, otherwise a unique online display name. */
export function resolveOnlineClient(devices: readonly DeviceStatus[], target: string): DeviceDescriptor {
	const online = devices.filter(device => device.online);
	const byId = online.find(device => device.id === target);
	if (byId) return { id: byId.id, name: byId.name, platform: byId.platform, arch: byId.arch };
	const byName = online.filter(device => device.name === target);
	if (byName.length === 1) {
		const device = byName[0]!;
		return { id: device.id, name: device.name, platform: device.platform, arch: device.arch };
	}
	if (byName.length > 1) {
		throw new BridgeError("AMBIGUOUS_CLIENT", `Multiple online clients share the name ${JSON.stringify(target)} (${byName.map(device => device.id).join(", ")}). Specify an exact client ID from "tern-omp-bridge client list".`);
	}
	throw new BridgeError("CLIENT_NOT_FOUND", online.length === 0
		? "No online clients are connected to the local broker."
		: `No online client matches ${JSON.stringify(target)}. Run "tern-omp-bridge client list" to see online client IDs and names.`);
}

export async function listOnlineClients(stateDir: string, signal: AbortSignal): Promise<readonly DeviceStatus[]> {
	const reply = await adminRequest(stateDir, { op: "list" }, signal);
	if (reply.op !== "list") throw new BridgeError("INVALID_ADMIN_RESPONSE", "The local administrator socket returned an unexpected reply for client list.");
	return reply.devices.filter(device => device.online);
}

async function executeOnClient(
	stateDir: string,
	clientId: string,
	contextId: string,
	tool: ToolName,
	params: ToolParameters,
	signal: AbortSignal,
	timeoutMs?: number,
): Promise<{ device: DeviceDescriptor; result: ToolResult }> {
	const reply = await adminRequest(
		stateDir,
		{ op: "client.execute", clientId, contextId, tool, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
		signal,
	);
	if (reply.op !== "client.execute") throw new BridgeError("INVALID_ADMIN_RESPONSE", "The local administrator socket returned an unexpected reply for client.execute.");
	return { device: reply.device, result: reply.result };
}

async function closeClientContext(stateDir: string, clientId: string, contextId: string): Promise<void> {
	try {
		await adminRequest(stateDir, { op: "client.context.close", clientId, contextId }, AbortSignal.timeout(15_000));
	} catch {
		// Best-effort disposal during cleanup; broker queues pending disposal if client disconnected.
	}
}

function resultText(result: ToolResult): string {
	return result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

function extractEvalErrorMessage(result: ToolResult): string {
	const text = resultText(result).trim();
	return text || "Remote client evaluation failed.";
}

function extractEvalJson(result: ToolResult, errorCode = "REMOTE_ERROR"): Record<string, unknown> {
	if (result.isError === true) throw new BridgeError(errorCode, extractEvalErrorMessage(result));
	const details = isRecord(result.details) ? result.details : undefined;
	const outputs = Array.isArray(details?.jsonOutputs) ? details.jsonOutputs : undefined;
	const last = outputs?.at(-1);
	if (!isRecord(last)) throw new BridgeError("INVALID_REMOTE_RESPONSE", "Remote client evaluation did not return expected structured metadata.");
	return last;
}

function isResultTruncated(result: ToolResult): boolean {
	const details = isRecord(result.details) ? result.details : undefined;
	const meta = isRecord(details?.meta) ? details.meta : undefined;
	if (!meta) return false;
	if (isRecord(meta.truncation)) return true;
	if (isRecord(meta.limits) && isRecord(meta.limits.columnTruncated)) return true;
	return false;
}

function extractFramedBase64(result: ToolResult, startMarker: string, endMarker: string): Buffer | undefined {
	if (isResultTruncated(result)) return undefined;
	const text = resultText(result);
	const startTag = `${startMarker}\n`;
	const startIdx = text.indexOf(startTag);
	if (startIdx < 0) return undefined;
	const bodyStart = startIdx + startTag.length;
	if (text.startsWith(endMarker, bodyStart)) return Buffer.alloc(0);
	const endTag = `\n${endMarker}`;
	const endIdx = text.indexOf(endTag, bodyStart);
	if (endIdx < 0) return undefined;
	const b64 = text.slice(bodyStart, endIdx).replaceAll(/\s+/g, "");
	return Buffer.from(b64, "base64");
}

function stripBashNotices(text: string): string {
	let cleaned = text.replace(/\n\nCommand exited with code \d+\s*$/, "");
	cleaned = cleaned.replace(/\n\nWall time: [^\n]+\s*$/, "");
	if (cleaned.trim() === "(no output)") return "";
	return cleaned;
}

async function readRemoteFileChunks(
	stateDir: string,
	clientId: string,
	contextId: string,
	stateVar: string,
	totalSize: number,
	signal: AbortSignal,
	onChunk: (chunk: Buffer) => Promise<void> | void,
): Promise<number> {
	let offset = 0;
	let chunkBytes = PULL_INITIAL_CHUNK_BYTES;
	while (offset < totalSize) {
		signal.throwIfAborted();
		const len = Math.min(chunkBytes, totalSize - offset);
		const code = `
import { readSync } from "node:fs";
const __s = globalThis[${JSON.stringify(stateVar)}];
if (!__s) throw new Error("Remote transfer handle is not open");
const __buf = Buffer.allocUnsafe(${len});
let __read = 0;
while (__read < ${len}) {
	const __n = readSync(__s.fd, __buf, __read, ${len} - __read, ${offset} + __read);
	if (__n === 0) break;
	__read += __n;
}
const __b64 = __buf.subarray(0, __read).toString("base64");
let __out = "<<<TERN_B64_START>>>\\n";
for (let __i = 0; __i < __b64.length; __i += ${BASE64_LINE_WIDTH}) __out += __b64.slice(__i, __i + ${BASE64_LINE_WIDTH}) + "\\n";
__out += "<<<TERN_B64_END>>>";
console.log(__out);
display({ read: __read });
`;
		const { result } = await executeOnClient(stateDir, clientId, contextId, "eval", { language: "js", code, timeout: EVAL_STEP_TIMEOUT_SEC }, signal, EVAL_STEP_TIMEOUT_MS);
		if (result.isError === true) throw new BridgeError("REMOTE_FS_ERROR", extractEvalErrorMessage(result));
		const chunk = extractFramedBase64(result, "<<<TERN_B64_START>>>", "<<<TERN_B64_END>>>");
		if (chunk === undefined) {
			if (chunkBytes <= PULL_MIN_CHUNK_BYTES) {
				throw new BridgeError("REMOTE_OUTPUT_TRUNCATED", "Remote client truncated chunk output below the minimum supported transfer block size.");
			}
			chunkBytes = Math.max(PULL_MIN_CHUNK_BYTES, Math.floor(chunkBytes / 2));
			continue;
		}
		const meta = extractEvalJson(result, "REMOTE_FS_ERROR");
		const expectedRead = typeof meta.read === "number" ? meta.read : -1;
		if (expectedRead !== chunk.length) {
			throw new BridgeError("TRANSFER_MISMATCH", `Decoded chunk length (${chunk.length}) did not match remote read count (${expectedRead}).`);
		}
		if (chunk.length === 0) {
			throw new BridgeError("REMOTE_FILE_CHANGED", "Remote file was truncated before transfer completed.");
		}
		await onChunk(chunk);
		offset += chunk.length;
	}
	return offset;
}

/** Execute a command directly on an online Client through the broker's local admin socket. */
export async function directClientExec(options: DirectExecOptions): Promise<DirectExecResult> {
	if (options.cwd !== undefined) absoluteCwd(options.cwd);
	const signal = options.signal ?? new AbortController().signal;
	const devices = await listOnlineClients(options.stateDir, signal);
	const client = resolveOnlineClient(devices, options.target);
	if (options.cwd !== undefined) absoluteCwd(options.cwd, client.platform);
	const contextId = `admin-exec:${crypto.randomUUID()}`;
	let tempDirCreated = false;
	let tempDirCleaned = false;
	const cleanupTempDir = async () => {
		if (!tempDirCreated || tempDirCleaned) return;
		tempDirCleaned = true;
		try {
			await executeOnClient(
				options.stateDir,
				client.id,
				contextId,
				"eval",
				{
					language: "js",
					timeout: 15,
					code: `
import { rmSync, closeSync } from "node:fs";
const __e = globalThis.__ternExec;
delete globalThis.__ternExec;
if (__e) {
	if (__e.fd !== undefined) { try { closeSync(__e.fd); } catch {} }
	try { rmSync(__e.dir, { recursive: true, force: true }); } catch {}
}
display({ ok: true });
`,
				},
				AbortSignal.timeout(15_000),
				15_000,
			);
		} catch {
			// Best-effort temp dir cleanup; context disposal follows.
		}
	};

	try {
		const initReply = await executeOnClient(
			options.stateDir,
			client.id,
			contextId,
			"eval",
			{
				language: "js",
				timeout: EVAL_STEP_TIMEOUT_SEC,
				code: `
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
if (!isAbsolute(tmpdir())) throw new Error("Client temporary directory must be absolute");
const __dir = mkdtempSync(join(tmpdir(), "tern-admin-exec-"));
const __work = join(__dir, "work");
${options.cwd === undefined ? 'mkdirSync(__work, { mode: 0o700 });' : ""}
const __stdoutPath = join(__dir, "stdout");
const __stderrPath = join(__dir, "stderr");
globalThis.__ternExec = { dir: __dir, stdoutPath: __stdoutPath, stderrPath: __stderrPath };
display({ cwd: __work, stdoutPath: __stdoutPath, stderrPath: __stderrPath });
`,
			},
			signal,
			EVAL_STEP_TIMEOUT_MS,
		);
		const init = extractEvalJson(initReply.result, "REMOTE_EXEC_ERROR");
		const stdoutPath = typeof init.stdoutPath === "string" ? init.stdoutPath : "";
		const stderrPath = typeof init.stderrPath === "string" ? init.stderrPath : "";
		if (!stdoutPath || !stderrPath) throw new BridgeError("INVALID_REMOTE_RESPONSE", "Remote client did not return temporary stream paths.");
		tempDirCreated = true;
		const cwd = options.cwd ?? absoluteCwd(init.cwd, client.platform);

		// Ordinary SDK Bash uses embedded brush POSIX syntax on all platforms including Windows.
		const outBash = quotePosixToken(stdoutPath.replaceAll("\\", "/"));
		const errBash = quotePosixToken(stderrPath.replaceAll("\\", "/"));
		const wrappedCommand = `(\n${options.command}\n) >${outBash} 2>${errBash}\nexit $?`;

		const effectiveTimeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
		const bashTimeoutSec = effectiveTimeoutMs === 0 ? 0 : Math.max(1, Math.ceil(effectiveTimeoutMs / 1000));
		const rpcTimeoutMs = effectiveTimeoutMs === 0
			? 0
			: (effectiveTimeoutMs < 1000 || effectiveTimeoutMs % 1000 !== 0)
				? effectiveTimeoutMs
				: effectiveTimeoutMs + 5_000;

		const bashParams: ToolParameters = {
			command: wrappedCommand,
			timeout: bashTimeoutSec,
			cwd,
		};

		let timedOut = false;
		let exitCode: number | null = 0;
		let bashResult: ToolResult | undefined;
		try {
			const execReply = await executeOnClient(options.stateDir, client.id, contextId, "bash", bashParams, signal, rpcTimeoutMs);
			bashResult = execReply.result;
			const details = isRecord(bashResult.details) ? bashResult.details : {};
			timedOut = details.timedOut === true;
			exitCode = timedOut ? null : (typeof details.exitCode === "number" ? details.exitCode : (bashResult.isError === true ? 1 : 0));
		} catch (error) {
			if (error instanceof BridgeError && (error.code === "TIMEOUT" || error.code === "ADMIN_TIMEOUT") && !signal.aborted) {
				timedOut = true;
				exitCode = null;
			} else {
				throw error;
			}
		}

		// Collect captured stdout/stderr (use a fresh bounded timeout if the command itself timed out).
		const collectSignal = timedOut ? AbortSignal.timeout(30_000) : signal;
		let stdoutBuf: Buffer | undefined;
		let stderrBuf: Buffer | undefined;
		try {
			const collectReply = await executeOnClient(
				options.stateDir,
				client.id,
				contextId,
				"eval",
				{
					language: "js",
					timeout: EVAL_STEP_TIMEOUT_SEC,
					code: `
import { existsSync, statSync, readFileSync } from "node:fs";
const __e = globalThis.__ternExec;
if (!__e) throw new Error("Missing remote exec state");
const __outSize = existsSync(__e.stdoutPath) ? statSync(__e.stdoutPath).size : 0;
const __errSize = existsSync(__e.stderrPath) ? statSync(__e.stderrPath).size : 0;
const __wrap = (buf, s, e) => {
	const b64 = buf.toString("base64");
	let out = s + "\\n";
	for (let i = 0; i < b64.length; i += ${BASE64_LINE_WIDTH}) out += b64.slice(i, i + ${BASE64_LINE_WIDTH}) + "\\n";
	return out + e;
};
if (__outSize + __errSize <= ${INLINE_EXEC_MAX_BYTES}) {
	const __outBuf = __outSize > 0 ? readFileSync(__e.stdoutPath) : Buffer.alloc(0);
	const __errBuf = __errSize > 0 ? readFileSync(__e.stderrPath) : Buffer.alloc(0);
	console.log(__wrap(__outBuf, "<<<TERN_OUT_START>>>", "<<<TERN_OUT_END>>>") + "\\n" + __wrap(__errBuf, "<<<TERN_ERR_START>>>", "<<<TERN_ERR_END>>>"));
	display({ inline: true, outSize: __outSize, errSize: __errSize });
} else {
	display({ inline: false, outSize: __outSize, errSize: __errSize });
}
`,
				},
				collectSignal,
				EVAL_STEP_TIMEOUT_MS,
			);
			const collected = extractEvalJson(collectReply.result, "REMOTE_EXEC_ERROR");
			const outSize = typeof collected.outSize === "number" ? collected.outSize : 0;
			const errSize = typeof collected.errSize === "number" ? collected.errSize : 0;

			if (collected.inline === true) {
				stdoutBuf = extractFramedBase64(collectReply.result, "<<<TERN_OUT_START>>>", "<<<TERN_OUT_END>>>");
				stderrBuf = extractFramedBase64(collectReply.result, "<<<TERN_ERR_START>>>", "<<<TERN_ERR_END>>>");
			}
			if (stdoutBuf === undefined || stderrBuf === undefined) {
				const readStream = async (streamPath: string, size: number): Promise<Buffer> => {
					if (size === 0) return Buffer.alloc(0);
					const openReply = await executeOnClient(
						options.stateDir,
						client.id,
						contextId,
						"eval",
						{
							language: "js",
							timeout: EVAL_STEP_TIMEOUT_SEC,
							code: `
import { openSync } from "node:fs";
const __fd = openSync(${JSON.stringify(streamPath)}, "r");
globalThis.__ternExecStream = { fd: __fd };
display({ ok: true });
`,
						},
						collectSignal,
						EVAL_STEP_TIMEOUT_MS,
					);
					extractEvalJson(openReply.result, "REMOTE_EXEC_ERROR");
					const parts: Buffer[] = [];
					try {
						await readRemoteFileChunks(options.stateDir, client.id, contextId, "__ternExecStream", size, collectSignal, chunk => {
							parts.push(chunk);
						});
					} finally {
						await executeOnClient(
							options.stateDir,
							client.id,
							contextId,
							"eval",
							{
								language: "js",
								timeout: 15,
								code: `
import { closeSync } from "node:fs";
const __s = globalThis.__ternExecStream;
delete globalThis.__ternExecStream;
if (__s) { try { closeSync(__s.fd); } catch {} }
display({ ok: true });
`,
							},
							AbortSignal.timeout(15_000),
							15_000,
						).catch(() => {});
					}
					return Buffer.concat(parts, size);
				};
				stdoutBuf = await readStream(stdoutPath, outSize);
				stderrBuf = await readStream(stderrPath, errSize);
			}
		} catch (error) {
			if (!timedOut) throw error;
			stdoutBuf = Buffer.alloc(0);
			stderrBuf = Buffer.alloc(0);
		}
		await cleanupTempDir();

		const stdout = stdoutBuf.toString("utf8");
		let stderr = stderrBuf.toString("utf8");
		// If the outer bash shell failed before redirection (for example a shell syntax error),
		// preserve its diagnostic text on stderr instead of silently dropping it.
		if (!timedOut && stdoutBuf.length === 0 && stderrBuf.length === 0 && bashResult?.isError === true) {
			const fallback = stripBashNotices(resultText(bashResult));
			if (fallback.length > 0) stderr = fallback.endsWith("\n") ? fallback : `${fallback}\n`;
		}

		return {
			client,
			command: options.command,
			cwd,
			exitCode,
			timedOut,
			stdout,
			stderr,
		};
	} finally {
		await cleanupTempDir();
		await closeClientContext(options.stateDir, client.id, contextId);
	}
}

/** Push a local file on the agent host to an online Client with chunked transfer and end-to-end SHA-256 verification. */
export async function directClientPush(options: DirectPushOptions): Promise<DirectPushResult> {
	const signal = options.signal ?? new AbortController().signal;
	const localPath = path.resolve(options.localPath);
	let localStat;
	try {
		localStat = await stat(localPath);
	} catch {
		throw new BridgeError("LOCAL_FILE_NOT_FOUND", `Local file does not exist or is unreadable: ${localPath}`);
	}
	if (!localStat.isFile()) {
		throw new BridgeError("INVALID_LOCAL_FILE", `Local path must be a regular file: ${localPath}`);
	}

	const devices = await listOnlineClients(options.stateDir, signal);
	const client = resolveOnlineClient(devices, options.target);
	const contextId = `admin-push:${crypto.randomUUID()}`;
	let remoteActive = false;

	const abortRemotePush = async () => {
		if (!remoteActive) return;
		remoteActive = false;
		try {
			await executeOnClient(
				options.stateDir,
				client.id,
				contextId,
				"eval",
				{
					language: "js",
					timeout: 15,
					code: `
import { closeSync, rmSync } from "node:fs";
const __p = globalThis.__ternPush;
delete globalThis.__ternPush;
if (__p) {
	if (__p.fd !== undefined) { try { closeSync(__p.fd); } catch {} }
	try { rmSync(__p.tempPath, { force: true }); } catch {}
}
display({ ok: true });
`,
				},
				AbortSignal.timeout(15_000),
				15_000,
			);
		} catch {
			// Best-effort cleanup of remote staging file.
		}
	};

	try {
		const beginReply = await executeOnClient(
			options.stateDir,
			client.id,
			contextId,
			"eval",
			{
				language: "js",
				timeout: EVAL_STEP_TIMEOUT_SEC,
				code: `
import { mkdirSync, openSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
const __target = path.resolve(${JSON.stringify(options.remotePath)});
try {
	if (statSync(__target).isDirectory()) throw new Error("Remote destination is a directory: " + __target);
} catch (err) {
	if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {}
	else throw err;
}
const __parent = path.dirname(__target);
mkdirSync(__parent, { recursive: true });
const __tempPath = path.join(__parent, ".tern-push-" + randomBytes(8).toString("hex") + ".tmp");
const __fd = openSync(__tempPath, "wx", 0o600);
globalThis.__ternPush = { target: __target, tempPath: __tempPath, fd: __fd, bytes: 0, hash: createHash("sha256") };
display({ resolvedPath: __target });
`,
			},
			signal,
			EVAL_STEP_TIMEOUT_MS,
		);
		extractEvalJson(beginReply.result, "REMOTE_FS_ERROR");
		remoteActive = true;

		const localHash = createHash("sha256");
		let offset = 0;
		const buffer = Buffer.allocUnsafe(PUSH_CHUNK_BYTES);
		const handle = await open(localPath, "r");
		try {
			for (;;) {
				signal.throwIfAborted();
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
				if (bytesRead === 0) break;
				const slice = buffer.subarray(0, bytesRead);
				localHash.update(slice);
				const dataB64 = slice.toString("base64");
				const chunkReply = await executeOnClient(
					options.stateDir,
					client.id,
					contextId,
					"eval",
					{
						language: "js",
						timeout: EVAL_STEP_TIMEOUT_SEC,
						code: `
import { writeSync } from "node:fs";
const __p = globalThis.__ternPush;
if (!__p) throw new Error("Push transfer is not active");
if (__p.bytes !== ${offset}) throw new Error("Push offset mismatch: expected " + __p.bytes + ", got " + ${offset});
const __buf = Buffer.from(${JSON.stringify(dataB64)}, "base64");
let __written = 0;
while (__written < __buf.length) {
	__written += writeSync(__p.fd, __buf, __written, __buf.length - __written);
}
__p.hash.update(__buf);
__p.bytes += __buf.length;
display({ bytes: __p.bytes });
`,
					},
					signal,
					EVAL_STEP_TIMEOUT_MS,
				);
				const ack = extractEvalJson(chunkReply.result, "REMOTE_FS_ERROR");
				offset += bytesRead;
				if (ack.bytes !== offset) {
					throw new BridgeError("TRANSFER_MISMATCH", `Remote client acknowledged ${String(ack.bytes)} bytes; expected ${offset}.`);
				}
			}
		} finally {
			await handle.close();
		}

		const sha256 = localHash.digest("hex");
		const finishReply = await executeOnClient(
			options.stateDir,
			client.id,
			contextId,
			"eval",
			{
				language: "js",
				timeout: EVAL_STEP_TIMEOUT_SEC,
				code: `
import { closeSync, renameSync, rmSync, statSync } from "node:fs";
const __p = globalThis.__ternPush;
delete globalThis.__ternPush;
if (!__p) throw new Error("Push transfer is not active");
try {
	closeSync(__p.fd);
	__p.fd = undefined;
	const __actualSha256 = __p.hash.digest("hex");
	const __actualSize = statSync(__p.tempPath).size;
	if (__p.bytes !== ${offset} || __actualSize !== ${offset} || __actualSha256 !== ${JSON.stringify(sha256)}) {
		throw new Error("SHA-256 or size verification failed on client");
	}
	try {
		renameSync(__p.tempPath, __p.target);
	} catch (err) {
		if (process.platform === "win32") {
			rmSync(__p.target, { force: true });
			renameSync(__p.tempPath, __p.target);
		} else {
			throw err;
		}
	}
	display({ path: __p.target, bytes: __p.bytes, sha256: __actualSha256 });
} catch (err) {
	if (__p.fd !== undefined) { try { closeSync(__p.fd); } catch {} }
	try { rmSync(__p.tempPath, { force: true }); } catch {}
	throw err;
}
`,
			},
			signal,
			EVAL_STEP_TIMEOUT_MS,
		);
		remoteActive = false;
		const finished = extractEvalJson(finishReply.result, "SHA256_MISMATCH");
		if (finished.bytes !== offset || finished.sha256 !== sha256 || typeof finished.path !== "string") {
			throw new BridgeError("SHA256_MISMATCH", "Remote client push verification did not match local SHA-256 digest.");
		}
		return {
			client,
			localPath,
			remotePath: finished.path,
			bytes: offset,
			sha256,
		};
	} finally {
		await abortRemotePush();
		await closeClientContext(options.stateDir, client.id, contextId);
	}
}

/** Pull a remote file from an online Client to the agent host with chunked transfer and end-to-end SHA-256 verification. */
export async function directClientPull(options: DirectPullOptions): Promise<DirectPullResult> {
	const signal = options.signal ?? new AbortController().signal;
	const localPath = path.resolve(options.localPath);
	try {
		const existing = await stat(localPath);
		if (existing.isDirectory()) {
			throw new BridgeError("INVALID_LOCAL_FILE", `Local destination path is a directory: ${localPath}`);
		}
	} catch (error) {
		if (error instanceof BridgeError) throw error;
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}

	const devices = await listOnlineClients(options.stateDir, signal);
	const client = resolveOnlineClient(devices, options.target);
	const contextId = `admin-pull:${crypto.randomUUID()}`;
	let remoteOpened = false;
	let localTempPath: string | undefined;

	const closeRemotePull = async () => {
		if (!remoteOpened) return;
		remoteOpened = false;
		try {
			await executeOnClient(
				options.stateDir,
				client.id,
				contextId,
				"eval",
				{
					language: "js",
					timeout: 15,
					code: `
import { closeSync } from "node:fs";
const __p = globalThis.__ternPull;
delete globalThis.__ternPull;
if (__p && __p.fd !== undefined) { try { closeSync(__p.fd); } catch {} }
display({ ok: true });
`,
				},
				AbortSignal.timeout(15_000),
				15_000,
			);
		} catch {
			// Best-effort remote fd close.
		}
	};

	try {
		const beginReply = await executeOnClient(
			options.stateDir,
			client.id,
			contextId,
			"eval",
			{
				language: "js",
				timeout: EVAL_STEP_TIMEOUT_SEC,
				code: `
import { openSync, fstatSync, closeSync } from "node:fs";
import path from "node:path";
const __target = path.resolve(${JSON.stringify(options.remotePath)});
const __fd = openSync(__target, "r");
const __st = fstatSync(__fd);
if (!__st.isFile()) {
	closeSync(__fd);
	throw new Error("Remote path is not a regular file: " + __target);
}
globalThis.__ternPull = { target: __target, fd: __fd, size: __st.size, mtimeMs: __st.mtimeMs };
display({ resolvedPath: __target, size: __st.size });
`,
			},
			signal,
			EVAL_STEP_TIMEOUT_MS,
		);
		const begin = extractEvalJson(beginReply.result, "REMOTE_FS_ERROR");
		const resolvedRemotePath = typeof begin.resolvedPath === "string" ? begin.resolvedPath : options.remotePath;
		const expectedSize = typeof begin.size === "number" ? begin.size : -1;
		if (expectedSize < 0) throw new BridgeError("INVALID_REMOTE_RESPONSE", "Remote client did not return a valid file size.");
		remoteOpened = true;

		await mkdir(path.dirname(localPath), { recursive: true });
		localTempPath = path.join(path.dirname(localPath), `.tern-pull-${randomBytes(8).toString("hex")}.tmp`);
		const localHash = createHash("sha256");
		const localHandle = await open(localTempPath, "wx", 0o600);
		let written = 0;
		try {
			await readRemoteFileChunks(options.stateDir, client.id, contextId, "__ternPull", expectedSize, signal, async chunk => {
				localHash.update(chunk);
				let offset = 0;
				while (offset < chunk.length) {
					const result = await localHandle.write(chunk, offset, chunk.length - offset, written);
					offset += result.bytesWritten;
					written += result.bytesWritten;
				}
			});
		} finally {
			await localHandle.close();
		}

		const localSha256 = localHash.digest("hex");
		const finishReply = await executeOnClient(
			options.stateDir,
			client.id,
			contextId,
			"eval",
			{
				language: "js",
				timeout: EVAL_STEP_TIMEOUT_SEC,
				code: `
import { closeSync, fstatSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
const __p = globalThis.__ternPull;
delete globalThis.__ternPull;
if (!__p) throw new Error("Pull transfer is not active");
try {
	const __after = fstatSync(__p.fd);
	if (__after.size !== __p.size || __after.mtimeMs !== __p.mtimeMs) {
		throw new Error("Remote file changed during transfer");
	}
	const __hash = createHash("sha256");
	const __buf = Buffer.allocUnsafe(1024 * 1024);
	let __pos = 0;
	while (__pos < __p.size) {
		const __n = readSync(__p.fd, __buf, 0, Math.min(__buf.length, __p.size - __pos), __pos);
		if (__n === 0) throw new Error("Remote file truncated during verification");
		__hash.update(__buf.subarray(0, __n));
		__pos += __n;
	}
	display({ bytes: __p.size, sha256: __hash.digest("hex") });
} finally {
	try { closeSync(__p.fd); } catch {}
}
`,
			},
			signal,
			EVAL_STEP_TIMEOUT_MS,
		);
		remoteOpened = false;
		const finished = extractEvalJson(finishReply.result, "REMOTE_FS_ERROR");
		if (finished.bytes !== written || finished.sha256 !== localSha256) {
			throw new BridgeError("SHA256_MISMATCH", `Pulled file verification failed (expected sha256=${String(finished.sha256)}, got ${localSha256}).`);
		}

		await rename(localTempPath, localPath);
		localTempPath = undefined;
		return {
			client,
			remotePath: resolvedRemotePath,
			localPath,
			bytes: written,
			sha256: localSha256,
		};
	} finally {
		if (localTempPath !== undefined) await rm(localTempPath, { force: true }).catch(() => {});
		await closeRemotePull();
		await closeClientContext(options.stateDir, client.id, contextId);
	}
}
