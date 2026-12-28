// Working by name, the request half: the operations a helper whose hello says `hands` takes, and
// the words and limits both systems share. The contract is HelperHandsRequest in
// apps/desktop/src/hostControl/helperProtocol.ts and packages/contracts/src/hostHands.ts.

import CoreFoundation
import Foundation

enum ElementRole: String, CaseIterable {
  case button, link, checkbox, radio, menu, tab, list, row, cell, slider, image, heading, text
  case group, toolbar, window, other
  case textField = "text_field"
  case textArea = "text_area"
  case menuItem = "menu_item"
  case listItem = "list_item"
  case comboBox = "combo_box"
  case webArea = "web_area"
}

/// In the order an element lists them.
enum ElementAction: String, CaseIterable {
  case press, focus
  case setText = "set_text"
  case showMenu = "show_menu"
  case expand, select
  case scrollIntoView = "scroll_into_view"
}

// Lengths are UTF-16 units, as in the contract. `fieldLimit` is the longest field text.
let nameLimit = 256
let titleLimit = 1_024
let addressLimit = 2_048
let idLimit = 64
let appIdLimit = 256
let listedValueLimit = 1_000
let listedTextLimit = 60_000
let elementsLimit = 400
let windowsLimit = 100
let displaysLimit = 16
let installedAppsLimit = 500

struct ElementTarget: Equatable {
  let process: ProcessRef
  let snapshot: String
  let ref: String
}

/// What the element was when the app decided this may run.
struct ExpectedElement: Equatable {
  let role: ElementRole
  let name: String
}

enum HandsRequest: Equatable {
  case elements(ProcessRef, windowId: String?, query: String?, max: Int)
  case element(ElementTarget)
  case act(ElementTarget, ExpectedElement, ElementAction)
  case setText(ElementTarget, ExpectedElement, expected: String, text: String)
  case menu(ProcessRef, path: [String])
  case assist(ProcessRef, on: Bool)
  case pageAddress(ProcessRef, windowId: String?)
  case installedApps(query: String?)
  case launchApp(launchId: String)
  case openTarget(target: String, appId: String?)
  case windows(appIds: [String])
  case focusWindow(ProcessRef, windowId: String)
  case displays

  /// Whether the keys may go to another field afterwards.
  var canMoveFocus: Bool {
    switch self {
    case .act, .setText, .menu, .launchApp, .openTarget, .focusWindow: return true
    case .elements, .element, .assist, .pageAddress, .installedApps, .windows, .displays: return false
    }
  }

  /// The same request with `change` made to the process it is about.
  func replacingProcess(_ change: (ProcessRef) -> ProcessRef) -> HandsRequest {
    func changed(_ target: ElementTarget) -> ElementTarget {
      ElementTarget(process: change(target.process), snapshot: target.snapshot, ref: target.ref)
    }
    switch self {
    case .elements(let process, let windowId, let query, let max):
      return .elements(change(process), windowId: windowId, query: query, max: max)
    case .element(let target): return .element(changed(target))
    case .act(let target, let expect, let action): return .act(changed(target), expect, action)
    case .setText(let target, let expect, let expected, let text):
      return .setText(changed(target), expect, expected: expected, text: text)
    case .menu(let process, let path): return .menu(change(process), path: path)
    case .assist(let process, let on): return .assist(change(process), on: on)
    case .pageAddress(let process, let windowId): return .pageAddress(change(process), windowId: windowId)
    case .focusWindow(let process, let windowId): return .focusWindow(change(process), windowId: windowId)
    case .installedApps, .launchApp, .openTarget, .windows, .displays: return self
    }
  }
}

private func string(_ value: Any?, _ name: String, _ length: ClosedRange<Int>) throws -> String {
  guard let text = value as? String, length.contains(text.utf16.count) else {
    throw ProtocolError.invalid("bad \(name)")
  }
  return text
}

