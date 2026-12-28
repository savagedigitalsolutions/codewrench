// What one element on the screen is: its role, name, state and what can be done with it. Free of
// platform calls, so tests can hand it a made-up screen; Accessibility.swift reads the real one.
//
// The rule that matters most: a password field's value is never asked for. `ElementBasics` reads
// only what an element says about itself, and nothing asks for a value before it says the element
// is not secure.

import CoreFoundation
import Foundation

/// What came of asking an app to do something.
enum Delivery {
  case done
  /// Sent, but the app gave no answer in time, went away, or answered something that does not tell.
  /// It may still have acted: never send it again.
  case unanswered
  /// The app answered that it does not do this.
  case refused

  /// `error` is an AXError. Only those that say that the app cannot do this prove that nothing was
  /// done. The general one also comes from an app that began and then failed.
  init(error: Int32) {
    switch error {
    case 0: self = .done
    // illegalArgument, attributeUnsupported, actionUnsupported, notImplemented, apiDisabled
    case -25201, -25205, -25206, -25208, -25211: self = .refused
    default: self = .unanswered
    }
  }
}

/// The element or its app is gone.
struct ElementGone: Error {}
/// The app did not answer in time.
struct NoAnswer: Error {}
/// Stands in for an attribute that exists but could not be read.
struct UnreadableAttribute {}

/// An element of the accessibility tree. Attribute, action and role names are Apple's.
protocol ScreenElement: Equatable {
  /// The attributes the element has. Others are left out. Elements arrive as `Self`.
  func read(_ names: [String]) throws -> [String: Any]
  // These too throw NoAnswer: a wait that nobody hears of would not count against the time allowed.
  func actionNames() throws -> [String]
  func isSettable(_ name: String) throws -> Bool
  /// The first `length` UTF-16 units of a text, for apps that can give a part.
  func text(first length: Int) throws -> String?
  /// Whether an app keeps the keys from others now, as apps do while a password is typed. It can be
  /// another app than this one: the system does not say which reliably.
  func isInSecureInput() -> Bool
  func perform(_ action: String) -> Delivery
  func set(_ name: String, to value: Any) -> Delivery
}

extension ScreenElement {
  func children(_ name: String = "AXChildren") throws -> [Self] {
    try read([name])[name] as? [Self] ?? []
  }
}

func number(_ value: Any?) -> Double? { (value as? NSNumber)?.doubleValue }
func flag(_ value: Any?) -> Bool? { (value as? NSNumber)?.boolValue }

/// Apps also report counts that are no number or too large for one.
func count(_ value: Any?) -> Int? { number(value).flatMap { Int(exactly: $0.rounded()) } }

func rectangle(_ position: Any?, _ size: Any?) -> CGRect? {
  guard let origin = position as? CGPoint, let size = size as? CGSize else { return nil }
  return CGRect(origin: origin, size: size)
}

/// Whole numbers within the contract's limits, whatever an app reports.
struct Bounds: Equatable {
  let x, y, width, height: Int

  init(_ rect: CGRect) {
    func whole(_ value: CGFloat, _ range: ClosedRange<Double>) -> Int {
      let value = Double(value)
      return value.isFinite ? Int(min(max(value, range.lowerBound), range.upperBound).rounded()) : 0
    }
    x = whole(rect.origin.x, -100_000...100_000)
    y = whole(rect.origin.y, -100_000...100_000)
    width = whole(rect.size.width, 0...100_000)
    height = whole(rect.size.height, 0...100_000)
  }

  var encoded: [String: Any] { ["x": x, "y": y, "width": width, "height": height] }

  func offset(from other: Bounds) -> CGPoint { CGPoint(x: x - other.x, y: y - other.y) }
}

// MARK: Roles

