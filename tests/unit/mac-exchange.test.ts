// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { exchangeVerified } from "../../macos/exchange-core.ts";

function fixture(failAfterSwap = false, failRollback = false) {
	const bundles = { current: "old", candidate: "new" };
	let swaps = 0;
	const verify = (path: string, managed: boolean) => {
		const value = bundles[path as keyof typeof bundles];
		if ((managed && value !== "new") || (failAfterSwap && swaps === 1 && path === "current")) throw new Error("Rejected bundle");
	};
	const swap = () => {
		if (failRollback && swaps === 1) return false;
		[bundles.current, bundles.candidate] = [bundles.candidate, bundles.current];
		swaps++;
		return true;
	};
	return { bundles, verify, swap };
}

test("verified upgrade retains previous bundle and explicit rollback restores it", () => {
	const f = fixture();
	exchangeVerified("current", "candidate", false, f.verify, f.swap);
	expect(f.bundles).toEqual({ current: "new", candidate: "old" });
	exchangeVerified("current", "candidate", true, f.verify, f.swap);
	expect(f.bundles).toEqual({ current: "old", candidate: "new" });
});

test("failed post-swap validation restores previous bundle", () => {
	const f = fixture(true);
	expect(() => exchangeVerified("current", "candidate", false, f.verify, f.swap)).toThrow("Rejected bundle");
	expect(f.bundles).toEqual({ current: "old", candidate: "new" });
});

test("failed rollback names recoverable previous bundle", () => {
	const f = fixture(true, true);
	expect(() => exchangeVerified("current", "candidate", false, f.verify, f.swap)).toThrow("previous bundle retained at candidate");
	expect(f.bundles.candidate).toBe("old");
});

test("candidate rejection and atomic swap failure leave installed bundle intact", () => {
	const f = fixture();
	f.bundles.candidate = "invalid";
	expect(() => exchangeVerified("current", "candidate", false, f.verify, f.swap)).toThrow("Rejected bundle");
	expect(f.bundles.current).toBe("old");
	f.bundles.candidate = "new";
	expect(() => exchangeVerified("current", "candidate", false, f.verify, () => false)).toThrow("Cannot swap");
	expect(f.bundles.current).toBe("old");
});
