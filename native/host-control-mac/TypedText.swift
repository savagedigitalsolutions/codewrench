// Whether typed text arrived. Keys are sent to whatever has the keyboard and nobody answers them: a
// window can still be on its way to the front, and the app or macOS may correct what was typed. So
// the field is read before and after. Free of platform calls.

import CoreFoundation
import Foundation

// MARK: Reading the field

struct FieldState: Equatable {
  /// Nil when the field does not say.
  var value: String?
  /// The caret, or what is selected, in UTF-16 units.
  var caret: NSRange?
}

/// The text field with the keys, and the field the text was meant for. Either is nil when there is
/// none that can be read.
struct FieldLook<Element: ScreenElement> {
  var focused: (element: Element, state: FieldState)?
  var known: FieldState?
  /// The field with the keys, when it does not tell its text and that is no reason to stop.
  var untold: Element?
  /// Whatever has the keys, a text field or not.
  var holder: Element?
}

/// A longer text is not read again and again. Its caret still tells.
private let checkedLength = 100_000

/// Editors that draw their own text catch the keys in a field nobody can see, which does not hold it.
private let smallestField = CGSize(width: 10, height: 8)

func fieldState<Element: ScreenElement>(_ basics: ElementBasics<Element>) throws -> FieldState? {
  guard basics.takesText, !basics.isSecure else { return nil }
  if let size = basics.frame?.size, size.width < smallestField.width || size.height < smallestField.height { return nil }
  let facts = try basics.element.read(["AXSelectedTextRange", "AXNumberOfCharacters"])
  var state = FieldState(caret: facts["AXSelectedTextRange"] as? NSRange)
  let length = count(facts["AXNumberOfCharacters"])
  if length ?? 0 <= checkedLength {
    state.value = try basics.element.read(["AXValue"])["AXValue"] as? String
    if state.value == nil, let length, length > 0 { state.value = try basics.element.text(first: length) }
  }
  return state == FieldState() ? nil : state
}

func look<Element: ScreenElement>(at focus: KeyFocus<Element>, _ known: Element?) throws -> FieldLook<Element> {
  var look = FieldLook<Element>()
  look.holder = focus.element?.element
  if !blocksTyping(focus), let basics = focus.element, let state = try fieldState(basics) {
    look.focused = (basics.element, state)
  }
  if look.focused?.state.value == nil { look.untold = focus.fieldInApp }
  guard let known else { return look }
  if let focused = look.focused, focused.element == known {
    look.known = focused.state
  } else {
    do { look.known = try fieldState(ElementBasics(known)) } catch is ElementGone {}
  }
  return look
}

// MARK: Judging it

enum Arrival {
  case arrived
  /// The field holds what it held.
  case missing
  /// The field changed, but it does not hold the text.
  case different
  case unknown
}

/// For comparing only: one kind of line end, space and quote. Pages keep some spaces as another kind,
/// and macOS makes quotes curly.
private func plain(_ text: String) -> String {
  var text = text.precomposedStringWithCanonicalMapping
  for (kind, usual) in [("\r\n", "\n"), ("\r", "\n"), ("\u{A0}", " "), ("\u{2018}", "'"), ("\u{2019}", "'"),
                        ("\u{201C}", "\""), ("\u{201D}", "\"")] {
    text = text.replacingOccurrences(of: kind, with: usual)
  }
  return text
}

/// What a field shows of something typed into it.
enum Shown {
  /// Nothing or only the start of it: the app is not done.
  case part
  /// All of it, the line break included.
  case all
  /// Another change: the app cleared, sent or rewrote the text.
  case otherwise
  /// The field does not tell its text, in an app where that is no reason to stop.
  case untold
}

/// The text of a field before something is typed into it.
struct TextBefore {
  private let head: [UInt16]
  /// What the first character replaces.
  private let selected: [UInt16]
  private let tail: [UInt16]
  /// Nil when the field does not say. Then what is typed can arrive anywhere.
  private let isPlaceKnown: Bool
  /// An editor in a page keeps an empty line at its end open with a line break that nobody typed, and drops
  /// it for the first character there. This is the text without it. Nil when it has none at the caret.
  private let withoutFiller: [UInt16]?

