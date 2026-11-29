// SPDX-License-Identifier: MPL-2.0
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { NativeEditMode, NativePresentations } from "./host-adapter-contract.ts";
import { assertHostPresentationApi, legacyHostAdapter } from "./host-adapter.ts";
import { reactivePresentation } from "./native-presentation-19.ts";

export function nativePresentations(api: Pick<ExtensionAPI, "pi">, editMode?: () => NativeEditMode | undefined): NativePresentations {
	assertHostPresentationApi(api);
	if (legacyHostAdapter) return legacyHostAdapter.nativePresentations(api, editMode);
	return {
		bash: reactivePresentation("bash"), edit: reactivePresentation("edit"), read: reactivePresentation("read"),
		write: reactivePresentation("write"), eval: reactivePresentation("eval"), grep: reactivePresentation("grep"), glob: reactivePresentation("glob"),
	};
}
