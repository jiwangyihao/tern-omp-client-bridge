// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices

@_cdecl("bridgePermissions")
public func bridgePermissions() -> Int32 {
    (CGPreflightPostEventAccess() ? 1 : 0) | (CGPreflightListenEventAccess() ? 2 : 0) | (AXIsProcessTrusted() ? 4 : 0)
}

// The Bun computer host has no NSApplication.run(). Give NSWorkspace a
// bounded turn to process frontmost-app changes before Quartz lists windows.
@_cdecl("bridgeRefreshWorkspace")
public func bridgeRefreshWorkspace() {
    CFRunLoopRunInMode(.defaultMode, 0.01, false)
}

// AX identifies the destination and reads the result. It never edits the field.
@_silgen_name("_AXUIElementGetWindow")
private func windowID(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

private func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

private func element(_ owner: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = attribute(owner, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

// -2: permission denied, -1: stale identity, 0: raise failed, 1: raised, 2: focused.
@_cdecl("bridgeActivate")
public func bridgeActivate(_ pid: pid_t, _ id: CGWindowID) -> Int32 {
    guard AXIsProcessTrusted() else { return -2 }
    func owned() -> Bool {
        guard let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
              rows.count == 1, let row = rows.first else { return false }
        return row[kCGWindowNumber as String] as? UInt32 == id && row[kCGWindowOwnerPID as String] as? pid_t == pid
    }
    func matches(_ window: AXUIElement) -> Bool {
        var actual: CGWindowID = 0
        var owner: pid_t = 0
        return AXUIElementGetPid(window, &owner) == .success && owner == pid &&
            windowID(window, &actual) == .success && actual == id
    }
    guard pid > 0, id != 0, owned() else { return -1 }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    guard let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement],
          let target = windows.first(where: matches), owned() else { return -1 }
    guard AXUIElementPerformAction(target, kAXRaiseAction as CFString) == .success else { return 0 }
    guard matches(target), owned() else { return -1 }
    AXUIElementSetAttributeValue(target, kAXMainAttribute as CFString, kCFBooleanTrue)
    guard matches(target), owned() else { return -1 }
    AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.25)
    let deadline = ProcessInfo.processInfo.systemUptime + 0.5
    while true {
        let front = element(system, kAXFocusedApplicationAttribute)
        let focused = front.flatMap { element($0, kAXFocusedWindowAttribute) }
        guard matches(target), owned() else { return -1 }
        if let focused, CFEqual(focused, target), matches(focused) { return 2 }
        if ProcessInfo.processInfo.systemUptime >= deadline { return 1 }
        Thread.sleep(forTimeInterval: 0.025)
    }
}

private struct KeyFailure: Error {
    let reason: StaticString
    init(_ reason: StaticString) { self.reason = reason }
}

private func insertionPoint(_ field: AXUIElement) throws -> Int {
    guard let selection = attribute(field, kAXSelectedTextRangeAttribute),
          CFGetTypeID(selection) == AXValueGetTypeID() else { throw KeyFailure("AX selection unavailable") }
    var range = CFRange()
    guard AXValueGetValue(selection as! AXValue, .cfRange, &range), range.location >= 0 else {
        throw KeyFailure("Invalid AX selection")
    }
    guard range.length == 0 else { throw KeyFailure("Nonempty AX selection") }
    return range.location
}

private final class Destination {
    let pid: pid_t, id: CGWindowID, owner: AXUIElement, field: AXUIElement
    let front: NSRunningApplication, target: NSRunningApplication
    var expected: String
    var caret: Int

    init(_ pid: pid_t, _ id: CGWindowID) throws {
        let owner = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(owner, 0.25)
        guard let front = NSWorkspace.shared.frontmostApplication else { throw KeyFailure("No front application") }
        guard let target = NSRunningApplication(processIdentifier: pid) else { throw KeyFailure("Target unavailable") }
        guard let field = element(owner, kAXFocusedUIElementAttribute) else { throw KeyFailure("No AX focused element") }
        try Self.validateField(field)
        guard let value = attribute(field, kAXValueAttribute) as? String else { throw KeyFailure("AX value unavailable") }
        let location = try insertionPoint(field)
        guard location <= value.utf16.count else { throw KeyFailure("AX caret out of bounds") }
        self.pid = pid; self.id = id; self.owner = owner; self.field = field
        self.front = front; self.target = target; expected = value; caret = location
    }

    private static func validateField(_ field: AXUIElement) throws {
        guard let role = attribute(field, kAXRoleAttribute) as? String,
              role == kAXTextAreaRole || role == kAXTextFieldRole else { throw KeyFailure("Not an AX text field") }
        guard attribute(field, kAXSubroleAttribute) as? String != kAXSecureTextFieldSubrole else { throw KeyFailure("Secure AX field") }
        var enabled: CFTypeRef?
        switch AXUIElementCopyAttributeValue(field, kAXEnabledAttribute as CFString, &enabled) {
        case .success:
            guard enabled as? Bool == true else { throw KeyFailure("AX field disabled") }
        case .attributeUnsupported:
            // NSTextView can omit AXEnabled. Require positive focus and editability evidence instead.
            guard role == kAXTextAreaRole, attribute(field, kAXFocusedAttribute) as? Bool == true else {
                throw KeyFailure("AXEnabled unsupported without focused text area")
            }
            var writable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &writable) == .success,
                  writable.boolValue else { throw KeyFailure("AXEnabled unsupported without writable text area") }
        default:
            throw KeyFailure("AXEnabled read failed")
        }
    }

    func verifyText() throws {
        guard let value = attribute(field, kAXValueAttribute) as? String else { throw KeyFailure("AX value unavailable") }
        guard value == expected else { throw KeyFailure("AX value mismatch") }
        guard try insertionPoint(field) == caret else { throw KeyFailure("AX caret mismatch") }
    }

    func verifyTarget() throws {
        guard !target.isTerminated, !front.isTerminated else { throw KeyFailure("Application terminated") }
        guard NSWorkspace.shared.frontmostApplication == front else { throw KeyFailure("Front application changed") }
        guard let windows = attribute(owner, kAXWindowsAttribute) as? [AXUIElement], windows.count == 1 else { throw KeyFailure("No unique AX window") }
        guard let focused = element(owner, kAXFocusedUIElementAttribute), CFEqual(field, focused) else { throw KeyFailure("AX focus changed") }
        guard let window = element(field, kAXWindowAttribute), CFEqual(windows[0], window) else { throw KeyFailure("AX field window mismatch") }
        try Self.validateField(field)
        var actual: CGWindowID = 0
        guard windowID(window, &actual) == .success, actual == id else { throw KeyFailure("AX window ID mismatch") }
        guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], 0) as? [[String: Any]] else { throw KeyFailure("Quartz windows unavailable") }
        let normal = rows.filter {
            $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0 &&
                ($0[kCGWindowAlpha as String] as? Double ?? 1) > 0
        }
        guard normal.count == 1, normal[0][kCGWindowNumber as String] as? UInt32 == id else { throw KeyFailure("Quartz window identity ambiguous or changed") }
        guard NSWorkspace.shared.frontmostApplication == front else { throw KeyFailure("Front application changed") }
    }
}

