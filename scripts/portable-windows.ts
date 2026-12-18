// SPDX-License-Identifier: MPL-2.0
import { dlopen, FFIType, ptr } from "bun:ffi";

// Pseudo-handles can be -1. Bun's ptr values are JS numbers, which cannot
// round-trip UINT64_MAX; use signed 64-bit values across both FFI boundaries.
export const windowsCurrentProcessSymbols = {
	AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.i64], returns: FFIType.i32 },
	GetCurrentProcess: { args: [], returns: FFIType.i64 },
} as const;

/** A private, non-inheritable handle contains only this launcher and its children. */
export function containWindowsProcessTree(): void {
	const kernel = dlopen("kernel32.dll", {
		CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
		SetInformationJobObject: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		...windowsCurrentProcessSymbols,
		CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
	});
	const job = kernel.symbols.CreateJobObjectW(null, null);
	if (!job) { kernel.close(); throw new Error("Cannot create portable process job"); }
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION, Windows x64 ABI; LimitFlags at 16.
	const limits = Buffer.alloc(144);
	limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if (!kernel.symbols.SetInformationJobObject(job, 9, ptr(limits), limits.length)
		|| !kernel.symbols.AssignProcessToJobObject(job, kernel.symbols.GetCurrentProcess())) {
		kernel.symbols.CloseHandle(job);
		kernel.close();
		throw new Error("Cannot contain portable child processes");
	}
	// Do not close the handle manually: closing it would also terminate us.
	// Windows closes it even after TerminateProcess, killing the entire owned tree.
	kernel.close();
}
