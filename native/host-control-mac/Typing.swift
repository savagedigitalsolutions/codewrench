// Whether keys may be sent, sending a text so that it can be stopped, and what is held down
// meanwhile. Free of platform calls.

import CoreFoundation
import Foundation

// MARK: Password fields

/// Where the keys would go.
struct KeyFocus<Element: ScreenElement> {
  /// Nil when the app does not say.
  var element: ElementBasics<Element>?
  /// The app in front, and the process of the focused element: a page can have one of its own.
  var processes: Set<Int32> = []
  /// While a password is typed, apps ask the system to keep the keys from others.
  var secureInput = false
  /// Whether the element belongs to a page.
  var isInPage = false
  /// False for a page that an app of another kind shows.
  var isInBrowser = true

  /// The text field with the keys, in such an app. Many of them draw their text themselves and tell nothing
  /// about it, and what they show is their own: typing goes on there without having seen the text.
  var fieldInApp: Element? {
    guard isInPage, !isInBrowser, let element, element.takesText, !blocksTyping(self) else { return nil }
    return element.element
  }
}

/// Whether an app that shows pages is a browser, from its Info.plist: browsers open web addresses. A page
/// that one of them made into an app of its own is still any page. Yes when it cannot be told.
func isBrowserApp(_ appId: String?, _ info: [String: Any]?) -> Bool {
  guard let appId, let info, !info.isEmpty else { return true }
  if appId.hasPrefix("com.apple.Safari") || info.keys.contains(where: { $0.hasPrefix("CrAppMode") }) { return true }
  let types = info["CFBundleURLTypes"] as? [[String: Any]] ?? []
  let schemes = types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
  return schemes.contains { ["http", "https"].contains($0.lowercased()) }
}

/// Terminal asking for a password, or a password control drawn by the app itself, looks like any
/// text field, and only secure input gives it away. Another app can have it on in the background, but
/// that cannot be told: the Mac then names the app in front as the one that asked for it.
func blocksTyping<Element: ScreenElement>(_ focus: KeyFocus<Element>) -> Bool {
  focus.secureInput || focus.element?.isSecure == true
}

private let focusQueue = DispatchQueue(label: "focus", qos: .userInitiated)

/// Set while a read is on `focusQueue`.
private final class Occupied {
  private let lock = NSLock()
  private var isOccupied = false

  /// False when it already is.
  func occupy() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !isOccupied else { return false }
    isOccupied = true
    return true
  }

  func free() {
    lock.lock()
    defer { lock.unlock() }
    isOccupied = false
  }
}

private let focusRead = Occupied()

private final class FocusAnswer<Answer> { var answer: Result<Answer, Error>? }

/// Asks the app with the keyboard something. One that hangs is given up on after `seconds`. Until its
/// answer has come, everything else is refused at once: another question would only wait behind it. An app
/// that is slow and one that cannot say look the same. Only a failure with a reason of its own, such as the
/// missing permission, is told as that.
func askFocus<Answer>(within seconds: Double, _ read: @escaping () throws -> Answer) throws -> Answer {
  guard focusRead.occupy() else { throw noAnswer }
  let given = FocusAnswer<Answer>()
  let done = DispatchSemaphore(value: 0)
  focusQueue.async {
    given.answer = Result(catching: read)
    focusRead.free()
    done.signal()
  }
  guard done.wait(timeout: .now() + seconds) == .success, let answer = given.answer else { throw noAnswer }
  do { return try answer.get() } catch let failure as HelperFailure { throw failure } catch { throw noAnswer }
}

/// Whether what has keyboard focus must not be typed into. Asked before every key.
func passwordHasFocus<Element: ScreenElement>(
  within seconds: Double = 0.5, _ read: @escaping () throws -> KeyFocus<Element>
) throws -> Bool {
  blocksTyping(try askFocus(within: seconds, read))
}

// MARK: Focus on its way

