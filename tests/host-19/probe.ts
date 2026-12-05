// SPDX-License-Identifier: MPL-2.0
// Runs only in the compiled host spawned by acceptance.py. Forward registrations
// to its real runner; inspect metadata without executing tools or submitting input.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI, ExtensionHandler, ToolCallEvent, ToolCallEventResult, ToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { VERSION } from "@oh-my-pi/pi-utils";

function renderRows(view: unknown): string[] {
	assert.ok(view && typeof view === "object" && "render" in view && typeof view.render === "function");
	const rows: unknown = view.render(32);
	assert.ok(Array.isArray(rows) && rows.every(row => typeof row === "string"), "expected terminal rows");
	return rows;
}

// Exercise the registered hooks with the compiled host's theme and calling
// convention. The host's private ui/tools registry is not an extension export.
function verifyPresentation(name: string, tool: ToolDefinition, args: Record<string, unknown>, theme: unknown): void {
	assert.ok(tool.renderCall && tool.renderResult, `${name}: missing reactive render hooks`);
	assert.equal(Reflect.get(tool, "mergeCallAndResult"), true, `${name}: lost merged presentation`);
	const text = "first\nsecond\nthird\nfourth\nfifth\nlast";
	const result = { content: [{ type: "text", text }] };
	for (const expanded of [false, true]) {
		const options = { expanded, isPartial: false };
		const call = renderRows(Reflect.apply(tool.renderCall, tool, [args, options, theme]));
		const output = renderRows(Reflect.apply(tool.renderResult, tool, [result, options, theme, args]));
		for (const rows of [call, output]) assert.ok(rows[0]?.includes("client_A"), `${name}: lost routed title`);
		assert.ok(output.includes("first"), `${name}: lost result content`);
		assert.equal(output.includes("last"), expanded, `${name}: ignored expansion state`);
	}
	if (name === "read") {
		const archived = { ...result, details: { clientBridge: {}, mediaPath: "/device-only/fixture.png" } };
		assert.equal(Reflect.apply(tool.renderResult, tool, [archived, { expanded: true }, theme, args]), text);
		assert.equal(archived.details.mediaPath, "/device-only/fixture.png", "renderer changed saved history");
	}
}

