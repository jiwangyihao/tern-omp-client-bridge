// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizeDesktop, DesktopGrants, type DesktopGrant } from "../../macos/grants.ts";

const posix = test.skipIf(process.platform === "win32");
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "desktop-grants-"));
	roots.push(root);
	const directory = join(root, "private");
	const file = join(directory, "desktop-grants.json");
	const identity: DesktopGrant = {
		bundleId: "com.example.bridge", cdhash: "abcd", certificate: "1234",
		peer: { executable: "/bin/bun", path: "/client/worker.ts", uid: process.geteuid!(), digest: "5678" },
	};
	return { root, directory, file, marker: join(directory, "desktop-revoked"), grants: new DesktopGrants(file), identity };
}

function unexpectedPrompt(): never {
	throw new Error("Unexpected desktop confirmation");
}

posix("fresh and malformed grants require explicit consent; only Always allow persists", () => {
	const { directory, file, grants, identity } = fixture();
	for (const choice of [0, 1, 2]) expect(authorizeDesktop(grants, identity, () => choice)).toBe(choice);
	expect(existsSync(directory)).toBe(false);
	expect(authorizeDesktop(grants, identity, () => 3)).toBe(3);
	expect(authorizeDesktop(new DesktopGrants(file), identity, unexpectedPrompt)).toBe(1);
	writeFileSync(file, "{");
	expect(authorizeDesktop(grants, identity, () => 0)).toBe(0);
});

posix("invalid identities cannot connect even with confirmation", () => {
	const { grants, identity } = fixture();
	const { peer } = identity;
	const invalid = [
		{ ...identity, cdhash: "" }, { ...identity, certificate: "" }, { ...identity, bundleId: "" },
		{ ...identity, peer: { ...peer, uid: peer.uid + 1 } }, { ...identity, peer: { ...peer, digest: "" } },
	];
	for (const candidate of invalid) expect(authorizeDesktop(grants, candidate, unexpectedPrompt)).toBe(0);
	grants.revoke();
	for (const candidate of invalid) expect(authorizeDesktop(grants, candidate, unexpectedPrompt)).toBe(0);
});

posix("fresh revocation persists across connections and only Always allow saves an exception", () => {
	const { directory, file, marker, grants, identity } = fixture();
	let prompts = 0;
	const connect = (choice: number) => authorizeDesktop(new DesktopGrants(file), identity, () => { prompts++; return choice; });
	grants.revoke();
	grants.revoke();
	expect(lstatSync(directory).mode & 0o7777).toBe(0o700);
	expect(lstatSync(marker).mode & 0o7777).toBe(0o600);
	expect(readFileSync(marker, "utf8")).toBe("revoked\n");
	for (const choice of [0, 1, 2]) {
		expect(connect(choice)).toBe(choice);
		expect(existsSync(file)).toBe(false);
		expect(grants.isRevoked()).toBe(true);
	}
	expect(connect(3)).toBe(3);
	expect(grants.isRevoked()).toBe(false);
	expect(prompts).toBe(4);
	expect(lstatSync(file).mode & 0o7777).toBe(0o600);
	expect(connect(0)).toBe(1);
	expect(prompts).toBe(4);
	grants.revoke();
	expect(existsSync(file)).toBe(false);
	expect(existsSync(directory)).toBe(true);
	expect(connect(0)).toBe(0);
	expect(prompts).toBe(5);
});

posix("revocation survives a failure to remove an unsafe grant", () => {
	const { grants, file, identity } = fixture();
	grants.save(identity);
	chmodSync(file, 0o644);
	expect(() => grants.revoke()).toThrow();
	chmodSync(file, 0o600);
	expect(grants.matches(identity)).toBe(false);
	expect(authorizeDesktop(new DesktopGrants(file), identity, () => 0)).toBe(0);
});

posix("clearing revocation never grants access or revives an old grant", () => {
	const { grants, file, marker, identity } = fixture();
	grants.enable();
	grants.save(identity);
	grants.revoke();
	writeFileSync(file, JSON.stringify(identity), { mode: 0o600 });
	expect(authorizeDesktop(new DesktopGrants(file), identity, () => 0)).toBe(0);
	grants.enable();
	grants.enable();
	expect(existsSync(file)).toBe(false);
	expect(existsSync(marker)).toBe(false);
	expect(authorizeDesktop(new DesktopGrants(file), identity, () => 0)).toBe(0);
	expect(authorizeDesktop(new DesktopGrants(file), { ...identity, cdhash: "new" }, () => 0)).toBe(0);
});

