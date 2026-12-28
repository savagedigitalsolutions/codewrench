// An app that is no browser and shows a page, for hands-probe.mjs. Its only argument is the address.
import AppKit
import WebKit

let window = NSWindow(
  contentRect: NSRect(x: 200, y: 150, width: 1000, height: 700), styleMask: [.titled, .closable],
  backing: .buffered, defer: false)
let page = WKWebView(frame: window.contentView!.bounds)
page.autoresizingMask = [.width, .height]
window.title = "Web"
window.contentView!.addSubview(page)
page.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
NSApplication.shared.setActivationPolicy(.regular)
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(page)
NSApplication.shared.activate(ignoringOtherApps: true)
NSApplication.shared.run()
