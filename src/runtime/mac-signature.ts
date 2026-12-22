// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const installedBridge = join(homedir(), "Applications/Bridge.app");
export const bundleId = "com.jiwangyihao.tern-omp-bridge";
const leaf = "8ff758a9e5c5aab5cad4f614560f53b06d679bbcf90f67e52fbe610c62f91d7d";
const requirement = "586d470f182ea95b526d2403b67dc6a32e412db8b44a7ad769e4bb7065957e6e";
const team = "5c69bbee1722f3d6db0ed4ca72e6e0b16e0600090e6613cee4a940c5c71eed10";

/** Only the pinned DER can supply a codesign selector or team. */
export function bridgeSigner(der: Buffer) {
	if (createHash("sha256").update(der).digest("hex") !== leaf) return null;
	const ou = /^OU=([A-Z0-9]{10})$/m.exec(new X509Certificate(der).subject)?.[1];
	if (!ou || createHash("sha256").update(ou).digest("hex") !== team) throw new Error("Wrong Bridge.app team");
	// SHA-1 is the Keychain selector, not the trust decision.
	const selector = createHash("sha1").update(der).digest("hex");
	const policy = `identifier "${bundleId}" and anchor apple generic and certificate leaf[subject.OU] = "${ou}" and certificate leaf = H"${selector}"`;
	return { selector, policy };
}

export function verifyBridge(app: string, managed = true): string {
	const dir = mkdtempSync(join(tmpdir(), "bridge-signature-"));
	function run(program: string, ...args: string[]) {
		const result = spawnSync("/usr/bin/" + program, args, { cwd: dir, encoding: "utf8", timeout: 10000 });
		if (result.status !== 0) throw new Error("Bridge.app failed " + program + " verification");
		return result;
	}
	try {
		if (realpathSync(app) !== app) throw new Error("Bridge.app must not be a link");
		const field = (key: string) => run("plutil", "-extract", key, "raw", join(app, "Contents/Info.plist")).stdout.trim();
		if (field("CFBundleIdentifier") !== bundleId || field("CFBundleExecutable") !== "Bridge") throw new Error("Wrong Bridge.app identity");
		let signer: ReturnType<typeof bridgeSigner> = null;
		for (const arch of run("lipo", "-archs", join(app, "Contents/MacOS/Bridge")).stdout.trim().split(/\s+/)) {
			const details = run("codesign", "-d", "--arch", arch, "-r-", "--extract-certificates", app).stdout;
			const dr = /^designated => (.+)$/m.exec(details)?.[1];
			signer = bridgeSigner(readFileSync(join(dir, "codesign0")));
			if (!signer) throw new Error("Wrong Bridge.app certificate");
			if (!dr || createHash("sha256").update(dr + "\n").digest("hex") !== requirement) throw new Error("Bridge.app designated requirement changed");
		}
		if (!signer) throw new Error("Missing Bridge.app signature");
		run("codesign", "--verify", "--deep", "--strict", "--all-architectures", "-R=" + signer.policy, app);
		if (managed && field("BridgeComputerProtocol") !== "1") throw new Error("Bridge.app does not support managed computer requests");
		return signer.selector;
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
