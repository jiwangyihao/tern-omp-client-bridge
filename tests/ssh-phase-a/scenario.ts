// SPDX-License-Identifier: MPL-2.0
import { provisionBrokerProofKey } from "../../src/broker-proof-key.ts";
// Launched only by run.ts, in a private HOME and temporary working directory.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { adminRequest } from "../../src/admin-socket.ts";
import type { ServerState } from "../../src/api.ts";
import { startBroker } from "../../src/broker.ts";
import { BrokerClient } from "../../src/broker-client.ts";
import { startClientService } from "../../src/client.ts";
import { approveClientPaths, connectionForPath, loadClientPaths } from "../../src/client-paths.ts";
import { saveClientResumePlan } from "../../src/client-resume.ts";
import { openClientTransport } from "../../src/client-transport.ts";
import { loadClientIdentity, readEndpoint, signIdentity, writePrivateJson } from "../../src/config.ts";
import { provePath, supportsPathProof } from "../../src/path-proof.ts";
import { BridgeError, type ToolResult } from "../../src/protocol.ts";
import { RpcPeer } from "../../src/wire.ts";
import { inspectSetupPackage } from "../../src/setup-payload.ts";
import { assertIsolation, command, deadline, quote, repository, root, ssh, startSshFixture } from "./fixture.ts";

await assertIsolation();
const cleanup: Array<() => Promise<unknown>> = [];
let receipt: Record<string, unknown> | undefined;
const interrupted = new AbortController();
const interrupt = () => interrupted.abort(new Error("SSH acceptance interrupted"));
process.on("SIGTERM", interrupt); process.on("SIGINT", interrupt);
const signal = () => AbortSignal.any([interrupted.signal, AbortSignal.timeout(45_000)]);
function native(result: ToolResult): string {
	const text = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
	assert.notEqual(result.isError, true, `Native operation failed: ${text}`);
	return text;
}

