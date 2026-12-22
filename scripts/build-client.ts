// SPDX-License-Identifier: MPL-2.0
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createPayload, fileDigest, sha256, validatePayloadFiles, type PayloadManifest } from "./portable-payload.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const bunVersion = "1.4.3";
export const portableTargets = ["linux-x64", "windows-x64", "darwin-arm64", "darwin-x64"] as const;
type PortableTarget = typeof portableTargets[number];

// Integrity of the exact @oven/bun-* tarballs for Bun 1.4.3, independent of the download.
const runtimeIntegrity: Record<PortableTarget, string> = {
	"linux-x64": "RArgnpjeXjaGzjp5h7Rs89cUYJutO8IyqR3itE8OBaBzEt8KNm2jp/YozxBHq4eFovwrQLryeSwTAcmiT+zcoA==",
	"windows-x64": "9pV16qXHTFvZDH61S8hpdpVBbWmvEqekczLF54zTnQHKP28D6yRCNLrD/7jVbXYR61fQYAx4FSBgzCxGCKb3rQ==",
	"darwin-x64": "wRGeciWOyKyG/BfTHq4CAyqoOfuzj5UJkKA8FlJETW2yhtDh+Ba3EgPnsVclFyzIw7E0HJxpsonoj17g3HPK/Q==",
	"darwin-arm64": "u2wAM9RzqyF4baO5oFVhcFUVWO1CCMLG6yC5/aPWCYGZPfL5ULMbeHt+0/3I0h3yaPx1m+PKSANO/61jPtDZcQ==",
};

function platform(target: PortableTarget): string { return target.startsWith("windows-") ? "win32" : target.split("-")[0]!; }
function architecture(target: PortableTarget): string { return target.split("-")[1]!; }

/** Only remove binaries for other hosts; all SDK sources/workers/assets remain. */
export function includeDependency(file: string, target: PortableTarget): boolean {
	if (file.split("/").includes(".bin")) return false;
	const onnx = /^node_modules\/onnxruntime-node\/bin\/napi-v\d+\/([^/]+)\/([^/]+)\//.exec(file);
	if (onnx && (onnx[1] !== platform(target) || onnx[2] !== architecture(target))) return false;
	if (target === "linux-x64" && /^node_modules\/@img\/sharp-(?:libvips-)?linuxmusl-/.test(file)) return false;
	return true;
}