/// After a click or a Tab an app needs a moment to move the focus. Until then it names the field
/// before it, while keys already go to the next one, and that can be a password field. So whatever
/// changes a field waits a moment after anything of ours that can move the focus, and then asks.
///
/// A click in another app's window also brings that app to the front, a little later. Until it is
/// there every key would still go to the app before it, so all of them wait for it.
///
/// A slow page takes longer than that moment. After a click on a password field, or on something the app
/// does not tell about, the focus is therefore not believed until it is seen on another field than before.
/// The password field itself counts too: a page can put the focus back where it was right after that.
///
/// Keys wait in line behind the app's own work, so however long ago a Return was sent, what the app says
/// about the focus can be from before it. No text follows a Return, a Tab or a click on a field until the
/// app has shown that it handled it, see `Awaited`. That holds outside pages too: the Mac gives an app its
/// keys and the questions about its fields on separate ways, and promises no order between them. Space is
/// like Return where it is no text, as it presses the button that has the keys.
final class TypingGuard<Element: ScreenElement> {
  private let seconds = 0.2
  /// How long an app gets to show it, before text and before a key that only moves the focus on.
  private let patience = (text: 3.0, key: 1.0)
  /// How long an app that is no browser gets when its text cannot be read.
  private let unreadPause = 1.0
  private let now: () -> Double
  private let pause: (Double) -> Void
  private let front: () -> Int32?
  private let read: () throws -> KeyFocus<Element>
  private let lock = NSLock()
  private var readyAt = -Double.infinity
  private var clicked: (app: Int32, before: Int32?, until: Double)?
  /// Operations going on elsewhere that can move the focus.
  private var others = 0
  private var doubt: Doubt?
  private var awaited: Awaited? { didSet { awaited?.sentAt = now() } }
  // Used while typing only.
  /// The field at the start of the line, and what was typed of the line.
  private var line: (field: Field, typed: String)?
  /// Whether a part of the present text was sent.
  private var isTyping = false
  /// Until then the app may leave a question open, while nothing was sent.
  private var answerBy = -Double.infinity
  /// Whether it has a line break or Tab. Only what follows one needs the text of the field.
  private var hasBreaks = false
  /// What there is to wait for once the key that was asked about is sent.
  private var next: Awaited?

  /// The focus of the clicked app before the click.
  struct Earlier {
    /// Nil when nothing had it.
    let element: ElementBasics<Element>?
    /// Whether any app had the keys to itself.
    var secureInput = false

    var canBePassword: Bool { secureInput || element?.isSecure == true }
  }

  private final class Doubt {
    /// Nil for one that does not come to the front by a click.
    let app: Int32?
    let isPassword: Bool
    /// Nil when it could not be read. Then nothing proves that the focus has moved.
    let earlier: Earlier?

    init(app: Int32?, isPassword: Bool, earlier: Earlier?) {
      (self.app, self.isPassword, self.earlier) = (app, isPassword, earlier)
    }

    func isSettled(by focus: KeyFocus<Element>) -> Bool {
      guard let earlier else { return false }
      // An app that takes a password now and did not before has moved the focus, also when it does not
      // tell about its fields.
      if app != nil, !earlier.canBePassword, blocksTyping(focus) { return true }
      guard let element = focus.element, tellsFocus(element.axRole) else { return false }
      return element.element != earlier.element?.element
    }
  }

  /// What had the keys before something was typed.
  private struct Field {
    /// Nil when nothing had them.
    let element: Element?
    let isTextField: Bool
    /// False for something around the one that had them, such as the page.
    let isKnown: Bool
    /// Whether a Space presses it.
    let isButton: Bool
    /// Nil when it has no text or does not tell it.
    let text: TextBefore?
    let isInPage: Bool
    /// See `KeyFocus.fieldInApp`.
    let isInApp: Bool

    /// Without its text.
    init(unread focus: KeyFocus<Element>) {
      (element, isInPage, text) = (focus.element?.element, focus.isInPage, nil)
      isInApp = focus.fieldInApp != nil
      isTextField = focus.element?.takesText == true
      isKnown = focus.element.map { tellsFocus($0.axRole) } ?? false
      isButton = focus.element.map { isPressedBySpace($0.axRole) } ?? false
    }

    init(_ focus: KeyFocus<Element>) throws {
      let unread = Field(unread: focus)
      (element, isInPage, isInApp) = (unread.element, unread.isInPage, unread.isInApp)
      (isTextField, isKnown, isButton) = (unread.isTextField, unread.isKnown, unread.isButton)
      var state = try focus.element.flatMap { blocksTyping(focus) ? nil : try fieldState($0) }
      if !isInPage, let element, state?.value == nil, state?.caret == NSRange(location: 0, length: 0),
        count(try element.read(["AXNumberOfCharacters"])["AXNumberOfCharacters"]) ?? 0 == 0
      {
        // Notes tells no text at all for a note that is empty.
        state?.value = ""
      }
      text = TextBefore(state)
    }
  }

