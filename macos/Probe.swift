// SPDX-License-Identifier: MPL-2.0
import AppKit

// Standalone, nonactivating recipient. No text, window ID or target PID is supplied by the worker.
final class Receiver: NSObject, NSApplicationDelegate {
    private let panel = NSWindow(contentRect: NSMakeRect(0, 0, 720, 264), styleMask: [.titled], backing: .buffered, defer: false)
    private let editor = NSTextView(frame: NSMakeRect(12, 12, 696, 240))
    private var monitor: Any?
    private var downs = 0, ups = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(echo(_:reply:)), forEventClass: 0x42726467, andEventID: 0x50696e67)
        panel.title = "Bridge Input Probe"
        editor.isRichText = false
        editor.isAutomaticTextReplacementEnabled = false
        editor.isAutomaticSpellingCorrectionEnabled = false
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        panel.contentView?.addSubview(editor)
        panel.center()
        // Select the recipient's own window without activating its application.
        let front = NSWorkspace.shared.frontmostApplication
        panel.makeKeyAndOrderFront(nil)
        guard panel.makeFirstResponder(editor), front == NSWorkspace.shared.frontmostApplication else { exit(2) }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [self] event in
            guard event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getppid()),
                  panel.firstResponder === editor else { return event }
            if event.type == .keyDown {
                downs += 1
            } else {
                ups += 1
                print("\(downs):\(ups)"); fflush(stdout)
            }
            return event
        }
        print(panel.windowNumber); fflush(stdout)
        let parent = getppid()
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in if getppid() != parent { exit(0) } }
    }

    @objc private func echo(_ event: NSAppleEventDescriptor, reply: NSAppleEventDescriptor) {
        guard let token = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue,
              UUID(uuidString: token) != nil else { return }
        reply.setParam(NSAppleEventDescriptor(string: "ack:" + token), forKeyword: keyDirectObject)
    }
}

let app = NSApplication.shared
let receiver = Receiver()
app.setActivationPolicy(.accessory)
app.delegate = receiver
app.run()