private var destination: Destination?
private var keyFailure: StaticString = "Unknown key failure"

@_cdecl("bridgeKeyFailure")
public func bridgeKeyFailure() -> UnsafePointer<UInt8> { keyFailure.utf8Start }

@_cdecl("bridgeKey")
public func bridgeKey(_ pid: pid_t, _ id: UInt32, _ utf8: UnsafePointer<CChar>, _ first: Int32) -> Int32 {
    // -1 rejected before posting, 0 posted but unconfirmed, 1 confirmed.
    var posted = false
    do {
        guard CGPreflightPostEventAccess() else { throw KeyFailure("PostEvent permission denied") }
        guard AXIsProcessTrusted() else { throw KeyFailure("Accessibility permission denied") }
        if first != 0 { destination = try Destination(pid, id) }
        guard let d = destination, d.pid == pid, d.id == id else { throw KeyFailure("Destination changed") }
        try d.verifyTarget()
        try d.verifyText()
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { throw KeyFailure("Cannot create key events") }
        let text = String(cString: utf8), units = Array(text.utf16)
        guard !units.isEmpty, units.count <= 20 else { throw KeyFailure("Invalid key length") }
        for event in [down, up] {
            event.flags = []
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            event.postToPid(pid)
        }
        posted = true
        d.expected = (d.expected as NSString).replacingCharacters(in: NSRange(location: d.caret, length: 0), with: text)
        d.caret += units.count
        let deadline = ProcessInfo.processInfo.systemUptime + 0.5
        while true {
            try d.verifyTarget()
            do { try d.verifyText(); return 1 }
            catch {
                if ProcessInfo.processInfo.systemUptime >= deadline { throw error }
                usleep(10000)
            }
        }
    } catch {
        keyFailure = (error as? KeyFailure)?.reason ?? "Unknown key failure"
        destination = nil
        return posted ? 0 : -1
    }
}

@_cdecl("bridgeEndKeys")
public func bridgeEndKeys() { destination = nil }

// 'Brdg'/'Ping' is private to the bundled recipient. Never ask TCC to display UI.
@_cdecl("bridgePing")
public func bridgePing(_ pid: pid_t) -> Int32 {
    let target = NSAppleEventDescriptor(processIdentifier: pid)
    guard let descriptor = target.aeDesc else { return -1 }
    let status = AEDeterminePermissionToAutomateTarget(descriptor, 0x42726467, 0x50696e67, false)
    guard status == noErr else { return status }
    let event = NSAppleEventDescriptor(eventClass: 0x42726467, eventID: 0x50696e67, targetDescriptor: target,
                                       returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    let token = UUID().uuidString
    event.setParam(NSAppleEventDescriptor(string: token), forKeyword: keyDirectObject)
    do {
        let reply = try event.sendEvent(options: [.waitForReply, .neverInteract], timeout: 2)
        return reply.paramDescriptor(forKeyword: keyDirectObject)?.stringValue == "ack:" + token ? 0 : -1
    } catch {
        let code = Int32(truncatingIfNeeded: (error as NSError).code)
        return code == 0 ? -1 : code
    }
}