  /// What the app shows of what was sent.
  private struct Answer {
    var shown: Shown
    /// What has the keys.
    var element: Element?
    /// The text that shows it, in a page. An editor of the Mac's own still corrects the last word.
    var text: FieldState?
  }

  /// What was sent and can move the focus, and is not known to be handled.
  private final class Awaited {
    enum Cause {
      /// A text with a line break or Tab at its end, or a Space that can have pressed something.
      case typed(String, Field)
      /// A click on a text field. It can be another one by now: a page can put one in its place.
      case click(Element, now: () -> Element?)
      /// It was never shown where such a key put the focus. `before` had the keys when one more Return or
      /// Tab was sent since. Nil when that is not known: then only a click helps.
      case lost(before: Element?)
    }
    let cause: Cause
    /// The text that showed it, which has to be the same after the pause.
    var proof: FieldState?
    var pause = 0.0
    var sentAt = 0.0
    /// Whether typing may go on once the time is over, although nothing showed it. After a click where no
    /// text field is: that is how to go on after a key that showed nothing, but the app can still be busy
    /// with that key, and move the focus to a password field when it gets to it.
    var mayRunOut = false
    init(_ cause: Cause) { self.cause = cause }

    var isLost: Bool { if case .lost = cause { return true } else { return false } }
    /// Whether nothing will ever show it.
    var isHopeless: Bool { if case .lost(nil) = cause { return true } else { return false } }
    /// Tab on a button takes the keys to another element, unless there is none. Not worth a refusal.
    var canStay: Bool {
      guard case .typed(_, let field) = cause else { return false }
      return !field.isTextField
    }

    func shown(by focus: KeyFocus<Element>) throws -> Answer {
      func answer(_ shown: Shown) -> Answer { Answer(shown: shown, element: focus.element?.element) }
      // Refused anyway.
      if blocksTyping(focus) { return answer(.all) }
      guard let basics = focus.element else { return answer(.part) }
      switch cause {
      case .lost(let before):
        return answer(before == nil || basics.element == before ? .part : .all)
      case .click(let field, let now):
        guard tellsFocus(basics.axRole) else { return answer(.part) }
        if try isSame(basics.element, field) { return answer(.all) }
        return answer(try now().map { try isSame(basics.element, $0) } == true ? .all : .part)
      case .typed(let typed, let field):
        // Outside a text field a Return or Space does anything or nothing, and what is only around the one
        // with the keys never tells: there is nothing to wait for but the pause.
        if !field.isTextField, typed.last != "\t" || !field.isKnown { return answer(.all) }
        // Nil for another element. The page itself is one: Return in a search field loads the next page.
        return try shown(typed, in: field, by: basics) ?? answer(.all)
      }
    }

    /// Whether the same field has the keys and holds exactly what was typed there. For a whole line.
    func line(shownBy focus: KeyFocus<Element>) throws -> Answer {
      guard case .typed(let typed, let field) = cause, typed.last?.isNewline == true else { return try shown(by: focus) }
      let element = focus.element?.element
      if blocksTyping(focus) { return Answer(shown: .all, element: element) }
      guard let basics = focus.element, tellsFocus(basics.axRole) else { return Answer(shown: .part, element: element) }
      return try shown(typed, in: field, by: basics) ?? Answer(shown: .otherwise, element: element)
    }

    private func shown(_ typed: String, in field: Field, by basics: ElementBasics<Element>) throws -> Answer? {
      guard basics.element == field.element else { return nil }
      var answer = Answer(shown: .part, element: basics.element)
      let now = try fieldState(basics)
      if now?.value == nil {
        if field.isInApp { answer.shown = .untold }
      } else if let before = field.text, let now {
        answer.shown = before.shows(typed, in: now, isEditor: !field.isInPage)
        if field.isInPage { answer.text = now }
      }
      return answer
    }

    /// Whether one is the other or a part of it: some fields consist of two.
    private func isSame(_ focused: Element, _ field: Element) throws -> Bool {
      try focused == field || isPart(focused, of: field) || isPart(field, of: focused)
    }

