// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { PathHealth, type ClientPath } from "../../src/client-paths.ts";

const paths: readonly ClientPath[] = [
	{ id: "original-1", ipv4: "192.0.2.1", port: 22, group: "original", priority: 1 },
	{ id: "original-2", ipv4: "192.0.2.2", port: 443, group: "original", priority: 2 },
	{ id: "alternate", ipv4: "198.51.100.1", port: 22, group: "alternate", priority: 3 },
];
const origin = 1_000_000;
function measured(health: PathHealth, id: string, rtts: readonly number[], now = origin): void {
	for (const rtt of rtts) health.success(id, rtt, now);
}

test("unmeasured rescue order is explicit priority, never a measured quality rank", () => {
	const health = new PathHealth(() => 0.5);
	expect(health.choose([paths[2]!, paths[1]!, paths[0]!], origin)).toBe(paths[0]);
	for (const item of paths) expect(health.score(item.id, origin)).toBeUndefined();
	measured(health, paths[2]!.id, [1, 1, 1, 1, 1, 1, 1]);
	expect(health.score(paths[2]!.id, origin)).toBeUndefined();
	expect(health.choose(paths, origin)).toBe(paths[0]);
	health.success(paths[2]!.id, 1, origin);
	expect(health.score(paths[2]!.id, origin)).toBe(1);
	expect(health.choose(paths, origin)).toBe(paths[2]);
});

test("ranking uses p90, adjacent-success jitter, and real failed attempts, not fabricated timeout RTT", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
	expect(health.score(paths[0]!.id, origin)).toBe(110);
	health.failure(paths[0]!.id, origin);
	expect(health.score(paths[0]!.id, origin)).toBeCloseTo(110 + 1000 / 11);
	measured(health, paths[1]!.id, Array(8).fill(120));
	expect(health.choose(paths.slice(0, 2), origin + 5000)).toBe(paths[1]);
	const failuresOnly = new PathHealth(() => 0.5);
	for (let n = 0; n < 8; n++) failuresOnly.failure(paths[2]!.id, origin);
	expect(failuresOnly.score(paths[2]!.id, origin)).toBeUndefined();
});

test("failed attempts cannot fill the eight-success RTT requirement", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, Array(7).fill(40));
	health.failure(paths[0]!.id, origin);
	expect(health.score(paths[0]!.id, origin)).toBeUndefined();
	health.success(paths[0]!.id, 40, origin);
	expect(health.score(paths[0]!.id, origin)).toBeCloseTo(40 + 1000 / 9);
	const sparse = new PathHealth(() => 0.5);
	sparse.success(paths[0]!.id, 40, origin);
	for (let n = 0; n < 7; n++) sparse.failure(paths[0]!.id, origin);
	expect(sparse.score(paths[0]!.id, origin)).toBeUndefined();
});

test("the rolling window expires proof samples and cannot borrow another client's history", () => {
	const first = new PathHealth();
	const second = new PathHealth();
	measured(first, paths[2]!.id, Array(8).fill(40));
	expect(first.score(paths[2]!.id, origin + 599_999)).toBe(40);
	expect(second.score(paths[2]!.id, origin)).toBeUndefined();
	expect(second.choose(paths, origin)).toBe(paths[0]);
	expect(first.score(paths[2]!.id, origin + 600_000)).toBeUndefined();
	expect(first.choose(paths, origin + 600_000)).toBe(paths[0]);
	first.success(paths[2]!.id, 1, origin + 600_000);
	expect(first.score(paths[2]!.id, origin + 600_000)).toBeUndefined();
});

test("backward clock changes discard quality history without bypassing cooldown", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, Array(8).fill(10));
	health.failure(paths[0]!.id, origin);
	expect(health.score(paths[0]!.id, origin - 1000)).toBeUndefined();
	expect(health.nextDelay([paths[0]!], origin - 1000)).toBe(5000);
	expect(health.choose([paths[0]!], origin - 1000)).toBeUndefined();
});

test("network failures use bounded exponential jitter and success resets only network cooldown", () => {
	const health = new PathHealth(() => 0.5);
	let now = origin;
	for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]) {
		health.failure(paths[0]!.id, now);
		expect(health.nextDelay([paths[0]!], now)).toBe(delay);
		expect(health.choose([paths[0]!], now + delay - 1)).toBeUndefined();
		now += delay;
		expect(health.choose([paths[0]!], now)).toBe(paths[0]);
	}
	health.success(paths[0]!.id, 20, now);
	health.failure(paths[0]!.id, now);
	expect(health.nextDelay([paths[0]!], now)).toBe(5000);
	const lower = new PathHealth(() => 0);
	const upper = new PathHealth(() => 1);
	lower.failure(paths[0]!.id, now); upper.failure(paths[0]!.id, now);
	expect(lower.nextDelay([paths[0]!], now)).toBe(4000);
	expect(upper.nextDelay([paths[0]!], now)).toBe(6000);
});