private let roles: [String: ElementRole] = [
  "AXButton": .button, "AXMenuButton": .button, "AXDisclosureTriangle": .button, "AXColorWell": .button,
  "AXLink": .link, "AXTextField": .textField, "AXSearchField": .textField, "AXTextArea": .textArea,
  "AXCheckBox": .checkbox, "AXRadioButton": .radio, "AXMenu": .menu, "AXMenuBar": .menu,
  "AXMenuItem": .menuItem, "AXMenuBarItem": .menuItem, "AXPopUpButton": .comboBox,
  "AXComboBox": .comboBox, "AXTable": .list, "AXOutline": .list, "AXList": .list, "AXGrid": .list,
  "AXBrowser": .list, "AXRow": .row, "AXCell": .cell, "AXSlider": .slider, "AXImage": .image,
  "AXHeading": .heading, "AXStaticText": .text, "AXToolbar": .toolbar, "AXWindow": .window,
  "AXSheet": .window, "AXDrawer": .window, "AXWebArea": .webArea, "AXGroup": .group,
  "AXSplitGroup": .group, "AXScrollArea": .group, "AXLayoutArea": .group, "AXLayoutItem": .group,
  "AXRadioGroup": .group, "AXTabGroup": .group, "AXPopover": .group,
]

func elementRole(_ role: String, subrole: String?, inList: Bool) -> ElementRole {
  if subrole == "AXTabButton" { return .tab }
  // A web page's list items are groups.
  if role == "AXGroup", inList { return .listItem }
  return roles[role] ?? .other
}

/// What an element's parent says about it.
struct ElementContext: Equatable {
  /// The parent is a list.
  var inList = false
  /// The parent takes a selection of its children.
  var parentSelects = false
}

// MARK: Reading

/// What an element says about itself without its value.
struct ElementBasics<Element: ScreenElement> {
  static var names: [String] {
    [
      "AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXTitleUIElement", "AXPlaceholderValue",
      "AXPosition", "AXSize", "AXEnabled", "AXFocused", "AXSelected", "AXExpanded", "AXDisclosing",
      "AXIdentifier", "AXDOMIdentifier", "AXProtectedContent", "AXHelp", "AXURL",
    ]
  }

  let element: Element
  let axRole: String
  let axSubrole: String?
  let frame: CGRect?
  let label: String
  let isSecure: Bool
  let takesText: Bool
  let attributes: [String: Any]

  init(_ element: Element) throws {
    self.element = element
    let attributes = try element.read(Self.names)
    self.attributes = attributes
    axRole = attributes["AXRole"] as? String ?? ""
    axSubrole = attributes["AXSubrole"] as? String
    frame = rectangle(attributes["AXPosition"], attributes["AXSize"])
    takesText = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(axRole)
    let words = ["AXTitle", "AXDescription"].map { oneLine(attributes[$0] as? String ?? "") }
    // A label is another element. Most elements name themselves, so it is only read when needed.
    var label = ""
    if takesText || words.allSatisfy(\.isEmpty), let other = attributes["AXTitleUIElement"] as? Element {
      do { label = try labelText(other) } catch is ElementGone {}
    }
    self.label = label
    let hints = words + [label] + ["AXPlaceholderValue", "AXIdentifier", "AXDOMIdentifier"].map {
      attributes[$0] as? String ?? ""
    }
    isSecure = axSubrole == "AXSecureTextField" || flag(attributes["AXProtectedContent"]) == true
      // Some custom fields look plain. One that will not say what kind it is counts as secure.
      || (takesText && (attributes["AXSubrole"] is UnreadableAttribute || hints.contains(where: sensitiveFieldHint)))
      // A password control drawn by the app itself gives nothing else away. Only the field that has
      // focus, or does not say, can be the one.
      || (takesText && flag(attributes["AXFocused"]) != false && element.isInSecureInput())
  }

  func text(_ name: String) -> String { oneLine(attributes[name] as? String ?? "") }
}

private func labelText<Element: ScreenElement>(_ element: Element) throws -> String {
  let label = try element.read(["AXRole", "AXTitle"])
  if let title = label["AXTitle"] as? String, !oneLine(title).isEmpty { return oneLine(title) }
  guard label["AXRole"] as? String == "AXStaticText" else { return "" }
  return oneLine(try element.read(["AXValue"])["AXValue"] as? String ?? "")
}