try {
	const stateDir = join(root, "broker");
	const clientDir = join(root, "client");
	const pluginData = join(root, "plugin");
	const cwd = join(root, "workspace");
	await mkdir(join(cwd, ".omp"), { recursive: true, mode: 0o700 });
	await writeFile(join(cwd, ".omp", "config.yml"), Bun.YAML.stringify({
		tools: { approvalMode: "yolo", approval: { read: "allow", write: "allow", edit: "allow", grep: "allow", glob: "allow", bash: "allow", eval: "allow" } },
		eval: { js: true }, browser: { enabled: false }, computer: { enabled: false },
	}), { mode: 0o600 });
	// Provision an independent, explicitly pinned application identity before broker startup.
	const brokerPublicKey = await provisionBrokerProofKey(stateDir);
	const server = await startBroker({ stateDir });
	cleanup.push(() => server.close());
	const f = await startSshFixture(stateDir);
	cleanup.push(() => f.close());

	// The real sshd must reject any command other than the approved relay literal.
	const wrongCommand = await command(ssh, ["-F", f.config, "-T", "phase-a-alternate", "printf unauthorized-command"]);
	assert.equal(wrongCommand.code, 126, `The account must enforce its relay command: ${wrongCommand.stderr}`);
	assert.match(wrongCommand.stderr, /SSH_PHASE_A_COMMAND_REJECTED/);
	assert.equal(f.monitor.events.length, 0, "A different remote command must never reach the broker");

	const identity = await loadClientIdentity(clientDir, { name: "SSH Phase A isolated device" });
	await writePrivateJson(join(pluginData, "config.json"), { controlFile: join(clientDir, "client.json") });
	const { digest: packageDigest } = await inspectSetupPackage(repository);
	// Use the existing explicit approval API, not an expanded/non-strict resume schema.
	await saveClientResumePlan(pluginData, {
		schema: 1, kind: "client-resume", host: "phase-a-original", remoteCommand: f.remoteCommand,
		stateDir: clientDir, controlFile: join(clientDir, "client.json"), packageRoot: repository,
		runtime: process.execPath, deviceId: identity.device.id, packageDigest,
	});
	const connection = { kind: "ssh" as const, host: "phase-a-original", remoteCommand: f.remoteCommand, sshExecutable: f.launcher };
	const paths = [
		{ id: "alternate", ipv4: "127.0.0.2", port: f.alternate.port, group: "alternate-group", priority: 1 },
		{ id: "primary", ipv4: "127.0.0.1", port: f.primary.port, group: "primary-group", priority: 0 },
	];
	// The original SSH config trusts the real key. Only the product's candidate
	// approval is wrong: ignoring its pin or losing CLI option precedence must fail this test.
	await approveClientPaths(pluginData, { brokerPublicKey, sshHostKey: f.wrongHostPublicKey, paths });
	const wrongPaths = await loadClientPaths(pluginData, connection, identity.device.id, clientDir);
	assert.ok(wrongPaths);
	const alternatePath = wrongPaths.paths.find(path => path.id === "alternate");
	assert.ok(alternatePath);
	const rejected = Promise.withResolvers<Error>();
	const mismatched = openClientTransport(await connectionForPath(connection, wrongPaths, alternatePath),
		() => rejected.reject(new Error("A candidate with the wrong approved host pin reached the broker")), rejected.resolve);
	try {
		const error = await deadline(rejected.promise, "approved candidate SSH host-key rejection", 10_000);
		assert.ok(error instanceof BridgeError);
		assert.equal(error.code, "HOST_UNPROVEN", "The product must classify the actual SSH host-key failure without downgrading trust");
		assert.equal(f.monitor.events.length, 0, "A mismatched approved host key must never open the forced relay");
	} finally { await mismatched.close(); }
	await approveClientPaths(pluginData, { brokerPublicKey, sshHostKey: f.hostPublicKey, paths });
	const client = await startClientService({
		identity, stateDir: clientDir, cwd, serverName: "SSH Phase A isolated broker", pathPluginData: pluginData,
		connection,
	});
	cleanup.push(() => client.close());
	await client.waitForConnection(signal());
	const initialControl = await readEndpoint(join(clientDir, "client.json"));
	assert.equal(initialControl.pid, process.pid, "The client must be the real service in this isolated process");
	const primaryRegistration = await f.monitor.wait(event => event.label === "primary" && event.type === "registered");
	const primaryAck = primaryRegistration.registration;
	assert.ok(primaryAck, "Observe the actual original-channel register ACK");
	assert.equal(primaryAck.device.id, identity.device.id);
	const primaryProof = primaryAck.pathProof;
	assert.ok(primaryProof);
	assert.equal(primaryProof.capability, "path-proof/1");
	assert.equal(primaryProof.purpose, "register");
	assert.equal(primaryProof.pathId, "original", "Cold start must use the approved original route, not a candidate reaching the same listener");
	const broker = new BrokerClient({ endpoint: server.endpoint });
	cleanup.push(async () => broker.close());
	const sessionId = `ssh-phase-a-${crypto.randomUUID()}`;
	const contextId = "native-context";
	const states: ServerState[] = [];
	const stateWaiters = new Set<() => void>();
	let watchError: Error | undefined;
	const stopWatching = broker.watch(sessionId, state => {
		states.push(state); for (const wake of stateWaiters) wake();
	}, error => { watchError = error; for (const wake of stateWaiters) wake(); }, undefined, true);
	cleanup.push(async () => stopWatching());
	async function stateWhen(predicate: (state: ServerState) => boolean, start = 0): Promise<ServerState> {
		const ready = Promise.withResolvers<ServerState>();
		const wake = () => {
			if (watchError) { ready.reject(watchError); return; }
			for (let index = start; index < states.length; index++) if (predicate(states[index]!)) { ready.resolve(states[index]!); return; }
		};
		stateWaiters.add(wake); wake();
		try { return await deadline(ready.promise, "same bound session state", 45_000); } finally { stateWaiters.delete(wake); }
	}
	await stateWhen(state => state.devices.some(device => device.id === identity.device.id && device.online));
	const status = await adminRequest(stateDir, { op: "status", target: { sessionId } }, signal());
	assert.ok(status.op === "status");
	const bound = await adminRequest(stateDir, {
		op: "set", target: { sessionId }, sessionId, serverInstance: status.snapshot.serverInstance,
		lease: status.snapshot.lease, expectedRevision: status.snapshot.binding.revision, clientIds: [identity.device.id],
	}, signal());
	assert.ok(bound.op === "set");
	const binding = bound.snapshot.binding;
	const generation = bound.snapshot.serverInstance;
	assert.equal(primaryAck.serverInstance, generation);
	await stateWhen(state => state.binding.revision === binding.revision);
	const marker = `retained-${crypto.randomUUID()}`;
	const initialExecutionStart = f.monitor.events.length;
	const initial = native(await broker.invoke(sessionId, contextId, "eval", {
		language: "js", code: `globalThis.phaseAMarker = ${JSON.stringify(marker)}; display(phaseAMarker); display("kernel-pid:" + process.pid);`,
	}, { signal: signal() }));
	assert.ok(initial.includes(marker));
	const kernelPid = /kernel-pid:(\d+)/.exec(initial)?.[1];
	assert.ok(kernelPid, "The native Eval kernel must report its real PID");
	const initialExecution = await f.monitor.wait(event => event.type === "execute", initialExecutionStart);
	assert.equal(initialExecution.channel, primaryRegistration.channel, "The initial native marker must execute on the acknowledged original socket");
	// No manual probe exists yet: this proof must come from the real service's
	// scheduled observer, using the run ID acknowledged on its original channel.
	const automaticProbe = await f.monitor.wait(event => event.type === "proof-ready" && event.proof?.purpose === "probe" && event.proof.clientRunId === primaryProof.clientRunId, 0, 15_000);
	assert.equal(automaticProbe.label, "alternate");
	assert.equal(automaticProbe.proof?.capability, "path-proof/1");
	assert.equal(automaticProbe.proof?.pathId, "alternate");
	assert.equal(automaticProbe.proof?.serverInstance, generation);
	assert.notEqual(automaticProbe.channel, primaryRegistration.channel);
	await f.monitor.wait(event => event.type === "closed" && event.channel === automaticProbe.channel, 0, 10_000);
	assert.equal(f.monitor.events.some(event => event.channel === automaticProbe.channel && (event.type === "register" || event.type === "execute")), false, "The scheduled shadow probe must never register or execute");
	assert.equal(f.monitor.events.some(event => event.channel === primaryRegistration.channel && event.type === "closed"), false, "Automatic shadow sampling must not tear down the healthy primary");

	// Each proof attempt owns a fresh real SSH socket: failed signed exchanges
	// can consume the broker nonce and must never be retried on that connection.
	let probeExecutions = 0;
	async function openManualProbe() {
		const challenged = Promise.withResolvers<unknown>();
		const peer: RpcPeer = new RpcPeer(frame => transport.send(frame), async method => {
			if (method === "execute") probeExecutions++;
			throw new BridgeError("PROBE_ONLY", "The acceptance probe never executes native work");
		}, (name, body) => { if (name === "challenge") challenged.resolve(body); });
		const transport = openClientTransport({ kind: "ssh", host: "phase-a-alternate", remoteCommand: f.remoteCommand, sshExecutable: f.launcher },
			frame => peer.receive(frame), error => { challenged.reject(error); peer.close(error); });
		const close = async () => { peer.close(); await transport.close(); };
		cleanup.push(close);
		const challenge = await deadline(challenged.promise, "fresh alternate SSH challenge");
		assert.equal(supportsPathProof(challenge), true);
		return { peer, challenge, close };
	}
	const scope = { identity, brokerPublicKey, relayRoot: stateDir, pathId: "alternate", clientRunId: crypto.randomUUID(), epoch: 0, purpose: "probe" as const, expectedInstance: generation };
	const foreignKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
	const wrongBroker = await openManualProbe();
	try {
		await assert.rejects(provePath(wrongBroker.peer, wrongBroker.challenge, { ...scope, brokerPublicKey: foreignKey }), { code: "HOST_UNPROVEN" });
	} finally { await wrongBroker.close(); }
	const wrongGeneration = await openManualProbe();
	try {
		await assert.rejects(provePath(wrongGeneration.peer, wrongGeneration.challenge, { ...scope, expectedInstance: crypto.randomUUID() }), { code: "BROKER_GENERATION_CHANGED" });
	} finally { await wrongGeneration.close(); }
	const { peer: probePeer, challenge, close: closeProbe } = await openManualProbe();
	const proof = await provePath(probePeer, challenge, scope);
	assert.equal(proof.serverInstance, generation);
	const forbiddenFile = join(cwd, "probe-must-not-execute.txt");
	await assert.rejects(probePeer.request("execute", {
		target: { requestId: crypto.randomUUID(), sessionId, contextId, bindingRevision: binding.revision, device: identity.device },
		tool: "write", params: { path: forbiddenFile, content: "must not exist" },
	}, { timeoutMs: 5000 }), { code: "AUTHENTICATION_REQUIRED" });
	const nonce = z.object({ nonce: z.string() }).parse(challenge).nonce;
	await assert.rejects(probePeer.request("register", {
		device: identity.device, publicKey: identity.publicKey, signature: signIdentity(nonce, identity), pathProof: proof.registrationProof,
	}, { timeoutMs: 5000 }), { code: "PATH_PROOF_REQUIRED" });
	await assert.rejects(readFile(forbiddenFile), { code: "ENOENT" });
	assert.equal(probeExecutions, 0);
	const healthy = native(await broker.invoke(sessionId, contextId, "eval", {
		language: "js", code: 'display(phaseAMarker); display("kernel-pid:" + process.pid);',
	}, { signal: signal() }));
	assert.ok(healthy.includes(marker) && healthy.includes(`kernel-pid:${kernelPid}`));
	const healthyState = await broker.state(sessionId);
	assert.equal(healthyState.serverInstance, generation);
	assert.deepEqual(healthyState.binding, binding);
	assert.deepEqual(healthyState.devices.filter(device => device.online).map(device => device.id), [identity.device.id]);
	assert.equal(f.monitor.events.filter(event => event.type === "registered").length, 1, "Probing must not register a standby or replace the healthy owner");
	assert.equal(f.monitor.events.some(event => event.channel === primaryRegistration.channel && event.type === "closed"), false, "A healthy primary must never be torn down for a probe");
	assert.equal(f.monitor.events.filter(event => event.label === "alternate" && event.type === "execute").length, 0);
	await closeProbe();

	// A native Bash child commits a counted append, then blocks its result behind a loopback gate.
	// Faulting only after the gate was reached distinguishes an accepted side effect from a send attempt.
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const gateToken = crypto.randomUUID();
	let gateRequests = 0;
	const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
		if (request.method !== "POST" || new URL(request.url).pathname !== `/${gateToken}`) return new Response("not found", { status: 404 });
		gateRequests++; entered.resolve();
		return released.promise.then(() => new Response("release"));
	} });
	cleanup.push(async () => { released.resolve(); await gate.stop(true); });
	const counted = join(cwd, "counted-append.txt");
	const sideEffect = crypto.randomUUID();
	const script = join(cwd, "append-and-wait.ts");
	await writeFile(script, `import { appendFile } from "node:fs/promises";\nawait appendFile(${JSON.stringify(counted)}, ${JSON.stringify(sideEffect + "\n")});\nawait fetch(${JSON.stringify(`http://127.0.0.1:${gate.port}/${gateToken}`)}, { method: "POST" });\nconsole.log("accepted-effect-result");\n`, { mode: 0o600 });
	const executionStart = f.monitor.events.length;
	const uncertain = broker.invoke(sessionId, contextId, "bash", {
		command: `${quote(process.execPath)} ${quote(script)}`, timeout: 45,
	}, { signal: signal() }).then(result => ({ ok: true as const, result }), error => ({ ok: false as const, error }));
	await deadline(Promise.race([entered.promise, uncertain.then(() => { throw new Error("Native operation returned before the accepted-effect gate"); })]), "actual native append", 40_000);
	assert.equal(await readFile(counted, "utf8"), `${sideEffect}\n`);
	const executed = await f.monitor.wait(event => event.type === "execute" && event.label === "primary", executionStart);
	assert.ok(executed.requestId);
	assert.equal(executed.channel, primaryRegistration.channel, "The counted side effect must execute on the same original acknowledged socket");
	const faultStates = states.length;
	const faultEvents = f.monitor.events.length;
	await f.primary.stop();
	await f.monitor.stop("primary");
	await stateWhen(state => !state.devices.some(device => device.id === identity.device.id && device.online), faultStates);
	const outcome = await deadline(uncertain, "uncertain accepted invocation", 15_000);
	assert.equal(outcome.ok, false, "A lost result must not turn an accepted effect into success");
	if (outcome.ok) throw new Error("Accepted effect unexpectedly returned a result");
	assert.equal((outcome.error as BridgeError).code, "OUTCOME_UNKNOWN");
	released.resolve();
	const alternateRegistration = await f.monitor.wait(event => event.label === "alternate" && event.type === "registered", faultEvents, 45_000);
	const alternateAck = alternateRegistration.registration;
	assert.ok(alternateAck, "Observe the actual restoring channel's register ACK, not an online notification");
	assert.equal(alternateAck.device.id, identity.device.id);
	assert.equal(alternateAck.serverInstance, generation);
	const alternateProof = alternateAck.pathProof;
	assert.ok(alternateProof, "An ordinary v3 registration is not candidate proof");
	assert.equal(alternateProof.capability, "path-proof/1");
	assert.equal(alternateProof.purpose, "register");
	assert.equal(alternateProof.pathId, "alternate");
	assert.equal(alternateProof.clientRunId, primaryProof.clientRunId);
	assert.ok(alternateProof.epoch > primaryProof.epoch);
	assert.notEqual(alternateRegistration.channel, automaticProbe.channel, "A completed probe socket must not be reused as a registered standby");
	assert.ok(f.monitor.events.some((event, index) => index >= faultEvents && event.type === "open" && event.channel === alternateRegistration.channel && event.pid), "Failover must open a new real SSH relay subprocess, not reuse the probe or just report online");
	await client.waitForConnection(signal());
	await stateWhen(state => state.devices.some(device => device.id === identity.device.id && device.online), faultStates);

	const retainedExecutionStart = f.monitor.events.length;
	const retained = native(await broker.invoke(sessionId, contextId, "eval", {
		language: "js", code: 'display(phaseAMarker); display("kernel-pid:" + process.pid);',
	}, { signal: signal() }));
	assert.ok(retained.includes(marker), "The same native Eval context must survive the transport-only loss");
	assert.ok(retained.includes(`kernel-pid:${kernelPid}`), "Failover must not replace the native Eval kernel");
	const retainedExecution = await f.monitor.wait(event => event.type === "execute", retainedExecutionStart);
	assert.equal(retainedExecution.channel, alternateRegistration.channel, "The retained Eval must execute on the same socket that acknowledged alternate path-proof/1");
	// Broker file operations require an explicit client URI even in a same-host fixture.
	const freshFile = join(cwd, "after-failover.txt");
	const freshExecutionStart = f.monitor.events.length;
	native(await broker.invoke(sessionId, contextId, "write", { path: `client://${freshFile.split("/").map(encodeURIComponent).join("/")}`, content: marker }, { signal: signal() }));
	assert.equal(await readFile(freshFile, "utf8"), marker);
	const freshExecution = await f.monitor.wait(event => event.type === "execute", freshExecutionStart);
	assert.equal(freshExecution.channel, alternateRegistration.channel, "The new native write must execute on the same proved alternate socket");
	const finalControl = await readEndpoint(join(clientDir, "client.json"));
	assert.deepEqual(finalControl, initialControl, "The client PID and control endpoint must not restart or change");
	const finalIdentity = await loadClientIdentity(clientDir, { expectedDeviceId: identity.device.id });
	assert.deepEqual(finalIdentity, identity, "The original device key and identity must not change");
	const finalState = await broker.state(sessionId);
	assert.equal(finalState.serverInstance, generation);
	assert.deepEqual(finalState.binding, binding, "Failover is not a device rebind");
	assert.deepEqual(finalState.devices.filter(device => device.online).map(device => device.id), [identity.device.id]);
	assert.equal(f.monitor.events.filter(event => event.type === "execute" && event.requestId === executed.requestId).length, 1, "The uncertain invocation ID must never be replayed on another SSH channel");
	assert.equal(await readFile(counted, "utf8"), `${sideEffect}\n`, "The real committed side effect must occur exactly once");
	assert.equal(gateRequests, 1, "No regenerated request ID may replay the native operation either");
	assert.equal(f.monitor.events.some((event, index) => index >= faultEvents && event.label === "primary" && event.type === "registered"), false);
	assert.equal(probeExecutions, 0);
	receipt = {
		status: "PASS", transport: "two real loopback OpenSSH listeners / actual CLI relays", uid: process.getuid!(),
		hostKeyMismatchRejected: true, forcedCommandRejected: true, brokerPinMismatchRejected: true, staleGenerationRejected: true,
		probeRegistrationRejected: true, probeExecutionRejected: true,
		automaticShadowProbe: true, registeredCapability: alternateProof.capability, registeredPathId: alternateProof.pathId,
		channels: { original: primaryRegistration.channel, scheduledProbe: automaticProbe.channel, alternate: alternateRegistration.channel },
		healthyPrimaryPreserved: true, sameBrokerGeneration: true, sameBinding: true, sameClientPid: true, sameDeviceIdentity: true, sameNativeEvalKernel: true,
		acceptedEffectOutcome: "OUTCOME_UNKNOWN", actualAppendCount: 1, replayCount: 0, alternateNativeOperation: true,
	};
} finally {
	process.off("SIGTERM", interrupt); process.off("SIGINT", interrupt);
	const failures: unknown[] = [];
	for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
	if (failures.length) throw new AggregateError(failures, "SSH Phase A cleanup failed");
}
console.log(JSON.stringify(receipt));
