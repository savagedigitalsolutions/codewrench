// Running apps and the windows on screen, and the check that a request's process is still the one
// the desktop app authorised.

import AppKit
import ApplicationServices
import Darwin
import Foundation

private let ignoredLock = NSLock()
private var ignored: Set<pid_t> = []

/// CodeWrench's own processes: never read, listed or driven.
var ignorePids: Set<pid_t> {
  get {
    ignoredLock.lock()
    defer { ignoredLock.unlock() }
    return ignored
  }
  set {
    ignoredLock.lock()
    defer { ignoredLock.unlock() }
    ignored = newValue
  }
}

func appId(_ app: NSRunningApplication) -> String {
  app.bundleIdentifier ?? (app.executableURL?.lastPathComponent.lowercased() ?? "pid-\(app.processIdentifier)")
}

func appInfo(pid: pid_t, fallbackName: String?) -> [String: Any] {
  if let app = NSRunningApplication(processIdentifier: pid) {
    return ["id": appId(app), "name": app.localizedName ?? fallbackName ?? appId(app), "pid": Int(pid)]
  }
  let name = fallbackName ?? "pid \(pid)"
  return ["id": name.lowercased(), "name": name, "pid": Int(pid)]
}

func onScreenWindows() -> [[String: Any]] {
  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  return (CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]) ?? []
}

func bounds(_ window: [String: Any]) -> CGRect? {
  guard let raw = window[kCGWindowBounds as String] as? NSDictionary else { return nil }
  return CGRect(dictionaryRepresentation: raw as CFDictionary)
}

/// Every window on the screen for letting go of a button, from front to back.
func windowsForLettingGo() -> [ScreenWindow] {
  onScreenWindows().compactMap { window -> ScreenWindow? in
    guard let app = window[kCGWindowOwnerPID as String] as? pid_t, let frame = bounds(window) else { return nil }
    let layer = window[kCGWindowLayer as String] as? Int ?? 0
    // The menu bar belongs to the system. Apps can put windows of their own at its level.
    let isMenuBar = layer == Int(CGWindowLevelForKey(.mainMenuWindow))
      && window[kCGWindowOwnerName as String] as? String == "Window Server"
    return ScreenWindow(app: app, layer: layer, isMenuBar: isMenuBar, frame: frame)
  }
}

/// The app's own banner and border are excluded from capture; look through them.
func isOwnOverlay(_ window: [String: Any]) -> Bool {
  guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, ignorePids.contains(pid) else {
    return false
  }
  return (window[kCGWindowSharingState as String] as? Int) == 0
}

func windowInfo(_ window: [String: Any]?) -> [String: Any] {
  guard let window, let pid = window[kCGWindowOwnerPID as String] as? pid_t else {
    return ["app": NSNull(), "title": NSNull()]
  }
  let title = window[kCGWindowName as String] as? String
  return [
    "app": appInfo(pid: pid, fallbackName: window[kCGWindowOwnerName as String] as? String),
    "title": title.map { $0 as Any } ?? NSNull(),
  ]
}

/// The window a click at `point` reaches. The window list alone cannot say: the Dock and Notification
/// Center keep clear windows over the whole screen that let clicks through.
private func clickedWindow(_ point: Point) -> [String: Any]? {
  let windows = onScreenWindows()
  // AppKit counts up from the bottom of the main screen.
  let location = NSPoint(x: CGFloat(point.x), y: mainDisplayBounds().height - CGFloat(point.y))
  var number = 0
  // The app's own overlays lie on top of each other, never more than a few.
  for _ in 0..<8 {
    let above = number
    // Requests are handled on the main thread, where AppKit has to be asked.
    number = MainActor.assumeIsolated {
      _ = NSApplication.shared
      return NSWindow.windowNumber(at: location, belowWindowWithWindowNumber: above)
    }
    guard number > 0 else { break }
    let window = windows.first { ($0[kCGWindowNumber as String] as? Int) == number }
    if let window, isOwnOverlay(window) { continue }
    return window
  }
  return nil
}

func windowAt(_ point: Point) -> [String: Any] { windowInfo(clickedWindow(point)) }

struct ClickedApp {
  let pid: pid_t
  /// Whether the click brings it to the front: an app with a place in the Dock, clicked in an ordinary
  /// window. Not so for menus, panels and the Dock.
  let comesForward: Bool
}

/// The app that a click at `point` reaches. Nil for the desktop.
func clickedApp(_ point: Point) -> ClickedApp? {
  guard let window = clickedWindow(point), let pid = window[kCGWindowOwnerPID as String] as? pid_t else { return nil }
  let isRegular = NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular
  return ClickedApp(pid: pid, comesForward: isRegular && window[kCGWindowLayer as String] as? Int == 0)
}

