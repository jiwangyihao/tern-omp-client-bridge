// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices
import ScreenCaptureKit

// LaunchServices gives each invocation its own stdin/stdout. No listener,
// callback URL, executable payload, or caller-selected output path.
@MainActor
final class ManagedBridge: NSObject, NSApplicationDelegate, SCContentSharingPickerObserver {
    private var id = ""
    private var target: (pid_t, CGWindowID)?
    private var choosing = false
    private let picker = SCContentSharingPicker.shared

    private func finish(_ result: [String: Any], png: Data? = nil) -> Never {
        var reply = result
        reply["requestId"] = id
        reply["ok"] = result["errorCode"] == nil
        let out = FileHandle.standardOutput
        do {
            try out.write(contentsOf: JSONSerialization.data(withJSONObject: reply))
            try out.write(contentsOf: Data([10]))
            if let png { try out.write(contentsOf: png) }
        } catch { exit(1) }
        exit(0)
    }

    private func fail(_ code: String) -> Never { finish(["errorCode": code]) }

    private func approve(_ question: String, _ detail: String, preview: NSView? = nil) {
        let alert = NSAlert()
        alert.messageText = question
        alert.informativeText = "Remote Agent request \(id)\n\(detail)"
        alert.accessoryView = preview
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\r"
        alert.addButton(withTitle: "Allow once").keyEquivalent = ""
        guard alert.runModal() == .alertSecondButtonReturn else { fail("cancelled") }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard Array(CommandLine.arguments.dropFirst()) == ["--managed"] else { fail("invalid_request") }
        DispatchQueue.global().asyncAfter(deadline: .now() + 90) { exit(124) }
        guard let data = try? FileHandle.standardInput.read(upToCount: 8193), data.count <= 8192,
              let args = try? JSONDecoder().decode([String: String].self, from: data),
              let request = args["requestId"], UUID(uuidString: request) != nil else { fail("invalid_request") }
        id = request
        switch args["operation"] {
        case "capture" where args.count == 2 || args.count == 4:
            guard #available(macOS 15.2, *) else { fail("unsupported") }
            if args.count == 4 {
                guard let pid = pid_t(args["pid"] ?? ""), pid > 0,
                      let window = CGWindowID(args["windowID"] ?? ""), window > 0 else { fail("invalid_request") }
                guard matches(pid, window, nil) else { fail("window_unavailable") }
                target = (pid, window)
            }
            approve("Choose one window for this Agent?", "Only the selected window will be captured. Review it before sending.")
            var config = SCContentSharingPickerConfiguration()
            config.allowedPickerModes = [.singleWindow]
            config.allowsChangingSelectedContent = false
            picker.defaultConfiguration = config
            picker.add(self)
            choosing = true
            picker.isActive = true
            picker.present()
        case "selection" where args.count == 2: selection()
        case "reveal" where args.count == 3:
            guard let path = args["path"] else { fail("invalid_request") }
            reveal(path)
        default: fail("invalid_request")
        }
    }

