// SPDX-License-Identifier: MPL-2.0
import { CString, dlopen, FFIType, ptr } from "bun:ffi";
import { activateWindow, permissions, typeWindow } from "./input.ts";
import { launchProbe } from "./probe.ts";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fstatSync, lstatSync, readFileSync } from "node:fs";
import { bundleId, installedBridge, verifyBridge } from "../src/runtime/mac-signature.ts";
import { receive, send, surface, type Request } from "../src/runtime/mac-wire.ts";
import type { DesktopSession } from "@oh-my-pi/pi-natives";
import { spawnSync } from "node:child_process";
import { authorizeDesktop, DesktopGrants, type DesktopGrant } from "./grants.ts";

const app = dirname(dirname(dirname(process.execPath)));
const signingIdentity = verifyBridge(app);
const frameworks = join(app, "Contents/Frameworks");
const ui = dlopen(join(frameworks, "BridgeUI.dylib"), {
	bridgeMenu: { args: [FFIType.i32], returns: FFIType.void }, bridgeConsent: { args: [], returns: FFIType.i32 },
	bridgePeer: { args: [FFIType.i32], returns: FFIType.i32 },
	bridgePeerIdentity: { args: [], returns: FFIType.ptr },
	bridgePermissions: { args: [], returns: FFIType.i32 },
	bridgeRefreshWorkspace: { args: [], returns: FFIType.void },
	bridgeActivate: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
	bridgeKey: { args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
	bridgeKeyFailure: { args: [], returns: FFIType.ptr },
	bridgeEndKeys: { args: [], returns: FFIType.void },
	bridgePing: { args: [FFIType.i32], returns: FFIType.i32 },
});
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--verify-host") {
	// Load the exact sealed ABI without constructing a session or probing TCC.
	const addon = require(join(frameworks, "Desktop.node"));
	for (const method of Object.keys(surface)) if (!(method in addon.DesktopSession.prototype)) throw new Error("Unsupported desktop ABI: " + method);
	console.log("Bridge computer protocol 1");
	process.exit(0);
}
if (app !== installedBridge) throw new Error("Bridge must be installed in ~/Applications");
if (!args.length || (args.length === 1 && args[0] === "--managed")) {
	ui.symbols.bridgeMenu(args.length);
	process.exit(0);
}
if (args.length !== 1 || args[0] !== "--computer") process.exit(2);
const input = fstatSync(0);
if (!input.isFile() || input.uid !== process.getuid!() || (input.mode & 0o077) || input.size > 512) process.exit(2);
const { dir, nonce } = JSON.parse(readFileSync(0, "utf8"));
if (typeof dir !== "string" || !/^\/private\/tmp\/tern-computer-[a-zA-Z0-9]{6}$/.test(dir) || typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce)) process.exit(2);
const folder = lstatSync(dir), file = lstatSync(dir + "/request"), endpoint = lstatSync(dir + "/session");
if (!folder.isDirectory() || folder.uid !== input.uid || (folder.mode & 0o077) || file.dev !== input.dev || file.ino !== input.ino || !endpoint.isSocket() || endpoint.uid !== input.uid) process.exit(2);
const socket = connect(dir + "/session");
let session: DesktopSession | undefined;
socket.on("error", () => socket.destroy());
socket.on("close", () => { session?.cancel(); process.exit(0); });
socket.on("connect", () => {
	const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
	if (fd === undefined || !ui.symbols.bridgePeer(fd)) return socket.destroy();
	let consent: number;
	try {
		const peerPointer = ui.symbols.bridgePeerIdentity();
		if (!peerPointer) return socket.destroy();
		const peer = JSON.parse(new CString(peerPointer).toString()) as DesktopGrant["peer"];
		const details = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", app], { encoding: "utf8", timeout: 10000 });
		const cdhash = details.status === 0 ? /^CDHash=([a-f0-9]+)$/mi.exec(details.stderr)?.[1] : undefined;
		if (!cdhash) throw new Error("Missing host CDHash");
		const identity: DesktopGrant = { bundleId, cdhash, certificate: signingIdentity, peer };
		const grants = new DesktopGrants();
		consent = authorizeDesktop(grants, identity, () => ui.symbols.bridgeConsent());
	} catch (error) {
		console.error("Desktop authorization unavailable:", error);
		return socket.destroy();
	}
	if (consent !== 1 && consent !== 2 && consent !== 3) return socket.destroy();
	const probe = consent === 2 ? launchProbe(app, ui.symbols.bridgePing) : undefined;
	const refs = new Set<string>();
	void probe?.ready.catch(() => socket.destroy());
	let generation = 0, typing = false, delivered = false;
	async function type(args: unknown[], desktop: DesktopSession) {
		if (typing) throw new Error("Window input in progress");
		typing = true;
		delivered = false;
		const start = generation;
		try {
			const windows = await desktop.listWindows();
			if (start !== generation || socket.destroyed) throw new Error("Input cancelled");
			return await typeWindow(windows, args, () => Reflect.apply(desktop.typeText, desktop, args), async (pid, id, text) => {
				let count = 0;
				for (const character of text) {
					const bytes = Buffer.from(character + "\0");
					if (start !== generation || socket.destroyed) throw new Error("Input cancelled; input may be partial");
					if (probe && !probe.matches(id)) throw new Error("Probe identity changed; input may be partial");
					const status = ui.symbols.bridgeKey(pid, id, ptr(bytes), Number(count === 0));
					if (status !== 1) {
						const reason = new CString(ui.symbols.bridgeKeyFailure()!).toString();
						const stage = status === -1 ? "before posting" : "after posting";
						throw new Error(`Window input failed ${stage}: ${reason}; ${count || status !== -1 ? "input may be partial; do not retry" : "no input posted"}`);
					}
					count++;
					await Bun.sleep(1);
				}
				await probe?.confirm(count);
				delivered = true;
			}, probe?.pid);
		} finally { ui.symbols.bridgeEndKeys(); typing = false; }
	}
	const addon = require(join(frameworks, "Desktop.node"));
	let sequence = 0;
	async function invoke({ id, method, args }: Request) {
		if (id !== ++sequence || typeof method !== "string" || !Array.isArray(args) || args.length > 6) throw new Error("Invalid desktop request");
		if (method === "init" && !session && args.length === 1 && typeof args[0] === "string") {
			await probe?.ready;
			session = new addon.DesktopSession({ display: args[0] });
			return;
		}
		if (!session) throw new Error("Desktop session not initialized");
		if (method === "cancel" || method === "retire" || method === "close") generation++;
		if (method === "capabilities") return {
			...session.capabilities, ...permissions(ui.symbols.bridgePermissions()),
			...(probe && { appleEventStatus: probe.status, probeWindow: probe.window, keyboardDelivered: delivered }),
		};
		if (method === "typeText") return type(args, session);
		if (method === "listWindows") ui.symbols.bridgeRefreshWorkspace();
		if (probe) {
			if (method === "listWindows") return (await session.listWindows()).filter(w => w.pid === probe.pid && w.id === probe.window);
			if (method === "axQuery" && args[0] === probe.window && probe.matches(Number(args[0]))) {
				const nodes = await session.axQuery(probe.window, args[1] as Parameters<DesktopSession["axQuery"]>[1]);
				for (const node of nodes) refs.add(node.ref);
				return nodes;
			}
			const ownRef = method === "axNode" && typeof args[0] === "string" && refs.has(args[0]);
			const ownWindow = (method === "capture" || method === "axSnapshot") && args[0] === probe.window;
			if (!["cancel", "retire", "close", "releaseControl", "controlState", "screenState"].includes(method) &&
				(!(ownRef || ownWindow) || !probe.matches(Number(probe.window)))) throw new Error("Not available in input test mode");
		}
		if (method === "activateWindow") return activateWindow(args, ui.symbols.bridgeActivate);
		if (method === "clipboard.read" && !args.length) return (await addon.readTextFromClipboard()) ?? "";
		if (method === "clipboard.write" && args.length === 1 && typeof args[0] === "string") return addon.copyToClipboard(args[0]);
		if (!Object.hasOwn(surface, method)) throw new Error("Unsupported desktop request");
		const key = method as keyof typeof surface;
		if (surface[key] === "get") return session[key];
		return Reflect.apply(session[key] as Function, session, args);
	}
	receive(socket, 8 * 1024 * 1024, (request: Request) => {
		void invoke(request).then(value => send(socket, { id: request.id, value }), error => send(socket, { id: request.id, error: String(error) }));
	});
	send(socket, { nonce });
});
