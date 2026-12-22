// SPDX-License-Identifier: MPL-2.0
import { adminRequest } from "../../src/admin-socket.ts";
import { ClientResumePlanSchema } from "../../src/route-grant.ts";
import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { packageFiles } from "../../scripts/build.ts";
import { startBroker } from "../../src/broker.ts";
import { BrokerClient } from "../../src/broker-client.ts";
import type { DraftDestination } from "../../src/api.ts";
import { startClientService } from "../../src/client.ts";
import { loadClientIdentity, readEndpoint, writePrivateJson } from "../../src/config.ts";
import type { Endpoint } from "../../src/config.ts";
import { ensureManagedService, ManagedResultSchema, serviceHealth } from "../../src/setup-managed.ts";
import { packageArchive, shellArgument } from "../../src/setup-remote.ts";
import { processExists, readOptionalJson, SetupProgressSchema } from "../../src/setup-state.ts";
import { SetupResultSchema, setupRegistration } from "../../src/setup.ts";
import { inspectSetupPackage } from "../../src/setup-payload.ts";
import { LocalUiStateSchema } from "../../src/schemas.ts";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(packageRoot, "src", "cli.ts");
const roots: string[] = [];
const ownedStates: { kind: "server" | "client"; stateDir: string }[] = [];
const RecordSchema = z.object({ pid: z.number(), ownership: z.literal("managed") });

