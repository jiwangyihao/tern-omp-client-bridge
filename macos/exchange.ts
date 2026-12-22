// SPDX-License-Identifier: MPL-2.0
import { dlopen, FFIType, ptr } from "bun:ffi";
import { verifyBridge } from "../src/runtime/mac-signature.ts";
import { exchangeVerified } from "./exchange-core.ts";

const lib = dlopen("/usr/lib/libSystem.B.dylib", { renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });

/** Both paths stay recoverable, including when post-swap validation fails. */
export function exchange(current: string, candidate: string, rollback = false) {
	const from = Buffer.from(candidate + "\0"), to = Buffer.from(current + "\0");
	const swap = () => lib.symbols.renamex_np(ptr(from), ptr(to), 2) === 0;
	exchangeVerified(current, candidate, rollback, verifyBridge, swap);
}
