// The host control helper protocol, the platform-free half: reading requests, naming keys and
// fitting screenshots. The contract is apps/desktop/src/hostControl/helperProtocol.ts; the
// examples in native/host-control-protocol/fixtures.json are checked by tests/ProtocolTests.swift.

import CoreFoundation
import Foundation

let protocolVersion = 1

struct Point: Equatable {
  let x: Int
  let y: Int
}

struct Region: Equatable {
  let x: Int
  let y: Int
  let width: Int
  let height: Int
}

enum Modifier: String, CaseIterable {
  case shift, control, alt, meta
}

enum InputEvent: Equatable {
  case move(Point)
  /// `at` nil: press or release where the cursor already is.
  case button(button: String, action: String, count: Int, at: Point?)
  case scroll(at: Point, dx: Int, dy: Int)
  case key(key: String, modifiers: [Modifier], action: String)
  case text(String)
}

struct ProcessRef: Equatable {
  let pid: Int32
  let appId: String
  /// Not part of a request: put in when it arrives, see `stamped`.
  var startedAt: Int64?
}

let fieldLimit = 16_000

struct HelperFailure: Error {
  let code: String
  let message: String
}

func fieldFailure(_ message: String) -> HelperFailure {
  HelperFailure(code: "editor_unavailable", message: message)
}

let changedField = HelperFailure(code: "input_failed", message: "The field or its value changed.")

// The app's AXFocusedWindow selects the window. Only the editor inside it
// needs keyboard focus. A standard document may omit AXFocused on the window.
func allowsEditorFocus(
  window: (String) throws -> Bool?, control: (String) throws -> Bool?
) rethrows -> Bool {
  try window("AXMain") == true && window("AXModal") == false && control("AXFocused") == true
}

enum EditorWriteMode { case value, selection }

private func validEditorSelection(_ range: CFRange?) -> Bool {
  guard let range else { return false }
  return range.location >= 0 && range.location <= fieldLimit
    && range.length >= 0 && range.length <= fieldLimit - range.location
}

// Called only after verifying the process, document window, and focused element.
// AXEnabled can be absent on a TextEdit document. Absence is never "true":
// require an independently writable value and an actual text selection or caret.
// False, malformed, or failed reads must never take this path.
@discardableResult
func verifyTextControl(
  appId: String, role: String, subrole: CFTypeRef?, enabled: CFTypeRef?,
  writable: Bool, canReplaceSelection: () throws -> Bool = { false },
  selection: () throws -> CFRange?
) throws -> EditorWriteMode {
  guard role == "AXTextArea" || role == "AXTextField" else {
    throw fieldFailure("Click in the page and retry.")
  }
  let document = appId == "com.apple.TextEdit" && role == "AXTextArea"
  if subrole as? String == "AXSecureTextField" { throw secureField }
  if let subrole {
    guard document, let name = subrole as? String, name.isEmpty || name == "AXUnknown" else {
      throw fieldFailure("Use the document, not a special field.")
    }
  }
  if let enabled {
    guard CFGetTypeID(enabled) == CFBooleanGetTypeID(), let flag = enabled as? Bool else {
      throw fieldFailure("Invalid editor status from the Mac.")
    }
    guard flag else { throw fieldFailure("This editor is disabled.") }
  }
  if !writable {
    guard document, try canReplaceSelection() else {
      throw fieldFailure("Read-only field. Try new plain text.")
    }
  }
  if !writable || enabled == nil || subrole != nil {
    guard document else { throw fieldFailure("Mac could not verify editor access.") }
    guard validEditorSelection(try selection()) else {
      throw fieldFailure("Click in the TextEdit page to set the caret.")
    }
  }
  return writable ? .value : .selection
}

