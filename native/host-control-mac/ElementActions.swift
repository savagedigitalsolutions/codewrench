// Acting on one element: the checks right before, the action, and reading back what came of it.
// Free of platform calls. No message here says what is on the screen.

import CoreFoundation
import Foundation

let staleElement = HelperFailure(code: "stale_element", message: "That element is gone or has changed. List again.")
let secureField = HelperFailure(code: "secure_field", message: "Password fields are never read or written.")
let noAnswer = HelperFailure(code: "input_failed", message: "The app is not answering.")

func unsupported(_ message: String) -> HelperFailure {
  HelperFailure(code: "unsupported", message: message)
}

/// For what was sent and may have happened. The other codes say that nothing was done, except
/// `input_failed` for typing and dragging, which can stop partway.
func outcomeUnknown(_ message: String) -> HelperFailure {
  HelperFailure(code: "outcome_unknown", message: message + " Look at the screen before going on.")
}

/// The element as it is now.
func current<Element: ScreenElement>(_ element: Element, _ context: ElementContext) throws -> ElementFacts {
  do {
    let basics = try ElementBasics(element)
    guard !basics.axRole.isEmpty else { throw ElementGone() }
    return try describe(basics, context, valueLimit: fieldLimit)
  } catch is ElementGone {
    throw staleElement
  } catch is NoAnswer {
    throw noAnswer
  }
}

/// What read_element answers. A password field is told as one, without its value.
func readListed<Element: ScreenElement>(_ listed: Listed<Element>) throws -> ElementFacts {
  let now = try current(listed.element, listed.context)
  if !now.secure { try checkPlace(listed, now) }
  return now
}

private func checkPlace<Element: ScreenElement>(_ listed: Listed<Element>, _ now: ElementFacts) throws {
  if let place = listed.place, try !place.holds(now) { throw staleElement }
}

/// Password first, then what the app expected, so no answer tells anything about a password field.
private func verified<Element: ScreenElement>(
  _ listed: Listed<Element>, _ expect: ExpectedElement
) throws -> ElementFacts {
  let now = try current(listed.element, listed.context)
  if now.secure { throw secureField }
  guard now.role == expect.role, now.name.utf16.elementsEqual(expect.name.utf16) else { throw staleElement }
  try checkPlace(listed, now)
  return now
}

/// Does `action` once and reads the element again. Nil when that is gone, as after closing its window.
/// Nothing is sent once `permit` is over.
func act<Element: ScreenElement>(
  on listed: Listed<Element>, _ expect: ExpectedElement, _ action: ElementAction,
  permit: Permit = .always, pause: (Double) -> Void
) throws -> ElementFacts? {
  let before = try verified(listed, expect)
  guard before.actions.contains(action) else { throw unsupported("This element does not offer that action.") }
  guard before.enabled || action == .scrollIntoView else { throw unsupported("This element is disabled.") }

  let delivery = try deliver(action, to: listed, before, permit)
  if delivery == .refused { throw unsupported("The app refused the action.") }
  pause(0.06)
  var after: ElementFacts?
  do {
    after = try current(listed.element, listed.context)
  } catch let failure as HelperFailure where failure.code == staleElement.code {
    after = nil
  } catch {
    throw outcomeUnknown("The action was sent, but then the app stopped answering.")
  }
  // A button that opens a dialog often answers only once that is closed.
  guard delivery == .done || shows(action, after) else {
    throw outcomeUnknown("The action was sent, but the app did not answer in time.")
  }
  return after
}

/// Kept for reading what came of an action.
private let readingSeconds = 1.0

private func shows(_ action: ElementAction, _ after: ElementFacts?) -> Bool {
  switch action {
  case .focus: return after?.focused == true
  case .expand: return after?.expanded == true
  case .select: return after?.selected == true
  default: return false
  }
}

private func deliver<Element: ScreenElement>(
  _ action: ElementAction, to listed: Listed<Element>, _ facts: ElementFacts, _ permit: Permit
) throws -> Delivery {
  let element = listed.element
  do {
    // The app is asked first how to do it, and that can take a while.
    var name = "AXSelected"
    var parent: Element?
    if action == .expand { name = try element.isSettable("AXExpanded") ? "AXExpanded" : "AXDisclosing" }
    if action == .select, try !element.isSettable(name) {
      parent = try element.read(["AXParent"])["AXParent"] as? Element
      guard parent != nil else { return .refused }
    }
    try permit.check(leaving: readingSeconds)
    switch action {
    case .press: return element.perform("AXPress")
    case .showMenu: return element.perform("AXShowMenu")
    case .scrollIntoView: return element.perform("AXScrollToVisible")
    case .focus: return element.set("AXFocused", to: true)
    case .expand:
      if facts.expanded == true { return .done }
      return element.set(name, to: true)
    case .select:
      return parent?.set("AXSelectedChildren", to: [element]) ?? element.set(name, to: true)
    case .setText: return .refused
    }
  } catch is ElementGone {
    throw staleElement
  } catch is NoAnswer {
    throw noAnswer  // While asking how to do it: nothing was sent.
  }
}

// MARK: Writing a field

