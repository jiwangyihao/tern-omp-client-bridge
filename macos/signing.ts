// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { bridgeSigner } from "../src/runtime/mac-signature.ts";

const developer = "3c8642a1a23b890912a9ca99c53ead4df8dfe8cd810fc0682aceca58f037ef0c";

export function signingSelector(certificates: string, identities: string): string {
	for (const match of certificates.matchAll(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/g)) {
		const signer = bridgeSigner(Buffer.from(match[1]!, "base64"));
		if (!signer) continue;
		for (const line of identities.split("\n")) {
			const identity = /^\s*\d+\) ([0-9A-Fa-f]{40}) "Apple Development: .+ \(([A-Z0-9]{10})\)"\s*$/.exec(line);
			if (identity && identity[1]!.toLowerCase() === signer.selector && createHash("sha256").update(identity[2]!).digest("hex") === developer) return signer.selector;
		}
	}
	throw new Error("Pinned Apple Development signing identity unavailable");
}
