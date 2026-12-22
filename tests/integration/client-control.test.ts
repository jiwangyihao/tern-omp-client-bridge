// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBroker } from "../../src/broker.ts";
import { startClientService } from "../../src/client.ts";
import { loadClientIdentity } from "../../src/config.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const linuxTest = test.skipIf(process.platform !== "linux");
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
}, 30_000);

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function runCli(args: readonly string[], timeoutMs = 45_000): Promise<{ code: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([process.execPath, cli, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: timeoutMs,
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
}

async function setupBrokerAndClients(names: readonly string[]) {
	const root = await mkdtemp(path.join(os.tmpdir(), "bridge-direct-"));
	closers.push(() => rm(root, { recursive: true, force: true }));
	const serverState = path.join(root, "server");
	await mkdir(serverState, { mode: 0o700 });
	await chmod(serverState, 0o700);
	const broker = await startBroker({ stateDir: serverState });
	closers.push(() => broker.close());

	const clients: Array<{
		id: string;
		name: string;
		cwd: string;
		endpoint: { url: string; token: string };
		close(): Promise<void>;
	}> = [];

	for (let index = 0; index < names.length; index++) {
		const name = names[index]!;
		const clientRoot = path.join(root, `client-${index}`);
		const clientState = path.join(clientRoot, "state");
		const clientCwd = path.join(clientRoot, `work 空间 ${index}`);
		await mkdir(clientState, { recursive: true, mode: 0o700 });
		await mkdir(path.join(clientCwd, ".omp"), { recursive: true });
		await writeFile(path.join(clientCwd, ".omp", "config.yml"), Bun.YAML.stringify({
			tools: { approvalMode: "yolo", approval: { read: "allow", write: "allow", edit: "allow", grep: "allow", glob: "allow", bash: "allow", eval: "allow" } },
			eval: { js: true, py: false },
		}));
		const identity = await loadClientIdentity(clientState, { name });
		const service = await startClientService({
			identity,
			stateDir: clientState,
			cwd: clientCwd,
			serverName: "direct-test-broker",
			connection: { kind: "loopback", endpoint: broker.endpoint },
			lifecycle: { instance: crypto.randomUUID(), packageDigest: "a".repeat(64), onShutdown: () => {} },
		});
		closers.push(() => service.close());
		await service.waitForConnection(AbortSignal.timeout(15_000));
		clients.push({
			id: identity.device.id,
			name: identity.device.name,
			cwd: clientCwd,
			endpoint: service.endpoint,
			close: service.close,
		});
	}

	return { root, serverState, broker, clients };
}

linuxTest("direct CLI controls an online client end-to-end without any OMP session: list, exec, push, pull", async () => {
	const { root, serverState, clients } = await setupBrokerAndClients(["AlphaBox"]);
	const client = clients[0]!;

	// 1. client list (JSON & human) with zero OMP sessions
	const listJson = await runCli(["client", "list", "--state-dir", serverState, "--json"]);
	expect(listJson.code).toBe(0);
	expect(listJson.stderr).toBe("");
	expect(JSON.parse(listJson.stdout)).toEqual([
		{ id: client.id, name: "AlphaBox", platform: process.platform, arch: process.arch, online: true },
	]);

	const listHuman = await runCli(["client", "list", "--state-dir", serverState]);
	expect(listHuman.code).toBe(0);
	expect(listHuman.stdout).toContain(client.id);
	expect(listHuman.stdout).toContain("AlphaBox");
	expect(listHuman.stdout).toContain(`${process.platform}/${process.arch}`);

	// 2. client exec via -- <COMMAND...>: separates stdout/stderr and preserves real exit code
	const execPassthrough = await runCli([
		"client", "exec", "AlphaBox", "--state-dir", serverState, "--",
		"sh", "-c", "printf 'hello out\\n'; printf 'warn err\\n' >&2; exit 7",
	]);
	expect(execPassthrough.code).toBe(7);
	expect(execPassthrough.stdout).toBe("hello out\n");
	expect(execPassthrough.stderr).toBe("warn err\n");

	// 3. client exec via --command + exact ID + --cwd + --json (including paths with spaces & Unicode)
	const subDir = path.join(client.cwd, "sub dir 目录");
	await mkdir(subDir);
	const execJson = await runCli([
		"client", "exec", client.id, "--state-dir", serverState, "--cwd", subDir, "--json",
		"--command", "pwd; printf 'err-stream' >&2",
	]);
	expect(execJson.code).toBe(0);
	expect(execJson.stderr).toBe("");
	const parsedExec = JSON.parse(execJson.stdout);
	expect(parsedExec.client.id).toBe(client.id);
	expect(parsedExec.exitCode).toBe(0);
	expect(parsedExec.timedOut).toBe(false);
	expect(parsedExec.stdout.trim()).toBe(subDir);
	expect(parsedExec.stderr).toBe("err-stream");

	// 4. client exec with empty output does not emit synthetic "(no output)"
	const execQuiet = await runCli(["client", "exec", client.id, "--state-dir", serverState, "--", "true"]);
	expect(execQuiet.code).toBe(0);
	expect(execQuiet.stdout).toBe("");
	expect(execQuiet.stderr).toBe("");

	// 5. client exec with large stdout + stderr (> 64 KiB each, beyond inline spill cap)
	const largeScript = path.join(client.cwd, "emit-large.ts");
	await writeFile(largeScript, `
process.stdout.write("O".repeat(70000) + "\\nTAIL_OUT\\n");
process.stderr.write("E".repeat(65000) + "\\nTAIL_ERR\\n");
process.exit(3);
`);
	const execLarge = await runCli([
		"client", "exec", client.id, "--state-dir", serverState, "--json", "--",
		process.execPath, largeScript,
	]);
	expect(execLarge.code).toBe(3);
	const parsedLarge = JSON.parse(execLarge.stdout);
	expect(parsedLarge.exitCode).toBe(3);
	expect(parsedLarge.stdout).toBe(`${"O".repeat(70000)}\nTAIL_OUT\n`);
	expect(parsedLarge.stderr).toBe(`${"E".repeat(65000)}\nTAIL_ERR\n`);

	// 6. client exec timeout (whole-second native bash timeout AND sub-second RPC timeout)
	const execTimeout1s = await runCli([
		"client", "exec", "AlphaBox", "--state-dir", serverState, "--timeout", "1000", "--json",
		"--command", "printf 'before-sleep\\n'; sleep 10; printf 'never\\n'",
	]);
	expect(execTimeout1s.code).toBe(124);
	const parsedTimeout1s = JSON.parse(execTimeout1s.stdout);
	expect(parsedTimeout1s.timedOut).toBe(true);
	expect(parsedTimeout1s.exitCode).toBeNull();
	expect(parsedTimeout1s.stdout).not.toContain("never");

	const execTimeoutSubSec = await runCli([
		"client", "exec", "AlphaBox", "--state-dir", serverState, "--timeout", "500",
		"--command", "sleep 10",
	]);
	expect(execTimeoutSubSec.code).toBe(124);
	expect(execTimeoutSubSec.stderr).toContain("TIMEOUT");

	// 7. client push: multi-MiB binary file (synthetic PDF header + random bytes > 2.2 MiB) + 0-byte file
	const localBinary = path.join(root, "local-sample.pdf");
	const pdfBytes = Buffer.concat([Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1"), randomBytes(2_300_000)]);
	await writeFile(localBinary, pdfBytes);
	const expectedPushSha = sha256(pdfBytes);
	const remoteBinary = path.join(client.cwd, "nested", "dir 空间", "pushed.pdf");

	const pushRes = await runCli(["client", "push", "AlphaBox", localBinary, remoteBinary, "--state-dir", serverState, "--json"]);
	expect(pushRes.code).toBe(0);
	expect(pushRes.stderr).toBe("");
	const parsedPush = JSON.parse(pushRes.stdout);
	expect(parsedPush).toMatchObject({
		client: { id: client.id, name: "AlphaBox" },
		localPath: localBinary,
		remotePath: remoteBinary,
		bytes: pdfBytes.length,
		sha256: expectedPushSha,
	});
	const onClientBytes = await readFile(remoteBinary);
	expect(onClientBytes.length).toBe(pdfBytes.length);
	expect(sha256(onClientBytes)).toBe(expectedPushSha);
	// No leftover staging temp files in the remote destination directory
	expect(await readdir(path.dirname(remoteBinary))).toEqual(["pushed.pdf"]);

	// Push 0-byte file
	const localEmpty = path.join(root, "empty.bin");
	await writeFile(localEmpty, Buffer.alloc(0));
	const remoteEmpty = path.join(client.cwd, "empty.bin");
	const pushEmpty = await runCli(["client", "push", client.id, localEmpty, remoteEmpty, "--state-dir", serverState, "--json"]);
	expect(pushEmpty.code).toBe(0);
	expect(JSON.parse(pushEmpty.stdout).sha256).toBe(sha256(Buffer.alloc(0)));
	expect((await readFile(remoteEmpty)).length).toBe(0);

	// 8. client pull: multi-chunk binary file (> 200 KiB incompressible bytes) + 0-byte file
	const pullSrc = path.join(client.cwd, "pull-source.bin");
	const pullBytes = randomBytes(260_000);
	await writeFile(pullSrc, pullBytes);
	const expectedPullSha = sha256(pullBytes);
	const localPulled = path.join(root, "pulled", "result.bin");

	const pullRes = await runCli(["client", "pull", "AlphaBox", pullSrc, localPulled, "--state-dir", serverState, "--json"]);
	expect(pullRes.code).toBe(0);
	expect(pullRes.stderr).toBe("");
	const parsedPull = JSON.parse(pullRes.stdout);
	expect(parsedPull).toMatchObject({
		client: { id: client.id, name: "AlphaBox" },
		remotePath: pullSrc,
		localPath: localPulled,
		bytes: pullBytes.length,
		sha256: expectedPullSha,
	});
	const pulledOnServer = await readFile(localPulled);
	expect(pulledOnServer.length).toBe(pullBytes.length);
	expect(sha256(pulledOnServer)).toBe(expectedPullSha);
	expect(await readdir(path.dirname(localPulled))).toEqual(["result.bin"]);

	// Pull 0-byte file
	const localEmptyPulled = path.join(root, "pulled-empty.bin");
	const pullEmpty = await runCli(["client", "pull", client.id, remoteEmpty, localEmptyPulled, "--state-dir", serverState, "--json"]);
	expect(pullEmpty.code).toBe(0);
	expect(JSON.parse(pullEmpty.stdout).sha256).toBe(sha256(Buffer.alloc(0)));
	expect((await readFile(localEmptyPulled)).length).toBe(0);

	// 9. Verify no ephemeral contexts were leaked on the client service
	const lifecycleRes = await fetch(`${client.endpoint.url}/v1/lifecycle`, {
		headers: { authorization: `Bearer ${client.endpoint.token}` },
	});
	expect(lifecycleRes.status).toBe(200);
	const lifecycle = await lifecycleRes.json() as { busy: boolean };
	expect(lifecycle.busy).toBe(false);
}, 120_000);

linuxTest("direct CLI rejects unknown clients, duplicate online client names, missing files, and invalid cwd", async () => {
	const { root, serverState, clients } = await setupBrokerAndClients(["DupBox", "DupBox"]);
	const [first, second] = clients;

	// Duplicate online name is refused with AMBIGUOUS_CLIENT listing both IDs.
	const ambiguous = await runCli(["client", "exec", "DupBox", "--state-dir", serverState, "--", "pwd"]);
	expect(ambiguous.code).toBe(1);
	expect(ambiguous.stderr).toContain("AMBIGUOUS_CLIENT");
	expect(ambiguous.stderr).toContain(first!.id);
	expect(ambiguous.stderr).toContain(second!.id);

	// Targeting by exact client ID still dispatches cleanly to the selected client!
	for (const cwd of ["", "   ", "../project", "C:\\Windows"]) {
		const invalid = await runCli(["client", "exec", first!.id, "--state-dir", serverState, "--cwd", cwd, "--", "pwd"]);
		expect(invalid.code).not.toBe(0);
		expect(invalid.stderr).toContain("cwd");
	}
	const exactFirst = await runCli(["client", "exec", first!.id, "--state-dir", serverState, "--json", "--",
		process.execPath, "-e", "console.log(JSON.stringify({ cwd: process.cwd(), HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }))"]);
	expect(exactFirst.code).toBe(0);
	const result = JSON.parse(exactFirst.stdout);
	const child = JSON.parse(result.stdout);
	const firstWork = child.cwd;
	expect(result.client.id).toBe(first!.id);
	expect(result.cwd).toBe(firstWork);
	expect(child.HOME).toBe(process.env.HOME);
	expect(child.USERPROFILE).toBe(process.env.USERPROFILE);
	expect(firstWork).not.toBe(child.USERPROFILE);
	expect(path.dirname(path.dirname(firstWork))).toBe(os.tmpdir());
	expect(firstWork).not.toBe(os.homedir());
	expect(firstWork).not.toBe(first!.cwd);
	await expect(readdir(firstWork)).rejects.toMatchObject({ code: "ENOENT" });

	const exactSecond = await runCli(["client", "exec", second!.id, "--state-dir", serverState, "--", "pwd"]);
	expect(exactSecond.code).toBe(0);
	expect(exactSecond.stdout.trim()).not.toBe(firstWork);
	expect(exactSecond.stdout.trim()).not.toBe(second!.cwd);

	// Unknown client fails with CLIENT_NOT_FOUND.
	const missingClient = await runCli(["client", "exec", "NoSuchClient", "--state-dir", serverState, "--", "pwd"]);
	expect(missingClient.code).toBe(1);
	expect(missingClient.stderr).toContain("CLIENT_NOT_FOUND");

	// Non-existent remote cwd fails cleanly.
	const badCwd = await runCli(["client", "exec", first!.id, "--state-dir", serverState, "--cwd", path.join(root, "does-not-exist"), "--", "pwd"]);
	expect(badCwd.code).toBe(1);
	expect(badCwd.stderr).toContain("Working directory does not exist");

	// Missing local file on push fails before touching client.
	const missingLocal = await runCli(["client", "push", first!.id, path.join(root, "no-such-file.bin"), path.join(first!.cwd, "x.bin"), "--state-dir", serverState]);
	expect(missingLocal.code).toBe(1);
	expect(missingLocal.stderr).toContain("LOCAL_FILE_NOT_FOUND");

	// Missing remote file on pull fails cleanly and leaves no local temp file.
	const pullDestDir = path.join(root, "missing-pull-dir");
	await mkdir(pullDestDir);
	const missingRemote = await runCli(["client", "pull", first!.id, path.join(first!.cwd, "no-such-remote.bin"), path.join(pullDestDir, "out.bin"), "--state-dir", serverState]);
	expect(missingRemote.code).toBe(1);
	expect(missingRemote.stderr).toContain("REMOTE_FS_ERROR");
	expect(await readdir(pullDestDir)).toEqual([]);
}, 120_000);