    private func isPart(_ element: Element, of whole: Element) throws -> Bool {
      var node = element
      for _ in 0..<4 {
        guard let parent = try node.read(["AXParent"])["AXParent"] as? Element else { return false }
        if parent == whole { return true }
        node = parent
      }
      return false
    }
  }

  /// `front` is the process of the app in front.
  init(
    now: @escaping () -> Double, pause: @escaping (Double) -> Void, front: @escaping () -> Int32?,
    read: @escaping () throws -> KeyFocus<Element>
  ) {
    self.now = now
    self.pause = pause
    self.front = front
    self.read = read
  }

  private func locked<Result>(_ body: () -> Result) -> Result {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  /// After what can only move the focus within the app in front.
  func focusMovesSoon() { focusMovesSoon(within: seconds) }
  private func focusMovesSoon(within seconds: Double) { locked { readyAt = max(readyAt, now() + seconds) } }

  /// After anything but a click or a key that can move the focus or bring another app to the front.
  func focusMayMove() {
    locked { clicked = nil }
    focusMovesSoon()
  }

  /// Around an operation outside the input that can move the focus. Keys wait until it is over.
  func otherBegins() { locked { others += 1 } }
  func otherEnds() {
    locked { others -= 1 }
    focusMayMove()
  }

  /// After a click. `app` is the one whose window was clicked, nil when it is not known to come to the
  /// front by that. `before` was in front until then. `field` is the text field at that place, and `now`
  /// looks for it there again.
  func clicked(
    app: Int32?, from before: Int32?, on target: ClickTarget = .field, focus earlier: Earlier? = nil,
    field: (element: Element, now: () -> Element?)? = nil
  ) {
    locked {
      if let field { awaited = Awaited(.click(field.element, now: field.now)) } else { awaited?.mayRunOut = true }
      clicked = app.map { ($0, before, now() + 1) }
      switch target {
      case .password, .unknown:
        doubt = Doubt(app: app, isPassword: target == .password, earlier: earlier)
      case .field, .other:
        guard let old = doubt else { break }
        // A doubt about another app waits until that one has the keys again.
        if let other = old.app, other != app { break }
        // The page may still be busy with the click before this one, and this one need not take the focus:
        // a field can be disabled.
        if earlier?.element?.isSecure == true || old.isSettled(by: KeyFocus(element: earlier?.element)) {
          doubt = nil
        } else if old.earlier == nil {
          // The first click has not arrived yet, so this focus is from before it as well.
          doubt = Doubt(app: old.app, isPassword: old.isPassword, earlier: earlier)
        }
      }
    }
    focusMovesSoon()
  }

  /// Notices the clicked app coming to the front although nothing is typed meanwhile: somebody else may
  /// go back to the app before it later.
  func watchClickedApp() { _ = clickedAppIsInFront(.always) }

  /// False when the clicked app did not come to the front, and the app before it is still there.
  private func clickedAppIsInFront(_ permit: Permit) -> Bool {
    while let (app, before, until) = locked({ clicked }) {
      let front = front()
      if front == app || (now() >= until && front != before) {
        locked { if let now = clicked, now.app == app, now.until == until { clicked = nil } }
        focusMovesSoon()
      } else if now() >= until || permit.isOver {
        return false
      } else {
        pause(0.01)
      }
    }
    return true
  }

  /// One step of a pause that gives the app time. It counts for 50 ms at most, and this is how much more it
  /// took: when the whole Mac stood still for longer, the app has not had that time either.
  private func step() -> Double {
    let begun = now()
    pause(0.01)
    return max(0, now() - begun - 0.05)
  }

  /// Waits for what else is going on, for the clicked app, and for the focus after it. Once `permit` is
  /// over it returns at once, as do the checks below: whoever asked has to ask the permit anyway.
  func settle(_ permit: Permit = .always, orNotInFront: Bool = false) throws {
    try waitForFront(permit, orNotInFront: orNotInFront)
    while locked({ now() < readyAt }), !permit.isOver {
      let lost = step()
      if lost > 0 { locked { readyAt += lost } }
    }
  }

  private func waitForFront(_ permit: Permit, orNotInFront: Bool = false) throws {
    while locked({ others > 0 }), !permit.isOver { pause(0.01) }
    guard clickedAppIsInFront(permit) || orNotInFront || permit.isOver else { throw notInFront }
  }

  /// Asked before `text` is typed.
  func begin(_ text: String, _ permit: Permit = .always) throws {
    (line, isTyping) = (nil, false)
    hasBreaks = text.contains { breakKey(String($0)) != nil }
    answerBy = now() + patience.text
    try untilAnswered(permit) { try check(permit) }
  }

  /// A busy app, or one that just puts another field in place of the one asked about, gives no answer. While
  /// nothing was sent, everything is then asked anew. As long as the question before is open that is refused
  /// at once, and what comes of it is never used.
  private func untilAnswered(_ permit: Permit, _ check: () throws -> Void) throws {
    while true {
      do {
        return try check()
      } catch let failure as HelperFailure where failure.message == noAnswer.message {
        // The stop can have come during the question.
        if !isTyping, permit.isStopped() { try permit.check("Nothing was typed.") }
        // An app that never answers ends in that error, not in the one for the time being up.
        guard !isTyping, now() < answerBy, permit.refusal(leaving: 1) == nil else { throw failure }
        pause(0.01)
      }
    }
  }

  /// Asked before anything is typed.
  func check(_ permit: Permit = .always) throws {
    try waitForFront(permit)
    guard isHandled(within: patience.text, permit) else {
      try refusePassword(writes: true)
      throw notShown
    }
    try settle(permit)
    if !permit.isOver { try refusePassword(writes: true) }
  }

  /// Asked before every piece of a text. After a line only the same field with exactly that line added will
  /// do: an app that sent, cleared or changed the text, or moved the focus, may have done so before the
  /// Return or because of it. Gives the element that has the keys.
  @discardableResult
  func check(beforePiece piece: String, _ permit: Permit = .always) throws -> Element? {
    try untilAnswered(permit) { try checkOnce(beforePiece: piece, permit) }
    return line?.field.element
  }

  private func checkOnce(beforePiece piece: String, _ permit: Permit) throws {
    let last = isTyping ? locked { awaited } : nil
    try check(permit)
    // Before the first piece this can be the second time, and the focus somewhere else by now.
    if isTyping, let line {
      // Nothing is waited for within a line but a Space that can have pressed a button.
      if last != nil, !permit.isOver, try elementNow() != line.field.element { throw notShown }
      return
    }
    let end = now() + patience.text
    while !permit.isOver {
      let focus = try askFocus(within: 0.5, read)
      if blocksTyping(focus) { throw secureField }
      if last == nil, !hasBreaks {
        line = (Field(unread: focus), "")
        return
      }
      let field = noted(focus)
      let answer = try last.map { last in try askFocus(within: 0.5) { try last.line(shownBy: focus) } }
      let element = try elementNow()
      if let last, let answer {
        guard [.all, .untold].contains(answer.shown), element == field.element else { throw notShown }
        if answer.text != last.proof {
          // The page is still at it. What it shows now is as good, once that stays.
          guard now() < end else { throw notShown }
          last.proof = answer.text
          focusMovesSoon(within: answer.shown == .untold ? unreadPause : last.pause)
          try settle(permit)
          continue
        }
      }
      line = (field, "")
      return
    }
  }

  /// Asked again after a text was read: that can take long, and the keys can go to a password field meanwhile.
  private func elementNow() throws -> Element? {
    let focus = try askFocus(within: 0.5, read)
    if blocksTyping(focus) { throw secureField }
    return focus.element?.element
  }

  /// A text that cannot be read matters only to what follows a line break, and that is refused then. The app
  /// gets as long as all the questions can take: the next check would be refused while one is open.
  private func noted(_ focus: KeyFocus<Element>) -> Field {
    (try? askFocus(within: 1.5) { try Field(focus) }) ?? Field(unread: focus)
  }

  /// Waits until the app has shown that it handled what was sent last, and has it get a moment more to move
  /// the focus: one that was slow to show it is slow to do that as well.
  private func isHandled(within limit: Double, _ permit: Permit) -> Bool {
    var begun = now()
    /// What has the keys instead of the one before a key that is lost.
    var seen: Element?
    var moment: Double?
    func isDone(_ sent: Awaited) { locked { if awaited === sent { awaited = nil } } }
    /// Not shown in time.
    func isOver(_ sent: Awaited) -> Bool {
      guard sent.mayRunOut else { return false }
      isDone(sent)
      focusMovesSoon(within: 0.25)
      return true
    }
    while let sent = locked({ awaited }), !permit.isOver {
      if sent.isHopeless, !sent.mayRunOut { return false }
      // No answer is one of a busy app.
      let answer = try? askFocus(within: 0.5) { [read, isTyping] in
        try isTyping ? sent.line(shownBy: read()) : sent.shown(by: read())
      }
      let isLate = now() >= (sent.mayRunOut ? sent.sentAt + patience.text : begun + limit)
      if answer?.shown == .untold, now() >= begun + unreadPause {
        isDone(sent)
        return true
      }
      if let answer, answer.shown == .all {
        // A page can move the keyboard to a password field and work on past the end of this pause. The checks
        // after it still see that: Safari answers only once the page is free. Chrome turns secure input on
        // inside `focus()`, because the key typed here counts as the owner's in that page. In a frame it does
        // not count for, Chrome itself reports at once that the frame has the keyboard, not the field.
        let pauses = moment ?? 0.25 + max(0, now() - begun - 0.15)
        moment = pauses
        (sent.proof, sent.pause) = (answer.text, pauses)
        if sent.isLost, answer.element != seen {
          // It can be the work of the key before that one. So it has to be the same after the pause.
          if seen != nil, isLate { return isOver(sent) }
          seen = answer.element
          var end = now() + pauses
          while now() < end, !permit.isOver { end += step() }
          continue
        }
        isDone(sent)
        if !sent.isLost { focusMovesSoon(within: pauses) }
        return true
      }
      seen = nil
      if isLate, sent.canStay, answer?.element != nil {
        isDone(sent)
        return true
      }
      if isLate { return isOver(sent) }
      if isTyping, answer?.shown == .otherwise { return false }
      let lost = step()
      begun += lost
      sent.sentAt += lost
    }
    return true
  }

  func check(before key: String, _ modifiers: [Modifier] = [], _ permit: Permit = .always) throws {
    (isTyping, next) = (false, nil)
    let writes = writes(key, modifiers)
    // Escape still has to close a menu that a click opened without bringing its app to the front.
    let orNotInFront = key == "escape"
    try waitForFront(permit, orNotInFront: orNotInFront)
    let isHandled = isHandled(within: writes ? patience.text : patience.key, permit)
    if !isHandled, writes {
      try refusePassword(writes: true)
      throw notShown
    }
    try settle(permit, orNotInFront: orNotInFront)
    guard !permit.isOver else { return }
    try refusePassword(writes: writes)
    var typed = breakKey(key, modifiers)
    let focus = typed == nil ? nil : try? askFocus(within: 0.5, read)
    // Only there is it like Return. An app that names nothing is not asked for more than before.
    if typed == " ", let focus, focus.element?.takesText != false { typed = nil }
    if !isHandled {
      // What this key does could not be told from what the one before it did.
      next = Awaited(.lost(before: focus?.element?.element))
    } else if let typed, let field = focus.map(noted) {
      let element = try elementNow()
      next = Awaited(element == field.element ? .typed(typed, field) : .lost(before: element))
    } else if typed != nil {
      next = Awaited(.lost(before: nil))
    }
  }

  private func refusePassword(writes: Bool) throws {
    let (focus, doubt) = try look()
    if blocksTyping(focus) || doubt?.isPassword == true { throw secureField }
    if doubt != nil, writes { throw notTold }
  }

  /// Whether an Escape that nobody asked for may be sent now. Not into a password field or one that could
  /// be, nor to the app that is in front only until the clicked one comes.
  func mayPressEscape() -> Bool { escapeAnswer() == true }

  /// The same, and nil while it is not known.
  func escapeAnswer() -> Bool? {
    guard locked({ clicked == nil }), let (focus, doubt) = try? look() else { return nil }
    if blocksTyping(focus) { return false }
    return doubt == nil ? true : nil
  }

  /// Where the keys would go, and what is still in doubt about that.
  private func look() throws -> (KeyFocus<Element>, Doubt?) {
    let doubt = locked { self.doubt }
    let focus = try askFocus(within: 0.5, read)
    guard let doubt, doubt.app.map(focus.processes.contains) ?? true else { return (focus, nil) }
    guard doubt.isSettled(by: focus) else { return (focus, doubt) }
    // Not the doubt about a later click: this focus can be from before it.
    locked { if self.doubt === doubt { self.doubt = nil } }
    return (focus, nil)
  }

  /// Before something else moves the focus: where it is now can be the only sign that a click has arrived.
  func noticeFocus() {
    if locked({ doubt != nil }) { _ = try? look() }
  }

  func sent(_ piece: String) {
    isTyping = true
    guard breakKey(piece) != nil else {
      line?.typed += piece
      if piece.contains(" "), let field = line?.field, field.isButton {
        locked { awaited = Awaited(.typed(" ", field)) }
      }
      return
    }
    locked { awaited = Awaited(line.map { .typed($0.typed + piece, $0.field) } ?? .lost(before: nil)) }
    line = nil
  }

  func sent(key: String, _ modifiers: [Modifier]) {
    if let next {
      locked { awaited = next }
      self.next = nil
    }
    if key.count > 1 || modifiers.contains(.meta) || modifiers.contains(.control) { focusMovesSoon() }
  }
}

/// "\n" or "\t" for a piece of text that is sent as that key.
func breakKey(_ piece: String) -> String? {
  piece == "\t" ? "\t" : piece.last?.isNewline == true ? "\n" : nil
}

/// The same for a key, and " " for Space. With Command or Control, Tab goes to another app or page and not to
/// a field, and Space is a shortcut.
private func breakKey(_ key: String, _ modifiers: [Modifier]) -> String? {
  if key == "return" { return "\n" }
  if modifiers.contains(.meta) || modifiers.contains(.control) { return nil }
  return ["tab": "\t", "space": " ", " ": " "][key]
}

/// Whether a key can change what a field holds.
private func writes(_ key: String, _ modifiers: [Modifier]) -> Bool {
  // Of the commands these are paste, cut and undo.
  if modifiers.contains(.meta) { return ["v", "x", "z", "backspace", "delete"].contains(key.lowercased()) }
  return key.count == 1 || ["space", "backspace", "delete"].contains(key)
}

private let notInFront = HelperFailure(
  code: "input_failed", message: "The clicked app did not come to the front, so nothing was typed.")

private let notTold = HelperFailure(
  code: "input_failed",
  message: "The app does not tell what was clicked. It can be a password field, so nothing was typed. "
    + "Turn on assistance for the app and click again, or move the focus to another field.")

private let notShown = HelperFailure(
  code: "input_failed",
  message: "The app did not show which field has the keyboard now, or changed the text, so nothing more was typed. "
    + "Look at the screen and click the field first.")

// MARK: Sending

/// Sends a text in small pieces. Before each one it asks whether it still may, and `check` whether the
/// focus may still be typed into. Once part of the text is there, also when it was sent `earlier`, any error is
/// `input_failed`: every other code promises that nothing was done.
func sendText(
  _ text: String, after earlier: Bool = false, permit: Permit, check: (String) throws -> Void, send: ([UniChar]) throws -> Void
) throws {
  var typed = earlier
  for piece in textChunks(text) {
    do {
      try check(String(decoding: piece, as: UTF16.self))
      // After the check, which can take a while.
      try permit.check(typed ? "" : "Nothing was typed.")
      try send(piece)
    } catch let error as HelperFailure where typed {
      throw HelperFailure(code: "input_failed", message: "\(oneLine(error.message)) Part of the text was typed. Check the field.")
    }
    typed = true
  }
}

// MARK: Held down

/// The keys and mouse buttons this helper pressed and has not let go of. A stop lets go of them.
/// Used on `queue` only.
final class HeldInput {
  private let key: (String) throws -> Void
  private let letGo: ([String: Press], StopReason) -> [String: Press]
  private let isDown: (String) -> Bool
  private let stops: StopCount
  private(set) var keys: Set<String> = []
  private(set) var buttons: [String: Press] = [:]
  /// Still down after a stop, as there was no place to let go of them.
  private(set) var stuck: [String: Press] = [:]
  /// What a stop let go of, until it is pressed again or its own "up" is answered. True once the watch
  /// was turned off since.
  private var stoppedKeys: [String: Bool] = [:]
  private var stoppedButtons: [String: Bool] = [:]

