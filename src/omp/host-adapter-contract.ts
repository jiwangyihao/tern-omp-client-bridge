// SPDX-License-Identifier: MPL-2.0
import type { ExtensionAPI, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import type { ToolName } from "../protocol.ts";

export type NativeEditMode = InstanceType<ExtensionAPI["pi"]["EditTool"]>["mode"];

// Only this flag is shared: legacy describe hooks and reactive render hooks
// have different return ABIs and must reach registerTool without conversion.
export type NativePresentations = Record<ToolName, { mergeCallAndResult?: boolean }>;

/** No import edge to the legacy implementation, including type-only edges. */
export interface LegacyHostAdapter {
	readonly version: string;
	readonly askToolRenderer: unknown;
	readonly CustomEditor: unknown;
	nativePresentations(api: Pick<ExtensionAPI, "pi">, editMode?: () => NativeEditMode | undefined): NativePresentations;
	installLegacyEditor(setEditorComponent: ExtensionUIContext["setEditorComponent"]): void;
}
