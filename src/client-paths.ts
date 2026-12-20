// SPDX-License-Identifier: MPL-2.0
import { ClientResumePlanSchema, AbsolutePathSchema, remotePath, approvedBrokerRoot, validateHost } from "./route-grant.ts";
import { createHash, createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync, type BigIntStats, type Stats } from "node:fs";
import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ClientConnection } from "./client-transport.ts";
import { protectPrivatePath, writePrivateJson } from "./config.ts";
import { BridgeError } from "./protocol.ts";

// OpenSSH parses -o values as config lines, including path expansions inside quotes.
export function sshPath(file: string): string {
	if (!file || /[\x00-\x1f\x7f%]|\$\{/.test(file)) throw new BridgeError("INVALID_SSH", "SSH paths must not contain control characters or expansions");
	const value = process.platform === "win32" ? file.replaceAll("\\", "/") : file;
	return '"' + value.replace(/["\\]/g, "\\$&") + '"';
}

const APPROVAL_FILE = "paths-v1.json";
const PIN_DIRECTORY = "paths-known-hosts";
const PAUSE_FILE = "paths-paused";
const ORIGINAL_TRUST_FILE = "paths-original-trust-v1.json";
const MAX_FILE_BYTES = 128 * 1024;
const Label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const PathSchema = z.object({
	id: Label.refine(value => value !== "original"),
	ipv4: z.string().max(15).refine(value => isIPv4(value) && Number(value.split(".")[0]) > 0 && Number(value.split(".")[0]) < 224),
	port: z.number().int().min(1).max(65535),
	group: Label,
	priority: z.number().int().min(0).max(65535),
}).strict();
const PathsSchema = z.array(PathSchema).min(1).max(32).refine(paths => new Set(paths.map(item => item.id)).size === paths.length && new Set(paths.map(item => `${item.ipv4}:${item.port}`)).size === paths.length);
const ApprovalInputSchema = z.object({ brokerPublicKey: z.string().max(4096), sshHostKey: z.string().max(1024), paths: PathsSchema }).strict();
const ApprovalSchema = ApprovalInputSchema.extend({
	schema: z.literal(1), kind: z.literal("client-paths"), approvalId: z.string().uuid(),
	deviceId: z.string().regex(/^client_[a-f0-9]{32}$/), grantDigest: z.string().regex(/^[a-f0-9]{64}$/),
	relayRoot: z.string().min(1).max(32768),
}).strict();
const OriginalTrustSchema = ApprovalSchema.pick({ deviceId: true, grantDigest: true, brokerPublicKey: true, relayRoot: true }).extend({ schema: z.literal(1), kind: z.literal("client-original-path-trust") }).strict();
export interface OriginalPathTrust { readonly grantDigest: string; readonly brokerPublicKey: string; readonly relayRoot: string }
type Approval = z.infer<typeof ApprovalSchema>;
type SshConnection = Extract<ClientConnection, { kind: "ssh" }>;
export type ClientPath = Readonly<z.infer<typeof PathSchema>>;
export interface ClientPaths {
	readonly grantDigest: string;
	readonly policyDigest: string;
	readonly brokerPublicKey: string;
	readonly paused: boolean;
	readonly relayRoot: string;
	readonly paths: readonly ClientPath[];
}
interface PrivateTarget { file: string; directory: boolean; ancestor?: boolean; pauseControl?: boolean }
interface PrivateEntry extends PrivateTarget { stamp: string; fingerprint: string; text?: string }
interface PrivateSnapshot { entries: ReadonlyMap<string, PrivateEntry>; fingerprint: string }
interface ApprovalSnapshot { data: string; approval: Approval; serialized: string; host: string; remoteCommand: string; files: PrivateSnapshot; acl: ClientPathAclAccess }
const configurations = new WeakMap<ClientPaths, ApprovalSnapshot>();
const connections = new WeakMap<SshConnection, { files: PrivateSnapshot; identityOptions: readonly string[]; data: string }>();
const invalid = () => new BridgeError("CLIENT_PATHS_INVALID", "The local path approval is missing, changed or unsafe; review it before using candidate routes.");
const pausedError = () => new BridgeError("CLIENT_PATHS_PAUSED", "Candidate dialing is paused by the local owner; existing route authorization is unchanged.");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

function privateStat(info: Stats | BigIntStats, directory: boolean): void {
	if (directory ? !info.isDirectory() : !info.isFile() || Number(info.nlink) !== 1 || Number(info.size) > MAX_FILE_BYTES) throw invalid();
	if (typeof process.getuid === "function" && Number(info.uid) !== process.getuid()) throw invalid();
	if (process.platform !== "win32" && ((Number(info.mode) & 0o077) !== 0 || !directory && (Number(info.mode) & 0o111) !== 0)) throw invalid();
}

/** Windows mode bits do not describe ACLs; check the same owner-only ACL used by protectPrivatePath. */
async function checkWindowsOwnerAcls(files: readonly string[], ancestors: readonly string[]): Promise<void> {
	if (process.platform !== "win32") return;
	const encoded = files.map(file => `'${Buffer.from(file).toString("base64")}'`).join(",");
	const encodedAncestors = ancestors.map(file => `'${Buffer.from(file).toString("base64")}'`).join(",");
	const script = `$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$paths=@(${encoded})
foreach($encoded in $paths) {
 $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
 $a=if([IO.Directory]::Exists($p)){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)}
 if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or !$a.AreAccessRulesProtected) { exit 1 }
 foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
  if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne $sid.Value) { exit 1 }
 }
}
$trusted=@($sid.Value,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$ancestors=@(${encodedAncestors})
foreach($encoded in $ancestors) {
 $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
 $a=[IO.Directory]::GetAccessControl($p)
 if($trusted -notcontains $a.GetOwner([Security.Principal.SecurityIdentifier]).Value) { exit 1 }
 foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
  if(($r.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
  $danger=2 -bor 64 -bor 65536 -bor 262144 -bor 524288
  if($r.AccessControlType -eq 'Allow' -and ($r.FileSystemRights -band $danger) -ne 0 -and $trusted -notcontains $r.IdentityReference.Value -and $r.IdentityReference.Value -ne 'S-1-3-0') { exit 1 }
 }
}`;
	await new Promise<void>((resolve, reject) => {
		execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 5000, killSignal: "SIGKILL", maxBuffer: 4096 }, error => { if (error) reject(invalid()); else resolve(); });
	});
}

/** One asynchronous ACL batch per in-flight fingerprint; settled results are never cached. */
export class ClientPathAclAccess {
	readonly #inspect: (files: readonly string[], ancestors: readonly string[]) => Promise<void>;
	readonly #inFlight = new Map<string, Promise<void>>();
	constructor(inspect: (files: readonly string[], ancestors: readonly string[]) => Promise<void> = checkWindowsOwnerAcls) { this.#inspect = inspect; }
	verify(files: readonly string[], fingerprint: string, ancestors: readonly string[]): Promise<void> {
		let pending = this.#inFlight.get(fingerprint);
		if (!pending) {
			pending = Promise.resolve().then(() => this.#inspect(files, ancestors)).finally(() => { this.#inFlight.delete(fingerprint); });
			this.#inFlight.set(fingerprint, pending);
		}
		return pending;
	}
}
const defaultAclAccess = new ClientPathAclAccess();

function privateRoot(pluginData: string): string {
	const requested = path.resolve(pluginData);
	privateStat(lstatSync(requested), true);
	// Resolve parent aliases once; subsequent lookups never follow a mutable parent alias.
	const data = realpathSync(requested);
	privateStat(lstatSync(data), true);
	return data;
}

function sameFile(a: Stats, b: Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** O_NOFOLLOW plus descriptor checks bind validation to the bytes actually read, including replacement races. */
function privateText(file: string): string {
	const before = lstatSync(file);
	privateStat(before, false);
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const opened = fstatSync(fd);
		privateStat(opened, false);
		if (!sameFile(before, opened)) throw invalid();
		const bytes = Buffer.alloc(opened.size + 1);
		let count = 0;
		while (count < bytes.length) {
			const length = readSync(fd, bytes, count, bytes.length - count, count);
			if (length === 0) break;
			count += length;
		}
		const after = fstatSync(fd);
		privateStat(after, false);
		if (count !== opened.size || !sameFile(opened, after) || !sameFile(after, lstatSync(file))) throw invalid();
		return bytes.toString("utf8", 0, count);
	} finally { closeSync(fd); }
}

function statFingerprint(info: BigIntStats, ancestor = false): string {
	// Shared sticky/system ancestors change timestamps when unrelated users create siblings.
	return (ancestor ? [info.dev, info.ino, info.mode, info.uid, info.gid, info.birthtimeNs] : [info.dev, info.ino, info.mode, info.uid, info.gid, info.nlink, info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs]).join(":");
}

function ancestorStat(info: BigIntStats): void {
	if (!info.isDirectory()) throw invalid();
	if (process.platform !== "win32") {
		if (info.uid !== 0n && info.uid !== BigInt(process.getuid!())) throw invalid();
		if ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n) throw invalid();
	}
}

function privateEntry(target: PrivateTarget): PrivateEntry {
	const before = lstatSync(target.file, { bigint: true });
	if (target.ancestor) ancestorStat(before); else privateStat(before, target.directory);
	if (realpathSync(target.file) !== target.file) throw invalid();
	const stamp = statFingerprint(before, target.directory || target.pauseControl);
	const text = target.directory ? undefined : privateText(target.file);
	const after = lstatSync(target.file, { bigint: true });
	if (target.ancestor) ancestorStat(after); else privateStat(after, target.directory);
	if (statFingerprint(after, target.directory || target.pauseControl) !== stamp || realpathSync(target.file) !== target.file) throw invalid();
	const fingerprint = createHash("sha256").update(target.file).update("\0").update(target.ancestor ? "ancestor" : target.pauseControl ? "control" : target.directory ? "directory" : "file").update(stamp).update("\0").update(target.pauseControl ? "" : text ?? "").digest("hex");
	return { ...target, stamp, fingerprint, ...(text === undefined ? {} : { text }) };
}

function privateSnapshot(targets: readonly PrivateTarget[]): PrivateSnapshot {
	const entries = new Map<string, PrivateEntry>();
	const hash = createHash("sha256");
	for (const target of targets) { const entry = privateEntry(target); entries.set(target.file, entry); hash.update(entry.fingerprint); }
	let directory = path.dirname(targets[0]!.file);
	while (true) {
		if (!entries.has(directory)) { const entry = privateEntry({ file: directory, directory: true, ancestor: true }); entries.set(directory, entry); hash.update(entry.fingerprint); }
		const parent = path.dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	return { entries, fingerprint: hash.digest("hex") };
}

function assertSnapshot(snapshot: PrivateSnapshot): void {
	for (const entry of snapshot.entries.values()) if (privateEntry(entry).fingerprint !== entry.fingerprint) throw invalid();
}

async function verifySnapshot(acl: ClientPathAclAccess, snapshot: PrivateSnapshot): Promise<void> {
	const files: string[] = [], ancestors: string[] = [];
	for (const entry of snapshot.entries.values()) (entry.ancestor ? ancestors : files).push(entry.file);
	await acl.verify(files, snapshot.fingerprint, ancestors);
	// Inode, nanosecond ctime/mtime, content, permissions and canonical paths must survive the async check.
	assertSnapshot(snapshot);
}

function snapshotText(snapshot: PrivateSnapshot, file: string): string { return snapshot.entries.get(file)!.text!; }

function optionalText(file: string): string | undefined {
	try { return privateText(file); }
	catch (error) { if (missing(error)) return undefined; throw error; }
}

const StandaloneGrant = z.object({
	schema: z.literal(1), kind: z.literal("standalone-paths"), host: z.string(), remoteCommand: z.literal("false"),
	deviceId: z.string().regex(/^client_[a-f0-9]{32}$/), stateDir: AbsolutePathSchema, relayRoot: z.string().max(4096),
	dedicatedKey: z.object({ identityFile: AbsolutePathSchema, knownHosts: AbsolutePathSchema, port: z.number().int().min(1).max(65535) }).strict(),
}).strict();
const Grant = z.union([ClientResumePlanSchema, StandaloneGrant]);
function matchesKey(plan: z.infer<typeof Grant>, source: SshConnection): boolean {
	if (plan.kind === "client-resume") return !source.dedicatedKey;
	const key = source.dedicatedKey;
	return !!key && key.identityFile === plan.dedicatedKey.identityFile && key.knownHosts === plan.dedicatedKey.knownHosts && key.port === plan.dedicatedKey.port;
}
function parseGrant(text: string) {
	const plan = Grant.parse(JSON.parse(text));
	validateHost(plan.host);
	return { plan, digest: createHash("sha256").update(JSON.stringify(plan)).digest("hex"), relayRoot: plan.kind === "standalone-paths" ? remotePath(plan.relayRoot) : approvedBrokerRoot(plan.remoteCommand) };
}

function brokerKey(pem: string): KeyObject {
	if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(pem)) throw invalid();
	const broker = createPublicKey(pem);
	if (broker.asymmetricKeyType !== "ed25519") throw invalid();
	return broker;
}

function pins(input: z.infer<typeof ApprovalInputSchema>): { brokerPublicKey: string; sshHostKey: string } {
	const broker = brokerKey(input.brokerPublicKey);
	const match = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [\x20-\x7e]{0,256})?\r?\n?$/.exec(input.sshHostKey);
	if (!match) throw invalid();
	const key = Buffer.from(match[1]!, "base64");
	if (key.length !== 51 || key.readUInt32BE(0) !== 11 || key.toString("ascii", 4, 15) !== "ssh-ed25519" || key.readUInt32BE(15) !== 32 || key.toString("base64") !== match[1]) throw invalid();
	if (broker.export({ format: "jwk" }).x === key.subarray(19).toString("base64url")) throw invalid();
	return { brokerPublicKey: broker.export({ format: "pem", type: "spki" }).toString(), sshHostKey: `ssh-ed25519 ${match[1]}` };
}

function pinDirectory(data: string, approval: Approval): string { return path.join(data, PIN_DIRECTORY, approval.approvalId); }
function pinFile(data: string, approval: Approval, item: ClientPath): string { return path.join(pinDirectory(data, approval), `${item.id}.known_hosts`); }
function hostKeyAlias(approval: Approval, item: ClientPath): string { return `bridge-path-${approval.approvalId}-${item.id}`; }
function pinContents(approval: Approval, item: ClientPath): string { return `${hostKeyAlias(approval, item)} ${approval.sshHostKey}\n`; }


function policyTargets(data: string, approval: Approval, paths: readonly ClientPath[] = [], approvalFile = path.join(data, APPROVAL_FILE)): PrivateTarget[] {
	return [
		{ file: data, directory: true }, { file: path.join(data, "client-resume.json"), directory: false }, { file: approvalFile, directory: false },
		{ file: path.join(data, ORIGINAL_TRUST_FILE), directory: false },
		...(paths.length ? [{ file: path.join(data, PIN_DIRECTORY), directory: true }, { file: pinDirectory(data, approval), directory: true }, ...paths.map(item => ({ file: pinFile(data, approval, item), directory: false }))] : []),
	];
}

function pausedValue(text: string): boolean {
	if (text !== "0\n" && text !== "1\n") throw invalid();
	return text === "1\n";
}

function readPaused(data: string): boolean { const text = optionalText(path.join(data, PAUSE_FILE)); return text === undefined ? false : pausedValue(text); }

async function ensurePauseFile(data: string): Promise<void> {
	const file = path.join(data, PAUSE_FILE);
	try { await writeFile(file, "0\n", { flag: "wx", mode: 0o600 }); await protectPrivatePath(file); }
	catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; pausedValue(privateText(file)); }
}

