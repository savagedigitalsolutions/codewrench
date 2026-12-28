// Independent eyes for desktop-test.mjs: what is really on the guest's screen, read without the
// helper under test. One question per run, one JSON answer; reading changes nothing.
//   machine                       screen size and scale
//   find <bundle id> <title>      the app's window whose title contains <title> ("" for any)
//   place <pid> <title> x y w h   move and size that window
//   foreground                    the app in front and its window
//   window-at x y                 the window a click there reaches
//   over x y                      every window over that point, front to back: app, layer
//   count <pid>                   how many windows the app has on the screen
//   rect <window id>              where the window is
//   focused                       what kind of control has the caret (never its content)
//   contains <pid>                reads text on stdin: does the focused control hold exactly it?
//   length <pid>                  how many characters the focused control holds
//   press <bundle id> <title>     press an app's button by name, to close its welcome sheet
//   close <bundle id>             close the app's windows
//   quit <bundle id>              ask the app to quit, as its menu does; how many of it still ran
// The two questions to macOS behind `find`, each alone, to tell which of them hangs:
//   running-apps                  how many Finders run
//   window-list                   the apps that have a window on the screen
// On stderr it says which of the two it is about to ask, for the caller that gives up on it.
import AppKit
import ApplicationServices
import Foundation

func answer(_ object: Any) -> Never {
  let data = try! JSONSerialization.data(
    withJSONObject: object, options: [.sortedKeys, .fragmentsAllowed])
  print(String(data: data, encoding: .utf8)!)
  exit(0)
}

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("oracle: \(message)\n".utf8))
  exit(1)
}

func at(_ step: String) {
  FileHandle.standardError.write(Data("at: \(step)\n".utf8))
}

func running(_ bundleId: String) -> [NSRunningApplication] {
  at("running apps")
  return NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
}

struct Window {
  let id: Int
  let pid: pid_t
  let owner: String
  let layer: Int
  let alpha: Double
  let title: String
  let rect: CGRect
}

/// Front to back.
func windows() -> [Window] {
  at("window list")
  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
  return list.compactMap { window in
    guard let id = window[kCGWindowNumber as String] as? Int,
      let pid = window[kCGWindowOwnerPID as String] as? pid_t,
      let raw = window[kCGWindowBounds as String] as? NSDictionary,
      let rect = CGRect(dictionaryRepresentation: raw)
    else { return nil }
    return Window(
      id: id, pid: pid, owner: window[kCGWindowOwnerName as String] as? String ?? "",
      layer: window[kCGWindowLayer as String] as? Int ?? 0,
      alpha: window[kCGWindowAlpha as String] as? Double ?? 1,
      title: window[kCGWindowName as String] as? String ?? "", rect: rect)
  }
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func text(_ element: AXUIElement, _ name: String) -> String { attribute(element, name) as? String ?? "" }

func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
  guard let value = attribute(parent, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
    return nil
  }
  return (value as! AXUIElement)
}

func frame(_ window: AXUIElement) -> CGRect? {
  guard let position = attribute(window, kAXPositionAttribute),
    let extent = attribute(window, kAXSizeAttribute),
    CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(extent) == AXValueGetTypeID()
  else { return nil }
  var rect = CGRect.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &rect.origin),
    AXValueGetValue(extent as! AXValue, .cgSize, &rect.size)
  else { return nil }
  return rect
}

func settable(_ element: AXUIElement, _ name: String) -> Bool {
  var result = DarwinBoolean(false)
  return AXUIElementIsAttributeSettable(element, name as CFString, &result) == .success
    && result.boolValue
}

/// `kAXFocusedApplication` can be empty on macOS, so go through the app in front.
func focusedControl(_ pid: pid_t? = nil) -> AXUIElement? {
  guard let pid = pid ?? NSWorkspace.shared.frontmostApplication?.processIdentifier else { return nil }
  return element(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute)
}

func button(_ parent: AXUIElement, _ title: String, depth: Int = 0) -> AXUIElement? {
  if text(parent, kAXRoleAttribute) == kAXButtonRole, text(parent, kAXTitleAttribute) == title {
    return parent
  }
  guard depth < 12 else { return nil }
  for child in attribute(parent, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
    if let found = button(child, title, depth: depth + 1) { return found }
  }
  return nil
}

let arguments = Array(CommandLine.arguments.dropFirst())
func string(_ index: Int) -> String {
  guard index < arguments.count else { fail("missing argument") }
  return arguments[index]
}
func number(_ index: Int) -> Double {
  guard let value = Double(string(index)) else { fail("argument \(index) is no number") }
  return value
}

