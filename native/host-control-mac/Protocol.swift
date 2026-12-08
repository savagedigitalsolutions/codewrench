// The host control helper protocol, the platform-free half: reading requests, naming keys and
// fitting screenshots. The contract is apps/desktop/src/hostControl/helperProtocol.ts; the
// examples in native/host-control-protocol/fixtures.json are checked by tests/ProtocolTests.swift.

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

enum Request: Equatable {
  case hello
  case configure(ignorePids: [Int32])
  case permissions
  case apps
  case frontmost
  case windowAt(Point)
  case cursor
  case capture(appIds: [String], maxWidth: Int, maxHeight: Int, region: Region?)
  case input(InputEvent)
  case watch(Bool)
}

enum ProtocolError: Error {
  case invalid(String)
}

private func int(_ value: Any?) -> Int? {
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
      request = .capture(appIds: appIds, maxWidth: maxWidth, maxHeight: maxHeight, region: region)
    case "input":
      guard let event = object["event"] as? [String: Any] else {
        throw ProtocolError.invalid("event missing")
      }
      request = .input(try inputEvent(event))
    case "watch":
      guard let on = object["on"] as? Bool else { throw ProtocolError.invalid("on missing") }
      request = .watch(on)
    default:
      throw ProtocolError.invalid("unknown op")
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
  for character in text {
    let units = Array(String(character).utf16)
    if current.count + units.count > size, !current.isEmpty {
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
