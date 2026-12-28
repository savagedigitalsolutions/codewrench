// The real screen: elements of the macOS accessibility tree, read so that an app that hangs
// cannot hold the helper up.

import AppKit
import ApplicationServices
import Carbon
import Foundation

struct AXNode: ScreenElement {
  let raw: AXUIElement
  private let app: pid_t?
  private let timeout: Float

  /// `app` is the process it was reached through: a page can have one of its own. `timeout` is how
  /// long the app may take for one answer. It holds for this object and those reached through it, so
  /// the editor operations keep the system's own.
  init(_ raw: AXUIElement, app: pid_t? = nil, timeout: Float = 1) {
    self.raw = raw
    self.app = app
    self.timeout = timeout
    AXUIElementSetMessagingTimeout(raw, timeout)
  }

  private func reached(_ raw: AnyObject) -> AXNode {
    AXNode(raw as! AXUIElement, app: app, timeout: timeout)
  }

  static func == (left: AXNode, right: AXNode) -> Bool { CFEqual(left.raw, right.raw) }

  func read(_ names: [String]) throws -> [String: Any] {
    var copied: CFArray?
    let result = AXUIElementCopyMultipleAttributeValues(
      raw, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &copied)
    guard result == .success, let values = copied as [AnyObject]?, values.count == names.count else {
      try check(result)
      return try readOneByOne(names)
    }
    var found: [String: Any] = [:]
    for (name, value) in zip(names, values) { found[name] = try converted(value) }
    return found
  }

  /// For an app that does not answer several questions at once.
  private func readOneByOne(_ names: [String]) throws -> [String: Any] {
    var found: [String: Any] = [:]
    for name in names {
      var value: CFTypeRef?
      let result = AXUIElementCopyAttributeValue(raw, name as CFString, &value)
      if result == .success, let value {
        found[name] = try converted(value as AnyObject)
      } else {
        try check(result)
        if ![.success, .noValue, .attributeUnsupported].contains(result) { found[name] = UnreadableAttribute() }
      }
    }
    return found
  }

  private func check(_ result: AXError) throws {
    switch result {
    case .invalidUIElement: throw ElementGone()
    case .cannotComplete: throw NoAnswer()
    case .apiDisabled: throw needsAccessibility
    default: return
    }
  }

  private func converted(_ value: AnyObject) throws -> Any? {
    let type = CFGetTypeID(value)
    if type == CFNullGetTypeID() { return nil }
    if type == AXUIElementGetTypeID() { return reached(value) }
    if type == CFURLGetTypeID() { return (value as? URL)?.absoluteString }
    if type == CFAttributedStringGetTypeID() { return (value as? NSAttributedString)?.string }
    if type == AXValueGetTypeID() { return try converted(value as! AXValue) }
    guard type == CFArrayGetTypeID(), let items = value as? [AnyObject] else { return value }
    return items.compactMap { item -> AXNode? in
      CFGetTypeID(item) == AXUIElementGetTypeID() ? reached(item) : nil
    }
  }

  private func converted(_ value: AXValue) throws -> Any? {
    switch AXValueGetType(value) {
    case .cgPoint:
      var point = CGPoint.zero
      return AXValueGetValue(value, .cgPoint, &point) ? point : nil
    case .cgSize:
      var size = CGSize.zero
      return AXValueGetValue(value, .cgSize, &size) ? size : nil
    case .cfRange:
      var range = CFRange()
      return AXValueGetValue(value, .cfRange, &range) ? NSRange(location: range.location, length: range.length) : nil
    case .axError:
      var error = AXError.failure
      guard AXValueGetValue(value, .axError, &error) else { return UnreadableAttribute() }
      try check(error)
      return error == .noValue || error == .attributeUnsupported ? nil : UnreadableAttribute()
    default:
      return nil
    }
  }

  func actionNames() throws -> [String] {
    var names: CFArray?
    let result = AXUIElementCopyActionNames(raw, &names)
    try check(result)
    return result == .success ? names as? [String] ?? [] : []
  }

  func isSettable(_ name: String) throws -> Bool {
    var settable = DarwinBoolean(false)
    let result = AXUIElementIsAttributeSettable(raw, name as CFString, &settable)
    try check(result)
    return result == .success && settable.boolValue
  }

  func text(first length: Int) throws -> String? {
    var range = CFRange(location: 0, length: length)
    var text: CFTypeRef?
    guard let parameter = AXValueCreate(.cfRange, &range) else { return nil }
    let result = AXUIElementCopyParameterizedAttributeValue(
      raw, kAXStringForRangeParameterizedAttribute as CFString, parameter, &text)
    try check(result)
    return result == .success ? text as? String : nil
  }