/// Puts `text` in a field that holds `expected`, and proves it by reading it back. `unsupported` is
/// said only of a field that was seen to hold its earlier text. Nothing is written once `permit` is over.
func setFieldText<Element: ScreenElement>(
  of listed: Listed<Element>, _ expect: ExpectedElement, expected: String, text: String,
  permit: Permit = .always, pause: (Double) -> Void
) throws -> ElementFacts {
  let before = try verified(listed, expect)
  let (element, context) = (listed.element, listed.context)
  if let length = before.valueLength, length > fieldLimit { throw textChanged }
  guard fieldHolds(before.value ?? "", expected) else { throw textChanged }
  guard before.actions.contains(.setText), before.enabled, let original = before.value else {
    throw unsupported("This field does not take text this way.")
  }

  try permit.check(leaving: readingSeconds)

  // An answer is not trusted: some fields accept text and ignore it, others take it and complain.
  // Without one, the text can still arrive after the field was read, so only seeing it there counts.
  let sent = element.set("AXValue", to: text)
  let after = try settled(element, context, on: text, permit, pause)
  if let value = after.value, after.valueLength == nil, fieldHolds(value, text) { return after }
  guard sent != .unanswered else { throw fieldUnknown }
  if after.value == original, after.valueLength == nil {
    throw unsupported("The field did not take the text. It holds what it held before.")
  }
  // The field made something else of it, such as a shorter text. Put back what was there.
  guard !permit.isOver else { throw leftUnknown }
  let putBack = element.set("AXValue", to: original)
  let restored = try settled(element, context, on: original, permit, pause)
  if putBack != .unanswered, let value = restored.value, restored.valueLength == nil, fieldHolds(value, original) {
    throw unsupported("The field did not take the text as given. Its earlier text was put back.")
  }
  throw leftUnknown
}

private let leftUnknown = outcomeUnknown("The field may now hold something else than before or than asked.")

private let fieldUnknown = outcomeUnknown("The text was sent, but the field could not be seen to hold it.")

private let textChanged = HelperFailure(
  code: "text_changed", message: "The field does not hold the expected text. Nothing was written.")

/// Reads a field after a write until it holds `text` twice in a row: a web page may put its own
/// text back a moment later. Gives the last reading after half a second, and none out of time.
private func settled<Element: ScreenElement>(
  _ element: Element, _ context: ElementContext, on text: String, _ permit: Permit, _ pause: (Double) -> Void
) throws -> ElementFacts {
  var held = false
  var last: ElementFacts?
  for _ in 0..<10 {
    pause(0.05)
    if permit.secondsLeft() <= readingSeconds { throw fieldUnknown }
    do {
      let facts = try current(element, context)
      if facts.secure { break }
      last = facts
      let holds = facts.valueLength == nil && facts.value.map { fieldHolds($0, text) } ?? false
      if holds, held { return facts }
      held = holds
    } catch let failure as HelperFailure where failure.code == noAnswer.code {
      continue
    } catch {
      break
    }
  }
  guard let last else { throw fieldUnknown }
  return last
}

// MARK: Menus

/// Whether a menu item is the one asked for. Menus write "…" where people type "...".
func isMenuTitle(_ title: String, _ wanted: String) -> Bool {
  func plain(_ text: String) -> String {
    oneLine(text).replacingOccurrences(of: "...", with: "…").precomposedStringWithCanonicalMapping
  }
  return plain(title) == plain(wanted)
}

/// Chooses from a menu bar by the names on it, without opening a menu on the screen. Nothing is
/// chosen once `permit` is over.
func chooseMenu<Element: ScreenElement>(
  _ path: [String], from bar: Element, permit: Permit = .always
) throws {
  func inTime() throws { try permit.check("Nothing was chosen.") }
  do {
    var menu = bar
    for (level, name) in path.enumerated() {
      try inTime()
      let named = try menu.children().filter {
        try inTime()
        return isMenuTitle(try $0.read(["AXTitle"])["AXTitle"] as? String ?? "", name)
      }
      guard !named.isEmpty else {
        throw HelperFailure(code: "not_found", message: "No menu item has that name.")
      }
      let usable = try named.first {
        try inTime()
        return flag(try $0.read(["AXEnabled"])["AXEnabled"]) ?? true
      }
      guard let item = usable else { throw unsupported("That menu item is dimmed.") }
      try inTime()
      let submenu = try item.children().first
      if level < path.count - 1 {
        guard let submenu else {
          throw HelperFailure(code: "not_found", message: "That menu item has no menu of its own.")
        }
        menu = submenu
      } else {
        guard submenu == nil else { throw unsupported("That name opens a menu. Give the item in it as well.") }
        try inTime()
        switch item.perform("AXPress") {
        case .done: return
        case .refused: throw unsupported("The app refused the menu item.")
        // An item that opens a dialog often answers only once that is closed.
        case .unanswered: throw outcomeUnknown("The menu item was chosen, but the app did not answer in time.")
        }
      }
    }
    throw HelperFailure(code: "not_found", message: "No menu item was named.")
  } catch is ElementGone {
    throw HelperFailure(code: "not_found", message: "The menu changed while it was read.")
  } catch is NoAnswer {
    throw noAnswer
  }
}
