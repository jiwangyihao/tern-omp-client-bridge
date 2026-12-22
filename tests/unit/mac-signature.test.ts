// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { signingSelector } from "../../macos/signing.ts";
import { bridgeSigner } from "../../src/runtime/mac-signature.ts";

test("no local signing materials or an identity label alone cannot authorize a build", () => {
	for (const identities of ["", `  1) ${"A".repeat(40)} "Apple Development: Example (0123456789)"`]) {
		expect(() => signingSelector("", identities)).toThrow("Pinned Apple Development");
	}
});

test("even a trusted certificate with a matching local selector cannot replace the pinned leaf", () => {
	const pem = rootCertificates[0]!;
	const certificate = new X509Certificate(pem);
	const selector = certificate.fingerprint.replaceAll(":", "");
	expect(bridgeSigner(certificate.raw)).toBeNull();
	expect(() => signingSelector(pem, `  1) ${selector} "Apple Development: Example (0123456789)"`)).toThrow("Pinned Apple Development");
});
