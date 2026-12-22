// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices
import ScreenCaptureKit
import CryptoKit

// Manual menu launches remain independent of one-shot worker requests.
@MainActor
final class Bridge: NSObject, NSApplicationDelegate, SCContentSharingPickerObserver {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let picker = SCContentSharingPicker.shared
    private var choosing = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        item.button?.title = "Bridge"
        let menu = NSMenu()
        for (title, action) in [("Capture one window…", #selector(capture)),
                                ("Read selected text…", #selector(selection)),
                                ("Revoke desktop access", #selector(revokeDesktopAccess)),
                                ("Quit Bridge", #selector(quit))] {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        item.menu = menu
        var config = SCContentSharingPickerConfiguration()
        config.allowedPickerModes = [.singleWindow]
        config.allowsChangingSelectedContent = false
        picker.defaultConfiguration = config
        picker.add(self)
    }

    @objc private func quit() { NSApp.terminate(nil) }

    @objc private func revokeDesktopAccess() {
        if !persistDesktopRevocation() {
            message("Could not revoke desktop access. Check the permissions in ~/Library/Application Support/tern-omp-bridge and try again.")
        }
    }

    private func persistDesktopRevocation() -> Bool {
        let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC
        var directory = open(FileManager.default.homeDirectoryForCurrentUser.path, flags)
        guard directory >= 0 else { return false }
        defer { close(directory) }
        for component in ["Library", "Application Support", "tern-omp-bridge"] {
            guard mkdirat(directory, component, 0o700) == 0 || errno == EEXIST else { return false }
            let child = openat(directory, component, flags)
            guard child >= 0 else { return false }
            close(directory)
            directory = child
        }
        var info = stat()
        guard fstat(directory, &info) == 0, info.st_uid == geteuid(),
              info.st_mode & 0o7777 == 0o700 else { return false }

        func privateFile(_ file: stat) -> Bool {
            file.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) && file.st_nlink == 1 &&
                file.st_uid == geteuid() && file.st_mode & 0o7777 == 0o600
        }
        func safeOrMissing(_ name: String) -> Bool {
            var file = stat()
            guard fstatat(directory, name, &file, AT_SYMLINK_NOFOLLOW) == 0 else { return errno == ENOENT }
            return privateFile(file)
        }

        let marker = "desktop-revoked"
        let temporary = marker + "." + UUID().uuidString
        let fd = openat(directory, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        let contents = "revoked\n"
        guard fstat(fd, &info) == 0, privateFile(info),
              contents.withCString({ write(fd, $0, contents.utf8.count) }) == contents.utf8.count,
              fsync(fd) == 0, safeOrMissing(marker),
              renameat(directory, temporary, directory, marker) == 0 else {
            unlinkat(directory, temporary, 0)
            return false
        }
        let grant = "desktop-grants.json"
        return safeOrMissing(grant) && (unlinkat(directory, grant, 0) == 0 || errno == ENOENT)
    }

    private func message(_ text: String) {
        let alert = NSAlert()
        alert.messageText = text
        alert.runModal()
    }

    private func confirm(_ view: NSView, object: NSPasteboardWriting) {
        let alert = NSAlert()
        alert.messageText = "Copy this to the system clipboard?"
        alert.informativeText = "Other apps can read the clipboard. Nothing is sent to OMP until you paste it yourself."
        alert.accessoryView = view
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\r"
        alert.addButton(withTitle: "Copy").keyEquivalent = ""
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        let board = NSPasteboard.general
        board.clearContents()
        if !board.writeObjects([object]) { message("Could not copy to the clipboard.") }
    }

    @objc private func selection() {
        guard !choosing else { return }
        guard AXIsProcessTrusted() else {
            message("To read selected text, enable Bridge in System Settings → Privacy & Security → Accessibility, then try again.")
            return
        }
        guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != getpid() else { return }
        let owner = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(owner, 2)
        var focus: CFTypeRef?
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(owner, kAXFocusedUIElementAttribute as CFString, &focus) == .success,
              let focus, CFGetTypeID(focus) == AXUIElementGetTypeID(),
              AXUIElementCopyAttributeValue(focus as! AXUIElement, kAXSelectedTextAttribute as CFString, &value) == .success,
              let text = value as? String, !text.isEmpty,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
            message("No readable selection in the frontmost app.")
            return
        }
        let scroll = NSScrollView(frame: NSMakeRect(0, 0, 440, 220))
        let preview = NSTextView(frame: scroll.bounds)
        preview.isEditable = false
        preview.isSelectable = false
        preview.string = text
        scroll.hasVerticalScroller = true
        scroll.documentView = preview
        confirm(scroll, object: text as NSString)
    }

    @objc private func capture() {
        guard !choosing else { return }
        choosing = true
        picker.isActive = true
        picker.present()
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor in
            guard choosing else { return }
            defer { choosing = false; self.picker.isActive = false }
            let configuration = SCStreamConfiguration()
            let size = filter.contentRect.size
            let scale = min(CGFloat(filter.pointPixelScale), 4096 / max(size.width, size.height))
            configuration.width = max(1, Int(size.width * scale))
            configuration.height = max(1, Int(size.height * scale))
            configuration.showsCursor = false
            do {
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
                let preview = NSImageView(frame: NSMakeRect(0, 0, 480, 300))
                preview.imageScaling = .scaleProportionallyDown
                let snapshot = NSImage(cgImage: image, size: .zero)
                preview.image = snapshot
                confirm(preview, object: snapshot)
            } catch { message("Window capture failed. Nothing was copied.") }
        }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in choosing = false; self.picker.isActive = false }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor in
            choosing = false
            picker.isActive = false
            message("The system window picker could not start.")
        }
    }
}