test("trust errors quarantine a candidate indefinitely, even after apparent success or elapsed windows", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, Array(8).fill(1));
	health.failure(paths[0]!.id, origin, true);
	measured(health, paths[0]!.id, Array(8).fill(1), origin + 3_600_000);
	expect(health.score(paths[0]!.id, origin + 3_600_000)).toBeUndefined();
	expect(health.choose([paths[0]!], origin + 3_600_000)).toBeUndefined();
	expect(health.nextDelay([paths[0]!], origin + 3_600_000)).toBe(Infinity);
	expect(health.choose(paths, origin + 3_600_000)).toBe(paths[1]);
});

test("a failed group loses preference without permanently excluding its other approved routes", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, Array(8).fill(1));
	measured(health, paths[2]!.id, Array(8).fill(100));
	expect(health.choose(paths, origin, "original")).toBe(paths[2]);
	health.failure(paths[0]!.id, origin);
	expect(health.choose(paths, origin)).toBe(paths[2]);
	health.failure(paths[1]!.id, origin);
	expect(health.choose(paths, origin + 5000)).toBe(paths[2]);
	health.failure(paths[2]!.id, origin + 5000);
	expect(health.choose(paths, origin + 5000, "alternate")).toBe(paths[0]);
	expect(health.choose(paths, origin + 700_000)).toBe(paths[0]);
});

test("all network paths cooling down gives a finite wake-up, and quarantines cannot cause busy retry", () => {
	const health = new PathHealth(() => 0.5);
	health.failure(paths[0]!.id, origin, true);
	health.failure(paths[1]!.id, origin);
	health.failure(paths[2]!.id, origin + 1000);
	expect(health.choose(paths, origin + 1000)).toBeUndefined();
	expect(health.nextDelay(paths, origin + 1000)).toBe(4000);
	expect(health.choose(paths, origin + 5000)).toBe(paths[1]);
	expect(health.nextDelay(paths, origin + 5000)).toBe(0);
	expect(health.choose([], origin + 5000)).toBeUndefined();
	expect(health.nextDelay([], origin + 5000)).toBe(Infinity);
});

test("invalid measurements cannot introduce NaN, infinity, or negative RTT rankings", () => {
	for (const value of [NaN, Infinity, -1]) {
		const health = new PathHealth();
		expect(() => health.success(paths[0]!.id, value, origin)).toThrow(RangeError);
		expect(() => health.success(paths[0]!.id, 1, value)).toThrow(RangeError);
		expect(health.score(paths[0]!.id, origin)).toBeUndefined();
	}
});

test("fresh verified rank takes precedence over a different-group unmeasured rescue path", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, Array(8).fill(80));
	expect(health.choose(paths, origin, "original")).toBe(paths[0]);
	health.failure(paths[0]!.id, origin);
	expect(health.choose(paths, origin, "original")).toBe(paths[2]);
	expect(health.choose(paths, origin + 5000, "original")).toBe(paths[0]);
	expect(health.choose(paths, origin + 600_000, "original")).toBe(paths[2]);
});

test("generation reset clears quality and network backoff but cannot clear a trust quarantine", () => {
	const health = new PathHealth(() => 0.5);
	measured(health, paths[0]!.id, Array(8).fill(1));
	measured(health, paths[1]!.id, Array(8).fill(20));
	health.failure(paths[0]!.id, origin, true);
	health.failure(paths[1]!.id, origin);
	health.resetMeasurements();
	expect(health.score(paths[0]!.id, origin + 1)).toBeUndefined();
	expect(health.score(paths[1]!.id, origin + 1)).toBeUndefined();
	expect(health.choose([paths[0]!], origin + 1)).toBeUndefined();
	expect(health.nextDelay([paths[0]!], origin + 1)).toBe(Infinity);
	expect(health.nextDelay([paths[1]!], origin + 1)).toBe(0);
	measured(health, paths[0]!.id, Array(8).fill(1), origin + 2);
	expect(health.choose(paths, origin + 2)).toBe(paths[1]);
});