// The selected-text setter replaces only the selected UTF-16 range. Never
// issue it after a failed whole-value write, or for a partial selection.
func prepareReplacementSelection(
  expected: String, select: (CFRange) throws -> Void,
  read: () throws -> String, selection: () throws -> CFRange?
) throws {
  let length = expected.utf16.count
  guard length <= fieldLimit else { throw changedField }
  if length > 0 { try select(CFRange(location: 0, length: length)) }
  guard try read().utf16.elementsEqual(expected.utf16),
    let range = try selection(), range.location == 0, range.length == length
  else { throw changedField }
}

// Some custom controls expose a plain text role even for credential or payment entry.
// Inspect only field metadata, before requesting the value.
func sensitiveFieldHint(_ hint: String) -> Bool {
  let compact = hint.lowercased().filter { $0.isLetter || $0.isNumber }
  return ["password", "passphrase", "passcode", "secret", "apikey", "accesstoken", "privatekey",
          "onetimecode", "verificationcode", "securitycode", "creditcard", "debitcard",
          "cardnumber", "socialsecurity", "cvv", "cvc"].contains { compact.contains($0) }
    // Too short to look for inside other words.
    || hint.lowercased().split { !$0.isLetter && !$0.isNumber }.contains { ["pin", "otp", "ssn", "pwd"].contains($0) }
}

// A failed read differs from an attribute the element explicitly does not
// provide. Every caller is strict except the three optional document hints.
enum EditorAttributeRead {
  case value(CFTypeRef?)
  case unavailable

  func required(_ name: String) throws -> CFTypeRef? {
    guard case .value(let value) = self else {
      throw fieldFailure("Mac could not check \(name). Retry.")
    }
    return value
  }
}

// Only after verifying the Apple TextEdit process, window, focus and write mode.
// Never turn a permission error, invalid element, or failed protection check
// into an absent hint. Always inspect any metadata that did come back.
func verifyEditorMetadata(
  appId: String, role: String, read: (String) throws -> EditorAttributeRead,
  selection: () throws -> CFRange?
) throws {
  var needsCaret = false
  for name in ["AXIdentifier", "AXTitle", "AXDescription", "AXPlaceholderValue", "AXDOMIdentifier"] {
    let result = try read(name)
    if case .unavailable = result, appId == "com.apple.TextEdit", role == "AXTextArea",
      name == "AXDescription" || name == "AXPlaceholderValue" || name == "AXDOMIdentifier" {
      needsCaret = true
      continue
    }
    if let hint = try result.required(name) {
      guard let string = hint as? String else { throw fieldFailure("Protected or read-only text.") }
      if sensitiveFieldHint(string) { throw secureField }
    }
  }
  for (name, allowed) in [("AXProtectedContent", false), ("AXEditable", true)] {
    if let flag = try read(name).required(name) {
      guard CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw fieldFailure("Protected or read-only text.") }
      guard flag as? Bool == allowed else {
        throw name == "AXProtectedContent" ? secureField : fieldFailure("Protected or read-only text.")
      }
    }
  }
  if needsCaret {
    guard validEditorSelection(try selection()) else {
      throw fieldFailure("Click in the TextEdit page to set the caret.")
    }
  }
}

// Swift String equality accepts canonically equivalent but different sequences.
func replaceVerifiedText(
  target: String, expected: String, text: String,
  currentTarget: () -> String?, read: () throws -> String, write: (String) throws -> Void
) throws -> String {
  guard expected.utf16.count <= fieldLimit, text.utf16.count <= fieldLimit,
    currentTarget() == target, try read().utf16.elementsEqual(expected.utf16),
    currentTarget() == target
  else { throw changedField }
  try write(text)
  let actual = try read()
  guard currentTarget() == target, actual.utf16.elementsEqual(text.utf16) else {
    throw changedField
  }
  return actual
}

enum Request: Equatable {
  case hello
  case configure(ignorePids: [Int32])
  case permissions
  case apps
  case frontmost
  case activateApp(ProcessRef)
  case focusedText(ProcessRef)
  case replaceText(ProcessRef, target: String, expected: String, text: String)
  case windowAt(Point)
  case cursor
  case capture(appIds: [String], maxWidth: Int, maxHeight: Int, region: Region?, displayId: String?)
  case input(InputEvent)
  case watch(Bool)
  /// Working by name: HandsProtocol.swift.
  case hands(HandsRequest)
}

