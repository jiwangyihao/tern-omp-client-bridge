// SPDX-License-Identifier: MPL-2.0
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { buildElevenPathInput } from "../../src/path-enrollment.ts";
import { PATH_SURVEY_INTERVAL_MS, PathSurvey } from "../../src/client-path-router.ts";

function eleven() {
	const pub = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
	const raw = Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!, "base64url");
	const ssh = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]).toString("base64");
	return buildElevenPathInput('{"original":2222,"new":2223,"tailnet":2224}', pub, ssh).paths;
}

test("one bounded survey over eleven candidates qualifies comparable routes and changes the failover choice", async () => {
	const paths = eleven(), survey = new PathSurvey();
	let now = 0, nonceReplies = 0;
	const clock = () => now;
	const rescue = survey.afterDisconnect(paths, now, 5_000);
	expect(rescue).toEqual(paths[0]!);
	const visited: string[] = [];
	for (let slot = 0; slot < paths.length; ++slot) {
		// Even at maximum interval jitter plus a 300 ms WAN RTT all slots fit in the window.
		now += 1.2 * PATH_SURVEY_INTERVAL_MS;
		const path = survey.nextProbe(paths, undefined, now)!;
		visited.push(path.id);
		// Two paths keep their owner-approved *rescue* order but never supply any verified RTT.
		if (path === paths[0] || path === paths[1]) continue;
		const rtt = path.group === "tailnet" ? 40 : 300 - slot;
		now += rtt;
		await survey.recordProof(path.id, rtt, async () => { ++nonceReplies; now += rtt; return rtt; }, () => true, clock);
	}
	expect(visited).toEqual(paths.map(p => p.id));
	expect(nonceReplies).toBe(7 * 9);
	expect(now).toBeLessThan(600_000);
	expect(paths.filter(p => survey.health.score(p.id, now) !== undefined)).toHaveLength(9);
	expect(survey.health.score(paths[0]!.id, now)).toBeUndefined();
	expect(survey.afterDisconnect(paths, now, 0)).toEqual(paths.at(-1)!);
	survey.health.failure(paths.at(-1)!.id, now);
	expect(survey.afterDisconnect(paths, now, 5000)).toEqual(paths.at(-2)!);
	// Expiry cannot preserve a measured score or displace the available original on stale samples.
	now += 600_000;
	expect(survey.afterDisconnect(paths, now, 0)).toBe("original");
	expect(survey.afterDisconnect(paths, now, 5000)).toEqual(paths[0]!);
});

test("a cancelled short probe never fabricates the remaining nonce results", async () => {
	const [p] = eleven(), survey = new PathSurvey();
	let alive = true, returned = 0;
	await survey.recordProof(p!.id, 2, async () => { alive = false; ++returned; return 1; }, () => alive, () => 500);
	expect(returned).toBe(1);
	expect(survey.health.score(p!.id, 501)).toBeUndefined();
});
