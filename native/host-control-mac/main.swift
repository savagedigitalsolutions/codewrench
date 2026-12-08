// codewrench-host-control: lets the CodeWrench desktop app drive this Mac for an agent, inside
// a session the owner approved (macOS only). It speaks the newline-delimited JSON protocol in
// apps/desktop/src/hostControl/helperProtocol.ts: requests on stdin, answers and events on
// stdout. It decides nothing: the app checks the block list and the session before every request.
//
// - Screenshots use ScreenCaptureKit with a filter of only the requested apps' windows, so
//   anything else on screen, the app's own banner included, never reaches an image.
// - Input is posted as CGEvents tagged with eventSourceUserData, and the input watch (an event
//   tap) skips tagged events, so it only ever reports the owner's own mouse and keyboard.
// - Needs Accessibility (input and the watch) and Screen Recording (capture, window titles),
//   both granted to CodeWrench, which macOS holds responsible for this helper.
//
// Compile with native/host-control-mac/build.sh (needs the Xcode command line tools).

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Marks every event this helper posts, so the watch can tell them from the owner's.
let ownEventTag: Int64 = 0x4357_484f_5354  // "CWHOST"

func write(_ object: [String: Any]) {
  guard var line = encodeLine(object) else { return }
  line += "\n"
  if let bytes = line.data(using: .utf8) { FileHandle.standardOutput.write(bytes) }
}

func answer(_ id: Int, _ result: [String: Any]) {
  write(["id": id, "ok": true, "result": result])
}

func fail(_ id: Int?, _ code: String, _ message: String) {
  guard let id else { return }
  write(["id": id, "ok": false, "error": ["code": code, "message": message]])
}

struct HelperFailure: Error {
  let code: String
  let message: String
}

var ignorePids: Set<pid_t> = []

// MARK: Apps and windows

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

func windowAt(_ point: Point) -> [String: Any] {
  let location = CGPoint(x: point.x, y: point.y)
  let window = onScreenWindows().first { window in
    guard !isOwnOverlay(window), let rect = bounds(window) else { return false }
    let alpha = window[kCGWindowAlpha as String] as? Double ?? 1
    return alpha > 0 && rect.contains(location)
  }
  return windowInfo(window)
}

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

// MARK: Capture

func pngBase64(_ image: CGImage) throws -> String {
  let data = NSMutableData()
  guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)
  else { throw HelperFailure(code: "capture_failed", message: "Could not encode the screenshot.") }
  CGImageDestinationAddImage(destination, image, nil)
  guard CGImageDestinationFinalize(destination) else {
    throw HelperFailure(code: "capture_failed", message: "Could not encode the screenshot.")
  }
  return (data as Data).base64EncodedString()
}

@available(macOS 14.0, *)
func capture(appIds: [String], maxWidth: Int, maxHeight: Int, region: Region?) async throws -> [String: Any] {
  guard CGPreflightScreenCaptureAccess() else {
    throw HelperFailure(code: "permission_denied", message: "CodeWrench needs Screen Recording permission.")
  }
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first
  else { throw HelperFailure(code: "capture_failed", message: "No display to capture.") }
  let wanted = Set(appIds.map { $0.lowercased() })
  let allowedPids = Set(
    NSWorkspace.shared.runningApplications.filter { wanted.contains(appId($0).lowercased()) }.map(\.processIdentifier))
  // Only the allowed apps' own windows: everything else is left black.
  let windows = content.windows.filter { window in
    guard let owner = window.owningApplication else { return false }
    return allowedPids.contains(owner.processID) || wanted.contains(owner.bundleIdentifier.lowercased())
  }
  let filter = SCContentFilter(display: display, including: windows)
  let screen = mainDisplayBounds()
  let source = region.map { CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height) }
    ?? CGRect(x: 0, y: 0, width: screen.width, height: screen.height)
  let (width, height) = fittedSize(
    width: Int(source.width), height: Int(source.height), maxWidth: maxWidth, maxHeight: maxHeight)
  let configuration = SCStreamConfiguration()
  configuration.sourceRect = source
  configuration.width = width
  configuration.height = height
  configuration.showsCursor = true
  // The configuration does not retain its colour; keep it alive until the capture is done.
  let black = CGColor(red: 0, green: 0, blue: 0, alpha: 1)
  configuration.backgroundColor = black
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
  withExtendedLifetime(black) {}
  return [
    "mimeType": "image/png",
    "dataBase64": try pngBase64(image),
    "width": image.width,
    "height": image.height,
    "screenWidth": Int(screen.width),
    "screenHeight": Int(screen.height),
  ]
}

