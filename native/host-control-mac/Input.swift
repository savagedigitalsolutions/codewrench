// Mouse and keyboard input, posted as CGEvents marked as the helper's own.

import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

/// Marks every event this helper posts, so the watch can tell them from the owner's.
let ownEventTag: Int64 = 0x4357_484f_5354  // "CWHOST"

let eventSource = CGEventSource(stateID: .hidSystemState)

func post(_ event: CGEvent?) throws {
  guard let event else { throw HelperFailure(code: "input_failed", message: "Could not create the event.") }
  event.setIntegerValueField(.eventSourceUserData, value: ownEventTag)
  event.post(tap: .cghidEventTap)
}

func cursorLocation() -> CGPoint {
  CGEvent(source: nil)?.location ?? .zero
}

private func cursorPoint() -> Point {
  let location = cursorLocation()
  return Point(x: Int(location.x), y: Int(location.y))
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

private func postButton(_ button: String, down: Bool, at location: CGPoint, clicks: Int = 1) throws {
  let (downType, upType, mouseButton) = mouseTypes(button)
  let event = CGEvent(mouseEventSource: eventSource, mouseType: down ? downType : upType,
                      mouseCursorPosition: location, mouseButton: mouseButton)
  event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
  try post(event)
}

private func postKey(_ key: String, down: Bool, _ mask: CGEventFlags) throws {
  // A character this layout table does not know is typed as itself.
  let code = keyCode(for: key)
  let event = CGEvent(keyboardEventSource: eventSource, virtualKey: code ?? 0, keyDown: down)
  if code == nil { setUnicodeInput(Array(key.utf16), on: event, modifiers: mask) } else { event?.flags = mask }
  try post(event)
}

private func dragCount() -> Int { NSPasteboard(name: .drag).changeCount }

private struct SystemMouse: Mouse {
  let keys: TypingGuard<AXNode>
  var location: CGPoint { cursorLocation() }
  var screens: [CGRect] { displays().map(\.bounds) }
  var windows: [ScreenWindow] { windowsForLettingGo() }
  var drags: Int { dragCount() }
  func ownersPresses(of button: String) -> Int { stops.ownersPresses(of: button) }
  func ownersReleases(of button: String) -> Int { stops.ownersReleases(of: button) }
  func mayPressEscape() -> Bool { keys.mayPressEscape() }
  func letGo(of button: String, at point: CGPoint) throws { try postButton(button, down: false, at: point) }
  func drag(to point: CGPoint) throws { try go(to: point, .leftMouseDragged) }
  func move(to point: CGPoint) throws { try go(to: point, .mouseMoved) }
  private func go(to point: CGPoint, _ type: CGEventType) throws {
    try post(CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: point, mouseButton: .left))
  }
  func pressEscape() throws {
    for down in [true, false] { try postKey("escape", down: down, []) }
  }
  func wait(_ seconds: Double) { pause(seconds) }
}

/// Runs on a queue of its own: typing takes a while, and the main thread must go on hearing the
/// owner, who can stop it with any key or click.
final class Input {
  private let queue = DispatchQueue(label: "input", qos: .userInteractive)
  /// Password fields are never typed into, whatever sends the keys.
  private let keys = TypingGuard<AXNode>(
    now: { ProcessInfo.processInfo.systemUptime }, pause: pause, front: frontProcess, read: readFocus)
  private let held: HeldInput

  init() {
    held = HeldInput(
      queue: queue, stops: stops,
      key: { try postKey($0, down: false, []) },
      buttons: { [keys] in
        defer { keys.focusMovesSoon() }
        return letGo(of: $0, after: $1, SystemMouse(keys: keys))
      },
      isDown: { CGEventSource.buttonState(.combinedSessionState, button: mouseTypes($0).2) })
  }

  /// Called on the main thread.
  func handle(id: Int, _ event: InputEvent) {
    let permit = stops.permit(secondsLeft: countdown(answerSeconds))
    var clicked: ClickedApp?
    if case .button(_, let action, _, let at) = event, action != "up" { clicked = clickedApp(at ?? cursorPoint()) }
    queue.async { [self, clicked] in
      do {
        try perform(event, clicked: clicked, permit)
        answer(id, [:])
      } catch let failure as HelperFailure {
        fail(id, failure.code, failure.message)
      } catch {
        fail(id, "input_failed", "The input failed.")
      }
    }
  }

  /// To be told around whatever else does something that can move the focus.
  func otherBegins() { keys.otherBegins() }
  func otherEnds() { keys.otherEnds() }
  func noticeFocus() { keys.noticeFocus() }

