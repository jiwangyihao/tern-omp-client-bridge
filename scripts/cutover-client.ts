// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { z } from "zod";
import { loadClientIdentity, writePrivateJson } from "../src/config.ts";
import { AbsolutePathSchema, ClientResumePlanSchema } from "../src/route-grant.ts";
import { validateClientResumeLaunch } from "../src/client-resume.ts";
import { ensureManagedService, serviceHealth } from "../src/setup-managed.ts";
import { acquireSetupLock, processExists, readOptionalJson } from "../src/setup-state.ts";
import { inspectSetupPackage } from "../src/setup-payload.ts";
import { installedRuntimePins } from "../src/runtime-pins.ts";
import { probeRuntime } from "./probe-runtime.ts";
import { acquireBootstrapLock } from "./build.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.object({ packageRoot: AbsolutePathSchema, packageDigest: digest });
const owner = release.extend({ schema: z.literal(1), kind: z.literal("client"), ownership: z.literal("managed"), host: z.string(), runtime: AbsolutePathSchema, instance: z.string().uuid(), pid: z.number().int().positive(), runtimeProof: z.unknown().optional() });
const journal = z.object({ schema: z.literal(1), deviceId: z.string(), serverInstance: z.string(), approval: digest, original: release, candidate: digest, activeDigest: digest.nullable() });
const [action, data, targetDigest, reviewedPid, reviewedDigest, deviceId] = z.tuple([
	z.enum(["check", "apply", "rollback", "recover"]), AbsolutePathSchema, digest, z.coerce.number().int().positive(), digest, z.string().regex(/^client_[a-f0-9]{32}$/),
]).parse(process.argv.slice(2));
const root = resolve(import.meta.dir, "..");
const installation = join(data, "installation");
const hold = join(data, "client-cutover.json");
const target = { packageRoot: root, packageDigest: targetDigest };