// MARK: Input

let eventSource = CGEventSource(stateID: .hidSystemState)
var leftButtonDown = false

func post(_ event: CGEvent?) throws {
  guard let event else { throw HelperFailure(code: "input_failed", message: "Could not create the event.") }
  event.setIntegerValueField(.eventSourceUserData, value: ownEventTag)
  event.post(tap: .cghidEventTap)
}

func cursorLocation() -> CGPoint {
  CGEvent(source: nil)?.location ?? .zero
}

func flags(_ modifiers: [Modifier]) -> CGEventFlags {
  var flags: CGEventFlags = []
  for modifier in modifiers {
    switch modifier {
    case .shift: flags.insert(.maskShift)
    case .control: flags.insert(.maskControl)
    case .alt: flags.insert(.maskAlternate)
    case .meta: flags.insert(.maskCommand)
    }
  }
  return flags
}

func mouseTypes(_ button: String) -> (CGEventType, CGEventType, CGMouseButton) {
  switch button {
  case "right": return (.rightMouseDown, .rightMouseUp, .right)
  case "middle": return (.otherMouseDown, .otherMouseUp, .center)
  default: return (.leftMouseDown, .leftMouseUp, .left)
  }
}

func perform(_ event: InputEvent) throws {
  guard AXIsProcessTrusted() else {
    throw HelperFailure(code: "permission_denied", message: "CodeWrench needs Accessibility permission.")
  }
  switch event {
  case .move(let point):
    let type: CGEventType = leftButtonDown ? .leftMouseDragged : .mouseMoved
    try post(CGEvent(mouseEventSource: eventSource, mouseType: type,
                     mouseCursorPosition: CGPoint(x: point.x, y: point.y), mouseButton: .left))
  case .button(let button, let action, let count, let at):
    let location = at.map { CGPoint(x: $0.x, y: $0.y) } ?? cursorLocation()
    let (downType, upType, mouseButton) = mouseTypes(button)
    let send = { (type: CGEventType, clicks: Int) throws in
      let event = CGEvent(mouseEventSource: eventSource, mouseType: type,
                          mouseCursorPosition: location, mouseButton: mouseButton)
      event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
      try post(event)
    }
    switch action {
    case "down":
      try send(downType, 1)
      if button == "left" { leftButtonDown = true }
    case "up":
      try send(upType, 1)
      if button == "left" { leftButtonDown = false }
    default:
      for click in 1...count {
        try send(downType, click)
        try send(upType, click)
      }
    }
  case .scroll(let at, let dx, let dy):
    try post(CGEvent(mouseEventSource: eventSource, mouseType: .mouseMoved,
                     mouseCursorPosition: CGPoint(x: at.x, y: at.y), mouseButton: .left))
    // Positive wheel values scroll up and left; the protocol's positive dy scrolls down.
    try post(CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2,
                     wheel1: Int32(clamping: -dy), wheel2: Int32(clamping: -dx), wheel3: 0))
  case .key(let key, let modifiers, let action):
    let mask = flags(modifiers)
    let keyEvent = { (down: Bool) throws in
      if let code = keyCode(for: key) {
        let event = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: down)
        event?.flags = mask
        try post(event)
      } else {
        // A character this layout table does not know is typed as itself.
        let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
        let units = Array(key.utf16)
        event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        event?.flags = mask
        try post(event)
      }
    }
    if action != "up" { try keyEvent(true) }
    if action != "down" { try keyEvent(false) }
  case .text(let text):
    for chunk in textChunks(text) {
      for down in [true, false] {
        let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
        event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        try post(event)
      }
    }
  }
}

// MARK: The owner's own input

var tap: CFMachPort?
var tapSource: CFRunLoopSource?
var pendingDx: Int64 = 0
var pendingDy: Int64 = 0
var flushScheduled = false

func modifierNames(_ flags: CGEventFlags) -> [String] {
  var names: [String] = []
  if flags.contains(.maskShift) { names.append("shift") }
  if flags.contains(.maskControl) { names.append("control") }
  if flags.contains(.maskAlternate) { names.append("alt") }
  if flags.contains(.maskCommand) { names.append("meta") }
  return names
}

