// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadClientPaths } from "../../src/client-paths.ts";
import { writePrivateJson } from "../../src/config.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const temps: string[] = [];
afterEach(async () => { await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function invoke(home: string, ...args: string[]) {
	const proc = Bun.spawn([process.execPath, cli, ...args], { cwd: home, env: { HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PI_CODING_AGENT_DIR: path.join(home, "agent") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	return { code, out, err };
}
async function files() {
	const home = await mkdtemp(path.join(tmpdir(), "path-enrollment-"));temps.push(home);
	const data = path.join(home, "data"), stateDir = path.join(home, "bridge"); await mkdir(data, { mode: 0o700 });
	const key = generateKeyPairSync("ed25519"), broker = path.join(home, "broker.pub"), host = path.join(home, "host.pub"), ports = path.join(home, "ports.json");
	const raw = Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!, "base64url");
	await writeFile(broker, key.publicKey.export({ type: "spki", format: "pem" }));
	await writeFile(host, "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]).toString("base64"));
	await writeFile(ports, JSON.stringify({ original: 2222, new: 443, tailnet: 22, overrides: { "173.231.15.27": 2443 } }));
	const template = () => invoke(home, "paths-template", "--ports", ports, "--broker-public-key", broker, "--ssh-host-key", host);
	return { home, data, stateDir, key, broker, host, ports, template };
}

test("operator CLI renders all eleven reviewed routes offline and enrolls them only on explicit approval", async () => {
	const f = await files(), id = `client_${"c".repeat(32)}`;
	const source = { kind: "ssh" as const, host: "test-approved", remoteCommand: "'/test/bun' '/test/src/cli.ts' relay --state-dir '/test/broker'" };
	const grant = { schema: 1, kind: "client-resume", host: source.host, remoteCommand: source.remoteCommand, stateDir: f.stateDir, controlFile: path.join(f.stateDir,"client.json"), packageRoot:f.home, runtime:process.execPath, deviceId:id, packageDigest:"a".repeat(64) };
	await writePrivateJson(path.join(f.data, "client-resume.json"),grant);
	const original = await readFile(path.join(f.data,"client-resume.json"));
	const printed = await f.template();expect(printed.code).toBe(0);
	const prepared = JSON.parse(printed.out);expect(prepared.paths.map((p: {ipv4:string;port:number}) => `${p.ipv4}:${p.port}`)).toEqual([
		"173.231.15.26:2222", "173.231.15.27:2443", "173.231.15.28:2222", "173.231.15.29:2222", "173.231.15.30:2222", "187.52.42.34:443", "187.52.42.35:443", "187.52.42.36:443", "187.52.42.37:443", "187.52.42.38:443", "100.67.121.77:22",
	]);
	expect(await readdir(f.data)).toEqual(["client-resume.json"]);
	const file = path.join(f.home,"reviewed.json");await writeFile(file,printed.out);
	const run = (cmd:string,...args:string[]) => invoke(f.home,cmd,"--plugin-data",f.data,...args);
	expect((await run("paths-approve","--file",file)).code).toBe(0);
	const saved = () => loadClientPaths(f.data,source,id,f.stateDir);
	const enabled = (await saved())!;expect(enabled.paths).toEqual(prepared.paths);
	expect((await run("paths-pause")).code).toBe(0);expect((await saved())?.paused).toBe(true);expect((await saved())?.policyDigest).toBe(enabled.policyDigest);
	expect((await run("paths-resume")).code).toBe(0);expect((await saved())?.paused).toBe(false);
	expect((await run("paths-revoke")).code).toBe(0);expect(await saved()).toBeUndefined();
	expect(await readFile(path.join(f.data,"client-resume.json"))).toEqual(original);
}, 30_000);

test("offline template rejects unapproved port overrides and private input without reflecting key material", async () => {
	const f=await files();const privatePem=f.key.privateKey.export({type:"pkcs8",format:"pem"}).toString();
	await writeFile(f.broker,privatePem);const wrong=await f.template();expect(wrong.code).not.toBe(0);expect(wrong.out).toBe("");expect(wrong.err).not.toContain(privatePem.split("\n")[1]!);
	await writeFile(f.broker,f.key.publicKey.export({type:"spki",format:"pem"}));await writeFile(f.ports,JSON.stringify({original:22,new:22,tailnet:22,overrides:{"192.0.2.1":8022}}));expect((await f.template()).code).not.toBe(0);
	expect(await readdir(f.data)).toEqual([]);
}, 20_000);
