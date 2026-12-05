// SPDX-License-Identifier: MPL-2.0
// Shared fail-closed boundary for the native acceptance worker and its real TSP programs.
import assert from "node:assert/strict";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

function required(key: string): string {
	const value = process.env[key];
	assert.ok(value, `Missing ${key}; launch tests/tern/run-binding-cli.ts instead`);
	return value;
}
export const root = required("BINDING_ACCEPTANCE_ROOT");
assert.ok(isAbsolute(root) && root.startsWith("/tmp/bridge-native-binding-"));
assert.equal(realpathSync(root), root, "Acceptance root must not be a symlink");
const owned = lstatSync(root);
assert.ok(owned.isDirectory() && owned.uid === process.getuid?.() && (owned.mode & 0o777) === 0o700,
	"Acceptance root must be a private owned directory");
assert.notEqual(readlinkSync("/proc/self/ns/net"), required("BINDING_ACCEPTANCE_PARENT_NET"),
	"Refusing the production network namespace");

export const privateEnvironment: Record<string, string> = {};
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "TERN_CONFIG_DIR", "TERN_DAEMON_SOCKET", "STENCIL_FIXTURE_ROOT", "STENCIL_LOG_DIR", "BINDING_ACCEPTANCE_CONTROL"]) {
	const value = required(key);
	const suffix = relative(root, value);
	assert.ok(isAbsolute(value) && suffix !== "" && !suffix.startsWith("..") && !isAbsolute(suffix), `${key} must be inside the private root`);
	privateEnvironment[key] = value;
}
for (const key of ["PATH", "SHELL", "TERM", "LANG", "STENCIL_GPU", "BINDING_ACCEPTANCE_ROOT", "BINDING_ACCEPTANCE_TERN", "BINDING_ACCEPTANCE_BUN", "BINDING_ACCEPTANCE_PARENT_NET"]) privateEnvironment[key] = required(key);
for (const key of ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"]) privateEnvironment[key] = required(key);
export const executable = required("BINDING_ACCEPTANCE_TERN");
export const runtime = required("BINDING_ACCEPTANCE_BUN");
export const control = required("BINDING_ACCEPTANCE_CONTROL");
assert.equal(control, join(root, "run", "control.sock"));
assert.equal(process.env.TERN_DAEMON_SOCKET, join(root, "run", "daemon.sock"));
assert.equal(process.cwd(), root, "Native acceptance must run in its private working directory");
assert.ok(isAbsolute(executable) && isAbsolute(runtime));
const nativeSession = process.argv[1] === fileURLToPath(new URL("./native-binding-session.ts", import.meta.url));
export const serverPane = nativeSession ? required("TERN_PANE") : undefined;
if (nativeSession) {
	assert.equal(process.env.TERM_PROGRAM, "tern", "The native fixture must receive its actual private Tern shell environment");
	assert.ok(/^(0|[1-9][0-9]*)$/.test(serverPane!) && BigInt(serverPane!) <= 18_446_744_073_709_551_615n,
		"The native fixture requires its actual canonical uint64 TERN_PANE");
} else {
	assert.equal(process.env.TERN_PANE, undefined, "The acceptance worker must not inherit a production Tern pane");
}
for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "TERN_PANE_SOCKET", "TERN_WINDOW_KEY", "TERN_WINDOW_SOCKET"]) {
	assert.equal(process.env[key], undefined, `${key} must not be inherited from a real Tern/SSH session`);
}
