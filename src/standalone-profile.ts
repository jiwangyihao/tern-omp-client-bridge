// SPDX-License-Identifier: MPL-2.0
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { loadClientIdentity, protectPrivatePath, writePrivateJson, type ClientIdentity } from "./config.ts";
import { BridgeError } from "./protocol.ts";
import { DeviceDescriptorSchema } from "./schemas.ts";
import { acquireSetupLock, readOptionalJson } from "./setup-state.ts";

const run = promisify(execFile);
const Profile = z.object({
	schema: z.literal(1), device: DeviceDescriptorSchema,
	sshPublicKey: z.string().regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/),
}).strict();
const conflict = () => new BridgeError("PROFILE_CONFLICT", "Use an empty private directory for PUBLIC or restore the original complete profile. No identities were replaced.");

async function keygen(args: string[]): Promise<string> {
	try {
		const result = await run("ssh-keygen", args, { timeout: 10000, maxBuffer: 64 * 1024, windowsHide: true, env: { ...process.env, SSH_ASKPASS_REQUIRE: "never" } });
		return result.stdout;
	} catch {
		throw new BridgeError("SSH_KEY_CHECK", "Check OpenSSH ssh-keygen, the dedicated key and the independently verified known_hosts entry for this host and port.");
	}
}

export function localPath(input: string): string {
	const file = path.resolve(input);
	if (!input || file === path.parse(file).root || /[\x00-\x1f\x7f%]|\$\{/.test(file)) throw new BridgeError("INVALID_PATH", "Use a dedicated local path without SSH expansions.");
	return file;
}

export async function verifyHost(host: string, port: number, knownHosts: string): Promise<void> {
	const hostname = host.split("@").at(-1)!;
	if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}@)?[A-Za-z0-9.:_-]{1,253}$/.test(host)
		|| (!isIP(hostname) && !hostname.split(".").every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))) {
		throw new BridgeError("INVALID_HOST", "Provide a literal [user@]hostname or IP, not a URL or SSH option.");
	}
	const info = await lstat(knownHosts);
	if (!info.isFile() || info.size > 16 * 1024 * 1024 || (process.platform !== "win32" && ((info.mode & 0o022) || (info.uid !== 0 && info.uid !== process.getuid?.())))) {
		throw new BridgeError("INVALID_HOSTS_FILE", "Use a trusted regular known_hosts file that others cannot write.");
	}
	const alias = port === 22 ? hostname : `[${hostname}]:${port}`;
	const output = await keygen(["-F", alias, "-f", knownHosts]);
	if (!output.split(/\r?\n/).some(line => line && !line.startsWith("#") && !line.startsWith("@revoked"))) throw new BridgeError("HOST_NOT_PINNED", "No trusted key for this host and port.");
}

async function checkPrivate(file: string, directory: boolean): Promise<void> {
	const info = await lstat(file);
	if (directory ? !info.isDirectory() : !info.isFile() || info.size > 1024 * 1024) throw conflict();
	if (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077))) throw conflict();
}

async function publicKey(file: string): Promise<string> {
	const output = await keygen(["-y", "-P", "", "-f", file]);
	return Profile.shape.sshPublicKey.parse(output.trim().split(/\s+/).slice(0, 2).join(" "));
}

/** Publish both keys and their public identity together. Never initialize on CONNECT or on a partial restore. */
async function createDevice(stateDir: string, directory: string, name?: string): Promise<void> {
	const stage = await mkdtemp(path.join(stateDir, ".device-"));
	try {
		await protectPrivatePath(stage, true);
		const file = path.join(stage, "id_ed25519");
		await keygen(["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file]);
		await protectPrivatePath(file);
		const { device } = await loadClientIdentity(stage, { name });
		await writePrivateJson(path.join(stage, "profile.json"), { schema: 1, device, sshPublicKey: await publicKey(file) });
		await rename(stage, directory);
	} finally { await rm(stage, { recursive: true, force: true }); }
}

export interface StandaloneDevice {
	identity: ClientIdentity;
	identityFile: string;
	sshPublicKey: string;
	release(): Promise<void>;
}

export async function openDevice(stateDir: string, initialize: boolean, name?: string): Promise<StandaloneDevice> {
	if (initialize) await mkdir(stateDir, { recursive: true, mode: 0o700 });
	await checkPrivate(stateDir, true);
	const directory = path.join(stateDir, "device");
	const entries = await readdir(stateDir);
	if (!entries.includes("device") && (!initialize || entries.length)) throw conflict();
	const release = await acquireSetupLock(path.join(stateDir, "device.lock"));
	try {
		if ((await readdir(stateDir)).every(entry => entry === "device.lock") && initialize && !entries.length) await createDevice(stateDir, directory, name);
		await checkPrivate(directory, true);
		for (const file of ["profile.json", "identity.json", "id_ed25519"]) await checkPrivate(path.join(directory, file), false);
		const profile = Profile.parse(await readOptionalJson(path.join(directory, "profile.json")));
		const identity = await loadClientIdentity(directory, { expectedDeviceId: profile.device.id });
		const identityFile = path.join(directory, "id_ed25519");
		if (profile.device.name !== identity.device.name || (name !== undefined && name !== identity.device.name)
			|| identity.device.platform !== process.platform || identity.device.arch !== process.arch
			|| await publicKey(identityFile) !== profile.sshPublicKey) throw conflict();
		return { identity, identityFile, sshPublicKey: profile.sshPublicKey, release };
	} catch (error) { await release(); throw error; }
}