@_cdecl("bridgeMenu")
public func bridgeMenu(_ managed: Int32) {
    MainActor.assumeIsolated {
        let application = NSApplication.shared
        let bridge: NSApplicationDelegate = managed == 0 ? Bridge() : ManagedBridge()
        application.delegate = bridge
        withExtendedLifetime(bridge) { application.run() }
    }
}

@_cdecl("bridgeConsent")
public func bridgeConsent() -> Int32 {
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        let alert = NSAlert()
        alert.messageText = "Allow this remote Agent desktop session?"
        alert.informativeText = """
        Only allow a request you just initiated in Tern. The Agent can capture the screen, inspect and control apps, send input and access the clipboard.

        Always allow gives this bound host the same control in future sessions without asking again. To stop future access, choose Revoke desktop access in the Bridge menu. Test only never saves permission.
        """
        let probe = NSButton(checkboxWithTitle: "Test only: open the bundled input window and send it an Apple Event", target: nil, action: nil)
        probe.sizeToFit()
        alert.accessoryView = probe
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\r"
        alert.addButton(withTitle: "Allow once").keyEquivalent = ""
        alert.addButton(withTitle: "Always allow this bound host").keyEquivalent = ""
        let choice = alert.runModal()
        guard choice == .alertSecondButtonReturn || choice == .alertThirdButtonReturn else { return 0 }
        if probe.state == .on { return 2 }
        return choice == .alertThirdButtonReturn ? 3 : 1
    }
}

// The host reads this synchronously after bridgePeer, before the next validation.
private var peerIdentity: UnsafeMutablePointer<CChar>?

@_cdecl("bridgePeerIdentity")
public func bridgePeerIdentity() -> UnsafePointer<CChar>? {
    return peerIdentity.map { UnsafePointer($0) }
}

private func sha256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

// The app connects back only to the pinned runtime running the matching SDK
// worker entrypoint. Neither the peer PID nor the script path comes from JSON.
@_cdecl("bridgePeer")
public func bridgePeer(_ fd: Int32) -> Int32 {
    free(peerIdentity)
    peerIdentity = nil
    var uid: uid_t = 0, gid: gid_t = 0
    var pid: pid_t = 0
    var size = socklen_t(MemoryLayout.size(ofValue: pid))
    let required = ["bun", "worker.ts", "mac-computer.ts", "mac-worker.ts", "mac-wire.ts", "mac-signature.ts"]
    guard getpeereid(fd, &uid, &gid) == 0, uid == geteuid(),
          getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0, pid > 0,
          let manifest = Bundle.main.url(forResource: "runtime", withExtension: "json"),
          let data = try? Data(contentsOf: manifest),
          let pins = try? JSONDecoder().decode([String:String].self, from: data),
          required.allSatisfy({ pins[$0] != nil }),
          pins.keys.allSatisfy({ $0 == "bun" || $0.range(of: #"^[A-Za-z0-9_-]+\.ts\z"#, options: .regularExpression) != nil }) else { return 0 }
    func matches(_ url: URL, _ name: String) -> Bool {
        guard let bytes = try? Data(contentsOf: url, options: .mappedIfSafe) else { return false }
        return sha256(bytes) == pins[name]
    }
    var path = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return 0 }
    let executable = String(cString: path)
    let binary = URL(fileURLWithPath: executable).resolvingSymlinksInPath()
    guard matches(binary, "bun") else { return 0 }
    let ps = Process(), pipe = Pipe()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-ww", "-p", String(pid), "-o", "command="]
    ps.standardOutput = pipe
    do { try ps.run() } catch { return 0 }
    let command = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .newlines)
    ps.waitUntilExit()
    guard ps.terminationStatus == 0, command.hasPrefix(executable + " /"), command.hasSuffix("/src/runtime/worker.ts") else { return 0 }
    let script = URL(fileURLWithPath: String(command.dropFirst(executable.count + 1)))
    let root = script.deletingLastPathComponent().resolvingSymlinksInPath()
    let worker = script.resolvingSymlinksInPath()
    guard worker.path == root.appendingPathComponent("worker.ts").path else { return 0 }
    for name in pins.keys where name != "bun" {
        guard matches(root.appendingPathComponent(name), name) else { return 0 }
    }
    // Every pin, including Bun, has just been matched against the peer installation.
    guard let manifestBytes = try? JSONSerialization.data(withJSONObject: pins, options: .sortedKeys) else { return 0 }
    let identity: [String: Any] = ["executable": binary.path, "path": worker.path, "uid": uid, "digest": sha256(manifestBytes)]
    guard let json = try? JSONSerialization.data(withJSONObject: identity),
          let copy = strdup(String(decoding: json, as: UTF8.self)) else { return 0 }
    peerIdentity = copy
    return 1
}