export default async function verifyActiveBridge(api: ExtensionAPI): Promise<void> {
	const root = process.env.BRIDGE_ACCEPTANCE_ROOT;
	assert.ok(root && root === process.cwd(), "probe requires its isolated working directory");
	assert.equal(api.pi.VERSION, VERSION, "probe loaded a package-local SDK instead of the running host");
	assert.equal(VERSION, process.env.BRIDGE_ACCEPTANCE_VERSION, "native host version does not match the verified release binary");
	const tools = new Map<string, ToolDefinition>();
	let gate: ExtensionHandler<ToolCallEvent, ToolCallEventResult> | undefined;
	const loader = process.env.BRIDGE_ACCEPTANCE_LOADER ?? join(root, "agent/extensions/tern-omp-client-bridge/index.ts");
	const loaded = await loadLegacyPiModule(loader) as { default: (api: ExtensionAPI) => unknown };
	await loaded.default(new Proxy(api, {
		get(target, key, receiver) {
			if (key === "on") return (event: string, handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>) => {
				if (event === "tool_call") gate = handler;
				return Reflect.apply(target.on, target, [event, handler]);
			};
			if (key !== "registerTool") return Reflect.get(target, key, receiver);
			return (definition: ToolDefinition) => {
				target.registerTool(definition);
				assert.ok(!tools.has(definition.name), `duplicate override ${definition.name}`);
				tools.set(definition.name, definition);
			};
		},
	}));
	api.on("input", () => {
		writeFileSync(join(root, "unexpected-submit"), "input received");
		return { handled: true }; // Fail closed: even a regression must not call a model.
	});
	api.on("session_start", async (_event, ctx) => {
		try {
			assert.equal(ctx.mode, "tui");
			assert.equal(ctx.hasUI, true);
			assert.ok(ctx.ui.supportsEditor);
			assert.ok(findScopedSettings(ctx.cwd), "missing native session Settings");
			let bashCwd: boolean | undefined;
			const path = "client:///fixture";
			const inputs: Record<string, Record<string, unknown>> = {
				eval: { language: "js", code: "1" }, bash: { command: "printf fixture" }, read: { path },
				write: { path, content: "fixture" }, edit: { input: "fixture", path, edits: [], old_string: "x", new_string: "y" },
				glob: { path }, grep: { path, pattern: "fixture" },
			};
			assert.deepEqual([...tools.keys()].sort(), Object.keys(inputs).sort());
			for (const [name, tool] of tools) {
				const schema = tool.parameters;
				assert.ok(typeof schema === "function", `${name}: not the host validator`);
				const input = inputs[name]!;
				const execution = name === "eval" || name === "bash";
				const client = execution ? { ...input, target: "client" } : input;
				assert.ok(schema.allows(input), `${name}: lost native input`);
				assert.ok(schema.allows({ ...client, clientId: "client_A" }), `${name}: named client rejected`);
				assert.ok(!schema.allows({ ...client, clientId: "not an id" }), `${name}: invalid clientId accepted`);
				if (execution) assert.ok(!schema.allows({ ...input, target: "device" }), `${name}: invalid target accepted`);
				if (name === "bash") {
					const properties = schema.toJsonSchema().properties;
					assert.ok(properties && typeof properties === "object", "registered Bash schema has no object properties");
					bashCwd = Object.hasOwn(properties, "cwd");
					assert.equal(bashCwd, VERSION === "19.2.1", "Bash cwd field does not match this official release");
				}
				verifyPresentation(name, tool, { ...client, clientId: "client_A" }, ctx.ui.theme);
			}
			// Exercise the registered decision and its cache keys without reading
			// a file, answering an approval, or creating a remembered grant.
			const read = tools.get("read");
			assert.ok(read && "approvalCacheTargets" in read && typeof read.approvalCacheTargets === "function" && typeof read.approval === "function");
			const hostPath = join(root, "agent", "config.yml");
			assert.deepEqual(read.approvalCacheTargets({ path: hostPath }), [hostPath]);
			const onClient = { path: `client://${hostPath}`, clientId: "client_A" };
			assert.equal(read.approvalCacheTargets(onClient), undefined, "client file inherited a host file/folder grant key");
			const decision = read.approval(onClient);
			assert.ok(typeof decision === "object" && decision.tier === "read" && decision.policy === "prompt",
				"cached approval mode must prompt for a client read without a host grant");
			assert.deepEqual(Reflect.apply(read.approval, read, [onClient, undefined, { prompts: false }]), decision,
				"tier-only query bypassed the client file approval boundary");
			const approval = tools.get("bash")?.approval;
			assert.ok(typeof approval === "function");
			const denied = approval({ command: "bridge-policy-probe fixture" });
			assert.ok(typeof denied === "object" && denied.policy === "deny" && denied.reason?.includes("bridge-policy-probe"), "scoped host Bash deny was lost");
			assert.deepEqual(Reflect.apply(approval, tools.get("bash"), [{ command: "bridge-policy-probe fixture" }, undefined, { prompts: false }]), denied,
				"tier-only query bypassed the scoped Bash deny");
			assert.ok(gate, "missing pre-dispatch gate");
			const decide = (command: string, target: string) => gate!({ type: "tool_call", toolName: "bash", toolCallId: "route-probe", input: { command, target } }, ctx);
			assert.equal((await decide("grep --help", "client"))?.block, true, "client tool-command line could run on the host");
			assert.equal((await decide("resolve --help", "client"))?.block, true, "client special command could run on the host");
			assert.equal((await decide("grep --help", "agent"))?.block, undefined, "agent command was incorrectly blocked");
			assert.equal((await decide("printf fixture", "client"))?.block, undefined, "ordinary client shell command was incorrectly blocked");
			writeFileSync(join(root, "activation.json"), JSON.stringify({ hostVersion: api.pi.VERSION, sdkVersion: VERSION,
				sessionId: ctx.sessionManager.getSessionId(), tools: [...tools.keys()].sort(), renderHooks: true, bashCwd,
				scopedDeny: true, clientBashGuard: true }), { flag: "wx" });
		} catch (error) {
			writeFileSync(join(root, "activation.json"), JSON.stringify({ error: String(error) }), { flag: "wx" });
		}
	});
}