    private func selection() {
        guard AXIsProcessTrusted() else { fail("ax_not_authorized") }
        guard let app = NSWorkspace.shared.frontmostApplication, let bundle = app.bundleIdentifier,
              app.processIdentifier != getpid() else { fail("no_selection") }
        let pid = app.processIdentifier
        approve("Read selected text in \(bundle) (\(pid))?", "Only the frontmost selection. Review it before sending.")
        guard NSWorkspace.shared.frontmostApplication == app else { fail("focus_changed") }
        let owner = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(owner, 2)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(owner, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { fail("no_selection") }
        let element = focused as! AXUIElement
        var role: CFTypeRef?, subrole: CFTypeRef?, selected: CFTypeRef?
        var actual: pid_t = 0
        guard AXUIElementGetPid(element, &actual) == .success, actual == pid,
              AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success,
              let name = role as? String else { fail("focus_changed") }
        let status = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole)
        guard (status == .success || (status == .attributeUnsupported && name != kAXTextFieldRole)),
              subrole as? String != kAXSecureTextFieldSubrole else { fail("protected_input") }
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextAttribute as CFString, &selected) == .success,
              let text = selected as? String, !text.isEmpty, NSWorkspace.shared.frontmostApplication == app else { fail("no_selection") }
        guard text.utf8.count <= 16384 else { fail("selection_too_large") }
        let scroll = NSScrollView(frame: NSMakeRect(0, 0, 460, 240))
        let view = NSTextView(frame: scroll.bounds)
        view.isEditable = false
        view.isSelectable = false
        view.string = text
        scroll.hasVerticalScroller = true
        scroll.documentView = view
        approve("Send this selection to the remote Agent?", bundle, preview: scroll)
        finish(["bundleID": bundle, "pid": pid, "text": text])
    }

    private func reveal(_ path: String) {
        guard path.hasPrefix("/"), !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { fail("invalid_path") }
        let file = URL(fileURLWithPath: path)
        func valid() -> Bool {
            guard let resolved = realpath(path, nil) else { return false }
            defer { free(resolved) }
            let canonical = String(cString: resolved)
            guard canonical == path || (path.hasPrefix("/tmp/") && canonical == "/private" + path),
                  let info = try? file.resourceValues(forKeys: [.isRegularFileKey, .isAliasFileKey, .volumeIsLocalKey]) else { return false }
            return info.isRegularFile == true && info.isAliasFile == false && info.volumeIsLocal == true
        }
        guard valid() else { fail("file_unavailable") }
        let panel = NSOpenPanel()
        panel.canCreateDirectories = false
        panel.directoryURL = file.deletingLastPathComponent()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.message = "Agent \(id): select the containing folder to reveal \(file.lastPathComponent) in Finder."
        guard panel.runModal() == .OK, let folder = panel.url else { fail("cancelled") }
        guard folder.resolvingSymlinksInPath().path == file.deletingLastPathComponent().resolvingSymlinksInPath().path else { fail("wrong_folder") }
        approve("Reveal this file in Finder?", path)
        guard valid(), NSWorkspace.shared.selectFile(path, inFileViewerRootedAtPath: "") else { fail("reveal_failed") }
        finish(["bundleID": "com.apple.finder", "located": true])
    }

    private func matches(_ pid: pid_t, _ window: CGWindowID, _ frame: CGRect?) -> Bool {
        guard let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, window) as? [[String: Any]],
              rows.count == 1, let row = rows.first, row[kCGWindowOwnerPID as String] as? pid_t == pid,
              row[kCGWindowNumber as String] as? CGWindowID == window,
              let bounds = row[kCGWindowBounds as String] as? NSDictionary else { return false }
        return frame == nil || CGRect(dictionaryRepresentation: bounds) == frame
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor in
            guard choosing else { return }
            choosing = false
            guard #available(macOS 15.2, *), filter.style == .window, filter.includedWindows.count == 1,
                  let window = filter.includedWindows.first, let app = window.owningApplication else { fail("window_unavailable") }
            let pid = app.processID, wid = window.windowID, frame = window.frame
            if let target, target != (pid, wid) { fail("wrong_window") }
            guard matches(pid, wid, frame) else { fail("window_changed") }
            let config = SCStreamConfiguration()
            let size = filter.contentRect.size
            let scale = CGFloat(filter.pointPixelScale)
            guard size.width > 0, size.height > 0, size.width * size.height * scale * scale <= 16000000 else { fail("window_size") }
            config.width = Int((size.width * scale).rounded())
            config.height = Int((size.height * scale).rounded())
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            do {
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                let time = ISO8601DateFormatter().string(from: Date())
                guard matches(pid, wid, frame) else { fail("window_changed") }
                let preview = NSImageView(frame: NSMakeRect(0, 0, 500, 320))
                preview.imageScaling = .scaleProportionallyDown
                preview.image = NSImage(cgImage: image, size: .zero)
                approve("Send this window to the remote Agent?", "\(app.bundleIdentifier) · PID \(pid) · window \(wid)", preview: preview)
                guard matches(pid, wid, frame) else { fail("window_changed") }
                guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { fail("encoding_failed") }
                finish(["pid": pid, "windowID": wid, "bundleID": app.bundleIdentifier, "capturedAt": time,
                        "boundsPt": ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height],
                        "pixelWidth": image.width, "pixelHeight": image.height, "scale": scale, "pngBytes": png.count], png: png)
            } catch { fail("capture_failed") }
        }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in fail("cancelled") }
    }
    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor in fail("picker_unavailable") }
    }
}