posix("any host or managed client change requires fresh consent; saving replaces the previous grant", () => {
	const { grants, identity } = fixture();
	expect(authorizeDesktop(grants, identity, () => 3)).toBe(3);
	const { peer } = identity;
	const changes = [
		{ bundleId: "com.example.other" }, { cdhash: "ABCD" }, { certificate: "4321" },
		{ peer: { ...peer, executable: "/other/bun" } }, { peer: { ...peer, path: "/other/worker.ts" } },
		{ peer: { ...peer, digest: "8765" } },
	];
	let prompts = 0;
	for (const change of changes) {
		expect(authorizeDesktop(grants, { ...identity, ...change }, () => { prompts++; return 0; })).toBe(0);
	}
	expect(prompts).toBe(changes.length);
	expect(grants.matches(identity)).toBe(true);
	const replacement = { ...identity, cdhash: "different" };
	expect(authorizeDesktop(grants, replacement, () => 3)).toBe(3);
	expect(grants.matches(identity)).toBe(false);
	expect(grants.matches(replacement)).toBe(true);
});

posix("malformed, incomplete, or oversized records never grant access", () => {
	const { file, grants, identity } = fixture();
	grants.save(identity);
	for (const data of ["{", "null", JSON.stringify({ ...identity, peer: {} }), JSON.stringify(identity) + " ".repeat(65_536)]) {
		writeFileSync(file, data);
		expect(grants.matches(identity)).toBe(false);
	}
});

posix("unsafe permissions are neither trusted nor repaired", () => {
	const { file, directory, grants, identity } = fixture();
	grants.save(identity);
	for (const path of [file, directory]) {
		const mode = lstatSync(path).mode & 0o7777;
		chmodSync(path, mode | 0o040);
		expect(grants.matches(identity)).toBe(false);
		expect(() => grants.save(identity)).toThrow();
		expect(lstatSync(path).mode & 0o7777).toBe(mode | 0o040);
		chmodSync(path, mode);
	}
});

for (const problem of ["symlink", "hardlink", "permissions", "directory", "malformed"] as const) {
	posix(`unsafe revocation marker (${problem}) denies even a remembered identity`, () => {
		const { root, directory, file, marker, grants, identity } = fixture();
		grants.save(identity);
		const target = join(root, "target");
		writeFileSync(target, "revoked\n", { mode: 0o600 });
		if (problem === "symlink") symlinkSync(target, marker);
		else if (problem === "hardlink") linkSync(target, marker);
		else {
			writeFileSync(marker, problem === "malformed" ? "invalid\n" : "revoked\n", { mode: 0o600 });
			if (problem === "permissions") chmodSync(marker, 0o644);
			if (problem === "directory") chmodSync(directory, 0o755);
		}
		expect(authorizeDesktop(grants, identity, unexpectedPrompt)).toBe(0);
		if (problem !== "malformed") {
			expect(() => grants.enable()).toThrow();
			expect(existsSync(file)).toBe(true);
			expect(() => grants.revoke()).toThrow();
			expect(existsSync(file)).toBe(true);
			expect(existsSync(marker)).toBe(true);
		}
	});
}

for (const component of ["file", "directory", "ancestor"] as const) {
	posix(`desktop grants cannot follow a symlink at the ${component}`, () => {
		const { root, directory, file, grants, identity } = fixture();
		grants.save(identity);
		const link = join(root, "alias");
		const target = { file, directory, ancestor: root }[component];
		symlinkSync(target, link);
		const alias = new DesktopGrants(link + file.slice(target.length));
		expect(alias.matches(identity)).toBe(false);
		expect(() => alias.save(identity)).toThrow();
		expect(() => alias.revoke()).toThrow();
		expect(() => alias.enable()).toThrow();
		if (component !== "file") expect(authorizeDesktop(alias, identity, unexpectedPrompt)).toBe(0);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(grants.matches(identity)).toBe(true);
	});
}