func frontProcess() -> Int32? { NSWorkspace.shared.frontmostApplication?.processIdentifier }

func frontmost() -> [String: Any] {
  guard let app = NSWorkspace.shared.frontmostApplication else {
    return ["app": NSNull(), "title": NSNull()]
  }
  let pid = app.processIdentifier
  let window = onScreenWindows().first { window in
    (window[kCGWindowOwnerPID as String] as? pid_t) == pid
      && (window[kCGWindowLayer as String] as? Int) == 0
  }
  let title = window?[kCGWindowName as String] as? String
  return ["app": appInfo(pid: pid, fallbackName: app.localizedName), "title": title.map { $0 as Any } ?? NSNull()]
}

func runningApps() -> [[String: Any]] {
  NSWorkspace.shared.runningApplications
    .filter { $0.activationPolicy == .regular && !$0.isTerminated }
    .map { appInfo(pid: $0.processIdentifier, fallbackName: $0.localizedName) }
}

func mainDisplayBounds() -> CGRect {
  CGDisplayBounds(CGMainDisplayID())
}

/// What the system knows of a process. Nil when it is gone.
private func systemRecord(_ pid: pid_t) -> kinfo_proc? {
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.size
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size == MemoryLayout<kinfo_proc>.size else { return nil }
  return info
}

private func startTime(_ info: kinfo_proc) -> Int64 {
  let time = info.kp_proc.p_un.__p_starttime
  return Int64(time.tv_sec) * 1_000_000 + Int64(time.tv_usec)
}

/// The same process with the time it started: another one can get its number later.
func stamped(_ process: ProcessRef) -> ProcessRef {
  ProcessRef(pid: process.pid, appId: process.appId, startedAt: systemRecord(process.pid).map(startTime))
}

func isStillRunning(_ process: ProcessRef) -> Bool { process.startedAt != nil && stamped(process) == process }

// The desktop session authorizes the pair. Never resolve a replacement process by bundle ID.
// Says which condition failed, never anything about the app itself.
func verifiedApp(_ process: ProcessRef) throws -> NSRunningApplication {
  func check(_ holds: Bool, _ failed: String) throws {
    guard holds else { throw refusal(failed) }
  }
  func refusal(_ failed: String) -> HelperFailure {
    HelperFailure(code: "permission_denied", message: "Cannot verify the requested process: \(failed).")
  }
  let uid = geteuid()
  try check(uid != 0, "the helper runs as root")
  try check(!ignorePids.contains(process.pid), "it is to be left alone")
  guard let app = NSRunningApplication(processIdentifier: process.pid) else { throw refusal("no such app") }
  try check(!app.isTerminated, "it has ended")
  try check(app.processIdentifier == process.pid, "another process number")
  try check(app.activationPolicy == .regular, "not an ordinary app")
  try check(
    appId(app).utf8.elementsEqual(process.appId.utf8), app.bundleIdentifier == nil ? "no app id" : "another app id")
  try check(
    process.appId != "com.apple.TextEdit"
      || app.bundleURL?.resolvingSymlinksInPath().path == "/System/Applications/TextEdit.app", "not in its place")
  guard let info = systemRecord(process.pid) else { throw refusal("no such process") }
  try check(process.startedAt == nil || process.startedAt == startTime(info), "another start time")
  try check(
    info.kp_eproc.e_ucred.cr_uid == uid && info.kp_eproc.e_pcred.p_ruid == uid
      && info.kp_eproc.e_pcred.p_svuid == uid, "another user")
  try check(!app.isTerminated, "it has ended")
  return app
}

func activateApp(_ process: ProcessRef, id: Int) throws {
  let app = try verifiedApp(process)
  let failure = HelperFailure(code: "input_failed", message: "Could not verify foreground application.")
  guard app.isActive || app.activate(options: [.activateIgnoringOtherApps]) else { throw failure }
  input.otherBegins()
  // NSWorkspace updates on the main run loop after activation.
  func confirm(_ remaining: Int) {
    guard !app.isTerminated, let current = try? verifiedApp(process), app.isEqual(current) else {
      input.otherEnds()
      fail(id, failure.code, failure.message)
      return
    }
    let result = frontmost()
    if app.isActive, app.isEqual(NSWorkspace.shared.frontmostApplication),
      let returned = result["app"] as? [String: Any], returned["pid"] as? Int == Int(process.pid),
      returned["id"] as? String == process.appId
    {
      input.otherEnds()
      answer(id, result)
    } else if remaining > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(25)) { confirm(remaining - 1) }
    } else {
      input.otherEnds()
      fail(id, failure.code, failure.message)
    }
  }
  confirm(32)
}