/// The first words inside an element that has no name of its own, such as a row's. An element is
/// recognised by its name later, so this must not depend on anything outside it.
private func firstText<Element: ScreenElement>(in element: Element, _ expired: () -> Bool) throws -> String {
  var waiting = Array(try element.children().prefix(20).reversed())
  for _ in 0..<20 {
    guard let next = waiting.popLast() else { break }
    if expired() { throw NoAnswer() }
    let basics = try ElementBasics(next)
    if basics.isSecure { continue }
    for name in [basics.text("AXTitle"), basics.text("AXDescription")] where !name.isEmpty { return name }
    if basics.axRole == "AXStaticText" || basics.axRole == "AXTextField" {
      let text = oneLine(try readText(next, limit: nameLimit)?.text ?? "")
      if !text.isEmpty { return text }
    } else if !basics.takesText {
      waiting.append(contentsOf: try next.children().prefix(20).reversed())
    }
  }
  return ""
}

/// The start of an element's text and its whole length. Nil when it has none to read. Only for
/// elements that are known not to be secure.
private func readText<Element: ScreenElement>(_ element: Element, limit: Int) throws -> (text: String, length: Int)? {
  if let length = count(try element.read(["AXNumberOfCharacters"])["AXNumberOfCharacters"]),
    length > limit, let start = try element.text(first: min(length, limit + 64))
  {
    return (cut(start, to: limit), length)
  }
  let value = try element.read(["AXValue"])["AXValue"]
  guard let text = value as? String ?? (value as? NSNumber)?.stringValue else { return nil }
  return (cut(text, to: limit), text.utf16.count)
}

/// A number alone can follow these, and they start a call or a message.
private let callSchemes: Set = ["tel", "sms", "callto", "facetime", "facetime-audio", "imessage"]

/// The scheme of an address, such as "mailto". Nil when it has none, or one too long for the contract: cut,
/// it would be another one. Also nil for "host:8443/x", where it would be the name of a host.
func addressScheme(_ address: String) -> String? {
  guard let end = address.firstIndex(of: ":") else { return nil }
  let scheme = address[..<end].lowercased()
  if callSchemes.contains(scheme) { return scheme }
  let port = address[address.index(after: end)...].prefix { !"/?#".contains($0) }
  if !port.isEmpty, port.utf8.allSatisfy({ UInt8(ascii: "0")...UInt8(ascii: "9") ~= $0 }) { return nil }
  guard scheme.utf16.count <= 32, let first = scheme.utf8.first, UInt8(ascii: "a")...UInt8(ascii: "z") ~= first,
    scheme.utf8.allSatisfy({ byte in
      switch byte {
      case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "0")...UInt8(ascii: "9"): return true
      default: return "+-.".utf8.contains(byte)
      }
    })
  else { return nil }
  return scheme
}

// MARK: Facts

struct ElementFacts: Equatable {
  var role: ElementRole
  var name: String
  var bounds: Bounds
  var enabled = true
  var focused = false
  var checked: Bool?
  var selected: Bool?
  var expanded: Bool?
  var secure = false
  var value: String?
  /// The whole length, when `value` was cut.
  var valueLength: Int?
  var actions: [ElementAction] = []
  /// What kind of address a link has. The address itself is never told.
  var linkScheme: String?

  /// The contract's HostElement. Whatever the facts say, a secure element has no value or action.
  func encoded(ref: String, parent: String?) -> [String: Any] {
    var object: [String: Any] = [
      "ref": ref, "role": role.rawValue, "name": cut(name, to: nameLimit), "bounds": bounds.encoded,
      "enabled": enabled, "focused": focused, "actions": secure ? [] : actions.map(\.rawValue),
    ]
    object["checked"] = checked
    object["selected"] = selected
    object["expanded"] = expanded
    object["parent"] = parent
    object["linkScheme"] = linkScheme
    if secure {
      object["secure"] = true
    } else if let value {
      object["value"] = value
      if let valueLength, valueLength > value.utf16.count { object["valueLength"] = valueLength }
    }
    return object
  }
}