  func isInSecureInput() -> Bool { IsSecureEventInputEnabled() }

  func perform(_ action: String) -> Delivery {
    Delivery(error: AXUIElementPerformAction(raw, action as CFString).rawValue)
  }

  func set(_ name: String, to value: Any) -> Delivery {
    let value = (value as? [AXNode])?.map(\.raw) ?? value
    return Delivery(error: AXUIElementSetAttributeValue(raw, name as CFString, value as CFTypeRef).rawValue)
  }
}

let needsAccessibility = HelperFailure(
  code: "permission_denied", message: "CodeWrench needs Accessibility permission.")

/// The accessibility root of a verified app.
func applicationNode(_ process: ProcessRef, timeout: Float = 1) throws -> AXNode {
  guard AXIsProcessTrusted() else { throw needsAccessibility }
  let pid = try verifiedApp(process).processIdentifier
  return AXNode(AXUIElementCreateApplication(pid), app: pid, timeout: timeout)
}

/// The windows the app has open now, on this Space.
func openWindows(_ process: ProcessRef) throws -> [AXNode] {
  try applicationNode(process).children("AXWindows")
}

/// The window the app works in now.
func frontWindow(_ app: AXNode) throws -> AXNode {
  let named = try app.read(["AXFocusedWindow", "AXMainWindow"])
  let window = try named["AXFocusedWindow"] as? AXNode ?? named["AXMainWindow"] as? AXNode
    ?? app.children("AXWindows").first
  guard let window else { throw HelperFailure(code: "not_found", message: "The app has no open window.") }
  return window
}

/// The menu that is open in the app, if the keyboard is in one.
func openMenu(_ app: AXNode) -> AXNode? {
  var next = (try? app.read(["AXFocusedUIElement"])["AXFocusedUIElement"]) as? AXNode
  var menu: AXNode?
  for _ in 0..<12 {
    guard let node = next, let facts = try? node.read(["AXRole", "AXParent"]),
      let role = facts["AXRole"] as? String, role.hasPrefix("AXMenu"), role != "AXMenuButton"
    else { break }
    if role == "AXMenu" { menu = node }
    next = facts["AXParent"] as? AXNode
  }
  return menu
}

// MARK: Before a click

/// What a click is about to reach, and what has the focus of that app until then, nil when the app
/// does not say in time. And the text field there, with a way to look for it again. Gives up once `permit`
/// is over: whoever asked has to ask the permit anyway.
func lookBeforeClick(
  at point: CGPoint, in clicked: ClickedApp?, _ permit: Permit
) -> (ClickTarget, TypingGuard<AXNode>.Earlier?, (element: AXNode, now: () -> AXNode?)?) {
  guard let clicked else { return (.other, nil, nil) }
  guard !ignorePids.contains(clicked.pid) else { return (.unknown, nil, nil) }
  let patience: Float = 0.3
  let isLate = deadline(1.2)
  // A stop has to let go of what is held, and that waits for this.
  let expired = { isLate() || permit.isOver }
  let app = AXUIElementCreateApplication(clicked.pid)
  AXUIElementSetMessagingTimeout(app, patience)

  var earlier: TypingGuard<AXNode>.Earlier?
  let secureInput = IsSecureEventInputEnabled()
  var focused: CFTypeRef?
  let answer = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focused)
  if answer == .noValue {
    earlier = .init(element: nil, secureInput: secureInput)
  } else if answer == .success, let focused, CFGetTypeID(focused) == AXUIElementGetTypeID(), !expired() {
    let node = AXNode(focused as! AXUIElement, app: clicked.pid, timeout: patience)
    earlier = (try? ElementBasics(node)).map { .init(element: $0, secureInput: secureInput) }
  }

  let running = NSRunningApplication(processIdentifier: clicked.pid)
  let chromium = isBuiltOnChromium(running?.bundleURL)
  let showsPages = chromium || pageApps.contains(running)
  func look() -> ClickTarget {
    guard !expired() else { return .unknown }
    var hit: AXUIElement?
    let result = AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit)
    guard result == .success || result == .noValue else { return .unknown }
    return clickTarget(
      hit.map { AXNode($0, app: clicked.pid, timeout: patience) }, showsPages: showsPages, expired: expired)
  }
  var target = look()
  if chromium, target != .password {
    // Its first answer can be about the place asked for before. It looks this one up meanwhile.
    pause(0.03)
    target = look()
  }
  func field(_ expired: () -> Bool) -> AXNode? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let hit else { return nil }
    let node = AXNode(hit, app: clicked.pid, timeout: patience)
    return try? textField(at: node, isInPage: showsPages, expired: expired)
  }
  guard target == .field, let element = field(expired) else { return (target, earlier, nil) }
  return (target, earlier, (element, { field { false } }))
}