function snapshot(data: string, source: SshConnection, deviceId: string, approval: Approval, acl: ClientPathAclAccess, expectedStateDir?: string, approvalFile = path.join(data, APPROVAL_FILE), paths: readonly ClientPath[] = []): ApprovalSnapshot {
	const pauseFile = path.join(data, PAUSE_FILE);
	const pause = optionalText(pauseFile);
	const files = privateSnapshot([...policyTargets(data, approval, paths, approvalFile), ...(pause === undefined ? [] : [{ file: pauseFile, directory: false, pauseControl: true }])]);
	const original = parseGrant(snapshotText(files, path.join(data, "client-resume.json")));
	const serialized = JSON.stringify(approval);
	if (JSON.stringify(ApprovalSchema.parse(JSON.parse(snapshotText(files, approvalFile)))) !== serialized) throw invalid();
	if (expectedStateDir !== undefined && original.plan.stateDir !== path.resolve(expectedStateDir)) throw invalid();
	const normalized = pins(approval);
	if (source.candidate || !matchesKey(original.plan, source) || original.plan.host !== source.host || original.plan.remoteCommand !== source.remoteCommand || original.plan.deviceId !== deviceId || approval.deviceId !== deviceId || approval.grantDigest !== original.digest || approval.relayRoot !== original.relayRoot || approval.brokerPublicKey !== normalized.brokerPublicKey || approval.sshHostKey !== normalized.sshHostKey) throw invalid();
	const originalTrust = OriginalTrustSchema.parse(JSON.parse(snapshotText(files, path.join(data, ORIGINAL_TRUST_FILE))));
	if (originalTrust.deviceId !== deviceId || originalTrust.grantDigest !== approval.grantDigest || originalTrust.brokerPublicKey !== approval.brokerPublicKey || originalTrust.relayRoot !== approval.relayRoot) throw invalid();
	if (pause !== undefined) pausedValue(snapshotText(files, pauseFile));
	for (const item of paths) {
		const file = pinFile(data, approval, item);
		if (/[\x00-\x1f\x7f]|\$\{/.test(file) || snapshotText(files, file) !== pinContents(approval, item)) throw invalid();
	}
	return { data, approval, serialized, host: source.host, remoteCommand: source.remoteCommand, files, acl };
}

export interface ClientPathInput { brokerPublicKey: string; sshHostKey: string; paths: ClientPath[] }
export function normalizePathInput(input: unknown): ClientPathInput {
	try { const parsed = ApprovalInputSchema.parse(input); return { ...pins(parsed), paths: parsed.paths }; }
	catch { throw invalid(); }
}

/** Local owner enrollment only: never discovers keys, contacts a candidate, or modifies the v1 grant. */
export async function approveClientPaths(pluginData: string, input: unknown, acl: ClientPathAclAccess = defaultAclAccess): Promise<void> {
	let created: string | undefined;
	let temporary: string | undefined;
	let published = false;
	try {
		const parsed = normalizePathInput(input);
		const data = privateRoot(pluginData);
		const original = parseGrant(privateText(path.join(data, "client-resume.json")));
		const file = path.join(data, APPROVAL_FILE);
		const previousText = optionalText(file);
		const previous = previousText === undefined ? undefined : ApprovalSchema.parse(JSON.parse(previousText));
		const trustFile = path.join(data, ORIGINAL_TRUST_FILE);
		const previousTrust = optionalText(trustFile);
		if (previousTrust !== undefined) OriginalTrustSchema.parse(JSON.parse(previousTrust));
		await verifySnapshot(acl, privateSnapshot([{ file: data, directory: true }, { file: path.join(data, "client-resume.json"), directory: false }, ...(previous ? [{ file, directory: false }] : []), ...(previousTrust === undefined ? [] : [{ file: trustFile, directory: false }]) ]));
		const approval = ApprovalSchema.parse({ schema: 1, kind: "client-paths", approvalId: randomUUID(), deviceId: original.plan.deviceId, grantDigest: original.digest, relayRoot: original.relayRoot, ...parsed });
		await ensurePauseFile(data);
		const parent = path.join(data, PIN_DIRECTORY);
		try { await mkdir(parent, { mode: 0o700 }); await protectPrivatePath(parent, true); }
		catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
		privateStat(lstatSync(parent), true);
		await verifySnapshot(acl, privateSnapshot([{ file: parent, directory: true }]));
		created = pinDirectory(data, approval);
		await mkdir(created, { mode: 0o700 });
		await protectPrivatePath(created, true);
		for (const item of approval.paths) {
			const target = pinFile(data, approval, item);
			await writeFile(target, pinContents(approval, item), { flag: "wx", mode: 0o600 });
			await protectPrivatePath(target);
		}
		await writePrivateJson(trustFile, { schema: 1, kind: "client-original-path-trust", deviceId: approval.deviceId, grantDigest: approval.grantDigest, brokerPublicKey: approval.brokerPublicKey, relayRoot: approval.relayRoot });
		temporary = `${file}.${approval.approvalId}.tmp`;
		await writeFile(temporary, JSON.stringify(approval, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		await protectPrivatePath(temporary);
		const prepared = snapshot(data, { kind: "ssh", host: original.plan.host, remoteCommand: original.plan.remoteCommand, dedicatedKey: original.plan.kind === "standalone-paths" ? original.plan.dedicatedKey : undefined }, original.plan.deviceId, approval, acl, undefined, temporary, approval.paths);
		await verifySnapshot(acl, prepared.files);
		// Recheck both approvals immediately before publication; a revoked grant is never recreated.
		if (privateRoot(data) !== data || parseGrant(privateText(path.join(data, "client-resume.json"))).digest !== original.digest || optionalText(file) !== previousText) throw invalid();
		await rename(temporary, file);
		published = true;
		if (previous) await rm(pinDirectory(data, previous), { recursive: true, force: true });
	} catch { throw invalid(); }
	finally {
		if (temporary) await rm(temporary, { force: true }).catch(() => {});
		if (created && !published) await rm(created, { recursive: true, force: true }).catch(() => {});
	}
}

/** Missing path approval leaves the legacy route alone; a present but unsafe approval fails closed. */
export async function loadClientPaths(pluginData: string, source: SshConnection, deviceId: string, expectedStateDir?: string, acl: ClientPathAclAccess = defaultAclAccess): Promise<ClientPaths | undefined> {
	try {
		// The disabled/default path must not resolve roots, inspect ACLs, or launch PowerShell.
		try { lstatSync(path.join(path.resolve(pluginData), APPROVAL_FILE)); } catch (error) { if (missing(error)) return undefined; throw error; }
		const data = privateRoot(pluginData);
		const file = path.join(data, APPROVAL_FILE);
		const text = optionalText(file);
		if (text === undefined) return undefined;
		const approval = ApprovalSchema.parse(JSON.parse(text));
		const saved = snapshot(data, source, deviceId, approval, acl, expectedStateDir);
		await verifySnapshot(acl, saved.files);
		const config: ClientPaths = Object.freeze({ grantDigest: approval.grantDigest, policyDigest: createHash("sha256").update(saved.serialized).digest("hex"), brokerPublicKey: approval.brokerPublicKey, relayRoot: approval.relayRoot, paused: readPaused(data), paths: Object.freeze(approval.paths.map(item => Object.freeze(item))) });
		configurations.set(config, saved);
		return config;
	} catch { throw invalid(); }
}

/** This proves only the original local grant; it never overrides a broker/application-pin conflict. */
export async function originalGrantMatches(pluginData: string, source: SshConnection, deviceId: string, stateDir: string, expectedDigest?: string, acl: ClientPathAclAccess = defaultAclAccess): Promise<boolean> {
	try {
		if (source.candidate) return false;
		const data = privateRoot(pluginData);
		const file = path.join(data, "client-resume.json");
		const files = privateSnapshot([{ file: data, directory: true }, { file, directory: false }]);
		const plan = Grant.parse(JSON.parse(snapshotText(files, file)));
		validateHost(plan.host);
		if (!matchesKey(plan, source) || plan.host !== source.host || plan.remoteCommand !== source.remoteCommand || plan.deviceId !== deviceId || plan.stateDir !== path.resolve(stateDir) || expectedDigest !== undefined && createHash("sha256").update(JSON.stringify(plan)).digest("hex") !== expectedDigest) return false;
		await verifySnapshot(acl, files);
		return true;
	} catch { return false; }
}

/** Owner-enrolled application trust for the original route survives corruption or removal of optional candidate policy. */
export async function loadOriginalPathTrust(pluginData: string, source: SshConnection, deviceId: string, stateDir: string, acl: ClientPathAclAccess = defaultAclAccess): Promise<OriginalPathTrust | undefined> {
	try {
		try { lstatSync(path.join(path.resolve(pluginData), ORIGINAL_TRUST_FILE)); } catch (error) { if (missing(error)) return undefined; throw error; }
		const data = privateRoot(pluginData);
		const file = path.join(data, ORIGINAL_TRUST_FILE), grantFile = path.join(data, "client-resume.json");
		const files = privateSnapshot([{ file: data, directory: true }, { file: grantFile, directory: false }, { file, directory: false }]);
		const original = parseGrant(snapshotText(files, grantFile));
		const trust = OriginalTrustSchema.parse(JSON.parse(snapshotText(files, file)));
		const normalized = brokerKey(trust.brokerPublicKey).export({ format: "pem", type: "spki" }).toString();
		if (source.candidate || !matchesKey(original.plan, source) || original.plan.host !== source.host || original.plan.remoteCommand !== source.remoteCommand || original.plan.deviceId !== deviceId || original.plan.stateDir !== path.resolve(stateDir) || trust.deviceId !== deviceId || trust.grantDigest !== original.digest || trust.relayRoot !== original.relayRoot || normalized !== trust.brokerPublicKey) throw invalid();
		await verifySnapshot(acl, files);
		return Object.freeze({ grantDigest: trust.grantDigest, brokerPublicKey: trust.brokerPublicKey, relayRoot: trust.relayRoot });
	} catch { throw invalid(); }
}

/** Pause is a scheduling control, not revocation; its pre-created inode is updated without changing the root. */
export async function setClientPathsPaused(pluginData: string, paused: boolean, acl: ClientPathAclAccess = defaultAclAccess): Promise<void> {
	try {
		if (typeof paused !== "boolean") throw invalid();
		const data = privateRoot(pluginData);
		privateStat(lstatSync(path.join(data, APPROVAL_FILE)), false);
		const file = path.join(data, PAUSE_FILE);
		const files = privateSnapshot([{ file: data, directory: true }, { file, directory: false }]);
		pausedValue(snapshotText(files, file));
		await verifySnapshot(acl, files);
		const fd = openSync(file, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			if (statFingerprint(fstatSync(fd, { bigint: true })) !== files.entries.get(file)!.stamp) throw invalid();
			const bytes = Buffer.from(paused ? "1\n" : "0\n");
			if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw invalid();
		} finally { closeSync(fd); }
	} catch { throw invalid(); }
}

async function candidateFiles(source: SshConnection, config: ClientPaths, item: ClientPath, forNewDial = false): Promise<{ files: PrivateSnapshot; paused: boolean }> {
	const saved = configurations.get(config);
	if (!saved || source.candidate || source.host !== saved.host || source.remoteCommand !== saved.remoteCommand || !config.paths.includes(item)) throw invalid();
	if (!matchesKey(parseGrant(snapshotText(saved.files, path.join(saved.data, "client-resume.json"))).plan, source)) throw invalid();
	const file = pinFile(saved.data, saved.approval, item);
	if (/[\x00-\x1f\x7f]|\$\{/.test(file)) throw invalid();
	const pauseFile = path.join(saved.data, PAUSE_FILE);
	const files = privateSnapshot([...policyTargets(saved.data, saved.approval, [item]), ...(optionalText(pauseFile) !== undefined ? [{ file: pauseFile, directory: false, pauseControl: true }] : [])]);
	for (const entry of files.entries.values()) {
		const previous = saved.files.entries.get(entry.file);
		if (previous && previous.fingerprint !== entry.fingerprint) throw invalid();
	}
	if (snapshotText(files, file) !== pinContents(saved.approval, item)) throw invalid();
	await verifySnapshot(saved.acl, files);
	const paused = readPaused(saved.data);
	if (forNewDial && paused) throw pausedError();
	return { files, paused };
}

/** Live authorization checks do not create a socket or evaluate an SSH profile. */
export async function validateClientPathAuthorization(source: SshConnection, config: ClientPaths, item: ClientPath, forNewDial = false): Promise<boolean> {
	try { return (await candidateFiles(source, config, item, forNewDial)).paused; }
	catch (error) { if (error instanceof BridgeError && error.code === "CLIENT_PATHS_PAUSED") throw pausedError(); throw invalid(); }
}

const identityFields = ["identitiesonly", "pkcs11provider", "securitykeyprovider", "pubkeyauthentication", "pubkeyacceptedalgorithms", "preferredauthentications", "passwordauthentication", "kbdinteractiveauthentication", "gssapiauthentication", "gssapidelegatecredentials", "hostbasedauthentication", "hostbasedacceptedalgorithms", "enablesshkeysign"];
const identityReads = new Map<string, Promise<readonly string[]>>();

async function originalIdentityOptions(source: SshConnection): Promise<readonly string[]> {
	if (source.dedicatedKey) return ["-F", "none", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "CertificateFile=none",
		"-o", "PreferredAuthentications=publickey", "-o", "IdentityFile=" + sshPath(source.dedicatedKey.identityFile)];
	const key = JSON.stringify([source.sshExecutable ?? "ssh", source.host, source.remoteCommand]);
	let pending = identityReads.get(key);
	if (!pending) {
		pending = readOriginalIdentityOptions(source).finally(() => { identityReads.delete(key); });
		identityReads.set(key, pending);
	}
	return pending;
}

async function readOriginalIdentityOptions(source: SshConnection): Promise<readonly string[]> {
	const output = await new Promise<string>((resolve, reject) => {
		execFile(source.sshExecutable ?? "ssh", ["-G", "-T", "-o", "BatchMode=yes", "-o", "ForwardAgent=no", "-o", "StrictHostKeyChecking=yes", source.host, source.remoteCommand], { windowsHide: true, timeout: 5000, killSignal: "SIGKILL", maxBuffer: MAX_FILE_BYTES, env: { ...process.env, LC_ALL: "C", LANG: "C" } }, (error, stdout) => { if (error) reject(invalid()); else resolve(stdout); });
	});
	const profile = new Map<string, string[]>();
	for (const line of output.split(/\r?\n/)) {
		if (!line) continue;
		const space = line.indexOf(" ");
		if (space < 1 || /[\x00-\x1f\x7f]/.test(line)) throw invalid();
		const name = line.slice(0, space).toLowerCase(), value = line.slice(space + 1);
		const values = profile.get(name);
		if (values) values.push(value); else profile.set(name, [value]);
	}
	const single = (name: string): string | undefined => { const values = profile.get(name); if (values && values.length !== 1) throw invalid(); return values?.[0]; };
	const user = single("user"), host = single("hostname"), port = single("port");
	if (!user || !host || !port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw invalid();
	const local = os.userInfo();
	const originalHost = source.host.slice(source.host.lastIndexOf("@") + 1);
	const tokens: Record<string, string | undefined> = { "%": "%", d: local.homedir, h: host, n: originalHost, r: user, u: local.username, i: process.getuid?.().toString(), l: os.hostname(), L: os.hostname().split(".")[0], p: port, k: single("hostkeyalias") ?? originalHost };
	const expand = (value: string): string => {
		const expanded = value.replace(/\$\{([^}]+)\}/g, (_, name: string) => { const found = process.env[name]; if (found === undefined) throw invalid(); return found; }).replace(/%(.?)/g, (_, name: string) => { const found = tokens[name]; if (found === undefined) throw invalid(); return found; });
		if (expanded.includes("${") || /[\x00-\x1f\x7f]/.test(expanded)) throw invalid();
		return expanded;
	};
	const args = ["-F", process.platform === "win32" ? "NUL" : "/dev/null", "-o", `User=${JSON.stringify(user)}`];
	const addPath = (name: string, value: string) => { args.push("-o", `${name}=${JSON.stringify(expand(value).replaceAll("%", "%%"))}`); };
	for (const identity of profile.get("identityfile") ?? ["none"]) addPath("IdentityFile", identity);
	for (const certificate of profile.get("certificatefile") ?? []) addPath("CertificateFile", certificate);
	let agent = single("identityagent") ?? "SSH_AUTH_SOCK";
	if (agent === "SSH_AUTH_SOCK") agent = process.env.SSH_AUTH_SOCK ?? "none";
	else if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(agent)) agent = process.env[agent.slice(1)] ?? "none";
	addPath("IdentityAgent", agent);
	for (const name of identityFields) {
		const value = single(name);
		if (value === undefined) continue;
		if (name === "pkcs11provider" || name === "securitykeyprovider") addPath(name, value);
		else args.push("-o", `${name}=${JSON.stringify(value === "true" ? "yes" : value === "false" ? "no" : value)}`);
	}
	return Object.freeze(args);
}

/** New dials freeze original effective credentials in an empty SSH config: candidate Match host cannot retarget them. */
export async function connectionForPath(source: SshConnection, config: ClientPaths, item: ClientPath): Promise<ClientConnection> {
	try {
		const { files } = await candidateFiles(source, config, item, true);
		const saved = configurations.get(config)!;
		if (readPaused(saved.data)) throw pausedError();
		const identityOptions = await originalIdentityOptions(source);
		assertSnapshot(files);
		if (readPaused(saved.data)) throw pausedError();
		const connection: SshConnection = Object.freeze({ kind: "ssh", host: source.host, remoteCommand: source.remoteCommand, ...(source.sshExecutable === undefined ? {} : { sshExecutable: source.sshExecutable }), candidate: Object.freeze({ id: item.id, ipv4: item.ipv4, port: item.port, knownHostsFile: pinFile(saved.data, saved.approval, item), hostKeyAlias: hostKeyAlias(saved.approval, item) }) });
		connections.set(connection, { files, identityOptions, data: saved.data });
		return connection;
	} catch (error) { if (error instanceof BridgeError && error.code === "CLIENT_PATHS_PAUSED") throw pausedError(); throw invalid(); }
}

/** Cheap synchronous spawn edge: no ACL subprocess, JSON parsing, or SSH-profile evaluation. */
export function validateClientPathConnection(connection: SshConnection): readonly string[] {
	try {
		const prepared = connections.get(connection);
		connections.delete(connection);
		if (!prepared || !connection.candidate) throw invalid();
		assertSnapshot(prepared.files);
		if (readPaused(prepared.data)) throw pausedError();
		return prepared.identityOptions;
	} catch (error) { if (error instanceof BridgeError && error.code === "CLIENT_PATHS_PAUSED") throw pausedError(); throw invalid(); }
}

/** Revokes only candidate authorization. No grant, identity, control, runtime, or active socket is touched. */
export async function disableClientPaths(pluginData: string, acl: ClientPathAclAccess = defaultAclAccess): Promise<void> {
	try {
		try { lstatSync(path.join(path.resolve(pluginData), APPROVAL_FILE)); } catch (error) { if (missing(error)) return; throw error; }
		const data = privateRoot(pluginData);
		await verifySnapshot(acl, privateSnapshot([{ file: data, directory: true }]));
		try { await unlink(path.join(data, APPROVAL_FILE)); } catch (error) { if (!missing(error)) throw error; }
	} catch { throw invalid(); }
}

const WINDOW_MS = 10 * 60 * 1000;
const MAX_SAMPLES = 256;
interface Sample { at: number; rtt?: number }
interface Health { samples: Sample[]; failures: number; retryAt: number; quarantined: boolean }

/** Selection is for probes or an already-disconnected client, never authority to replace a healthy owner. */
export class PathHealth {
	readonly #states = new Map<string, Health>();
	readonly #random: () => number;
	#lastNow = 0;
	constructor(random: () => number = Math.random) { this.#random = random; }
	resetMeasurements(): void {
		for (const state of this.#states.values()) { state.samples.length = 0; state.failures = 0; state.retryAt = 0; }
		this.#lastNow = 0;
	}
	#time(now: number): number {
		if (!Number.isFinite(now) || now < 0) throw new RangeError("Path health requires a finite monotonic time");
		if (now < this.#lastNow) for (const state of this.#states.values()) { state.samples.length = 0; state.retryAt = now + Math.max(0, state.retryAt - this.#lastNow); }
		this.#lastNow = now;
		return now;
	}
	#state(id: string): Health {
		let state = this.#states.get(id);
		if (!state) { state = { samples: [], failures: 0, retryAt: 0, quarantined: false }; this.#states.set(id, state); }
		return state;
	}
	#prune(state: Health, now: number): void {
		let removed = 0;
		while (removed < state.samples.length && state.samples[removed]!.at <= now - WINDOW_MS) removed++;
		if (removed) state.samples.splice(0, removed);
	}
	#sample(state: Health, sample: Sample): void {
		this.#prune(state, sample.at);
		if (state.samples.length === MAX_SAMPLES) state.samples.shift();
		state.samples.push(sample);
	}
	success(id: string, rttMs: number, now: number): void {
		if (!Number.isFinite(rttMs) || rttMs < 0) throw new RangeError("Path RTT must be finite and nonnegative");
		now = this.#time(now);
		const state = this.#state(id);
		if (state.quarantined) return;
		this.#sample(state, { at: now, rtt: rttMs });
		state.failures = 0; state.retryAt = now;
	}
	failure(id: string, now: number, trustError = false): void {
		now = this.#time(now);
		const state = this.#state(id);
		this.#sample(state, { at: now });
		state.quarantined ||= trustError;
		const base = Math.min(300_000, 5000 * 2 ** Math.min(state.failures, 6));
		state.failures = Math.min(state.failures + 1, 7);
		state.retryAt = now + Math.min(300_000, base * (0.8 + 0.4 * this.#random()));
	}
	score(id: string, now: number): number | undefined {
		now = this.#time(now);
		const state = this.#states.get(id);
		if (!state || state.quarantined) return undefined;
		this.#prune(state, now);
		const rtts: number[] = [];
		let jitter = 0;
		for (const sample of state.samples) if (sample.rtt !== undefined) { if (rtts.length) jitter += Math.abs(sample.rtt - rtts[rtts.length - 1]!); rtts.push(sample.rtt); }
		if (rtts.length < 8) return undefined;
		const failures = state.samples.length - rtts.length;
		jitter /= rtts.length - 1;
		rtts.sort((a, b) => a - b);
		return rtts[Math.ceil(rtts.length * 0.9) - 1]! + 2 * jitter + 1000 * failures / state.samples.length;
	}
	choose(paths: readonly ClientPath[], now: number, failedGroup?: string): ClientPath | undefined {
		now = this.#time(now);
		const groupFailures = new Map<string, number>();
		for (const item of paths) {
			const state = this.#states.get(item.id);
			if (state) this.#prune(state, now);
			if (state?.failures && state.samples.length) groupFailures.set(item.group, (groupFailures.get(item.group) ?? 0) + 1);
		}
		let chosen: ClientPath | undefined;
		let chosenGroup = Infinity;
		let chosenScore: number | undefined;
		for (const item of paths) {
			const state = this.#states.get(item.id);
			if (state?.quarantined || state && state.retryAt > now) continue;
			const group = (item.group === failedGroup ? 2 : 0) + ((groupFailures.get(item.group) ?? 0) >= 2 ? 1 : 0);
			const score = this.score(item.id, now);
			const verified = score !== undefined, chosenVerified = chosenScore !== undefined;
			if (!chosen || verified && !chosenVerified || verified === chosenVerified && (group < chosenGroup || group === chosenGroup && (score !== undefined && score < chosenScore! || score === chosenScore && item.priority < chosen.priority))) { chosen = item; chosenGroup = group; chosenScore = score; }
		}
		return chosen;
	}
	nextDelay(paths: readonly ClientPath[], now: number): number {
		now = this.#time(now);
		let delay = Infinity;
		for (const item of paths) {
			const state = this.#states.get(item.id);
			if (!state?.quarantined) delay = Math.min(delay, Math.max(0, (state?.retryAt ?? 0) - now));
		}
		return delay;
	}
}