  /// Nil when the text cannot be read.
  init?(_ state: FieldState?) {
    guard let state, let value = state.value as NSString? else { return nil }
    let caret = state.caret.flatMap { caret in
      caret.location >= 0 && caret.length >= 0 && caret.location <= value.length
        && caret.length <= value.length - caret.location ? caret : nil
    }
    let place = caret ?? NSRange(location: value.length, length: 0)
    head = Array(plain(value.substring(to: place.location)).utf16)
    selected = Array(plain(value.substring(with: place)).utf16)
    tail = Array(plain(value.substring(from: place.location + place.length)).utf16)
    isPlaceKnown = caret != nil
    let isAtEnd = caret != nil && selected.isEmpty && (tail.isEmpty || tail == [lineBreak])
    withoutFiller = isAtEnd && (head + tail).last == lineBreak ? (head + tail).dropLast() : nil
  }

  /// What the field shows of `typed`, now that it is `state`. A page has to show exactly that, in one place,
  /// and can begin the next line itself, see `showsInPage`. An `isEditor` of the Mac's own does that too and
  /// corrects the last word: there the line break is told by standing where the text went, with all that was
  /// around it kept.
  func shows(_ typed: String, in state: FieldState, isEditor: Bool) -> Shown {
    guard let value = state.value else { return .part }
    let (typed, after, before) = (Array(plain(typed).utf16), Array(plain(value).utf16), head + selected + tail)
    if after == before { return .part }
    let kept = before.count - selected.count
    let arrived = after.count - kept
    let inPage = isEditor ? .otherwise : showsInPage(typed, in: after, caret: caret(in: state))
    if inPage == .all { return .all }
    if arrived >= 0, arrived <= typed.count, isBefore(before, with: typed[..<arrived], after) {
      return arrived == typed.count ? .all : .part
    }
    guard isEditor, isPlaceKnown, typed.last == lineBreak, arrived >= 0, after.starts(with: head),
      after.suffix(tail.count).elementsEqual(tail)
    else { return inPage }
    return after[head.count..<(after.count - tail.count)].contains(lineBreak) ? .all : .part
  }

  /// The same for a page whose editor adds to the line break: an indent, the next mark of a list, or at the
  /// end its filler. The caret has to be behind that, which tells it from a text of the page's own.
  private func showsInPage(_ typed: [UInt16], in after: [UInt16], caret: Int?) -> Shown {
    var shown = Shown.otherwise
    let around = [isPlaceKnown ? (head, tail) : nil, withoutFiller.map { ($0, []) }]
    for (start, end) in around.compactMap({ $0 }) {
      guard after.count >= start.count + end.count, after.starts(with: start),
        after.suffix(end.count).elementsEqual(end)
      else { continue }
      let new = after[start.count..<(after.count - end.count)]
      if typed.starts(with: new), new.count < typed.count {
        shown = .part
      } else if new.starts(with: typed),
        let carets = placesBehind(new.dropFirst(typed.count), of: typed, isAtEnd: end.isEmpty)
      {
        if let caret, carets.contains(caret - start.count - typed.count) { return .all }
        shown = .part
      }
    }
    return shown
  }

  /// Where the caret can be behind what an editor added after `typed`, counted from there. Nil when it is
  /// anything but the start of a line.
  private func placesBehind(_ added: ArraySlice<UInt16>, of typed: [UInt16], isAtEnd: Bool) -> [Int]? {
    if added.isEmpty { return [0] }
    guard typed.last == lineBreak else { return nil }
    var (start, places) = (added, [added.count])
    if isAtEnd, added.last == lineBreak {
      start = added.dropLast()
      places.append(start.count)
    } else if isAtEnd, added.first == lineBreak {
      start = added.dropFirst()
    }
    let text = String(decoding: start, as: UTF16.self)
    let isStart = start.count <= 40 && text.range(of: lineStart, options: .regularExpression) != nil
    return isStart ? places : nil
  }

  /// Counted in the text as it is compared. Nil when it is not told or something is selected.
  private func caret(in state: FieldState) -> Int? {
    guard let value = state.value as NSString?, let caret = state.caret, caret.length == 0,
      (0...value.length).contains(caret.location) else { return nil }
    return plain(value.substring(to: caret.location)).utf16.count
  }

  /// Whether `after` is `before` with `typed` in one place, instead of what was selected.
  private func isBefore(_ before: [UInt16], with typed: ArraySlice<UInt16>, _ after: [UInt16]) -> Bool {
    let kept = before.count - selected.count
    let first = zip(before, after).prefix { $0 == $1 }.count
    let last = zip(before.reversed(), after.reversed()).prefix { $0 == $1 }.count
    let places = max(0, kept - last)...max(max(0, kept - last), min(first, kept))
    return places.contains { place in
      before[place...].starts(with: selected) && after[place...].starts(with: typed)
        && before[..<place].elementsEqual(after[..<place])
        && before[(place + selected.count)...].elementsEqual(after[(place + typed.count)...])
    }
  }
}