  /// `key` lets go of one, `buttons` of all that are held. It returns those that are still down. `isDown`
  /// tells whether the system has a button down, whoever holds it.
  init(
    queue: DispatchQueue, stops: StopCount, key: @escaping (String) throws -> Void,
    buttons: @escaping ([String: Press], StopReason) -> [String: Press], isDown: @escaping (String) -> Bool
  ) {
    self.isDown = isDown
    self.stops = stops
    self.key = key
    letGo = buttons
    // After what is being sent now: it can be pressing something. Whoever stops does not wait for it.
    stops.onStop = { [weak self] reason in
      guard let self else { return }
      queue.async { self.releaseAll(reason) }
    }
    stops.onOwnersRelease = { [weak self] button in
      guard let self else { return }
      queue.async { self.stuck[button] = nil }
    }
  }

  func pressed(key: String) {
    keys.insert(key)
    stoppedKeys[key] = nil
  }

  func pressed(button: String, _ press: Press) {
    buttons[button] = press
    // One from before is not the end of this press.
    buttons[button]?.ownersReleases = stops.ownersReleases(of: button)
    stoppedButtons[button] = nil
  }

  /// Before the left button is dragged on. Once an app drags something that can be dropped, `answer` is asked
  /// for `Press.mayEscape`, until it is known. Twice at most, as each time can hold up the move for
  /// half a second. The stop asks once more.
  func prepareEscape(drags: @autoclosure () -> Int, _ answer: () -> Bool?) {
    guard let press = buttons["left"], press.mayEscape == nil, press.unanswered < 2, press.drags != drags() else { return }
    let known = answer()
    buttons["left"]?.mayEscape = known
    if known == nil { buttons["left"]?.unanswered += 1 }
  }

