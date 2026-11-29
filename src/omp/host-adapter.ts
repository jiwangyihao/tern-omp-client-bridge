// SPDX-License-Identifier: MPL-2.0
import { fileURLToPath } from "node:url";
import * as hostSdk from "@oh-my-pi/pi-coding-agent";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import * as hostTui from "@oh-my-pi/pi-tui";
import { VERSION } from "@oh-my-pi/pi-utils";
import { isRecord } from "../json.ts";
import { BridgeError } from "../protocol.ts";
import type { LegacyHostAdapter } from "./host-adapter-contract.ts";

const askPresenter: unknown = Reflect.get(hostSdk, "askPresenter");
const askToolRenderer: unknown = Reflect.get(hostSdk, "askToolRenderer");
const CustomEditor: unknown = Reflect.get(hostSdk, "CustomEditor");

function presentationAbi(): "legacy" | "reactive" {
	if (hostSdk.VERSION !== VERSION) {
		throw new BridgeError("host_renderer_mismatch", "Client bridge loaded inconsistent OMP SDK modules; refusing package-local presentation.");
	}
	if (askPresenter === undefined && isRecord(askToolRenderer)
		&& typeof askToolRenderer.describeCall === "function" && typeof askToolRenderer.describeResult === "function"
		&& typeof CustomEditor === "function") return "legacy";
	if (askToolRenderer === undefined && isRecord(askPresenter)
		&& typeof askPresenter.call === "function" && typeof askPresenter.result === "function"
		&& typeof Reflect.get(hostTui, "jsx") === "function" && typeof Reflect.get(hostTui, "isUiNode") === "function") return "reactive";
	throw new BridgeError("host_renderer_unavailable", `Unsupported OMP presentation ABI (${VERSION}); no client bridge tool overrides were installed.`);
}

const abi = presentationAbi();

async function loadLegacyAdapter(): Promise<LegacyHostAdapter> {
	// Both host loaders traverse literal imports/requires AND type-only edges.
	// Start a separate native-loader graph only after selecting the legacy ABI;
	// its static TUI imports still bind to that host, never to our node_modules.
	const loaded = await loadLegacyPiModule(fileURLToPath(new URL("./native-presentation-18.ts", import.meta.url)));
	const adapter = isRecord(loaded) ? loaded.legacyHostAdapter : undefined;
	if (!isRecord(adapter) || adapter.version !== VERSION || adapter.askToolRenderer !== askToolRenderer
		|| adapter.CustomEditor !== CustomEditor || typeof adapter.nativePresentations !== "function"
		|| typeof adapter.installLegacyEditor !== "function") {
		throw new BridgeError("host_renderer_mismatch", "Client bridge did not load the active OMP host’s legacy adapter; refusing package-local presentation and editor replacement.");
	}
	return adapter as unknown as LegacyHostAdapter;
}

export const legacyHostAdapter = abi === "legacy" ? await loadLegacyAdapter() : undefined;

/** Compare exported singleton identities, not version strings alone. */
export function assertHostPresentationApi(api: Pick<ExtensionAPI, "pi">): void {
	if (api.pi.VERSION !== VERSION || (abi === "legacy"
		? Reflect.get(api.pi, "askToolRenderer") !== askToolRenderer || Reflect.get(api.pi, "CustomEditor") !== CustomEditor
		: Reflect.get(api.pi, "askPresenter") !== askPresenter)) {
		throw new BridgeError("host_renderer_mismatch", "Client bridge did not load the active OMP host’s SDK; refusing package-local presentation.");
	}
}