private let lineBreak = UInt16(10)
/// An indent and at most one mark of a list.
private let lineStart = #"\A[ \t]*([-*\x{2022}\x{2023}\x{25E6}\x{25AA}]|[0-9]+[.)])?[ \t]*\z"#

private func places(of text: String, in value: String) -> Int {
  value.components(separatedBy: text).count - 1
}

/// Whether `text` stands in `value` from `start` on.
private func stands(_ text: String, in value: String, at start: Int) -> Bool {
  let (value, length) = (value as NSString, text.utf16.count)
  guard start >= 0, start <= value.length, length <= value.length - start else { return false }
  return plain(value.substring(with: NSRange(location: start, length: length))) == plain(text)
}

/// Whether `text`, a single line, was typed into a field between two looks at it. `before` is nil for
/// a field that got the keys meanwhile.
func arrival(of text: String, from before: FieldState?, to after: FieldState) -> Arrival {
  if before == after { return .missing }
  guard let value = after.value else {
    guard let from = before?.caret, let to = after.caret else { return .unknown }
    return to == NSRange(location: from.location + text.utf16.count, length: 0) ? .arrived : .unknown
  }
  // The caret ends up behind the text, or before what the app added to complete it.
  if let caret = after.caret, stands(text, in: value, at: caret.location - text.utf16.count) { return .arrived }
  guard let before else {
    return after.caret == nil && places(of: plain(text), in: plain(value)) > 0 ? .arrived : .missing
  }
  if let caret = before.caret, stands(text, in: value, at: caret.location) { return .arrived }
  guard let old = before.value else { return .unknown }
  if places(of: plain(text), in: plain(value)) > places(of: plain(text), in: plain(old)) { return .arrived }
  return value == old ? .missing : .different
}

private func arrival<Element: ScreenElement>(
  of text: String, from before: FieldLook<Element>, to after: FieldLook<Element>
) -> Arrival {
  var known = Arrival.unknown
  if let was = before.focused?.state, let state = after.known { known = arrival(of: text, from: was, to: state) }
  guard known != .arrived, let focused = after.focused, focused.element != before.focused?.element else { return known }
  let other = arrival(of: text, from: nil, to: focused.state)
  if other == .arrived { return .arrived }
  // A code with a box for every digit: the first holds its start, and the last one its end.
  if known == .different, let start = after.known?.value, let end = focused.state.value, !start.isEmpty, !end.isEmpty,
    text.hasPrefix(start), text.hasSuffix(end) { return .arrived }
  return known == .unknown ? other : known
}

/// The lines after the first. Return may have sent the text away, and editors indent lines.
private func laterArrival<Element: ScreenElement>(
  of lines: [String], after first: String, in text: String, from before: FieldLook<Element>, to after: FieldLook<Element>
) -> Arrival {
  guard let was = before.focused, let value = after.known?.value, !value.isEmpty,
    after.focused?.element == was.element, let old = was.state.value else { return .unknown }
  let (new, earlier) = (plain(value), plain(old))
  // An app that ignores a line break runs two lines together.
  for (line, next) in zip([first] + lines, lines) where !line.isEmpty {
    let joined = plain(line + next)
    if places(of: joined, in: new) > places(of: joined, in: earlier) + places(of: joined, in: plain(text)) { return .different }
  }
  if lines.allSatisfy({ places(of: plain($0), in: new) > places(of: plain($0), in: earlier) }) { return .arrived }
  return new == earlier ? .missing : .different
}

private func letters(_ text: String) -> String {
  String(text.lowercased().unicodeScalars.filter(CharacterSet.alphanumerics.contains))
}

/// Whether the field with the keys lost a text that was seen there: it is still the same field, or it
/// holds the same letters. An empty one has passed the text on, and another one is just the next.
private func isCorrected<Element: ScreenElement>(_ text: String, in holder: Element?, _ look: FieldLook<Element>?) -> Bool {
  guard let focused = look?.focused, let value = focused.state.value, !value.isEmpty,
    places(of: plain(text), in: plain(value)) == 0 else { return false }
  let kept = letters(text)
  return focused.element == holder || (!kept.isEmpty && letters(value).contains(kept))
}

// MARK: Typing

