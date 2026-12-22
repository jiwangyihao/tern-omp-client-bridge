// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

export type DesktopGrant = {
	bundleId: string;
	cdhash: string;
	certificate: string;
	peer: { executable: string; path: string; uid: number; digest: string };
};

export const grantPath = join(homedir(), "Library/Application Support/tern-omp-bridge/desktop-grants.json");
const maxBytes = 16_384;
const revoked = Buffer.from("revoked\n");

function valid(identity: DesktopGrant): boolean {
	if (!identity?.peer) return false;
	const { bundleId, cdhash, certificate, peer } = identity;
	return peer.uid === process.geteuid!() && [bundleId, cdhash, certificate, peer.executable, peer.path, peer.digest]
		.every(value => typeof value === "string" && value.length > 0);
}

// O_NOFOLLOW only covers the last component. Walk parents before creating anything.
function directory(path: string, create: boolean, leaf = true): boolean {
	const parent = dirname(path);
	if (parent !== path && !directory(parent, create, false)) return false;
	let info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) {
		if (!create) return false;
		mkdirSync(path, { mode: 0o700 });
		info = lstatSync(path);
	}
	if (!info.isDirectory() || (leaf && (info.uid !== process.geteuid!() || (info.mode & 0o7777) !== 0o700))) {
		throw new Error("Unsafe desktop grant directory");
	}
	return true;
}

function checkFile(info: Stats): void {
	if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid!() || (info.mode & 0o7777) !== 0o600) {
		throw new Error("Unsafe desktop grant file");
	}
}

function readRecord(path: string, limit: number): Buffer {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		checkFile(info);
		if (!info.size || info.size > limit) throw new Error("Invalid desktop grant record size");
		const bytes = Buffer.alloc(info.size + 1);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, length);
			if (!count) break;
			length += count;
		}
		const current = lstatSync(path);
		checkFile(current);
		if (length !== info.size || current.dev !== info.dev || current.ino !== info.ino || current.ctimeMs !== info.ctimeMs) {
			throw new Error("Desktop grant record changed during read");
		}
		return bytes.subarray(0, length);
	} finally { closeSync(fd); }
}

function writeRecord(path: string, data: string | Buffer): void {
	const existing = lstatSync(path, { throwIfNoEntry: false });
	if (existing) checkFile(existing);
	const temporary = `${path}.${randomUUID()}`;
	const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
	try {
		try {
			checkFile(fstatSync(fd));
			writeFileSync(fd, data);
			fsyncSync(fd);
		} finally { closeSync(fd); }
		renameSync(temporary, path);
	} catch (error) {
		unlinkSync(temporary);
		throw error;
	}
}

function removeRecord(path: string): void {
	const existing = lstatSync(path, { throwIfNoEntry: false });
	if (!existing) return;
	checkFile(existing);
	unlinkSync(path);
}

export class DesktopGrants {
	private readonly path: string;
	private readonly marker: string;

	constructor(path = grantPath) {
		this.path = resolve(path);
		this.marker = join(dirname(this.path), "desktop-revoked");
	}

	isRevoked(): boolean {
		if (!directory(dirname(this.path), false) || !lstatSync(this.marker, { throwIfNoEntry: false })) return false;
		if (!readRecord(this.marker, revoked.length).equals(revoked)) throw new Error("Invalid desktop revocation marker");
		return true;
	}

	matches(identity: DesktopGrant): boolean {
		try {
			if (!valid(identity) || !directory(dirname(this.path), false) || lstatSync(this.marker, { throwIfNoEntry: false })) return false;
			const json = new TextDecoder("utf-8", { fatal: true }).decode(readRecord(this.path, maxBytes));
			return isDeepStrictEqual(JSON.parse(json), identity);
		} catch { return false; }
	}

	save(identity: DesktopGrant): void {
		const json = JSON.stringify(identity);
		if (!valid(identity) || Buffer.byteLength(json) > maxBytes) throw new Error("Invalid desktop grant identity");
		// Clear any stale grant before lifting revocation, never after writing a new grant.
		if (this.isRevoked()) this.enable();
		directory(dirname(this.path), true);
		writeRecord(this.path, json);
	}

	revoke(): void {
		directory(dirname(this.path), true);
		// The marker supersedes even an exact match if removal fails.
		writeRecord(this.marker, revoked);
		removeRecord(this.path);
	}

	enable(): void {
		if (!directory(dirname(this.path), false)) return;
		const marker = lstatSync(this.marker, { throwIfNoEntry: false });
		if (marker) checkFile(marker);
		removeRecord(this.path);
		removeRecord(this.marker);
	}
}

export function authorizeDesktop(grants: DesktopGrants, identity: DesktopGrant, confirm: () => number): number {
	if (!valid(identity)) return 0;
	try {
		if (!grants.isRevoked() && grants.matches(identity)) return 1;
	} catch { return 0; }
	const choice = confirm();
	if (choice === 3) grants.save(identity);
	return choice;
}