private func string(_ object: [String: Any], _ key: String, _ length: ClosedRange<Int>) throws -> String {
  try string(object[key], key, length)
}

/// Nil when the key is absent. A key that is there but is not such a string is an error.
func optionalString(_ object: [String: Any], _ key: String, _ length: ClosedRange<Int>) throws -> String? {
  object[key] == nil ? nil : try string(object, key, length)
}

private func process(_ object: [String: Any]) throws -> ProcessRef {
  guard let pid = int(object["pid"]), pid > 0 else { throw ProtocolError.invalid("bad process") }
  let appId = try string(object, "appId", 1...appIdLimit)
  return ProcessRef(pid: Int32(pid), appId: appId)
}

private func target(_ object: [String: Any]) throws -> ElementTarget {
  ElementTarget(
    process: try process(object), snapshot: try string(object, "snapshot", 1...idLimit),
    ref: try string(object, "ref", 1...idLimit))
}

private func expectedElement(_ object: [String: Any]) throws -> ExpectedElement {
  guard let expect = object["expect"] as? [String: Any],
    let role = (expect["role"] as? String).flatMap(ElementRole.init(rawValue:))
  else { throw ProtocolError.invalid("bad expect") }
  return ExpectedElement(role: role, name: try string(expect, "name", 0...nameLimit))
}

private func strings(
  _ object: [String: Any], _ key: String, count: ClosedRange<Int>, length: ClosedRange<Int>
) throws -> [String] {
  guard let values = object[key] as? [Any], count.contains(values.count) else {
    throw ProtocolError.invalid("bad \(key)")
  }
  return try values.map { try string($0, key, length) }
}

/// Nil when `op` is not one of these operations.
func parseHandsRequest(_ op: String, _ object: [String: Any]) throws -> HandsRequest? {
  switch op {
  case "elements":
    guard let max = int(object["max"]), (1...elementsLimit).contains(max) else {
      throw ProtocolError.invalid("bad max")
    }
    return .elements(
      try process(object), windowId: try optionalString(object, "windowId", 1...idLimit),
      query: try optionalString(object, "query", 0...nameLimit), max: max)
  case "element":
    return .element(try target(object))
  case "act":
    guard let action = (object["action"] as? String).flatMap(ElementAction.init(rawValue:)),
      action != .setText
    else { throw ProtocolError.invalid("bad action") }
    return .act(try target(object), try expectedElement(object), action)
  case "setText":
    return .setText(
      try target(object), try expectedElement(object),
      expected: try string(object, "expected", 0...fieldLimit),
      text: try string(object, "text", 0...fieldLimit))
  case "menu":
    return .menu(
      try process(object), path: try strings(object, "path", count: 1...6, length: 1...nameLimit))
  case "assist":
    guard let on = object["on"] as? NSNumber, CFGetTypeID(on) == CFBooleanGetTypeID() else {
      throw ProtocolError.invalid("bad on")
    }
    return .assist(try process(object), on: on.boolValue)
  case "pageAddress":
    return .pageAddress(
      try process(object), windowId: try optionalString(object, "windowId", 1...idLimit))
  case "installedApps":
    return .installedApps(query: try optionalString(object, "query", 0...nameLimit))
  case "launchApp":
    return .launchApp(launchId: try string(object, "launchId", 1...512))
  case "openTarget":
    return .openTarget(
      target: try string(object, "target", 1...4_096),
      appId: try optionalString(object, "appId", 1...appIdLimit))
  case "windows":
    return .windows(appIds: try strings(object, "appIds", count: 0...64, length: 1...appIdLimit))
  case "focusWindow":
    return .focusWindow(try process(object), windowId: try string(object, "windowId", 1...idLimit))
  case "displays":
    return .displays
  default:
    return nil
  }
}

// MARK: Text rules both systems share