/// Mouse movement is summed and reported at most every 30 ms.
func reportMovement(dx: Int64, dy: Int64) {
  pendingDx += dx
  pendingDy += dy
  guard !flushScheduled else { return }
  flushScheduled = true
  DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(30)) {
    flushScheduled = false
    guard pendingDx != 0 || pendingDy != 0 else { return }
    write(["event": "input", "input": ["kind": "mouse", "dx": Int(pendingDx), "dy": Int(pendingDy)]])
    pendingDx = 0
    pendingDy = 0
  }
}

let tapCallback: CGEventTapCallBack = { _, type, event, _ in
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
    return Unmanaged.passUnretained(event)
  }
  // Ours: never report it.
  if event.getIntegerValueField(.eventSourceUserData) == ownEventTag {
    return Unmanaged.passUnretained(event)
  }
  switch type {
  case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
    reportMovement(
      dx: event.getIntegerValueField(.mouseEventDeltaX), dy: event.getIntegerValueField(.mouseEventDeltaY))
  case .leftMouseDown, .rightMouseDown, .otherMouseDown:
    write(["event": "input", "input": ["kind": "button"]])
  case .keyDown:
    let escape = event.getIntegerValueField(.keyboardEventKeycode) == 53
    write([
      "event": "input",
      "input": ["kind": "key", "key": escape ? "escape" : "other", "modifiers": modifierNames(event.flags)],
    ])
  default:
    break
  }
  // Watching only: every event goes on unchanged.
  return Unmanaged.passUnretained(event)
}

func setWatch(_ on: Bool) throws {
  if !on {
    if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
    if let tapSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), tapSource, .commonModes) }
    tap = nil
    tapSource = nil
    return
  }
  guard tap == nil else { return }
  guard AXIsProcessTrusted() else {
    throw HelperFailure(code: "permission_denied", message: "CodeWrench needs Accessibility permission.")
  }
  let types: [CGEventType] = [
    .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
    .leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown,
  ]
  let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  guard let created = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
    eventsOfInterest: mask, callback: tapCallback, userInfo: nil)
  else { throw HelperFailure(code: "permission_denied", message: "Could not watch the keyboard and mouse.") }
  let source = CFMachPortCreateRunLoopSource(nil, created, 0)
  CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  CGEvent.tapEnable(tap: created, enable: true)
  tap = created
  tapSource = source
}

// MARK: Requests

func handle(id: Int, request: Request) {
  do {
    switch request {
    case .hello:
      answer(id, ["protocol": protocolVersion, "os": "mac", "version": "1.0.0"])
    case .configure(let pids):
      ignorePids = Set(pids)
      answer(id, [:])
    case .permissions:
      answer(id, ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
    case .apps:
      answer(id, ["apps": runningApps()])
    case .frontmost:
      answer(id, frontmost())
    case .windowAt(let point):
      answer(id, windowAt(point))
    case .cursor:
      let location = cursorLocation()
      answer(id, ["x": Int(location.x.rounded()), "y": Int(location.y.rounded())])
    case .capture(let appIds, let maxWidth, let maxHeight, let region):
      guard #available(macOS 14.0, *) else {
        throw HelperFailure(code: "unsupported", message: "Screenshots for agents need macOS 14 or later.")
      }
      Task { @MainActor in
        do {
          answer(id, try await capture(appIds: appIds, maxWidth: maxWidth, maxHeight: maxHeight, region: region))
        } catch let failure as HelperFailure {
          fail(id, failure.code, failure.message)
        } catch {
          fail(id, "capture_failed", error.localizedDescription)
        }
      }
    case .input(let event):
      try perform(event)
      answer(id, [:])
    case .watch(let on):
      try setWatch(on)
      answer(id, [:])
    }
  } catch let failure as HelperFailure {
    fail(id, failure.code, failure.message)
  } catch {
    fail(id, "input_failed", error.localizedDescription)
  }
}

write(["event": "ready", "protocol": protocolVersion, "os": "mac"])

DispatchQueue.global().async {
  while let line = readLine() {
    guard !line.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
    let parsed = parseRequest(line)
    DispatchQueue.main.async {
      switch parsed.request {
      case .success(let request):
        if let id = parsed.id { handle(id: id, request: request) }
      case .failure(.invalid(let message)):
        fail(parsed.id, "invalid_request", message)
      }
    }
  }
  // The app closed our stdin or quit: stop watching and leave.
  DispatchQueue.main.async {
    try? setWatch(false)
    exit(0)
  }
}

// The main run loop serves the event tap, the queue and NSWorkspace's frontmost-app updates.
CFRunLoopRun()