enum ProtocolError: Error {
  case invalid(String)
}

func int(_ value: Any?) -> Int? {
  guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
    return nil
  }
  let double = number.doubleValue
  return double == double.rounded() && abs(double) <= 1_000_000 ? Int(double) : nil
}

private func point(_ object: [String: Any]) throws -> Point {
  guard let x = int(object["x"]), let y = int(object["y"]) else {
    throw ProtocolError.invalid("x and y must be integers")
  }
  return Point(x: x, y: y)
}

private func inputEvent(_ object: [String: Any]) throws -> InputEvent {
  switch object["type"] as? String {
  case "move":
    return .move(try point(object))
  case "button":
    guard let button = object["button"] as? String, ["left", "right", "middle"].contains(button),
      let action = object["action"] as? String, ["click", "down", "up"].contains(action)
    else { throw ProtocolError.invalid("bad button event") }
    let count = int(object["count"]) ?? 1
    guard (1...3).contains(count) else { throw ProtocolError.invalid("count must be 1 to 3") }
    let at = object["x"] == nil && object["y"] == nil ? nil : try point(object)
    return .button(button: button, action: action, count: count, at: at)
  case "scroll":
    guard let dx = int(object["dx"]), let dy = int(object["dy"]) else {
      throw ProtocolError.invalid("dx and dy must be integers")
    }
    return .scroll(at: try point(object), dx: dx, dy: dy)
  case "key":
    guard let key = object["key"] as? String, !key.isEmpty,
      // A Tab or a line break as itself would move the focus unnoticed. Those keys have names.
      !key.unicodeScalars.contains(where: CharacterSet.controlCharacters.union(.newlines).contains),
      let action = object["action"] as? String, ["press", "down", "up"].contains(action),
      let names = object["modifiers"] as? [String]
    else { throw ProtocolError.invalid("bad key event") }
    let modifiers = try names.map { name -> Modifier in
      guard let modifier = Modifier(rawValue: name) else {
        throw ProtocolError.invalid("unknown modifier \(name)")
      }
      return modifier
    }
    guard keyCode(for: key) != nil || key.count == 1 else {
      throw ProtocolError.invalid("unknown key \(key)")
    }
    return .key(key: key, modifiers: modifiers, action: action)
  case "text":
    guard let text = object["text"] as? String else { throw ProtocolError.invalid("text missing") }
    return .text(text)
  default:
    throw ProtocolError.invalid("unknown input type")
  }
}