/// The longest start of `text` that fits in `limit` UTF-16 units without splitting a character.
func cut(_ text: String, to limit: Int) -> String {
  // The count is at most three times the bytes, so this never walks a long text to its end.
  guard text.utf8.count > limit, text.utf16.count > limit else { return text }
  var units = 0
  var end = text.startIndex
  while end < text.endIndex {
    let next = text.index(after: end)
    units += text[end..<next].utf16.count
    if units > limit { break }
    end = next
  }
  return String(text[..<end])
}

/// A name or a title on one line.
func oneLine(_ text: String) -> String {
  text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
}

/// Whether one of these texts contains every word of `query`, ignoring case.
func matches(_ query: String?, _ texts: [String]) -> Bool {
  let words = (query ?? "").lowercased().split(whereSeparator: \.isWhitespace)
  return words.isEmpty || texts.contains { text in
    let text = text.lowercased()
    return words.allSatisfy { text.contains($0) }
  }
}

/// Which of two copies of one app is used, so that it is the same one every time: from the
/// Applications folder, then the system's own, then others, and the one less deep in folders.
func isPreferredCopy(_ path: String, to other: String) -> Bool {
  func rank(_ path: String) -> (Int, Int, String) {
    let place = path.hasPrefix("/Applications/") ? 0 : path.hasPrefix("/System/") ? 1 : 2
    return (place, path.split(separator: "/").count, path)
  }
  return rank(path) < rank(other)
}

let safariId = "com.apple.Safari"

/// Whether this path, which has no links in it, is where macOS itself keeps Safari. Newer versions keep
/// it on a sealed volume of its own, and leave only a hidden link in the Applications folder.
func isSafariPlace(_ path: String) -> Bool {
  [
    "/Applications/Safari.app",
    "/System/Cryptexes/App/System/Applications/Safari.app",
    "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app",
  ].contains(path)
}

/// Where this path leads once every link in it is followed, or nil when nothing is there.
func realPath(_ path: String) -> String? {
  guard let real = realpath(path, nil) else { return nil }
  defer { free(real) }
  return String(cString: real)
}

/// Whether no part of this path is a link: whoever checked it has seen where it really leads.
func isRealPath(_ path: String) -> Bool {
  realPath(path) == path
}

/// Whether this path is on a disk of this machine, going by where each volume is mounted. The file
/// itself is not touched: on a server that does not answer that can take minutes.
func isOnLocalVolume(_ path: String, _ volumes: [(path: String, isLocal: Bool)]) -> Bool {
  func inside(_ volume: String) -> Bool {
    let (path, volume) = (path.lowercased(), volume.lowercased())
    return volume == "/" || path == volume || path.hasPrefix(volume + "/")
  }
  return volumes.filter { inside($0.path) }.max { $0.path.utf8.count < $1.path.utf8.count }?.isLocal == true
}

enum PathCheck { case plain, missing, leadsElsewhere }

/// Looks at every step of a path from the top, and at nothing behind a link.
func checkSteps(_ path: String) -> PathCheck {
  let steps = path.split(separator: "/", omittingEmptySubsequences: true)
  guard !steps.contains("."), !steps.contains("..") else { return .leadsElsewhere }
  var reached = ""
  for step in steps {
    reached += "/" + step
    var facts = stat()
    guard lstat(reached, &facts) == 0 else { return .missing }
    if facts.st_mode & S_IFMT == S_IFLNK { return .leadsElsewhere }
  }
  return .plain
}

/// Whether this is a file, and not a folder, that anyone may run.
func isMarkedToRun(_ path: String) -> Bool {
  var facts = stat()
  guard lstat(path, &facts) == 0 else { return true }
  return facts.st_mode & S_IFMT != S_IFDIR && facts.st_mode & 0o111 != 0
}

/// Whether an app does what a file says, or changes the Mac by it, when it is given one to open.
/// `roles` are those it lists for its kinds of document: a terminal has "Shell" there.
func runsItsFiles(_ appId: String, roles: [String]) -> Bool {
  let id = appId.lowercased()
  return roles.contains("Shell") || runners.contains { id == $0 || id.hasPrefix($0 + ".") || id.hasPrefix($0 + "-") }
}

