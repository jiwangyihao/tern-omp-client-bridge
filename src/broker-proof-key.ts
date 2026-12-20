// SPDX-License-Identifier: MPL-2.0
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { prepareAdminStateDirectory } from "./admin-socket.ts";
import { protectPrivatePath } from "./config.ts";
import { BridgeError } from "./protocol.ts";
import { brokerKeyId, ed25519, payload, type Role, type Transcript } from "./path-proof.ts";

export const BROKER_PROOF_KEY_FILE = "broker-proof-key.json";
const MAX_KEY_BYTES = 16_384;
const KeyFileSchema = z.object({ version: z.literal(1), publicKey: z.string().min(1).max(4096), privateKey: z.string().min(1).max(4096) }).strict();
function invalidKey(): BridgeError { return new BridgeError("BROKER_PROOF_KEY_INVALID", "The provisioned broker proof key must be a bounded, private, unchanged regular Ed25519 key file"); }
function missing(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
function sameFile(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function sameContents(a: BigIntStats, b: BigIntStats): boolean { return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs; }
function privatePath(info: BigIntStats, directory = false): boolean {
	return (directory ? info.isDirectory() : info.isFile() && info.nlink === 1n && info.size > 0n && info.size <= BigInt(MAX_KEY_BYTES))
		&& (process.platform === "win32" || (info.uid === BigInt(process.geteuid!()) && (info.mode & 0o7777n) === (directory ? 0o700n : 0o600n)));
}
/** Loaded once under server.lock; every use rejects filesystem replacement rather
 * than adopting a different key during the broker generation. */
export class BrokerProofKey {
	readonly id: string;
	constructor(readonly publicKey: string, private readonly key: KeyObject, private readonly stateDir: string, private readonly directory: BigIntStats, private readonly file: BigIntStats) {
		this.id = brokerKeyId(createPublicKey(key));
	}
	assertUnchanged(): void {
		try {
			const directory = lstatSync(this.stateDir, { bigint: true });
			const file = lstatSync(path.join(this.stateDir, BROKER_PROOF_KEY_FILE), { bigint: true });
			if (!privatePath(directory, true) || !sameFile(directory, this.directory) || !privatePath(file) || !sameContents(file, this.file)) throw invalidKey();
		} catch { throw new BridgeError("BROKER_PROOF_KEY_CHANGED", "The broker proof key or its private directory changed; no replacement key was adopted"); }
	}
	sign(role: Role, transcript: Transcript, ...extra: string[]): string {
		this.assertUnchanged();
		return sign(null, payload(role, transcript, ...extra), this.key).toString("base64");
	}
}

/** Absence is v3 compatibility, never implicit key provisioning. */
export async function loadBrokerProofKey(stateDir: string): Promise<BrokerProofKey | undefined> {
	let handle: FileHandle | undefined;
	let directoryHandle: FileHandle | undefined;
	try {
		if (process.platform === "linux") directoryHandle = await open(stateDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const directory = directoryHandle ? await directoryHandle.stat({ bigint: true }) : await lstat(stateDir, { bigint: true });
		if (!privatePath(directory, true) || !sameFile(directory, await lstat(stateDir, { bigint: true }))) throw invalidKey();
		const filePath = directoryHandle ? `/proc/self/fd/${directoryHandle.fd}/${BROKER_PROOF_KEY_FILE}` : path.join(stateDir, BROKER_PROOF_KEY_FILE);
		try { handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
		catch (error) { if (missing(error)) return undefined; throw error; }
		const file = await handle.stat({ bigint: true });
		if (!privatePath(file)) throw invalidKey();
		// Bounded reads even if a writer grows the file after fstat.
		const bytes = Buffer.alloc(Number(file.size) + 1);
		let length = 0;
		while (length < bytes.length) {
			const read = await handle.read(bytes, length, bytes.length - length, length);
			if (read.bytesRead === 0) break;
			length += read.bytesRead;
		}
		if (length !== Number(file.size) || !sameContents(file, await handle.stat({ bigint: true }))
			|| !sameContents(file, await lstat(filePath, { bigint: true }))
			|| !sameFile(directory, await lstat(stateDir, { bigint: true }))) throw invalidKey();
		const stored = KeyFileSchema.parse(JSON.parse(bytes.toString("utf8", 0, length)));
		const publicKey = ed25519(stored.publicKey);
		const privateKey = createPrivateKey(stored.privateKey);
		if (privateKey.asymmetricKeyType !== "ed25519" || !createPublicKey(privateKey).export({ type: "spki", format: "der" }).equals(publicKey.export({ type: "spki", format: "der" }))) throw invalidKey();
		const loaded = new BrokerProofKey(publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey, stateDir, directory, file);
		loaded.assertUnchanged();
		return loaded;
	} catch { throw invalidKey(); }
	finally { try { await handle?.close(); } finally { await directoryHandle?.close(); } }
}

/** Explicit local opt-in. Publication is atomic and no-replace; an existing key
 * is only read/validated. Only the public SPKI PEM leaves this API. */
export async function provisionBrokerProofKey(stateDir: string): Promise<string> {
	stateDir = path.resolve(stateDir);
	if (process.platform === "linux") prepareAdminStateDirectory(stateDir);
	else {
		try { await mkdir(stateDir, { recursive: true, mode: 0o700 }); }
		catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
		if (process.platform === "win32") await protectPrivatePath(stateDir, true);
	}
	const directoryHandle = process.platform === "linux" ? await open(stateDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : undefined;
	try {
		const directory = directoryHandle ? await directoryHandle.stat({ bigint: true }) : await lstat(stateDir, { bigint: true });
		if (!privatePath(directory, true) || !sameFile(directory, await lstat(stateDir, { bigint: true }))) throw invalidKey();
		const existing = await loadBrokerProofKey(stateDir);
		if (existing) return existing.publicKey;
		const storage = directoryHandle ? `/proc/self/fd/${directoryHandle.fd}` : stateDir;
		const pair = generateKeyPairSync("ed25519");
		const publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
		const temporary = path.join(storage, `.${BROKER_PROOF_KEY_FILE}.${randomBytes(16).toString("hex")}.tmp`);
		const file = path.join(storage, BROKER_PROOF_KEY_FILE);
		const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		const created = await handle.stat({ bigint: true });
		try {
			await handle.writeFile(JSON.stringify({ version: 1, publicKey, privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString() }) + "\n");
			if (process.platform === "win32") await protectPrivatePath(temporary);
			else await handle.chmod(0o600);
			await handle.sync();
			if (!sameFile(directory, await lstat(stateDir, { bigint: true }))) throw invalidKey();
			await link(temporary, file);
		} finally {
			await handle.close();
			// Do not remove a path replaced by another local writer.
			if (sameFile(created, await lstat(temporary, { bigint: true }))) await rm(temporary);
		}
		if (!sameFile(created, await lstat(file, { bigint: true })) || !sameFile(directory, await lstat(stateDir, { bigint: true }))) throw invalidKey();
		if (directoryHandle) await directoryHandle.sync();
		else if (process.platform !== "win32") {
			const handle = await open(stateDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			try { await handle.sync(); } finally { await handle.close(); }
		}
		const loaded = await loadBrokerProofKey(stateDir);
		if (!loaded || loaded.publicKey !== publicKey) throw invalidKey();
		return loaded.publicKey;
	} finally { await directoryHandle?.close(); }
}
