// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { protectPrivatePath } from "../src/config.ts";

export interface PayloadFile {
	path: string;
	size: number;
	mode: number;
	sha256: string;
}
export interface PayloadManifest {
	format: 1;
	sha256: string;
	files: PayloadFile[];
}
export interface PayloadArchive {
	file: string;
	manifest: PayloadManifest;
}

export function sha256(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

export async function fileDigest(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of Bun.file(file).stream()) hash.update(chunk);
	return hash.digest("hex");
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException)?.code;
}

/** Only portable regular files: no links, drive names, ADS, device names or aliases. */
export function validatePayloadFiles(manifests: readonly PayloadManifest[]): PayloadFile[] {
	const files: PayloadFile[] = [];
	const names = new Set<string>();
	const directories = new Map<string, string>();
	for (const manifest of manifests) {
		if (manifest.format !== 1 || !/^[a-f0-9]{64}$/.test(manifest.sha256)) throw new Error("Invalid payload manifest");
		for (const file of manifest.files) {
			const parts = file.path.split("/");
			if (!parts.length || parts.some(part => !part || part === "." || part === ".." || /[\\:<>\"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) || file.path.toLowerCase() === ".complete.json") throw new Error("Unsafe payload path");
			if (!Number.isSafeInteger(file.size) || file.size < 0 || ![0o600, 0o700].includes(file.mode) || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error("Invalid payload file metadata");
			const key = file.path.toLowerCase();
			if (names.has(key) || directories.has(key)) throw new Error("Conflicting payload paths");
			names.add(key);
			for (let i = 1; i < parts.length; i++) {
				const spelling = parts.slice(0, i).join("/");
				const parent = spelling.toLowerCase();
				if (names.has(parent) || (directories.has(parent) && directories.get(parent) !== spelling)) throw new Error("Conflicting payload parent");
				directories.set(parent, spelling);
			}
			files.push(file);
		}
	}
	return files;
}

/** Streaming, deterministic gzip of the manifest's concatenated regular files. */
export async function createPayload(root: string, files: readonly string[], output: string): Promise<PayloadManifest> {
	const manifest: PayloadManifest = { format: 1, sha256: "0".repeat(64), files: [] };
	for (const name of [...files].sort()) {
		const absolute = path.join(root, name);
		const info = await lstat(absolute);
		if (!info.isFile()) throw new Error(`Payload is not a regular file: ${name}`);
		manifest.files.push({ path: name, size: info.size, mode: info.mode & 0o111 ? 0o700 : 0o600, sha256: await fileDigest(absolute) });
	}
	validatePayloadFiles([manifest]);
	async function* contents() {
		for (const entry of manifest.files) {
			const hash = createHash("sha256");
			let size = 0;
			for await (const chunk of createReadStream(path.join(root, entry.path), { highWaterMark: 1024 * 1024 })) {
				hash.update(chunk);
				size += chunk.length;
				yield chunk;
			}
			if (size !== entry.size || hash.digest("hex") !== entry.sha256) throw new Error(`Payload changed while packaging: ${entry.path}`);
		}
	}
	await pipeline(Readable.from(contents()), createGzip({ level: 6 }), createWriteStream(output, { flags: "wx", mode: 0o600 }));
	manifest.sha256 = await fileDigest(output);
	return manifest;
}

async function extractArchive(archive: PayloadArchive, directory: string): Promise<void> {
	const digest = createHash("sha256");
	const hashing = new Transform({ transform(chunk, _encoding, callback) { digest.update(chunk); callback(null, chunk); } });
	await pipeline(Readable.from(Bun.file(archive.file).stream()), hashing, createGunzip(), async source => {
		const iterator = source[Symbol.asyncIterator]();
		let pending: Uint8Array = new Uint8Array(0);
		for (const entry of archive.manifest.files) {
			const absolute = path.join(directory, entry.path);
			await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
			const handle = await open(absolute, "wx", entry.mode);
			const hash = createHash("sha256");
			try {
				let remaining = entry.size;
				while (remaining > 0) {
					if (!pending.length) {
						const next = await iterator.next();
						if (next.done) throw new Error("Truncated portable payload");
						pending = next.value;
					}
					const chunk = pending.subarray(0, Math.min(remaining, pending.length));
					hash.update(chunk);
					let written = 0;
					while (written < chunk.length) written += (await handle.write(chunk, written, chunk.length - written)).bytesWritten;
					remaining -= chunk.length;
					pending = pending.subarray(chunk.length);
				}
				if (hash.digest("hex") !== entry.sha256) throw new Error("Portable file digest mismatch");
			} finally { await handle.close(); }
		}
		if (pending.length || !(await iterator.next()).done) throw new Error("Unexpected portable payload data");
	});
	if (digest.digest("hex") !== archive.manifest.sha256) throw new Error("Portable archive digest mismatch");
}

function privateInfo(info: Stats): boolean {
	return process.platform === "win32" || ((info.mode & 0o077) === 0 && info.uid === process.getuid?.());
}

async function privateDirectory(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const info = await lstat(directory);
	if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && info.uid !== process.getuid?.())) throw new Error("Portable cache is not an owned directory");
	await protectPrivatePath(directory, true);
}

async function verifyInstallation(directory: string, id: string, files: readonly PayloadFile[]): Promise<boolean> {
	try {
		const root = await lstat(directory);
		if (!root.isDirectory() || !privateInfo(root)) return false;
		const marker = path.join(directory, ".complete.json");
		const markerInfo = await lstat(marker);
		if (!markerInfo.isFile() || !privateInfo(markerInfo) || await readFile(marker, "utf8") !== JSON.stringify({ format: 1, id }) + "\n") return false;
		const expected = new Map(files.map(file => [file.path, file]));
		async function visit(relative: string): Promise<boolean> {
			for (const item of await readdir(path.join(directory, relative), { withFileTypes: true })) {
				const name = relative ? `${relative}/${item.name}` : item.name;
				if (name === ".complete.json") continue;
				const absolute = path.join(directory, name);
				const info = await lstat(absolute);
				if (!privateInfo(info)) return false;
				if (info.isDirectory()) { if (!await visit(name)) return false; }
				else {
					const file = expected.get(name);
					if (!info.isFile() || !file || info.size !== file.size || (process.platform !== "win32" && (info.mode & 0o700) !== file.mode) || await fileDigest(absolute) !== file.sha256) return false;
					expected.delete(name);
				}
			}
			return true;
		}
		return await visit("") && expected.size === 0;
	} catch (error) {
		if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
		throw error;
	}
}

/** Lock-free publication: concurrent extractors may race, but only a complete tree wins. */
export async function installPayload(cache: string, archives: readonly PayloadArchive[]): Promise<string> {
	const files = validatePayloadFiles(archives.map(archive => archive.manifest));
	const id = sha256(JSON.stringify(archives.map(archive => archive.manifest)));
	await privateDirectory(path.dirname(cache));
	await privateDirectory(cache);
	const destination = path.join(cache, id);
	try {
		await lstat(destination);
		if (await verifyInstallation(destination, id, files)) return destination;
		throw new Error("Portable cache integrity check failed; remove this version's cache and retry");
	} catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
	const temporary = await mkdtemp(path.join(cache, `.extract-${id.slice(0, 12)}-`));
	try {
		for (const archive of archives) await extractArchive(archive, temporary);
		const marker = await open(path.join(temporary, ".complete.json"), "wx", 0o600);
		try {
			await marker.writeFile(JSON.stringify({ format: 1, id }) + "\n");
			await marker.sync();
		} finally { await marker.close(); }
		try { await rename(temporary, destination); }
		catch (error) {
			if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(errorCode(error) ?? "") || !await verifyInstallation(destination, id, files)) throw error;
		}
		return destination;
	} finally { await rm(temporary, { recursive: true, force: true }); }
}
