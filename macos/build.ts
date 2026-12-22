// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleId, installedBridge, verifyBridge } from "../src/runtime/mac-signature.ts";
import { signingSelector } from "./signing.ts";
import { checkRuntimePins } from "../src/runtime-pins.ts";
import pkg from "../package.json";
import { exchange } from "./exchange.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

if (process.platform !== "darwin") throw new Error("Bridge.app requires macOS and Xcode");
const root = realpathSync(join(import.meta.dir, ".."));
const output = join(root, "dist-macos/Bridge.app");
const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--upgrade")) throw new Error("Usage: bun macos/build.ts [--upgrade]");
const identities = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
const certificates = execFileSync("/usr/bin/security", ["find-certificate", "-a", "-c", "Apple Development:", "-p"], { encoding: "utf8" });
const signingIdentity = signingSelector(certificates, identities);
if (args.length || existsSync(installedBridge)) verifyBridge(installedBridge, false);
if (args.length) {
	verifyBridge(output);
	const stage = mkdtempSync(join(dirname(installedBridge), ".Bridge-"));
	const candidate = join(stage, "Bridge.app");
	execFileSync("/usr/bin/ditto", [output, candidate]);
	verifyBridge(candidate);
	await checkRuntimePins(root, JSON.parse(readFileSync(join(candidate, "Contents/Resources/runtime.json"), "utf8")));
	exchange(installedBridge, candidate);
	console.log("Previous verified bundle retained at " + candidate);
} else {
	mkdirSync(dirname(output), { recursive: true });
	if (existsSync(output)) throw new Error("Use a clean dist-macos directory");
	const stage = mkdtempSync(join(dirname(output), ".build-"));
	try {
		const app = join(stage, "Bridge.app"), contents = join(app, "Contents"), frameworks = join(contents, "Frameworks");
		mkdirSync(frameworks, { recursive: true });
		mkdirSync(join(contents, "MacOS"));
		const resources = join(contents, "Resources");
		mkdirSync(resources);
		const sources = ["worker.ts", "mac-computer.ts", "mac-worker.ts", "mac-wire.ts", "mac-signature.ts"];
		const hashes = Object.fromEntries(sources.map(name => [name, createHash("sha256").update(readFileSync(join(root, "src/runtime", name))).digest("hex")]));
		hashes.bun = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
		writeFileSync(join(resources, "runtime.json"), JSON.stringify(hashes));
		const main = join(contents, "MacOS/Bridge"), ui = join(frameworks, "BridgeUI.dylib"), addon = join(frameworks, "Desktop.node");
		const plist = join(contents, "Info.plist");
		writeFileSync(plist, JSON.stringify({ CFBundleIdentifier: bundleId, CFBundleExecutable: "Bridge", CFBundleName: "Bridge", CFBundlePackageType: "APPL", CFBundleVersion: pkg.version, CFBundleShortVersionString: pkg.version, LSMinimumSystemVersion: "14.0", LSUIElement: true, BridgeComputerProtocol: "1", NSAppleEventsUsageDescription: "Verify a reply from Bridge’s bundled input test window." }));
		execFileSync("/usr/bin/plutil", ["-convert", "xml1", plist]);
		const helper = join(contents, "Helpers/BridgeProbe.app/Contents");
		mkdirSync(join(helper, "MacOS"), { recursive: true });
		const helperPlist = join(helper, "Info.plist");
		writeFileSync(helperPlist, JSON.stringify({ CFBundleIdentifier: bundleId + ".probe", CFBundleExecutable: "BridgeProbe", CFBundleName: "BridgeProbe", CFBundlePackageType: "APPL", CFBundleVersion: pkg.version, LSUIElement: true }));
		execFileSync("/usr/bin/plutil", ["-convert", "xml1", helperPlist]);
		const swift = (...args: string[]) => execFileSync("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-O", ...args], { cwd: root, env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: "14.0" } });
		swift("macos/Probe.swift", "-o", join(helper, "MacOS/BridgeProbe"));
		swift("-emit-library", "-module-name", "BridgeUI", "macos/Bridge.swift", "macos/ManagedBridge.swift", "macos/Input.swift", "-o", ui);
		const tag = "darwin-" + process.arch;
		copyFileSync(join(root, "node_modules/@oh-my-pi/pi-natives-" + tag, "pi_natives." + tag + ".node"), addon);
		execFileSync(process.execPath, ["build", "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "macos/host.ts", "--outfile", main], { cwd: root });
		const entitlements = join(stage, "jit.plist");
		writeFileSync(entitlements, '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.automation.apple-events</key><true/></dict></plist>');
		for (const file of [dirname(helper), ui, addon, app]) execFileSync("/usr/bin/codesign", ["--force", "--sign", signingIdentity, "--options", "runtime", ...(file === app ? ["--entitlements", entitlements] : []), file]);
		verifyBridge(app);
		execFileSync(main, ["--verify-host"], { stdio: "inherit" });
		renameSync(app, output);
	} finally { rmSync(stage, { force: true, recursive: true }); }
}
