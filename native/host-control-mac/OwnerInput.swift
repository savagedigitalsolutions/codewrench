// The owner's own mouse and keyboard, watched through an event tap so the app can hand control
// back. Events this helper posted are never reported.

import ApplicationServices
import CoreGraphics
import Foundation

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

private func buttonName(_ type: CGEventType, _ event: CGEvent) -> String? {
  switch type {
  case .leftMouseDown, .leftMouseUp: return "left"
  case .rightMouseDown, .rightMouseUp: return "right"
  default: return event.getIntegerValueField(.mouseEventButtonNumber) == 2 ? "middle" : nil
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
    var reason = StopReason.other
    if let button = buttonName(type, event) { reason = StopReason.ownersButton(button) }
    stops.stop(reason)
    write(["event": "input", "input": ["kind": "button"]])
  case .leftMouseUp, .rightMouseUp, .otherMouseUp:
    if let button = buttonName(type, event) { stops.ownerReleased(button) }
  case .keyDown:
    let escape = event.getIntegerValueField(.keyboardEventKeycode) == 53
    stops.stop(escape ? .escape : .other)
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
    // Whoever turns it off is done here, and from now on the owner could not stop anything.
    stops.stop(.watchOff)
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
    .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp, .otherMouseUp, .keyDown,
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