switch arguments.first {
case "machine":
  guard let screen = NSScreen.main else { fail("no screen") }
  answer([
    "width": Int(screen.frame.width), "height": Int(screen.frame.height),
    "scale": Double(screen.backingScaleFactor), "accessibility": AXIsProcessTrusted(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
  ])
case "find":
  let pids = running(string(1)).map(\.processIdentifier)
  let title = string(2)
  let found = windows().first {
    pids.contains($0.pid) && $0.layer == 0 && (title.isEmpty || $0.title.contains(title))
  }
  answer(found.map { ["id": $0.id, "pid": Int($0.pid)] as Any } ?? NSNull())
case "place":
  let app = AXUIElementCreateApplication(pid_t(number(1)))
  let all = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
  guard let window = all.first(where: { text($0, kAXTitleAttribute).contains(string(2)) }) else {
    fail("no such window")
  }
  var origin = CGPoint(x: number(3), y: number(4))
  var size = CGSize(width: number(5), height: number(6))
  AXUIElementSetAttributeValue(
    window, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &origin)!)
  AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
  answer(true)
case "foreground":
  guard let app = NSWorkspace.shared.frontmostApplication else { fail("no app is in front") }
  let window = element(
    AXUIElementCreateApplication(app.processIdentifier), kAXFocusedWindowAttribute)
  // An app can have other windows up for a moment, so find the one with the focused window's frame.
  let own = windows().filter { $0.pid == app.processIdentifier && $0.layer == 0 }
  let frame = window.flatMap(frame)
  let front = own.first { $0.rect == frame } ?? own.first
  answer([
    "handle": front?.id ?? 0, "pid": Int(app.processIdentifier), "appId": app.bundleIdentifier ?? "",
    "title": window.map { text($0, kAXTitleAttribute) } ?? "",
  ])
case "window-at":
  let point = CGPoint(x: number(1), y: number(2))
  // The window list also holds clear windows that let clicks through, so ask AppKit which window a
  // click reaches. Its points count up from the bottom of the main screen.
  _ = NSApplication.shared
  let height = NSScreen.screens.first?.frame.height ?? 0
  let id = NSWindow.windowNumber(
    at: NSPoint(x: point.x, y: height - point.y), belowWindowWithWindowNumber: 0)
  answer(["handle": id])
case "over":
  let point = CGPoint(x: number(1), y: number(2))
  let over = windows().filter { $0.alpha > 0 && $0.rect.contains(point) }
  answer(over.map { ["app": $0.owner, "layer": $0.layer] as [String: Any] })
case "count":
  answer(windows().filter { $0.pid == pid_t(number(1)) && $0.layer == 0 }.count)
case "rect":
  guard let found = windows().first(where: { $0.id == Int(number(1)) }) else { fail("no such window") }
  answer([
    "x": found.rect.minX, "y": found.rect.minY, "width": found.rect.width,
    "height": found.rect.height,
  ])
case "focused":
  guard let control = focusedControl() else { answer(NSNull()) }
  answer([
    "role": text(control, kAXRoleAttribute),
    "selected": (attribute(control, kAXSelectedChildrenAttribute) as? [Any])?.count
      ?? (attribute(control, kAXSelectedRowsAttribute) as? [Any])?.count ?? 0, "subrole": text(control, kAXSubroleAttribute),
    "value": attribute(control, kAXValueAttribute) != nil,
    "valueSettable": settable(control, kAXValueAttribute),
    "selectionSettable": settable(control, kAXSelectedTextAttribute),
  ])
case "contains":
  let expected = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
  let value = focusedControl(pid_t(number(1))).map { text($0, kAXValueAttribute) } ?? ""
  answer(value.trimmingCharacters(in: .whitespacesAndNewlines) == expected)
case "length":
  let value = focusedControl(pid_t(number(1))).flatMap { attribute($0, kAXValueAttribute) as? String }
  answer(value.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).count as Any } ?? NSNull())
case "press":
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: string(1))
  let found = apps.lazy.compactMap {
    button(AXUIElementCreateApplication($0.processIdentifier), string(2))
  }.first
  guard let found else { answer(false) }
  answer(AXUIElementPerformAction(found, kAXPressAction as CFString) == .success)
case "close":
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: string(1))
  let open = apps.flatMap {
    attribute(AXUIElementCreateApplication($0.processIdentifier), kAXWindowsAttribute)
      as? [AXUIElement] ?? []
  }
  for case let close? in open.map({ element($0, kAXCloseButtonAttribute) }) {
    AXUIElementPerformAction(close, kAXPressAction as CFString)
  }
  answer(open.count)
case "quit":
  let apps = running(string(1))
  for app in apps { _ = app.terminate() }
  answer(apps.count)
case "running-apps":
  answer(running("com.apple.finder").count)
case "window-list":
  answer(Array(Set(windows().map(\.owner))).sorted())
default:
  fail("unknown question")
}
