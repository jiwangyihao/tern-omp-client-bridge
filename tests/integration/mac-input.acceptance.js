// SPDX-License-Identifier: MPL-2.0
// Run as a computer worker script in a fresh, personally approved Bridge test session.
const before = desktop.capabilities();
if (!before.probeWindow) throw new Error("Select the bundled input test in the local consent panel");
const win = await desktop.window(before.probeWindow);
const text = `bridge-${Date.now()}`;
try {
    await win.type(text);
} catch (error) {
    throw new Error(`Apple Event status: ${before.appleEventStatus}; keyboard failed: ${error}`);
}
const fields = await win.find({ value: text });
const after = desktop.capabilities();
if (!after.keyboardDelivered || fields.length !== 1 || await fields[0].value() !== text) throw new Error("Missing key pairs or AX readback");
if (after.appleEventStatus !== 0) throw new Error(`Keyboard passed; Apple Event not acknowledged: ${after.appleEventStatus}`);
return after;