async function run() {
	const plan = ClientResumePlanSchema.parse(await readOptionalJson(join(data, "client-resume.json")));
	if (plan.deviceId !== deviceId || plan.runtime !== process.execPath || plan.stateDir !== join(data, "bridge")) throw new Error("Original approved device, state or Bun changed");
	const approval = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
	const base = { kind: "client" as const, stateDir: plan.stateDir, host: plan.host, remoteCommand: plan.remoteCommand, expectedDeviceId: deviceId, expectedResumeDigest: approval, resumePluginData: data };
	const options = (pkg: z.infer<typeof release>) => ({ ...base, packageRoot: pkg.packageRoot, expectedPackageDigest: pkg.packageDigest });
	async function verify(pkg: z.infer<typeof release>) {
		await validateClientResumeLaunch(options(pkg));
		if ((await inspectSetupPackage(pkg.packageRoot)).digest !== pkg.packageDigest) throw new Error("Package digest changed");
	}
	await loadClientIdentity(plan.stateDir, { expectedDeviceId: deviceId });
	await verify(plan);
	await verify(target);
	const recordFile = join(plan.stateDir, "client.managed.json");
	const prior = journal.optional().parse(await readOptionalJson(hold));
	if (prior && (prior.deviceId !== deviceId || prior.approval !== approval)) throw new Error("Cutover approval changed");
	async function live() {
		const record = owner.parse(await readOptionalJson(recordFile));
		const health = await serviceHealth("client", plan.stateDir);
		if (!health.connected || !health.serverInstance || health.deviceId !== deviceId || health.endpoint.pid !== record.pid || record.host !== plan.host || record.runtime !== plan.runtime) throw new Error("Unproven managed registration");
		const response = await fetch(health.endpoint.url + "/v1/lifecycle", { headers: { authorization: `Bearer ${health.endpoint.token}` }, redirect: "error", signal: AbortSignal.timeout(3000) });
		if (!response.ok) throw new Error("Authenticated idle shutdown unavailable; do not signal the client");
		const text = await response.text();
		if (text.length > 16384) throw new Error("Oversized lifecycle metadata");
		const state = z.object({ schema: z.literal(1), kind: z.literal("client-lifecycle"), deviceId: z.literal(deviceId), instance: z.literal(record.instance), pid: z.literal(record.pid), packageDigest: z.literal(record.packageDigest), busy: z.boolean(), draining: z.literal(false) }).parse(JSON.parse(text));
		return { ...record, serverInstance: health.serverInstance, busy: state.busy };
	}
	async function publish(tx: z.infer<typeof journal>, pkg: z.infer<typeof release>, pid: number) {
		const deadline = Date.now() + 15000;
		while (!(await serviceHealth("client", plan.stateDir)).connected && Date.now() < deadline) await Bun.sleep(150);
		const active = await live();
		if (active.pid !== pid || active.serverInstance !== tx.serverInstance || active.packageDigest !== pkg.packageDigest || active.packageRoot !== pkg.packageRoot) throw new Error("Unexpected live client or broker; release not published");
		await verify(pkg);
		const upgraded = pkg.packageDigest === targetDigest;
		if (upgraded) {
			z.object({ digest: z.literal(targetDigest), packageRoot: z.literal(root), workerPath: z.literal(join(root, "src/runtime/worker.ts")), bunPath: z.literal(process.execPath), bunVersion: z.literal(Bun.version), eval: z.literal(true) }).parse(active.runtimeProof);
			await installedRuntimePins(root);
		}
		await writePrivateJson(join(installation, "current.json"), { schema: 1, packageRoot: pkg.packageRoot, fingerprint: pkg.packageDigest });
		await writePrivateJson(hold, { ...tx, activeDigest: pkg.packageDigest });
		return { status: upgraded ? "applied" : "restored", deviceId, ...active };
	}
	async function recover(tx: z.infer<typeof journal>) {
		await verify(tx.original);
		for (const file of [recordFile, plan.controlFile, join(plan.stateDir, "client.service.lock")]) {
			const value = await readOptionalJson(file);
			if (value !== undefined && processExists(z.object({ pid: z.number().int().positive() }).parse(value).pid)) throw new Error("Live owner; automatic recovery blocked");
		}
		const result = await ensureManagedService({ ...options(tx.original), clientMaintenance: "recover" });
		if (result.reused) throw new Error("Another client acquired ownership");
		return publish(tx, tx.original, result.pid);
	}
	if (action === "recover") {
		if (!prior || prior.activeDigest !== null || prior.candidate !== targetDigest || prior.original.packageDigest !== reviewedDigest) throw new Error("No matching interrupted transaction");
		// The journal may have been written before shutdown was accepted. Authenticate
		// the reviewed original and its broker without disturbing any retained work.
		if (processExists(reviewedPid)) return publish(prior, prior.original, reviewedPid);
		return recover(prior);
	}
	const old = await live();
	if (old.pid !== reviewedPid || old.packageDigest !== reviewedDigest) throw new Error("Reviewed client changed");
	if (old.busy && action !== "check") throw new Error("Client busy; wait for its owners to release work");
	await verify(old);
	const rollback = action === "rollback";
	if (rollback && (!prior || prior.candidate !== targetDigest || old.packageDigest !== targetDigest || prior.serverInstance !== old.serverInstance)) throw new Error("No matching rollback receipt");
	if (!rollback && (old.packageDigest === targetDigest || (prior && prior.activeDigest !== old.packageDigest))) throw new Error("Already current or unresolved cutover");
	const tx = rollback ? prior! : { schema: 1 as const, deviceId, serverInstance: old.serverInstance, approval, original: release.parse(old), candidate: targetDigest, activeDigest: null };
	const next = rollback ? tx.original : target;
	await verify(next);
	if (!rollback) {
		const pins = await installedRuntimePins(root);
		const proof = await probeRuntime(targetDigest);
		if (action === "check") return { status: old.busy ? "busy" : "eligible", deviceId, pid: old.pid, instance: old.instance, serverInstance: old.serverInstance, from: old.packageDigest, pins, proof };
	}
	let pending = false;
	try {
		const result = await ensureManagedService({ ...options(next), clientMaintenance: "update", cutover: {
			pid: old.pid, instance: old.instance, digest: old.packageDigest, serverInstance: old.serverInstance, probe: !rollback,
			async beforeShutdown() {
				await verify(old);
				await verify(next);
				if (!rollback) await installedRuntimePins(root);
				await writePrivateJson(hold, { ...tx, activeDigest: null });
				pending = true;
			},
		} });
		if (result.reused || result.upgradeRequired) {
			if (pending && result.updateDeferred === "busy") {
				if (prior) await writePrivateJson(hold, prior); else await rm(hold);
			}
			throw new Error(`Cutover blocked: ${result.updateDeferred ?? "unexpected owner"}`);
		}
		return await publish(tx, next, result.pid);
	} catch (error) {
		if (!pending || rollback || processExists(old.pid)) throw error;
		// Never signal, replay or replace a live but unproven candidate.
		return recover(tx);
	}
}

const unlock = await acquireBootstrapLock(installation);
try {
	const releaseSetup = await acquireSetupLock(join(data, "setup.lock"));
	try {
		const result = await run();
		console.log(JSON.stringify(result));
		if (result.status === "busy") process.exitCode = 3;
		if (result.status === "restored" && action === "apply") process.exitCode = 2;
	} finally { await releaseSetup(); }
} finally { await unlock(); }