  /// Waits until everything held down is let go of. Bounded, because the helper is about to quit.
  func finish() {
    stops.stop()
    let done = DispatchSemaphore(value: 0)
    queue.async { [held] in
      try? held.freeMouse()
      done.signal()
    }
    _ = done.wait(timeout: .now() + 1.5)
  }

  /// `clicked` is the app whose window a click is about to reach.
  private func perform(_ event: InputEvent, clicked: ClickedApp?, _ permit: Permit) throws {
    guard AXIsProcessTrusted() else {
      throw HelperFailure(code: "permission_denied", message: "CodeWrench needs Accessibility permission.")
    }
    switch event {
    case .move(let point):
      try held.freeMouse()
      held.prepareEscape(drags: dragCount()) { keys.escapeAnswer() }
      try permit.check()
      let type: CGEventType = held.buttons["left"] != nil ? .leftMouseDragged : .mouseMoved
      try post(CGEvent(mouseEventSource: eventSource, mouseType: type,
                       mouseCursorPosition: CGPoint(x: point.x, y: point.y), mouseButton: .left))
    case .button(let button, let action, let count, let at):
      let location = at.map { CGPoint(x: $0.x, y: $0.y) } ?? cursorLocation()
      if action == "up" {
        if try held.wasStopped(button: button) { return }
        // Letting go only ends what pressing began, and refusing it would leave the button stuck.
        if held.buttons[button] == nil {
          try held.freeMouse()
          try permit.check()
        }
        defer { keys.focusMovesSoon() }
        try postButton(button, down: false, at: location)
        held.released(button: button)
        return
      }
      try held.freeMouse()
      let (target, focus, field) = lookBeforeClick(at: location, in: clicked, permit)
      var press = Press(at: location, app: clicked?.pid)
      if action == "down" {
        (press.control, press.isNativeButton, press.endsInPlace) = pressedControl(at: location, in: clicked, permit)
        (press.drags, press.ownersPresses) = (dragCount(), stops.ownersPresses(of: button))
      }
      try permit.check()
      let comesForward = clicked?.comesForward == true ? clicked?.pid : nil
      let before = frontProcess()
      defer {
        keys.clicked(app: comesForward, from: before, on: target, focus: focus, field: field)
        if comesForward != nil { DispatchQueue.global().async { [keys] in keys.watchClickedApp() } }
      }
      if action == "down" {
        try postButton(button, down: true, at: location)
        held.pressed(button: button, press)
        return
      }
      for click in 1...count {
        try permit.check(click == 1 ? "Nothing was done." : "Part of the clicks were made.")
        try postButton(button, down: true, at: location, clicks: click)
        try postButton(button, down: false, at: location, clicks: click)
      }
    case .scroll(let at, let dx, let dy):
      try held.freeMouse()
      try permit.check()
      try post(CGEvent(mouseEventSource: eventSource, mouseType: .mouseMoved,
                       mouseCursorPosition: CGPoint(x: at.x, y: at.y), mouseButton: .left))
      // Positive wheel values scroll up and left; the protocol's positive dy scrolls down.
      try post(CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2,
                       wheel1: Int32(clamping: -dy), wheel2: Int32(clamping: -dx), wheel3: 0))
    case .key(let key, let modifiers, let action):
      if action == "up", try held.wasStopped(key: key) { return }
      // Letting go of a key that is down types nothing, and refusing it would leave the key stuck.
      if action != "up" || !held.keys.contains(key) {
        try keys.check(before: key, modifiers, permit)
        try permit.check()
      }
      defer { keys.sent(key: key, modifiers) }
      let mask = flags(modifiers)
      if action != "up" {
        try postKey(key, down: true, mask)
        held.pressed(key: key)
      }
      if action != "down" {
        try postKey(key, down: false, mask)
        held.released(key: key)
      }
    case .text(let text):
      // The focus can move while a long text is typed. Without the short wait all of it would be on
      // its way before anyone could stop it.
      try keys.begin(text, permit)
      try typeText(
        text, permit: permit, check: { try keys.check(beforePiece: $0, permit) },
        read: { known in try askFocus(within: 1) { try look(at: readFocus(), known) } },
        now: { ProcessInfo.processInfo.systemUptime }, pause: pause
      ) { piece in
        let characters = String(decoding: piece, as: UTF16.self)
        // Also when it fails: a part of it may have gone out.
        defer { keys.sent(characters) }
        for down in [true, false] {
          // Chromium ignores both as characters.
          if characters == "\t" || characters.first?.isNewline == true {
            try postKey(characters == "\t" ? "tab" : "return", down: down, [])
            continue
          }
          let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
          setUnicodeInput(piece, on: event)
          try post(event)
        }
        pause(0.004)
      }
    }
  }
}
