// SPDX-License-Identifier: MPL-2.0
// A real native TSP program, not a compiled OMP/model. The production DraftBridge
// owns registration, the hidden destination widget, claims and terminal outcomes.
// Installed OMP editor/controllers build the widget; TUI sends it through the real
// PTY to Tern. The test never invents destination/session/binding broker records.
import { root } from "./native-binding-environment.ts";
import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProcessTerminal, Text, TUI } from "@oh-my-pi/pi-tui";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { NativeSurface } from "@oh-my-pi/pi-tui/native/node";
import { BrokerClient } from "../../src/broker-client.ts";
import { DraftBridge } from "../../src/omp/draft.ts";
import { nativeDraftHost } from "./native-draft.ts";

const name = process.argv[2];
assert.ok(name === "alpha" || name === "beta");
const manager = SessionManager.inMemory(root);
const native = await nativeDraftHost(manager);
native.editor.setText(`private unsent ${name}`);
const terminal = new TUI(new ProcessTerminal());
const title = new Text(`Native DraftBridge ${name} — no model process`, 0, 0);
const provider = {
	renderFrame: () => ({ viewport: [...title.render(100), ...native.editor.render(100)] }),
	acknowledgeHistory: () => { throw new Error("Fixture has no terminal history batches"); },
	describeSurface: (): NativeSurface => ({ main: [title], dock: [native.above, native.editor, native.below] }),
};
terminal.setFrameProvider(provider);
terminal.setFocus(native.editor);
const transport = new BrokerClient({ stateDir: join(root, "broker") });
const bridge = new DraftBridge(transport, {
	mode: "tui", hasUI: true, agent: { kind: "main", id: "Main", name: "main", depth: 0 }, sessionManager: manager,
	ui: { ...native.ui, setWidget: (...args) => { native.ui.setWidget(...args); terminal.requestRender(); } },
}, () => { terminal.requestRender(); });
const originalSubmit = native.editor.onSubmit;
native.editor.onSubmit = text => { originalSubmit?.(text); bridge.submitted(); };
let previous = "";
const report = join(root, "reports", `${name}.json`);
function publish(): void {
	const content = JSON.stringify({ name, pid: process.pid, sessionId: manager.getSessionId(), destinationId: native.destinationId(), draft: native.editor.getText(), submitted: native.submitted() });
	if (content === previous) return;
	writeFileSync(`${report}.tmp`, content, { mode: 0o600 });
	renameSync(`${report}.tmp`, report);
	previous = content;
}
const tick = setInterval(() => { publish(); terminal.requestRender(); }, 50);
let closing = false;
async function close(): Promise<void> {
	if (closing) return;
	closing = true;
	clearInterval(tick);
	bridge.close();
	await bridge.settled();
	transport.close();
	native.controller.disposeComposerShapes();
	terminal.stop();
	process.exit(0);
}
terminal.addInputListener(data => {
	if (data === "\x03" || data === "\x04") { void close(); return { consume: true }; }
	return undefined;
});
process.once("SIGTERM", () => { void close(); });
process.once("SIGINT", () => { void close(); });
terminal.start();
publish();