async function collectFiles(directory: string, relative = "", include: (file: string) => boolean = () => true): Promise<string[]> {
	const files: string[] = [];
	for (const item of (await readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
		const file = relative ? `${relative}/${item.name}` : item.name;
		if (!include(file)) continue;
		if (item.isDirectory()) files.push(...await collectFiles(directory, file, include));
		else if (item.isFile()) files.push(file);
		else throw new Error(`Unsupported link or special file in portable input: ${file}`);
	}
	return files;
}

export async function verifyNativeBinary(file: string, target: PortableTarget): Promise<void> {
	const header = Buffer.from(await Bun.file(file).slice(0, 4096).arrayBuffer());
	const os = platform(target);
	const arch = architecture(target);
	let valid = false;
	if (os === "linux") valid = header.length >= 20 && header.toString("hex", 0, 4) === "7f454c46" && header[4] === 2 && header[5] === 1 && header.readUInt16LE(18) === (arch === "x64" ? 62 : 183);
	else if (os === "win32" && header.length >= 64 && header.toString("ascii", 0, 2) === "MZ") {
		const offset = header.readUInt32LE(60);
		valid = offset + 6 <= header.length && header.toString("hex", offset, offset + 4) === "50450000" && header.readUInt16LE(offset + 4) === 0x8664;
	} else if (os === "darwin") valid = header.length >= 8 && header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === (arch === "arm64" ? 0x0100000c : 0x01000007);
	if (!valid) throw new Error(`Native binary does not match ${target}: ${path.basename(file)}`);
}

async function command(args: string[], cwd: string): Promise<void> {
	const child = Bun.spawn(args, { cwd, env: { ...process.env, BUN_BE_BUN: "1" }, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
	if (await child.exited !== 0) throw new Error(`Build command failed: ${args[1]}`);
}

async function dependencies(directory: string, target: PortableTarget, metadata: string, lock: string): Promise<PayloadManifest> {
	await writeFile(path.join(directory, "package.json"), metadata);
	await writeFile(path.join(directory, "bun.lock"), lock);
	await command([process.execPath, "install", "--production", "--frozen-lockfile", "--ignore-scripts", "--os", platform(target), "--cpu", architecture(target)], directory);
	const files = await collectFiles(directory, "node_modules", file => includeDependency(file, target));
	const tag = `${platform(target)}-${architecture(target)}`;
	const nativeFiles = files.filter(file => file.startsWith(`node_modules/@oh-my-pi/pi-natives-${tag}/`) && file.endsWith(".node"));
	if (!nativeFiles.length) throw new Error(`Missing locked native SDK for ${target}`);
	for (const file of nativeFiles) await verifyNativeBinary(path.join(directory, file), target);
	return createPayload(directory, files, path.join(directory, "payload.gz"));
}

async function compilerRuntime(directory: string, target: PortableTarget): Promise<string> {
	const executable = path.join(directory, "bin", target.startsWith("windows-") ? "bun.exe" : "bun");
	const npmTarget = target.replace(/-arm64$/, "-aarch64");
	const name = "bun-" + npmTarget;
	const download = await fetch("https://registry.npmjs.org/@oven/" + name + "/-/" + name + "-" + bunVersion + ".tgz", { redirect: "error" });
	if (!download.ok) throw new Error(`Cannot download pinned Bun runtime for ${target}`);
	const tarball = path.join(directory, "runtime.tgz");
	await Bun.write(tarball, download);
	const hash = createHash("sha512");
	for await (const chunk of Bun.file(tarball).stream()) hash.update(chunk);
	if (hash.digest("base64") !== runtimeIntegrity[target]) throw new Error("Bun runtime download integrity mismatch");
	await command(["tar", "-xzf", tarball, "--strip-components=1", "--directory", directory, `package/bin/${path.basename(executable)}`], root);
	await rm(tarball);
	await verifyNativeBinary(executable, target);
	return executable;
}

// The entire application inventory, including the separately spawned SDK worker.
// Never walk a home directory, previous distribution, or even the whole source tree.
const sources = new Set([
	"src/client-path-router.ts", "src/client-paths.ts", "src/path-proof.ts", "src/route-grant.ts", "src/path-input.ts",
	"src/api.ts", "src/client.ts", "src/client-transport.ts", "src/config.ts",
	"src/exec-cwd.ts",
	"src/json.ts", "src/protocol.ts", "src/schemas.ts", "src/setup-state.ts",
	"src/standalone.ts", "src/standalone-profile.ts", "src/wire.ts", "src/runtime/environment.ts",
	"src/runtime/index.ts", "src/runtime/interactions.ts", "src/runtime/messages.ts", "src/runtime/worker.ts",
	"src/runtime/mac-computer.ts", "src/runtime/mac-worker.ts", "src/runtime/mac-signature.ts", "src/runtime/mac-wire.ts",
	"src/transfers/file-picker.ts", "src/transfers/source.ts", "src/transfers/policy.ts",
]);

async function application(stage: string, version: string): Promise<PayloadManifest> {
	for (const file of sources) {
		const input = path.join(root, file);
		if (!(await lstat(input)).isFile()) throw new Error("Expected regular file: " + file);
		const text = await readFile(input, "utf8");
		if (/-----BEGIN [^-]*PRIVATE KEY-----|client_[a-f0-9]{32}|ssh-ed25519 [A-Za-z0-9+/]{60}|\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/.test(text)) throw new Error("Identity or address in " + file);
		for (const { fileName } of ts.preProcessFile(text).importedFiles) {
			if (!fileName.startsWith(".")) continue;
			const resolved = path.posix.join(path.posix.dirname(file), fileName);
			if (!sources.has(resolved) && resolved !== "package.json") throw new Error("Non-client import: " + resolved);
		}
		await mkdir(path.dirname(path.join(stage, file)), { recursive: true });
		await writeFile(path.join(stage, file), text);
	}
	await writeFile(path.join(stage, "package.json"), JSON.stringify({ name: "bridge-client", type: "module", version }));
	await writeFile(path.join(stage, "bunfig.toml"), '[install]\nauto = "disable"\n');
	await copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
	return createPayload(stage, [...sources, "package.json", "bunfig.toml", "LICENSE"], path.join(stage, "payload.gz"));
}

async function build() {
	if (Bun.version !== bunVersion) throw new Error(`Portable builds require exactly Bun ${bunVersion}, found ${Bun.version}`);
	const outdir = path.join(root, "dist-client");
	await mkdir(outdir, { recursive: true });
	const metadata = await readFile(path.join(root, "package.json"), "utf8");
	const lock = await readFile(path.join(root, "bun.lock"), "utf8");
	const pkg = JSON.parse(metadata) as { version: string; dependencies: Record<string, string> };
	const locked = Bun.JSONC.parse(lock) as { workspaces: { "": { dependencies: Record<string, string> } } };
	if (JSON.stringify(pkg.dependencies) !== JSON.stringify(locked.workspaces[""].dependencies)) throw new Error("Production dependencies disagree with bun.lock");
	const stage = await mkdtemp(path.join(outdir, ".stage-"));
	try {
		const app = await application(stage, pkg.version);
		for (const target of portableTargets) {
			console.log("Preparing " + target);
			const directory = path.join(stage, target);
			await mkdir(directory);
			const manifest = await dependencies(directory, target, metadata, lock);
			const compiler = await compilerRuntime(directory, target);
			validatePayloadFiles([manifest, app]);
			const entry = path.join(stage, `launcher-${target}.ts`);
			await writeFile(entry, [
				`import dependencies from ${JSON.stringify(path.join(directory, "payload.gz"))} with { type: "file" };`,
				`import application from ${JSON.stringify(path.join(stage, "payload.gz"))} with { type: "file" };`,
				`import { launchPortable } from ${JSON.stringify(path.join(root, "scripts", "portable-launcher.ts"))};`,
				`try { await launchPortable([{file:dependencies,manifest:${JSON.stringify(manifest)}},{file:application,manifest:${JSON.stringify(app)}}], ${JSON.stringify(target)}); }`,
				`catch { console.error("Cannot start bridge-client. Check private cache permissions, free space and file integrity."); process.exitCode = 1; }`,
			].join("\n"));
			const name = `bridge-client-${target}${target.startsWith("windows-") ? ".exe" : ""}`;
			const outfile = path.join(outdir, name);
			const result = await Bun.build({
				entrypoints: [entry], target: "bun", minify: true,
				compile: {
					target: `bun-${target}`, outfile, executablePath: compiler,
					autoloadDotenv: false, autoloadBunfig: false, autoloadTsconfig: false, autoloadPackageJson: false,
					...(target.startsWith("windows-") ? { windows: { hideConsole: false, title: "Bridge Client", version: `${pkg.version}.0`, description: "Bridge standalone native client" } } : {}),
				},
			});
			if (!result.success) throw new AggregateError(result.logs, `Compilation failed for ${target}`);
			await verifyNativeBinary(outfile, target);
			const report = { format: 1, target, version: pkg.version, bun: bunVersion, lock: sha256(lock), executable: { file: name, sha256: await fileDigest(outfile), size: Bun.file(outfile).size }, dependencies: manifest, application: app };
			await writeFile(`${outfile}.json`, JSON.stringify(report, null, 2) + "\n");
			console.log(outfile);
		}
	} finally { await rm(stage, { recursive: true, force: true }); }
}

if (import.meta.main) await build();
