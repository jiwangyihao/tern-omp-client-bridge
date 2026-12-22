// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { activateWindow, permissions, typeWindow } from "../../macos/input.ts";

const target = { id: "91", pid: 44, app: "Probe", title: "Input", focused: false, x: 0, y: 0, width: 720, height: 264 };
const other = { ...target, id: "92", pid: 45, focused: true };
const unexpected = async () => { throw new Error("Unexpected delivery"); };

test("activation validates wire identity before narrowing to native integers", () => {
	for (const args of [[91, 44], ["091", 44], ["0", 44], ["4294967296", 44], ["91"], ["91", "44"], ["91", 0], ["91", 1.2], ["91", 2147483648]]) {
		expect(() => activateWindow(args, () => 2)).toThrow("owner PID");
	}
});

test("activation rejects changed ownership, denied AX and failed raises; raise alone is not focus", () => {
	const args = [target.id, target.pid];
	expect(() => activateWindow(args, () => -1)).toThrow("identity");
	expect(() => activateWindow(args, () => -2)).toThrow("Accessibility");
	expect(() => activateWindow(args, () => 0)).toThrow("raise failed");
	for (const status of [1, 2]) {
		expect(activateWindow(args, (pid, id) => pid === 44 && id === 91 ? status : -1))
			.toEqual({ id: "91", pid: 44, raised: true, focused: status === 2 });
	}
});

for (const windows of [[target], [other, target]]) {
	test(`directed Unicode without takeover, ${windows.length - 1} unrelated window`, async () => {
		const posts: unknown[] = [];
		for (const owned of [undefined, target.pid]) {
			await typeWindow(windows, [target.id, "键入-test", {}], unexpected, async (...args) => { posts.push(args); }, owned);
		}
		expect(posts).toEqual([[44, 91, "键入-test"], [44, 91, "键入-test"]]);
	});
}

test("sibling windows, wrong process, takeover and modifiers fail closed", async () => {
	await expect(typeWindow([target, { ...other, pid: 44 }], ["91", "x"], unexpected, unexpected)).rejects.toThrow("Ambiguous");
	for (const args of [["92", "x"], ["91", "x", { takeover: true }], ["desktop", "x"]]) {
		await expect(typeWindow([target, other], args, unexpected, unexpected, 44)).rejects.toThrow("Owned input");
	}
	await expect(typeWindow([target], ["91", "x", { modifiers: ["cmd"] }], unexpected, unexpected)).rejects.toThrow("plain");
});

test("partial delivery never retries through native text insertion", async () => {
	let posts = 0;
	await expect(typeWindow([target], ["91", "abc"], unexpected, async () => {
		posts++;
		throw new Error("lost focus");
	})).rejects.toThrow("lost focus");
	expect(posts).toBe(1);
});

test("post, listen and accessibility preflights are independent", () => {
	expect(permissions(4)).toEqual({ inputPermission: "denied", inputMonitoringPermission: "denied", axPermission: "granted" });
	expect(permissions(1)).toEqual({ inputPermission: "granted", inputMonitoringPermission: "denied", axPermission: "denied" });
	expect(permissions(2)).toEqual({ inputPermission: "denied", inputMonitoringPermission: "granted", axPermission: "denied" });
});
