// SPDX-License-Identifier: MPL-2.0
import os from "node:os";
import path from "node:path";
import { BridgeError } from "./protocol.ts";

/** The same profile must supply the installed plugin and its machine-local metadata. */
export function ternDirectories(target?: string, environment: NodeJS.ProcessEnv = process.env, platform = process.platform, home = os.homedir()): { config: string; state: string } {
	const paths = platform === "win32" ? path.win32 : path.posix;
	const override = target ?? environment.TERN_CONFIG_DIR;
	if (override) {
		const directory = paths.resolve(override);
		return { config: directory, state: directory };
	}
	if (platform === "darwin") {
		const directory = paths.join(home, "Library", "Application Support", "Tern");
		return { config: directory, state: directory };
	}
	if (platform === "win32") {
		if (!environment.APPDATA || !environment.LOCALAPPDATA) throw new BridgeError("INSTALL_PATH", "APPDATA and LOCALAPPDATA are required, or supply an explicit Tern directory");
		return { config: paths.join(environment.APPDATA, "Tern"), state: paths.join(environment.LOCALAPPDATA, "Tern") };
	}
	return { config: paths.join(environment.XDG_CONFIG_HOME ?? paths.join(home, ".config"), "tern"),
		state: paths.join(environment.XDG_STATE_HOME ?? paths.join(home, ".local", "state"), "tern") };
}
