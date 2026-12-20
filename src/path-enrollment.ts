// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { normalizePathInput } from "./client-paths.ts";
import { BridgeError } from "./protocol.ts";

const port = z.number().int().min(1).max(65535);
const PortMap = z.object({ original: port, new: port, tailnet: port, overrides: z.record(z.ipv4(), port).optional() }).strict();

/** This operator-requested template is not loaded by the service and enrolls nothing. */
export function buildElevenPathInput(portFile: string, brokerPublicKey: string, sshHostKey: string) {
	const ports = PortMap.parse(JSON.parse(portFile));
	const paths = [
		...Array.from({ length: 5 }, (_, i) => ({ id: `O${i + 1}`, group: "original", ipv4: `173.231.15.${26 + i}`, port: ports.original })),
		...Array.from({ length: 5 }, (_, i) => ({ id: `N${i + 1}`, group: "new", ipv4: `187.52.42.${34 + i}`, port: ports.new })),
		{ id: "T1", group: "tailnet", ipv4: "100.67.121.77", port: ports.tailnet },
	];
	const overrides = ports.overrides ?? {};
	if (Object.keys(overrides).some(ip => !paths.some(p => p.ipv4 === ip))) throw new BridgeError("USAGE", "Port override is not one of the eleven candidate addresses.");
	return normalizePathInput({ brokerPublicKey, sshHostKey, paths: paths.map((p, priority) => ({ ...p, priority, port: overrides[p.ipv4] ?? p.port })) });
}