/// Reads one request line. Returns its id (when it has one) so even a bad request can be answered.
func parseRequest(_ line: String) -> (id: Int?, request: Result<Request, ProtocolError>) {
  guard let data = line.data(using: .utf8),
    let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  else { return (nil, .failure(.invalid("not a JSON object"))) }
  let id = int(object["id"])
  do {
    let request: Request
    switch object["op"] as? String {
    case "hello": request = .hello
    case "configure":
      guard let pids = object["ignorePids"] as? [Any] else {
        throw ProtocolError.invalid("ignorePids missing")
      }
      request = .configure(ignorePids: try pids.map { value in
        guard let pid = int(value) else { throw ProtocolError.invalid("bad pid") }
        return Int32(clamping: pid)
      })
    case "permissions": request = .permissions
    case "apps": request = .apps
    case "frontmost": request = .frontmost
    case let op? where ["activateApp", "focusedText", "replaceText"].contains(op):
      guard let pid = int(object["pid"]), pid > 0,
        let appId = object["appId"] as? String,
        !appId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else { throw ProtocolError.invalid("bad process") }
      let process = ProcessRef(pid: Int32(pid), appId: appId)
      if op == "activateApp" {
        request = .activateApp(process)
      } else if op == "focusedText" {
        request = .focusedText(process)
      } else {
        guard let target = object["target"] as? String, !target.isEmpty,
          let expected = object["expected"] as? String, expected.utf16.count <= fieldLimit,
          let text = object["text"] as? String, text.utf16.count <= fieldLimit
        else { throw ProtocolError.invalid("bad text replacement") }
        request = .replaceText(process, target: target, expected: expected, text: text)
      }
    case "windowAt": request = .windowAt(try point(object))
    case "cursor": request = .cursor
    case "capture":
      guard let appIds = object["appIds"] as? [String], let maxWidth = int(object["maxWidth"]),
        let maxHeight = int(object["maxHeight"]), maxWidth > 0, maxHeight > 0
      else { throw ProtocolError.invalid("bad capture request") }
      var region: Region?
      if let raw = object["region"] as? [String: Any] {
        guard let width = int(raw["width"]), let height = int(raw["height"]), width > 0, height > 0
        else { throw ProtocolError.invalid("bad region") }
        let origin = try point(raw)
        region = Region(x: origin.x, y: origin.y, width: width, height: height)
      }
      request = .capture(
        appIds: appIds, maxWidth: maxWidth, maxHeight: maxHeight, region: region,
        displayId: try optionalString(object, "displayId", 1...idLimit))
    case "input":
      guard let event = object["event"] as? [String: Any] else {
        throw ProtocolError.invalid("event missing")
      }
      request = .input(try inputEvent(event))
    case "watch":
      guard let on = object["on"] as? Bool else { throw ProtocolError.invalid("on missing") }
      request = .watch(on)
    case let op?:
      guard let hands = try parseHandsRequest(op, object) else {
        throw ProtocolError.invalid("unknown op")
      }
      request = .hands(hands)
    case nil:
      throw ProtocolError.invalid("op missing")
    }
    return (id, .success(request))
  } catch let error as ProtocolError {
    return (id, .failure(error))
  } catch {
    return (id, .failure(.invalid("unreadable request")))
  }
}

/// macOS virtual key codes (Carbon kVK_*) for the named keys and the US layout's printable keys.
private let namedKeyCodes: [String: UInt16] = [
  "return": 36, "tab": 48, "space": 49, "backspace": 51, "escape": 53, "delete": 117,
  "up": 126, "down": 125, "left": 123, "right": 124, "home": 115, "end": 119,
  "pageup": 116, "pagedown": 121,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
  "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  "shift": 56, "control": 59, "alt": 58, "meta": 55,
]

private let characterKeyCodes: [Character: UInt16] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
  "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
  "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31,
  "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
  ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
]

/// The key code for a named key or a US-layout character; nil means "type it as text".
func keyCode(for key: String) -> UInt16? {
  if let code = namedKeyCodes[key] { return code }
  guard key.count == 1, let character = key.lowercased().first else { return nil }
  return characterKeyCodes[character]
}

/// The output size for a capture of `source` points that fits in maxWidth × maxHeight.
func fittedSize(width: Int, height: Int, maxWidth: Int, maxHeight: Int) -> (Int, Int) {
  let scale = min(1.0, Double(maxWidth) / Double(width), Double(maxHeight) / Double(height))
  return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
}

/// Text goes out in small pieces: a keyboard event carries at most 20 UTF-16 units.
func textChunks(_ text: String, size: Int = 20) -> [[UniChar]] {
  var chunks: [[UniChar]] = []
  var current: [UniChar] = []
  var isBreak = false
  for character in text {
    let units = Array(String(character).utf16)
    let wasBreak = isBreak
    isBreak = character == "\t" || character.isNewline
    if isBreak || wasBreak || current.count + units.count > size, !current.isEmpty {
      chunks.append(current)
      current = []
    }
    current.append(contentsOf: units)
  }
  if !current.isEmpty { chunks.append(current) }
  return chunks
}

func encodeLine(_ object: [String: Any]) -> String? {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []),
    let line = String(data: data, encoding: .utf8)
  else { return nil }
  return line
}