/// The control that a press reaches, when its app says so in time.
func pressedControl(at point: CGPoint, in clicked: ClickedApp?, _ permit: Permit) -> PressedControl {
  guard let clicked, !ignorePids.contains(clicked.pid), !permit.isOver else { return (nil, false, false) }
  let patience: Float = 0.2
  let isLate = deadline(0.4)
  let app = AXUIElementCreateApplication(clicked.pid)
  AXUIElementSetMessagingTimeout(app, patience)
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let hit else {
    return (nil, false, false)
  }
  let appId = NSRunningApplication(processIdentifier: clicked.pid)?.bundleIdentifier
  return pressedControl(AXNode(hit, app: clicked.pid, timeout: patience), appId: appId) { isLate() || permit.isOver }
}

// MARK: Keyboard focus

/// The apps that show pages. Told from their files, which are looked at once.
private final class PageApps {
  private let lock = NSLock()
  private var known: [URL: (showsPages: Bool, isBrowser: Bool)] = [:]

  func contains(_ app: NSRunningApplication?) -> Bool { facts(app)?.showsPages ?? false }

  func isBrowser(_ app: NSRunningApplication?) -> Bool { facts(app)?.isBrowser ?? true }

  private func facts(_ app: NSRunningApplication?) -> (showsPages: Bool, isBrowser: Bool)? {
    guard let app, let bundle = app.bundleURL else { return nil }
    lock.lock()
    defer { lock.unlock() }
    if let known = known[bundle] { return known }
    let id = app.bundleIdentifier
    let facts = (
      showsPages: id == "com.apple.Safari" || isBuiltOnChromium(bundle) || isBuiltOnFirefox(bundle),
      isBrowser: isBrowserApp(id, Bundle(url: bundle)?.infoDictionary)
    )
    known[bundle] = facts
    return facts
  }
}

private let pageApps = PageApps()

/// Whether an element is in a page, also in one that an app of another kind shows.
private func isInPage(_ element: AXNode, _ app: NSRunningApplication?) throws -> Bool {
  if pageApps.contains(app) { return true }
  return try !element.read(["AXDOMIdentifier", "AXDOMClassList"]).isEmpty
}

func readFocus() throws -> KeyFocus<AXNode> {
  var focus = KeyFocus<AXNode>(secureInput: IsSecureEventInputEnabled())
  let inFront = NSWorkspace.shared.frontmostApplication
  let front = inFront?.processIdentifier
  if let front { focus.processes.insert(front) }

  // Not an AXNode: a timeout set on the system-wide element would hold for the whole process.
  let system = AXUIElementCreateSystemWide()
  func focused(_ name: String, in whole: AXUIElement) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(whole, name as CFString, &value) == .success, let value,
      CFGetTypeID(value) == AXUIElementGetTypeID()
    else { return nil }
    return (value as! AXUIElement)
  }
  func add(_ element: AXUIElement) {
    var pid: pid_t = 0
    if AXUIElementGetPid(element, &pid) == .success { focus.processes.insert(pid) }
  }
  // The system may name nothing while Safari is in front. The app itself does.
  func focusedInFront() -> AXUIElement? {
    guard let front else { return nil }
    let app = AXUIElementCreateApplication(front)
    AXUIElementSetMessagingTimeout(app, 0.3)
    return focused(kAXFocusedUIElementAttribute, in: app)
  }
  if focus.secureInput, let app = focused(kAXFocusedApplicationAttribute, in: system) { add(app) }
  if let element = focused(kAXFocusedUIElementAttribute, in: system) ?? focusedInFront() {
    add(element)
    // Known already, and an app that is slow to describe its field must not change the answer.
    if blocksTyping(focus) { return focus }
    let node = AXNode(element, timeout: 0.3)
    focus.element = try ElementBasics(node)
    focus.isInPage = try isInPage(node, inFront)
    if focus.isInPage { focus.isInBrowser = pageApps.isBrowser(inFront) }
  }
  return focus
}
