// SPDX-License-Identifier: MPL-2.0
/** Validation order is shared by macOS atomic exchange and isolated Linux tests. */
export function exchangeVerified(current: string, candidate: string, rollback: boolean,
	verify: (path: string, managed: boolean) => void, swap: () => boolean): void {
	verify(current, rollback);
	verify(candidate, !rollback);
	if (!swap()) throw new Error("Cannot swap Bridge.app");
	try {
		verify(current, !rollback);
		verify(candidate, rollback);
	} catch (error) {
		if (!swap()) throw new Error("Rollback failed; previous bundle retained at " + candidate, { cause: error });
		verify(current, rollback);
		throw error;
	}
}