async function fixture(): Promise<string> {
	const root = await mkdtemp(path.join(os.tmpdir(), "tern setup 'fixture'-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	// Snapshot both registries before awaiting: even a failed hook must never delete a later fixture.
	const states = ownedStates.splice(0).reverse();
	const directories = roots.splice(0);
	const errors: Error[] = [];
	for (const state of states) {
		try {
			const recordFile = path.join(state.stateDir, `${state.kind}.managed.json`);
			const saved = await readOptionalJson(recordFile);
			if (saved === undefined) continue;
			const record = RecordSchema.parse(saved);
			if (!processExists(record.pid)) continue;
			if (record.pid === process.pid) throw new Error("A fixture-owned service unexpectedly identifies the test runner");
			const endpoint = await readEndpoint(path.join(state.stateDir, `${state.kind}.json`));
			if (endpoint.pid !== record.pid) throw new Error("Fixture service ownership changed before teardown");
			const health = await serviceHealth(state.kind, state.stateDir);
			if (health.endpoint.pid !== record.pid || health.endpoint.url !== endpoint.url || health.endpoint.token !== endpoint.token) throw new Error("Fixture service ownership changed during authentication");
			process.kill(record.pid, "SIGTERM");
			const deadline = Date.now() + 5000;
			// Windows SIGTERM terminates the OS process without running JS signal/finally cleanup.
			// POSIX must still remove its record gracefully; neither platform may leave a live listener.
			// Detached OS process exit cannot be advanced by the test runner's fake timers.
			while (Date.now() < deadline && (processExists(record.pid) || (process.platform !== "win32" && await readOptionalJson(recordFile) !== undefined))) await Bun.sleep(20);
			if (processExists(record.pid)) throw new Error(`Managed ${state.kind} did not exit within 5s; retained fixture: ${state.stateDir}`);
			const remaining = await readOptionalJson(recordFile);
			if (process.platform !== "win32" && remaining !== undefined) throw new Error(`Managed ${state.kind} did not remove its record during graceful shutdown; retained fixture: ${state.stateDir}`);
			if (remaining !== undefined && JSON.stringify(remaining) !== JSON.stringify(saved)) throw new Error("Fixture service ownership changed after termination");
			const reachable = await fetch(endpoint.url + (state.kind === "server" ? "/v1/health" : "/v1/state"), {
				headers: { authorization: `Bearer ${endpoint.token}` }, redirect: "error", signal: AbortSignal.timeout(2000),
			}).then(async response => { await response.arrayBuffer(); return true; }, () => false);
			if (reachable) throw new Error(`Managed ${state.kind} endpoint remained reachable after process exit; retained fixture: ${state.stateDir}`);
		} catch (error) { errors.push(error instanceof Error ? error : new Error(String(error))); }
	}
	// Preserve private logs/ownership metadata on failure instead of hiding a live-service defect.
	if (errors.length) throw new AggregateError(errors, "Fixture service teardown failed; state directories were retained for diagnosis");
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
}, 30000);

test("managed server survives initializer EOF, is reused, and authenticates health", async () => {
	const root = await fixture();
	const stateDir = path.join(root, "server");
	ownedStates.push({ kind: "server", stateDir });
	const launch = Bun.spawn([process.execPath, cli, "managed-start", "--kind", "server", "--state-dir", stateDir, "--package-root", packageRoot], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const stdout = new Response(launch.stdout).text();
	const stderr = new Response(launch.stderr).text();
	expect(await launch.exited).toBe(0);
	const first = ManagedResultSchema.parse(JSON.parse(await stdout));
	expect(await stderr).toBe("");
	expect(first).toMatchObject({ reused: false, ownership: "managed", connected: true, sessionReady: false });
	expect(first.pid).not.toBe(launch.pid);
	const endpoint = await readEndpoint(first.controlFile);
	const unauthorized = await fetch(endpoint.url + "/v1/health");
	expect(unauthorized.status).toBe(401);
	await unauthorized.arrayBuffer();
	expect((await serviceHealth("server", stateDir)).connected).toBe(true);
	const second = await ensureManagedService({ kind: "server", stateDir, packageRoot });
	expect(second).toMatchObject({ reused: true, ownership: "managed", pid: first.pid });
	expect((await readEndpoint(first.controlFile)).token).toBe(endpoint.token);
	const recorded = await readFile(path.join(stateDir, "server.managed.json"), "utf8");
	const updatedPackage = path.join(root, "updated source");
	await mkdir(updatedPackage);
	for (const entry of await packageFiles(packageRoot)) {
		const destination = path.join(updatedPackage, entry);
		await mkdir(path.dirname(destination), { recursive: true });
		await cp(path.join(packageRoot, entry), destination);
	}
	const changed = path.join(updatedPackage, "src", "setup.ts");
	await writeFile(changed, (await readFile(changed, "utf8")) + "\n// Fixture update: retained service must not claim this source.\n");
	const retained = await ensureManagedService({ kind: "server", stateDir, packageRoot: updatedPackage });
	expect(retained).toMatchObject({ pid: first.pid, reused: true, upgradeRequired: true, packageRoot: path.resolve(packageRoot) });
	expect(await readFile(path.join(stateDir, "server.managed.json"), "utf8")).toBe(recorded);
}, 60000);

test("half-installed dead service records and original broker locks are repaired", async () => {
	const root = await fixture();
	const stateDir = path.join(root, "server");
	await mkdir(stateDir);
	ownedStates.push({ kind: "server", stateDir });
	const dead = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
	await dead.exited;
	const instance = crypto.randomUUID();
	await writePrivateJson(path.join(stateDir, "server.lock"), { pid: dead.pid, instance });
	await writePrivateJson(path.join(stateDir, "server.service.lock"), { schema: 1, pid: dead.pid, instance });
	await writePrivateJson(path.join(stateDir, "server.managed.json"), { schema: 1, kind: "server", pid: dead.pid, instance, ownership: "managed", startedAt: Date.now() });
	await writePrivateJson(path.join(stateDir, "server.json"), { url: "http://127.0.0.1:1", token: "interrupted-fixture-token", pid: dead.pid });
	const repaired = await ensureManagedService({ kind: "server", stateDir, packageRoot });
	expect(repaired).toMatchObject({ connected: true, ownership: "managed", reused: false });
	expect(repaired.pid).not.toBe(dead.pid);
	expect(await readOptionalJson(path.join(stateDir, "server.lock"))).toMatchObject({ pid: repaired.pid });
}, 60000);

test("existing real signed client is reused without duplicate registration or changing identity", async () => {
	const root = await fixture();
	const serverDir = path.join(root, "server");
	const stateDir = path.join(root, "client");
	const broker = await startBroker({ stateDir: serverDir });
	const identity = await loadClientIdentity(stateDir);
	const client = await startClientService({ stateDir, identity, serverName: "fixture-host", connection: { kind: "loopback", endpoint: broker.endpoint } });
	const api = new BrokerClient({ endpoint: broker.endpoint });
	try {
		await client.waitForConnection(AbortSignal.timeout(15000));
		const reused = await ensureManagedService({ kind: "client", stateDir, packageRoot, host: "fixture-host", remoteCommand: "not invoked for a healthy existing service" });
		expect(reused).toMatchObject({ reused: true, ownership: "existing", pid: process.pid, connected: true, sessionReady: false, deviceId: identity.device.id });
		expect(await loadClientIdentity(stateDir)).toEqual(identity);
		expect(await setupRegistration(serverDir, identity.device.id)).toEqual({ registered: true, deviceId: identity.device.id });
		expect((await api.state("fixture-session")).devices.filter(device => device.online)).toHaveLength(1);
		const destinationReady = Promise.withResolvers<DraftDestination>();
		const claimed = Promise.withResolvers<void>();
		api.openDraft("fixture-session", "fixture-draft", {
			onDestination: value => { if (value) destinationReady.resolve(value); },
			onIntent: intent => { void api.claimIntent(intent.id, intent.sessionId, intent.draftToken, intent.destinationId).then(() => api.finishIntent(intent.id)).then(claimed.resolve, claimed.reject); },
			onError: error => { destinationReady.reject(error); claimed.reject(error); },
		});
		const destination = await destinationReady.promise;
		const receiptResponse = await fetch(client.endpoint.url + "/v1/intents", { method: "POST", headers: { authorization: `Bearer ${client.endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "resolve", viewId: "setup-fixture-pane", destinationId: destination.id }) });
		expect(receiptResponse.ok).toBe(true);
		await receiptResponse.json();
		await claimed.promise;
		const deadline = Date.now() + 5000;
		let ready = await serviceHealth("client", stateDir);
		// This observes a real WebSocket notification and authenticated HTTP state, not a timer-driven mock.
		while (!ready.sessionReady && Date.now() < deadline) { await Bun.sleep(20); ready = await serviceHealth("client", stateDir); }
		expect(ready.sessionReady).toBe(true);
	} finally { api.close(); await client.close(); await broker.close(); }
}, 60000);

test("client maintenance reuses an authenticated reconnecting client without a duplicate launch", async () => {
	const root = await fixture();
	const stateDir = path.join(root, "client");
	const unavailable = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not ready", { status: 503 }) });
	const identity = await loadClientIdentity(stateDir);
	const before = await readFile(path.join(stateDir, "identity.json"), "utf8");
	const client = await startClientService({ stateDir, identity, serverName: "fixture-host", connection: { kind: "loopback", endpoint: { url: `http://127.0.0.1:${unavailable.port}`, token: "synthetic-unavailable-broker" } } });
	try {
		const maintained = await ensureManagedService({ kind: "client", stateDir, packageRoot, host: "fixture-host", remoteCommand: "must not launch a second client", expectedDeviceId: identity.device.id, clientMaintenance: "update" });
		expect(maintained).toMatchObject({ pid: process.pid, reused: true, ownership: "existing", connected: false, sessionReady: false, upgradeRequired: true, deviceId: identity.device.id });
		expect((await readEndpoint(maintained.controlFile)).token).toBe(client.endpoint.token);
		expect(await readFile(path.join(stateDir, "identity.json"), "utf8")).toBe(before);
		expect((await serviceHealth("client", stateDir)).connected).toBe(false);
	} finally { await client.close(); await unavailable.stop(true); }
}, 15000);

test("manual broker restart replaces only the dead observational record after authenticated reuse", async () => {
	const root = await fixture();
	const previous = Bun.spawn([process.execPath, cli, "server", "--state-dir", root], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const diagnostics = new Response(previous.stderr).text();
	const reader = previous.stdout.getReader();
	let replacement: { endpoint: Endpoint; close(): Promise<void> } | undefined;
	try {
		let output = "";
		while (!output.includes("\n")) {
			const next = await reader.read();
			if (next.done) throw new Error("Foreground fixture exited before readiness");
			output += new TextDecoder().decode(next.value);
		}
		expect(JSON.parse(output.trim()).kind).toBe("broker-ready");
		const observed = await ensureManagedService({ kind: "server", stateDir: root, packageRoot });
		expect(observed).toMatchObject({ pid: previous.pid, ownership: "existing", reused: true });
		const oldRecord = z.object({ instance: z.string() }).parse(await readOptionalJson(path.join(root, "server.managed.json")));
		previous.stdin.end();
		expect(await previous.exited).toBe(0);
		expect(await diagnostics).toBe("");
		// Simulate an old owner's retained version claims as well as its observed PID.
		await writePrivateJson(path.join(root, "server.managed.json"), { schema: 1, kind: "server", pid: previous.pid, instance: oldRecord.instance, ownership: "managed", startedAt: 1, packageRoot: "/retired/package", runtime: "/retired/bun", packageDigest: "0".repeat(64) });
		replacement = await startBroker({ stateDir: root });
		const endpoint = replacement.endpoint;
		const reused = await ensureManagedService({ kind: "server", stateDir: root, packageRoot });
		expect(reused).toMatchObject({ pid: process.pid, ownership: "existing", reused: true, connected: true, upgradeRequired: false });
		expect(reused.packageRoot).toBeUndefined();
		expect(reused.runtime).toBeUndefined();
		expect(reused.packageDigest).toBeUndefined();
		expect((await readEndpoint(path.join(root, "server.json"))).token).toBe(endpoint.token);
		const current = z.object({ instance: z.string(), pid: z.number(), ownership: z.string() }).parse(await readOptionalJson(path.join(root, "server.managed.json")));
		expect(current).toMatchObject({ pid: process.pid, ownership: "existing" });
		expect(current.instance).not.toBe(oldRecord.instance);
	} finally {
		reader.releaseLock();
		if (previous.exitCode === null) previous.stdin.end();
		await previous.exited;
		await replacement?.close();
	}
}, 60000);

test("failed authentication never replaces a live service or signals its PID", async () => {
	const root = await fixture();
	const broker = await startBroker({ stateDir: root });
	try {
		await writePrivateJson(path.join(root, "server.json"), { ...broker.endpoint, token: "wrong-fixture-token" });
		await expect(ensureManagedService({ kind: "server", stateDir: root, packageRoot })).rejects.toMatchObject({ code: "SERVICE_BUSY" });
		expect((await fetch(broker.endpoint.url + "/v1/health", { headers: { authorization: `Bearer ${broker.endpoint.token}` } })).status).toBe(200);
		expect(await readOptionalJson(path.join(root, "server.managed.json"))).toBeUndefined();
	} finally { await broker.close(); }
});

async function localSshFixture(root: string, packageRoot = fileURLToPath(new URL("../../", import.meta.url))) {
	const data = path.join(root, "plugin data");
	const remoteRoot = path.join(root, "agent state");
	const agentDir = path.join(root, "native agent");
	const ternDir = path.join(root, "native tern");
	const bin = path.join(root, "bin");
	await mkdir(bin); await mkdir(data);
	// This native executable is only a discovery fixture; isolated installation
	// never runs Tern plugin reload or contacts a user's Tern daemon.
	const ternExecutable = path.join(bin, "tern");
	await symlink(process.execPath, ternExecutable);
	// Use the real project-pinned host, as the packaging tests do. The user's
	// independently upgraded global OMP/runtime is not this isolated fixture.
	const ompCli = path.join(packageRoot, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
	await writeFile(path.join(bin, "omp"), `#!/bin/sh\nexec ${shellArgument(process.execPath)} ${shellArgument(ompCli)} "$@"\n`, { mode: 0o700 });
	// Transport-only fixture: all remote commands, installers, brokers, relays and signatures are real.
	// It never connects to an SSH host and has no production backend flag or test bypass in src/.
	await writeFile(path.join(bin, "ssh"), `#!/bin/sh
if test "$1" = -V; then printf 'OpenSSH test transport\\n' >&2; exit 0; fi
batch=no
forward=no
strict=no
for arg do
 case "$arg" in BatchMode=yes) batch=yes;; ForwardAgent=no) forward=yes;; StrictHostKeyChecking=yes) strict=yes;; esac
 command=$arg
done
test "$batch:$forward:$strict" = yes:yes:yes || exit 91
exec sh -c "$command"
`, { mode: 0o700 });
	const source = await packageArchive(packageRoot, data, path.join(data, "setup.log"));
	const release = path.join(remoteRoot, "installation", "packages", source.digest);
	await mkdir(release, { recursive: true });
	for (const entry of await packageFiles(packageRoot)) {
		const destination = path.join(release, entry);
		await mkdir(path.dirname(destination), { recursive: true });
		await cp(path.join(packageRoot, entry), destination);
	}
	// Dependencies already installed by the test runner are reused, keeping regression offline.
	await symlink(path.join(packageRoot, "node_modules"), path.join(release, "node_modules"), "dir");
	await writePrivateJson(path.join(release, ".setup-package.json"), { schema: 1, digest: source.digest });
	const home = path.join(root, "remote home");
	await mkdir(home);
	const env = { ...process.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter), HOME: home, TERN_OMP_BRIDGE_HOME: path.join(root, "unused-default-state"), PI_CODING_AGENT_DIR: path.join(root, "unused-default-agent"), TERN_CONFIG_DIR: path.join(root, "unused-default-tern") };
	ownedStates.push({ kind: "server", stateDir: remoteRoot }, { kind: "client", stateDir: path.join(data, "bridge") });
	async function run(clientExecutable?: string) {
		const args = [process.execPath, path.join(packageRoot, "src/cli.ts"), "setup", "--host", "fixture-host", "--plugin-data", data, "--package-root", packageRoot, "--remote-root", remoteRoot, "--agent-dir", agentDir, "--tern-dir", ternDir];
		if (clientExecutable) args.push("--tern-executable", clientExecutable);
		const child = Bun.spawn(args, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const stdout = new Response(child.stdout).text();
		const stderr = new Response(child.stderr).text();
		return { code: await child.exited, stdout: await stdout, stderr: await stderr };
	}
	return { data, remoteRoot, agentDir, ternDir, release, ternExecutable, env, run };
}

test.skipIf(process.platform !== "linux").each([false, true])("reviewed cutover preserves old Eval and restores actual owner (launch failure: %p)", async fail => {
	const root = await fixture();
	const f = await localSshFixture(root, process.env.BRIDGE_TEST_PREVIOUS_PACKAGE);
	const setup = await f.run();
	expect(setup.code, setup.stderr).toBe(0);
	const { client } = SetupResultSchema.parse(JSON.parse(setup.stdout));
	const approval = await readFile(path.join(f.data, "client-resume.json"), "utf8");
	const plan = ClientResumePlanSchema.parse(JSON.parse(approval));
	const identity = await readFile(path.join(plan.stateDir, "identity.json"));
	const broker = await readFile(path.join(f.remoteRoot, "server.managed.json"));
	const stage = path.join(root, "candidate");
	for (const file of await packageFiles(packageRoot)) {
		await mkdir(path.dirname(path.join(stage, file)), { recursive: true });
		await cp(path.join(packageRoot, file), path.join(stage, file));
	}
	if (!process.env.BRIDGE_TEST_PREVIOUS_PACKAGE) await writeFile(path.join(stage, "README.md"), "different complete release");
	if (fail) {
		const entry = path.join(stage, "src/client.ts");
		await writeFile(entry, await readFile(entry, "utf8") + '\nif (process.argv[2] === "managed-service") throw new Error("Candidate startup fault");\n');
	}
	const { digest } = await inspectSetupPackage(stage);
	const candidate = path.join(f.data, "installation", "packages", digest);
	await mkdir(path.dirname(candidate), { recursive: true });
	await rename(stage, candidate);
	await symlink(path.join(packageRoot, "node_modules"), path.join(candidate, "node_modules"), "dir");
	await writePrivateJson(path.join(candidate, ".bridge-installation.json"), { schema: 1, source: digest, runtime: `${process.platform}-${process.arch}` });
	const current = path.join(f.data, "installation", "current.json");
	await writePrivateJson(current, { schema: 1, fingerprint: "a".repeat(64) });
	async function invoke(action: string, pid: number, from: string, expected = 0, id = plan.deviceId) {
		const child = Bun.spawn([process.execPath, path.join(candidate, "scripts/cutover-client.ts"), action, f.data, digest, String(pid), from, id], { env: f.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		expect(code, stderr).toBe(expected);
		return expected === 1 ? undefined : JSON.parse(stdout);
	}
	await invoke("apply", client.pid, "a".repeat(64), 1);
	await invoke("apply", process.pid, plan.packageDigest, 1);
	await invoke("apply", client.pid, plan.packageDigest, 1, "client_" + "0".repeat(32));
	const contextId = `admin-exec:${crypto.randomUUID()}`;
	const evaluate = (code: string) => adminRequest(f.remoteRoot, { op: "client.execute", clientId: plan.deviceId, contextId, tool: "eval", params: { language: "js", code } }, AbortSignal.timeout(20000));
	expect(JSON.stringify(await evaluate("globalThis.retained = 912; print(globalThis.retained)"))).toContain("912");
	expect(await invoke("check", client.pid, plan.packageDigest, 3)).toMatchObject({ status: "busy", proof: { eval: true, digest } });
	await invoke("apply", client.pid, plan.packageDigest, 1);
	expect((await serviceHealth("client", plan.stateDir)).endpoint.pid).toBe(client.pid);
	expect(await readOptionalJson(current)).toMatchObject({ fingerprint: "a".repeat(64) });
	expect(JSON.stringify(await evaluate("print(globalThis.retained + 1)"))).toContain("913");
	await adminRequest(f.remoteRoot, { op: "client.context.close", clientId: plan.deviceId, contextId }, AbortSignal.timeout(15000));
	expect(await invoke("check", client.pid, plan.packageDigest)).toMatchObject({ status: "eligible", pid: client.pid, proof: { eval: true, digest } });
	expect(await readOptionalJson(current)).toMatchObject({ fingerprint: "a".repeat(64) });
	const applied = await invoke("apply", client.pid, plan.packageDigest, fail ? 2 : 0);
	expect(applied.pid).not.toBe(client.pid);
	if (!fail) {
		expect(applied).toMatchObject({ status: "applied", packageDigest: digest, runtimeProof: { eval: true, workerPath: path.join(candidate, "src/runtime/worker.ts"), bunPath: process.execPath } });
		expect(await readOptionalJson(current)).toMatchObject({ fingerprint: digest });
		const proof = await evaluate(`import p from "node:process"; import { readFileSync } from "node:fs";
			print(readFileSync("/proc/" + p.ppid + "/cmdline", "utf8"));
			print(readFileSync("/proc/" + p.ppid + "/status", "utf8").match(/^PPid:.*$/m)[0]);`);
		expect(JSON.stringify(proof)).toContain(path.join(candidate, "src/runtime/worker.ts"));
		expect(JSON.stringify(proof)).toContain(`PPid:\\t${applied.pid}`);
		await invoke("rollback", applied.pid, digest, 1);
		expect(await readOptionalJson(current)).toMatchObject({ fingerprint: digest });
		await adminRequest(f.remoteRoot, { op: "client.context.close", clientId: plan.deviceId, contextId }, AbortSignal.timeout(15000));
	}
	const restored = fail ? applied : await invoke("rollback", applied.pid, digest);
	expect(restored).toMatchObject({ status: "restored", packageDigest: plan.packageDigest, serverInstance: applied.serverInstance });
	expect(await readOptionalJson(current)).toMatchObject({ fingerprint: plan.packageDigest });
	if (!fail) {
		const journal = path.join(f.data, "client-cutover.json");
		const receipt = JSON.parse(await readFile(journal, "utf8"));
		await writePrivateJson(journal, { ...receipt, activeDigest: null });
		expect(JSON.stringify(await evaluate("globalThis.retained = 914; print(globalThis.retained)"))).toContain("914");
		await invoke("recover", process.pid, plan.packageDigest, 1);
		expect(await readOptionalJson(journal)).toMatchObject({ activeDigest: null });
		expect(await invoke("recover", restored.pid, plan.packageDigest)).toMatchObject({ status: "restored", pid: restored.pid, instance: restored.instance, serverInstance: restored.serverInstance });
		expect(await readOptionalJson(journal)).toEqual(receipt);
		expect(JSON.stringify(await evaluate("print(globalThis.retained + 1)"))).toContain("915");
		await adminRequest(f.remoteRoot, { op: "client.context.close", clientId: plan.deviceId, contextId }, AbortSignal.timeout(15000));
	}
	expect(await readFile(path.join(f.data, "client-resume.json"), "utf8")).toBe(approval);
	expect(await readFile(path.join(plan.stateDir, "identity.json"))).toEqual(identity);
	expect(await readFile(path.join(f.remoteRoot, "server.managed.json"))).toEqual(broker);
}, 120000);

test.skipIf(process.platform === "win32")("failed automatic client update restores the prior package without rewriting approval", async () => {
	// Detached OS processes perform real SSH/WebSocket registration; a fake clock cannot advance it.
	const root = await fixture();
	const f = await localSshFixture(root);
	const setupRun = await f.run();
	expect(setupRun.code, setupRun.stderr).toBe(0);
	const installed = SetupResultSchema.parse(JSON.parse(setupRun.stdout));
	const approval = await readFile(path.join(f.data, "client-resume.json"), "utf8");
	const identity = await readFile(path.join(installed.client.stateDir, "identity.json"), "utf8");
	const broker = await readFile(path.join(f.remoteRoot, "server.managed.json"), "utf8");
	const stage = path.join(root, "candidate source");
	for (const entry of await packageFiles(packageRoot)) {
		const destination = path.join(stage, entry);
		await mkdir(path.dirname(destination), { recursive: true });
		await cp(path.join(packageRoot, entry), destination);
	}
	const entry = path.join(stage, "src", "client.ts");
	await writeFile(entry, (await readFile(entry, "utf8")) + '\nif (process.argv[2] === "managed-service") throw new Error("Synthetic candidate refuses detached startup");\n');
	const snapshot = await inspectSetupPackage(stage);
	const candidate = path.join(f.data, "installation", "packages", snapshot.digest);
	await mkdir(path.dirname(candidate), { recursive: true });
	await rename(stage, candidate);
	await symlink(path.join(packageRoot, "node_modules"), path.join(candidate, "node_modules"), "dir");
	await writePrivateJson(path.join(candidate, ".bridge-installation.json"), { schema: 1, source: snapshot.digest, runtime: `${process.platform}-${process.arch}` });
	async function maintain() {
		const child = Bun.spawn([process.execPath, path.join(candidate, "src", "cli.ts"), "resume-client", "--plugin-data", f.data], { env: f.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60000 });
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		expect(code, stderr).toBe(0);
		return z.object({ kind: z.literal("client-resumed"), pid: z.number(), packageRoot: z.string(), upgradeRequired: z.boolean() }).parse(JSON.parse(stdout));
	}
	const restored = await maintain();
	expect(restored.packageRoot).toBe(path.resolve(packageRoot));
	expect(restored.upgradeRequired).toBe(true);
	expect(restored.pid).not.toBe(installed.client.pid);
	const deadline = Date.now() + 10000;
	while (!(await serviceHealth("client", installed.client.stateDir)).connected && Date.now() < deadline) await Bun.sleep(20);
	expect((await serviceHealth("client", installed.client.stateDir)).connected).toBe(true);
	const retained = await maintain();
	expect(retained.pid).toBe(restored.pid);
	expect(retained.upgradeRequired).toBe(true);
	expect(await readFile(path.join(f.data, "client-resume.json"), "utf8")).toBe(approval);
	expect(await readFile(path.join(installed.client.stateDir, "identity.json"), "utf8")).toBe(identity);
	expect(await readFile(path.join(f.remoteRoot, "server.managed.json"), "utf8")).toBe(broker);
}, 180000);

test.skipIf(process.platform === "win32")("first and repeat plugin setup stage real code, preserve identity/config and await an actual OMP session", async () => {
	const fixtureState = await localSshFixture(await fixture());
	await writeFile(path.join(fixtureState.data, "config.json"), JSON.stringify({ preserved: "untouched" }));
	const clientExecutable = path.join(fixtureState.data, "client CLI with spaces");
	await symlink(process.execPath, clientExecutable);
	const firstRun = await fixtureState.run(clientExecutable);
	const failureLog = firstRun.code === 0 ? firstRun.stderr : await readFile(path.join(fixtureState.data, "setup.log"), "utf8").catch(() => firstRun.stderr);
	expect(firstRun.code, failureLog).toBe(0);
	expect(firstRun.stderr).toBe("");
	const first = SetupResultSchema.parse(JSON.parse(firstRun.stdout));
	expect(first).toMatchObject({ status: "awaiting_session", client: { reused: false, ownership: "managed", connected: true, sessionReady: false }, remote: { root: fixtureState.remoteRoot, pluginReload: "isolated", broker: { reused: false } } });
	const firstIdentity = await readFile(path.join(fixtureState.data, "bridge", "identity.json"), "utf8");
	expect(JSON.parse(firstIdentity).device).not.toHaveProperty("capabilities");
	const resumeFile = path.join(fixtureState.data, "client-resume.json");
	const resume = ClientResumePlanSchema.parse(await readOptionalJson(resumeFile));
	if (first.client.deviceId === undefined) throw new Error("Registered client did not return its device identity");
	expect(resume).toEqual({ schema: 1, kind: "client-resume", host: "fixture-host", stateDir: first.client.stateDir, controlFile: first.controlFile, packageRoot: path.resolve(packageRoot), runtime: process.execPath, deviceId: first.client.deviceId, packageDigest: (await inspectSetupPackage(packageRoot)).digest, remoteCommand: [first.remote.runtime, path.join(first.remote.packageRoot, "src", "cli.ts"), "relay", "--state-dir", fixtureState.remoteRoot].map(shellArgument).join(" ") });
	expect((await stat(resumeFile)).mode & 0o777).toBe(0o600);
	expect(JSON.stringify(resume)).not.toMatch(/privateKey|password|token/i);
	const configFile = path.join(fixtureState.data, "config.json");
	const savedConfig = JSON.parse(await readFile(configFile, "utf8"));
	expect(savedConfig).not.toHaveProperty("ternPaneSocket");
	await writePrivateJson(configFile, { ...savedConfig, nested: { retained: true }, ternPaneSocket: "obsolete malformed route" });
	const hostConfig = JSON.parse(await readFile(first.remote.ternConfig, "utf8"));
	await writePrivateJson(first.remote.ternConfig, { ...hostConfig, hostSetting: { retained: true }, ternPaneSocket: "obsolete host route" });
	const secondRun = await fixtureState.run();
	expect(secondRun.code).toBe(0);
	const second = SetupResultSchema.parse(JSON.parse(secondRun.stdout));
	expect(second.client).toMatchObject({ reused: true, pid: first.client.pid, deviceId: first.client.deviceId });
	expect(second.controlFile).toBe(first.controlFile);
	expect(second.remote.broker).toMatchObject({ reused: true, pid: first.remote.broker.pid });
	expect(await readFile(path.join(fixtureState.data, "bridge", "identity.json"), "utf8")).toBe(firstIdentity);
	expect(await readOptionalJson(resumeFile)).toEqual(resume);
	expect(JSON.parse(await readFile(configFile, "utf8"))).toEqual({ preserved: "untouched", nested: { retained: true }, controlFile: first.controlFile, ternExecutable: clientExecutable });
	expect(JSON.parse(await readFile(first.remote.ternConfig, "utf8"))).toEqual({ ...hostConfig, hostSetting: { retained: true } });
	const progress = SetupProgressSchema.parse(JSON.parse(await readFile(path.join(fixtureState.data, "setup-state.json"), "utf8")));
	expect(progress).toMatchObject({ status: "awaiting_session", controlFile: first.controlFile });
	expect(JSON.stringify(progress)).not.toContain("privateKey");
	expect(first.remote.ompLoader.startsWith(fixtureState.agentDir)).toBe(true);
	expect(first.remote.ternPlugin.startsWith(fixtureState.ternDir)).toBe(true);
}, 180000);

test.skipIf(process.platform === "win32")("failed native installation keeps config untouched and the same setup repairs the partial installation", async () => {
	const fixtureState = await localSshFixture(await fixture());
	const extension = path.join(fixtureState.agentDir, "extensions", "tern-omp-client-bridge");
	await mkdir(extension, { recursive: true });
	await writeFile(path.join(extension, "index.ts"), "// unrelated fixture loader\n");
	const savedConfig = { preserved: "untouched", ternPaneSocket: "obsolete malformed route" };
	await writeFile(path.join(fixtureState.data, "config.json"), JSON.stringify(savedConfig));
	const failed = await fixtureState.run();
	expect(failed.code).not.toBe(0);
	expect(failed.stdout).toBe("");
	expect(JSON.parse(await readFile(path.join(fixtureState.data, "config.json"), "utf8"))).toEqual(savedConfig);
	expect(await readOptionalJson(path.join(fixtureState.data, "client-resume.json"))).toBeUndefined();
	expect(SetupProgressSchema.parse(JSON.parse(await readFile(path.join(fixtureState.data, "setup-state.json"), "utf8"))).status).toBe("failed");
	expect(await readFile(path.join(extension, "index.ts"), "utf8")).toBe("// unrelated fixture loader\n");
	await rm(path.join(extension, "index.ts"));
	const repaired = await fixtureState.run();
	expect(repaired.code).toBe(0);
	expect(SetupResultSchema.parse(JSON.parse(repaired.stdout)).status).toBe("awaiting_session");
	expect(JSON.parse(await readFile(path.join(fixtureState.data, "config.json"), "utf8"))).not.toHaveProperty("ternPaneSocket");
}, 180000);

test.skipIf(process.platform === "win32")("a cached release marker cannot hide modified published documentation", async () => {
	const fixtureState = await localSshFixture(await fixture());
	const readme = path.join(fixtureState.release, "README.md");
	expect(await readFile(readme, "utf8")).toBe(await readFile(path.join(packageRoot, "README.md"), "utf8"));
	await writeFile(readme, "Changed after publication; the cached marker is now stale.\n");
	const failed = await fixtureState.run();
	expect(failed.code).not.toBe(0);
	expect(failed.stdout).toBe("");
	expect(await readOptionalJson(path.join(fixtureState.data, "config.json"))).toBeUndefined();
	expect(await readFile(path.join(fixtureState.data, "setup.log"), "utf8")).toContain("source integrity conflict");
	expect(await readFile(readme, "utf8")).toBe("Changed after publication; the cached marker is now stale.\n");
	expect(SetupProgressSchema.parse(JSON.parse(await readFile(path.join(fixtureState.data, "setup-state.json"), "utf8"))).status).toBe("failed");
}, 180000);

test.skipIf(process.platform === "win32")("consented recovery after clean client stop preserves identity, broker and session binding across concurrent windows", async () => {
	const f = await localSshFixture(await fixture());
	const setupRun = await f.run();
	expect(setupRun.code, setupRun.stderr).toBe(0);
	const installed = SetupResultSchema.parse(JSON.parse(setupRun.stdout));
	const stateDir = installed.client.stateDir;
	const planFile = path.join(f.data, "client-resume.json");
	const plan = await readFile(planFile, "utf8");
	const config = await readFile(path.join(f.data, "config.json"), "utf8");
	const identity = await readFile(path.join(stateDir, "identity.json"), "utf8");
	const brokerRecord = await readFile(path.join(f.remoteRoot, "server.managed.json"), "utf8");
	const brokerEndpoint = await readEndpoint(path.join(f.remoteRoot, "server.json"));
	const setupLog = await readFile(path.join(f.data, "setup.log"), "utf8");
	const api = new BrokerClient({ endpoint: brokerEndpoint });
	const sessionId = "reboot-existing-session";
	let endpoint = await readEndpoint(installed.controlFile);
	async function resume() {
		const child = Bun.spawn([process.execPath, cli, "resume-client", "--plugin-data", f.data], { env: f.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const stdout = new Response(child.stdout).text();
		const stderr = new Response(child.stderr).text();
		return { code: await child.exited, stdout: await stdout, stderr: await stderr };
	}
	const destinationReady = Promise.withResolvers<DraftDestination>();
	const completed = new Map<string, string | undefined>();
	api.openDraft(sessionId, "reboot-existing-draft", {
		onDestination: destination => { if (destination) destinationReady.resolve(destination); },
		onIntent: intent => { void api.claimIntent(intent.id, intent.sessionId, intent.draftToken, intent.destinationId).then(() => api.finishIntent(intent.id)).then(() => { completed.set(intent.id, undefined); }, error => { completed.set(intent.id, String(error)); }); },
		onError: destinationReady.reject,
	});
	async function intent(body: unknown) {
		const response = await fetch(endpoint.url + "/v1/intents", { method: "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
		expect(response.ok).toBe(true);
		const receipt = z.object({ id: z.string() }).parse(await response.json());
		const deadline = Date.now() + 10000;
		// Real broker HTTP/WebSocket delivery occurs in another process; fake timers cannot advance it.
		while (!completed.has(receipt.id) && Date.now() < deadline) await Bun.sleep(20);
		expect(completed.has(receipt.id)).toBe(true);
		expect(completed.get(receipt.id)).toBeUndefined();
	}
	async function resolveViewer(destinationId: string) {
		await intent({ kind: "resolve", viewId: "reboot-pane", destinationId });
		// Poll the detached client's actual state, not a timer-driven readiness stub.
		const deadline = Date.now() + 10000;
		for (;;) {
			const state = LocalUiStateSchema.parse(await (await fetch(endpoint.url + "/v1/state", { headers: { authorization: `Bearer ${endpoint.token}` } })).json());
			const view = state.views["reboot-pane"];
			if (view?.sessionId === sessionId && view.resolveIntentId) return view;
			if (Date.now() >= deadline) throw new Error("The resumed viewer did not resolve the existing draft");
			await Bun.sleep(20);
		}
	}
	try {
		const destination = await destinationReady.promise;
		const view = await resolveViewer(destination.id);
		await intent({ kind: "bind", viewId: view.viewId, sessionId: view.sessionId, draftToken: view.draftToken, clientIds: [installed.client.deviceId], expectedRevision: 0 });
		const before = await api.state(sessionId);
		expect(before.binding.revision).toBe(1);
		expect(before.binding.clientIds).toEqual([installed.client.deviceId!]);
		const ownership = RecordSchema.parse(await readOptionalJson(path.join(stateDir, "client.managed.json")));
		expect(ownership.pid).toBe(endpoint.pid!);
		expect((await serviceHealth("client", stateDir)).endpoint.pid).toBe(ownership.pid);
		process.kill(ownership.pid, "SIGTERM");
		const deadline = Date.now() + 10000;
		// OS process exit and its asynchronous metadata cleanup cannot use the runner's fake clock.
		while (Date.now() < deadline && (processExists(ownership.pid) || await readOptionalJson(installed.controlFile) !== undefined || await readOptionalJson(path.join(stateDir, "client.managed.json")) !== undefined)) await Bun.sleep(20);
		expect(processExists(ownership.pid)).toBe(false);
		expect(await readOptionalJson(installed.controlFile)).toBeUndefined();
		expect(await readOptionalJson(path.join(stateDir, "client.managed.json"))).toBeUndefined();
		expect(await readFile(planFile, "utf8")).toBe(plan);
		expect((await api.state(sessionId)).binding).toEqual(before.binding);
		const attempts = await Promise.all([resume(), resume()]);
		const successful = attempts.filter(result => result.code === 0);
		expect(successful.length).toBeGreaterThanOrEqual(1);
		for (const result of attempts.filter(result => result.code !== 0)) expect(result.stderr).toContain("SETUP_BUSY");
		const resumed = successful.map(result => {
			const raw = z.object({ kind: z.literal("client-resumed") }).passthrough().parse(JSON.parse(result.stdout));
			return ManagedResultSchema.parse({ ...raw, kind: "client" });
		});
		expect(new Set(resumed.map(result => result.pid)).size).toBe(1);
		expect(resumed.filter(result => !result.reused)).toHaveLength(1);
		expect(resumed[0]!.pid).not.toBe(ownership.pid);
		expect(resumed[0]).toMatchObject({ deviceId: installed.client.deviceId, sessionReady: false, ownership: "managed" });
		endpoint = await readEndpoint(installed.controlFile);
		expect(endpoint.token).not.toBeUndefined();
		const reused = await resume();
		expect(reused.code, reused.stderr).toBe(0);
		expect(JSON.parse(reused.stdout)).toMatchObject({ kind: "client-resumed", reused: true, pid: resumed[0]!.pid, deviceId: installed.client.deviceId });
		// The resumed process registers asynchronously over real IPC, outside this test runner's clock.
		const registrationDeadline = Date.now() + 10000;
		while (!(await serviceHealth("client", stateDir)).connected && Date.now() < registrationDeadline) await Bun.sleep(20);
		expect((await serviceHealth("client", stateDir)).connected).toBe(true);
		const restored = await api.state(sessionId);
		expect(restored.serverInstance).toBe(before.serverInstance);
		expect(restored.binding).toEqual(before.binding);
		expect(restored.devices.filter(device => device.online).map(device => device.id)).toEqual([installed.client.deviceId!]);
		expect((await api.state("new-unbound-session")).binding.revision).toBe(0);
		await resolveViewer(destination.id);
		expect((await serviceHealth("client", stateDir)).sessionReady).toBe(true);
		expect((await api.state(sessionId)).binding).toEqual(before.binding);
		// A conflicting live owner is never killed, retargeted or overwritten by recovery.
		const recordFile = path.join(stateDir, "client.managed.json");
		const record = z.record(z.string(), z.unknown()).parse(await readOptionalJson(recordFile));
		try {
			await writePrivateJson(recordFile, { ...record, host: "different-host" });
			const hostConflict = await resume();
			expect(hostConflict.code).not.toBe(0);
			expect(hostConflict.stderr).toContain("SERVICE_HOST_CONFLICT");
			expect(processExists(resumed[0]!.pid)).toBe(true);
		} finally { await writePrivateJson(recordFile, record); }
		try {
			await writePrivateJson(installed.controlFile, { ...endpoint, token: "incorrect-private-fixture-token" });
			const unavailable = await resume();
			expect(unavailable.code).not.toBe(0);
			expect(unavailable.stderr).toContain("SERVICE_BUSY");
			expect(unavailable.stderr).not.toContain("incorrect-private-fixture-token");
			expect(processExists(resumed[0]!.pid)).toBe(true);
		} finally { await writePrivateJson(installed.controlFile, endpoint); }
		expect(await readFile(path.join(stateDir, "identity.json"), "utf8")).toBe(identity);
		expect(await readFile(planFile, "utf8")).toBe(plan);
		expect(await readFile(path.join(f.data, "config.json"), "utf8")).toBe(config);
		expect(await readFile(path.join(f.remoteRoot, "server.managed.json"), "utf8")).toBe(brokerRecord);
		expect(await readEndpoint(path.join(f.remoteRoot, "server.json"))).toEqual(brokerEndpoint);
		expect(await readFile(path.join(f.data, "setup.log"), "utf8")).toBe(setupLog);
	} finally { api.close(); }
}, 180000);

test("managed-service CLI never generates an identity removed between launcher validation and detached startup", async () => {
	const stateDir = await fixture();
	const identity = await loadClientIdentity(stateDir);
	await loadClientIdentity(stateDir, { expectedDeviceId: identity.device.id });
	await rm(path.join(stateDir, "identity.json"));
	const child = Bun.spawn([process.execPath, cli, "managed-service", "--kind", "client", "--state-dir", stateDir, "--package-root", packageRoot, "--host", "fixture-host", "--remote-command", "must-not-execute", "--expected-device-id", identity.device.id], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const stdout = new Response(child.stdout).text();
	const stderr = new Response(child.stderr).text();
	expect(await child.exited).not.toBe(0);
	expect(await stdout).toBe("");
	expect(await stderr).toContain("CLIENT_IDENTITY_REQUIRED");
	expect(await readOptionalJson(path.join(stateDir, "identity.json"))).toBeUndefined();
	expect(await readOptionalJson(path.join(stateDir, "client.json"))).toBeUndefined();
	expect(await readOptionalJson(path.join(stateDir, "client.managed.json"))).toBeUndefined();
}, 15000);

test.skipIf(process.platform === "win32")("resume-client rejects changed approved package contents before starting any client", async () => {
	const root = await fixture();
	const release = path.join(root, "approved package");
	await mkdir(release);
	for (const entry of await packageFiles(packageRoot)) {
		const destination = path.join(release, entry);
		await mkdir(path.dirname(destination), { recursive: true });
		await cp(path.join(packageRoot, entry), destination);
	}
	await symlink(path.join(packageRoot, "node_modules"), path.join(release, "node_modules"), "dir");
	const data = path.join(root, "plugin data");
	const stateDir = path.join(data, "bridge");
	const identity = await loadClientIdentity(stateDir);
	const controlFile = path.join(stateDir, "client.json");
	const plan = { schema: 1, kind: "client-resume", host: "fixture-host", remoteCommand: "must-not-execute", stateDir, controlFile, packageRoot: release, runtime: process.execPath, deviceId: identity.device.id, packageDigest: (await inspectSetupPackage(release)).digest };
	await writePrivateJson(path.join(data, "config.json"), { controlFile });
	await writePrivateJson(path.join(data, "client-resume.json"), plan);
	await writeFile(path.join(release, "README.md"), "Changed after the setup approval.\n");
	const child = Bun.spawn([process.execPath, path.join(release, "src", "cli.ts"), "resume-client", "--plugin-data", data], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const stdout = new Response(child.stdout).text();
	const stderr = new Response(child.stderr).text();
	expect(await child.exited).not.toBe(0);
	expect(await stdout).toBe("");
	expect(await stderr).toContain("CLIENT_RESUME_PACKAGE_CONFLICT");
	expect(await readOptionalJson(controlFile)).toBeUndefined();
	expect(await readOptionalJson(path.join(stateDir, "client.managed.json"))).toBeUndefined();
	expect(await loadClientIdentity(stateDir, { expectedDeviceId: identity.device.id })).toEqual(identity);
	expect(await readOptionalJson(path.join(data, "client-resume.json"))).toEqual(plan);
}, 15000);