  func released(key: String) { keys.remove(key) }
  func released(button: String) { buttons[button] = nil }

  /// Before anything else is done with the mouse: with a button still down that would drag or complete the
  /// click. Tries once more to let go, as there can be a place by now.
  func freeMouse() throws {
    forgetReleased()
    guard !stuck.isEmpty else { return }
    stuck = letGo(stuck, .other)
    guard stuck.isEmpty else {
      throw HelperFailure(
        code: "input_failed",
        message: "A mouse button is still down after a stop, until the owner clicks with it. Nothing was done.")
    }
  }

  /// With the watch off nobody hears the owner's click that ends one.
  private func forgetReleased() { stuck = stuck.filter { isDown($0.key) } }

  /// Whether a stop has done already what this "up" asks for. By now the owner can be the one holding it.
  /// Throws when it was to complete something, which the stop has prevented.
  ///
  /// After "watch off" it is the desktop app itself letting go, for a pause or the end. That has been
  /// done, so it is answered as such: the app takes a refusal there for a broken helper and would end the
  /// session instead of pausing it. That goes for a button that is still down, too: nobody but the owner
  /// can end that now, and their next click does.
  func wasStopped(key: String) throws -> Bool { try Self.answer(key, &stoppedKeys, isDown: false) }
  func wasStopped(button: String) throws -> Bool {
    forgetReleased()
    return try Self.answer(button, &stoppedButtons, isDown: stuck[button] != nil)
  }

  private static func answer(_ name: String, _ stopped: inout [String: Bool], isDown: Bool) throws -> Bool {
    guard let isWatchOff = stopped[name] else { return false }
    guard isWatchOff else {
      throw HelperFailure(
        code: "input_failed",
        message: isDown ? "It was stopped. The mouse button is still down, until the owner clicks with it."
          : "It was stopped. What was held down is let go of.")
    }
    stopped[name] = nil
    return true
  }

  /// One that fails does not keep the others down.
  private func releaseAll(_ reason: StopReason) {
    for held in keys.sorted() { try? key(held) }
    if case .ownersButton(let button) = reason { stuck[button] = nil }
    if !buttons.isEmpty { stuck.merge(letGo(buttons, reason)) { $1 } }
    for key in keys { stoppedKeys[key] = false }
    for button in buttons.keys { stoppedButtons[button] = false }
    (keys, buttons) = ([], [:])
    guard reason == .watchOff else { return }
    stoppedKeys = stoppedKeys.mapValues { _ in true }
    stoppedButtons = stoppedButtons.mapValues { _ in true }
  }
}