private let runners = [
  "com.apple.terminal", "com.apple.scripteditor2", "com.apple.automator", "com.apple.shortcuts",
  "com.apple.installer", "com.apple.diskimagemounter", "com.apple.javalauncher", "com.apple.systempreferences",
  "org.python.pythonlauncher", "com.googlecode.iterm2", "net.kovidgoyal.kitty", "com.mitchellh.ghostty",
  "dev.warp", "org.alacritty", "io.alacritty", "com.github.wez.wezterm", "co.zeit.hyper", "org.tabby",
  "com.codeweavers.crossover", "org.winehq", "com.isaacmarovitz.whisky", "com.oracle.java", "net.java",
  "org.openjdk", "com.tcltk.wish",
]

/// Whether a file with this name does something when it is opened, or opens something else.
func runsOrRedirects(_ path: String) -> Bool {
  let ending = (path as NSString).pathExtension.lowercased()
  return ending.hasSuffix("loc") || runningEndings.contains(ending)
}

/// The links to addresses and servers all end in "loc": webloc, inetloc, fileloc, ftploc and more.
private let runningEndings: Set<String> = [
  "url", "webarchive", "savedsearch", "rdp", "jnlp",
  "command", "terminal", "tool", "term", "sh", "bash", "zsh", "csh", "ksh", "fish",
  "scpt", "scptd", "applescript", "workflow", "action", "shortcut", "py", "pyc", "pyw", "jar", "class", "exe",
  "app", "pkg", "mpkg", "dmg", "iso", "sparseimage", "sparsebundle", "mobileconfig", "configprofile",
  "prefpane", "saver", "service", "plugin", "bundle", "kext", "osax", "xip",
  "cdr", "img", "toast", "smi", "dmgpart", "ndif", "udif",
  // Office documents that carry macros.
  "docm", "dotm", "xlsm", "xltm", "xlam", "xlsb", "xla", "xlm", "xll", "pptm", "ppsm", "potm", "ppam", "ppa", "sldm",
]

/// Whether a field holds `text`: Unicode NFC, every line ending "\n", ignoring one final line
/// break that only the field has.
func fieldHolds(_ field: String, _ text: String) -> Bool {
  func plain(_ text: String) -> [UInt16] {
    let lines = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    return Array(lines.precomposedStringWithCanonicalMapping.utf16)
  }
  let field = plain(field)
  let text = plain(text)
  return field == text || field == text + [10]
}

/// Ids that a restarted helper cannot mistake for its own: random first, then never reused.
struct IdSource {
  private let prefix = String(UUID().uuidString.lowercased().prefix(8))
  private var count = 0

  mutating func next(_ kind: String) -> String {
    count += 1
    return "\(prefix)-\(kind)\(count)"
  }
}

/// Whether an error from opening an app or a file is one the Mac gives before it starts anything: the
/// app is in the Trash, damaged, not allowed, or made for another system. After any other, such as an
/// app that did not answer in time, something may have opened.
func provesNothingOpened(_ error: Error) -> Bool {
  // kLSAppInTrashErr, kLSExecutableIncorrectFormat, kLSIncompatibleApplicationVersionErr,
  // kLSNoRosettaEnvironmentErr, kLSNotAnApplicationErr, kLSApplicationNotFoundErr,
  // kLSIncompatibleSystemVersionErr, kLSNoLaunchPermissionErr, kLSNoExecutableErr,
  // kLSMultipleSessionsNotSupportedErr
  let before: Set = [-10660, -10661, -10664, -10665, -10811, -10814, -10825, -10826, -10827, -10829]
  var next: NSError? = error as NSError
  while let one = next {
    if one.domain == "NSOSStatusErrorDomain", before.contains(one.code) { return true }
    next = one.userInfo[NSUnderlyingErrorKey] as? NSError
  }
  return false
}