/// Everything about an element that is not secure needs a second question: what it holds, by role.
/// An element that is not read to the end when time is up counts as one that did not answer.
func describe<Element: ScreenElement>(
  _ basics: ElementBasics<Element>, _ context: ElementContext, valueLimit: Int,
  expired: () -> Bool = { false }
) throws -> ElementFacts {
  let element = basics.element
  let role = elementRole(basics.axRole, subrole: basics.axSubrole, inList: context.inList)
  let ownName = [basics.text("AXTitle"), basics.text("AXDescription"), basics.label,
                 basics.takesText ? basics.text("AXPlaceholderValue") : ""].first { !$0.isEmpty } ?? ""
  var facts = ElementFacts(
    role: role, name: cut(ownName, to: nameLimit), bounds: Bounds(basics.frame ?? .zero),
    enabled: flag(basics.attributes["AXEnabled"]) ?? true,
    focused: flag(basics.attributes["AXFocused"]) ?? false)
  if basics.isSecure {
    facts.secure = true
    return facts
  }

  if [.tab, .row, .listItem, .cell, .image].contains(role) {
    facts.selected = flag(basics.attributes["AXSelected"])
  }
  facts.expanded = flag(basics.attributes["AXExpanded"])
  if role == .link { facts.linkScheme = (basics.attributes["AXURL"] as? String).flatMap(addressScheme) }
  switch role {
  case .text:
    // The words are the name. Only longer ones need the value as well.
    if let content = try readText(element, limit: valueLimit) {
      if facts.name.isEmpty { facts.name = cut(oneLine(content.text), to: nameLimit) }
      if content.length > nameLimit { take(content) }
    }
  case .textField, .textArea, .comboBox:
    if let content = try readText(element, limit: valueLimit) { take(content) }
  case .slider, .other:
    if let content = try readText(element, limit: valueLimit), !content.text.isEmpty { take(content) }
  case .checkbox, .radio, .tab:
    // 2 is a box that is partly checked: neither yes nor no.
    let state = number(try element.read(["AXValue"])["AXValue"]).flatMap { $0 == 2 ? nil : $0 != 0 }
    if role == .tab { facts.selected = facts.selected ?? state } else { facts.checked = state }
  case .menuItem:
    let mark = try element.read(["AXMenuItemMarkChar"])["AXMenuItemMarkChar"] as? String
    if mark?.isEmpty == false { facts.checked = true }
  case .button where basics.axRole == "AXDisclosureTriangle":
    facts.expanded = number(try element.read(["AXValue"])["AXValue"]).map { $0 != 0 }
  default:
    break
  }
  func take(_ content: (text: String, length: Int)) {
    facts.value = content.text
    facts.valueLength = content.length > content.text.utf16.count ? content.length : nil
  }

  if role != .text, expired() { throw NoAnswer() }
  if role != .text { facts.actions = try actions(basics, role, context, &facts) }
  if facts.name.isEmpty, namedByContent(role, facts.actions) {
    facts.name = cut(try firstText(in: element, expired), to: nameLimit)
  }
  if facts.name.isEmpty, !facts.actions.isEmpty || role == .image {
    facts.name = cut(basics.text("AXHelp"), to: nameLimit)
  }
  return facts
}

private func namedByContent(_ role: ElementRole, _ actions: [ElementAction]) -> Bool {
  switch role {
  case .button, .link, .heading, .row, .listItem, .menuItem, .tab, .checkbox, .radio: return true
  // A web page's own buttons are often groups that can be pressed.
  case .group, .cell, .other: return actions.contains(.press)
  default: return false
  }
}

private func actions<Element: ScreenElement>(
  _ basics: ElementBasics<Element>, _ role: ElementRole, _ context: ElementContext, _ facts: inout ElementFacts
) throws -> [ElementAction] {
  let element = basics.element
  let names = try element.actionNames()
  var actions: Set<ElementAction> = []
  if names.contains("AXPress") { actions.insert(.press) }
  if names.contains("AXShowMenu") { actions.insert(.showMenu) }
  if names.contains("AXScrollToVisible") { actions.insert(.scrollIntoView) }
  if [.textField, .textArea, .comboBox, .list, .slider, .webArea].contains(role), try element.isSettable("AXFocused") {
    actions.insert(.focus)
  }
  if basics.takesText, try element.isSettable("AXValue") { actions.insert(.setText) }
  if facts.expanded != nil, try element.isSettable("AXExpanded") { actions.insert(.expand) }
  // Every outline row says whether it is open, but only one with something inside can change it.
  if let open = flag(basics.attributes["AXDisclosing"]), try open || element.isSettable("AXDisclosing") {
    facts.expanded = open
    actions.insert(.expand)
  }
  if try context.parentSelects || (facts.selected != nil && element.isSettable("AXSelected")) {
    actions.insert(.select)
  }
  return ElementAction.allCases.filter(actions.contains)
}