/// Types a text and answers only once it was seen in the field. `input_failed` when it is not there
/// as typed, `outcome_unknown` when the app does not show it.
///
/// `check` is asked before every piece and gives the element that has the keys.
///
/// macOS corrects the last word when the next one is begun or the field is left, which is later than
/// anything here can see.
func typeText<Element: ScreenElement>(
  _ text: String, permit: Permit, check: (String) throws -> Element?,
  read: (Element?) throws -> FieldLook<Element>,
  now: () -> Double, pause: (Double) -> Void, send: ([UniChar]) throws -> Void
) throws {
  let step = 0.015
  func looked(_ known: Element?) -> FieldLook<Element>? { try? read(known) }

  /// Looks until `judge` has seen the text arrive and stay as it was typed.
  func confirm(_ text: String, _ before: FieldLook<Element>, _ judge: (FieldLook<Element>) -> Arrival) throws {
    let end = now() + 1.5
    var seen = Arrival.unknown
    var settled: Double?
    var holder: Element?
    while true {
      try permit.check("The text was sent. Check the field.")
      let after = looked(before.focused?.element)
      let verdict = after.map(judge) ?? .unknown
      if settled == nil {
        seen = verdict
        // Corrections come a moment after the text: TextEdit's took up to 130 ms on a Mac.
        if verdict == .arrived { (settled, holder) = (now() + 0.5, after?.focused?.element) }
      } else if verdict == .different, after?.known?.value?.isEmpty == false {
        // A field that was emptied has passed the text on.
        seen = .different
      } else if verdict == .arrived {
        seen = .arrived
      } else if isCorrected(text, in: holder, after) {
        seen = .different
      }
      if now() >= settled ?? end { break }
      pause(step)
    }
    switch seen {
    case .arrived: return
    case .missing:
      throw HelperFailure(code: "input_failed", message: "The text did not arrive in the field. Check the field.")
    case .different:
      throw HelperFailure(
        code: "input_failed",
        message: "The field does not hold the text as it was typed: a part is missing or the app changed it. Check the field.")
    case .unknown:
      throw HelperFailure(
        code: "outcome_unknown",
        message: "The text was sent, but the app does not show whether it arrived. Look at the screen first.")
    }
  }

  // A click just before this may still have to give a field the keys.
  let ready = now() + 0.3
  var answered = looked(nil)
  while answered?.focused == nil, now() < ready, !permit.isOver {
    pause(step)
    answered = looked(nil)
  }
  var before = answered ?? FieldLook()

  // Every line break and Tab with something after it is waited for, see `TypingGuard.check`.
  let breaks = textChunks(text).dropLast().filter { breakKey(String(decoding: $0, as: UTF16.self)) != nil }.count
  var isFirst = true
  func checkPiece(_ piece: String) throws {
    _ = try check(piece)
    guard isFirst else { return }
    isFirst = false
    if answered == nil {
      // The app answers by now, and what the field holds has to be known before the text is in it.
      // Not that of another one, if the focus moves between the look and the check: that is looked at again.
      for _ in 1...3 {
        let look = looked(nil)
        before = look ?? FieldLook()
        let holder = try check(piece)
        if look == nil || look?.holder == holder { break }
      }
    }
    // Only now, as the checks can have waited for the app.
    guard breaks == 0 || Double(breaks) * (before.untold == nil ? 0.3 : 1.1) + 1.5 <= permit.secondsLeft() || permit.isOver else {
      throw HelperFailure(
        code: "unsupported", message: "Too many lines at once. Nothing was typed. Type fewer lines at a time.")
    }
  }

  let ends = CharacterSet(charactersIn: "\r\n\t")
  let first = text.rangeOfCharacter(from: ends)?.lowerBound ?? text.endIndex
  let (line, rest) = (String(text[..<first]), String(text[first...]))
  if !line.isEmpty {
    try sendText(line, permit: permit, check: checkPiece, send: send)
    do {
      try confirm(line, before) { arrival(of: line, from: before, to: $0) }
    } catch let failure as HelperFailure where failure.code == "outcome_unknown" && !rest.isEmpty {
      // Whether all of it arrived stays unknown, and is said at the end.
      guard let field = before.untold, looked(nil)?.untold == field else { throw failure }
    }
  }
  guard !rest.isEmpty else { return }
  if !line.isEmpty { before = looked(nil) ?? FieldLook() }
  try sendText(rest, after: !line.isEmpty, permit: permit, check: checkPiece, send: send)
  let lines = rest.components(separatedBy: ends).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
  guard let last = lines.last else { return }
  try confirm(last, before) { laterArrival(of: lines, after: line, in: text, from: before, to: $0) }
}
