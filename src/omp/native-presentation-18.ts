// SPDX-License-Identifier: MPL-2.0
import { CustomEditor, askToolRenderer, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { toolRenderers, type RenderResultContextOptions, type ToolRenderer } from "@oh-my-pi/pi-tui/tools";
import { VERSION } from "@oh-my-pi/pi-utils";
import { BridgeError, type ToolName } from "../protocol.ts";
import type { LegacyHostAdapter, NativeEditMode } from "./host-adapter-contract.ts";
import { installLegacyEditor } from "./legacy-attachment-editor.ts";

const TOOL_NAMES: readonly ToolName[] = ["bash", "edit", "read", "write", "eval", "grep", "glob"];
const HOOKS = ["describeCall", "describeResult"] as const;

/** Only semantic hooks: adding ANSI hooks would change the existing terminal path. */
export type NativePresentation = Required<Pick<ToolRenderer, typeof HOOKS[number]>> & Pick<ToolRenderer, "mergeCallAndResult">;

/**
 * Use the active host's public renderer registry, never a package-local copy.
 * OMP's supported extension loader rewrites these static public imports to its
 * bundled modules; a filesystem resolution path is not evidence of that binding.
 */
export function nativePresentations(api: Pick<ExtensionAPI, "pi">, editMode?: () => NativeEditMode | undefined): Record<ToolName, NativePresentation> {
	if (VERSION !== api.pi.VERSION || !toolRenderers.ask || api.pi.askToolRenderer !== toolRenderers.ask) {
		throw new BridgeError("host_renderer_mismatch", "Client bridge did not load the active OMP host's public renderer registry. Load the extension through OMP's native extension loader; refusing package-local renderer fallback.");
	}
	for (const name of TOOL_NAMES) {
		const renderer = toolRenderers[name];
		if (!renderer || HOOKS.some(hook => typeof renderer[hook] !== "function")) {
			throw new BridgeError("host_renderer_unavailable", `OMP does not expose the native TSP presentation hooks required for ${name}. Use an OMP host with public describeCall/describeResult support and reload the extension; no client bridge tool overrides were installed.`);
		}
	}
	function editOptions(options: RenderResultContextOptions): RenderResultContextOptions {
		if (options.renderContext?.editMode !== undefined) return options;
		const mode = editMode?.();
		if (mode === undefined) return options;
		// Semantic-only context: tool.mode would enable host preview waiting even
		// though this bridge does not install the resource-bearing openArgStream.
		return { ...options, renderContext: { ...options.renderContext, editMode: mode } };
	}
	// `media` lets a renderer name a file the host opens by path, on the agent
	// host. Paths of a client-owned result exist only on its device, so only the
	// returned bytes are a correct preview on a tool card. This does not reach
	// grouped reads: OMP shows their images by `details.mediaPath` outside tool
	// presentation, so client results reaching OMP carry no `mediaPath` at all.
	function resultOptions(name: ToolName, details: unknown, options: RenderResultContextOptions): RenderResultContextOptions {
		const base = name === "edit" ? editOptions(options) : options;
		return base.media && typeof details === "object" && details !== null && "clientBridge" in details ? { ...base, media: false } : base;
	}

	const presentations = {} as Record<ToolName, NativePresentation>;
	for (const name of TOOL_NAMES) {
		const renderer = toolRenderers[name]!;
		// Keep the host's TSP merge policy without opting into its ANSI renderer path.
		// Bind to the official renderer so its receiver semantics remain intact.
		presentations[name] = {
			describeCall: name === "edit"
				? (args, options) => renderer.describeCall!(args, editOptions(options))
				: renderer.describeCall!.bind(renderer),
			describeResult: (result, options, args) => renderer.describeResult!(result, resultOptions(name, result.details, options), args),
			mergeCallAndResult: renderer.mergeCallAndResult,
		};
	}
	return presentations;
}

// This is the legacy graph entry. The shared selector loads it through the
// active host loader, and checks these singleton identities before using it.
export const legacyHostAdapter = {
	version: VERSION, CustomEditor, askToolRenderer, nativePresentations, installLegacyEditor,
} satisfies LegacyHostAdapter;
