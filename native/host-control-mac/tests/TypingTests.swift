// Text after a Return, a Tab or a click: it goes on only once the app has shown that it handled that. The
// app here takes its keys in order, and a busy one takes them later, as real ones do.

import CoreFoundation
import Foundation

private final class FakeApp {
  let city = FakeElement("AXTextArea", "City", ["AXValue": "", "AXSelectedTextRange": NSRange(location: 0, length: 0)])
  let other = FakeElement("AXTextField", "Other", ["AXValue": "", "AXSelectedTextRange": NSRange(location: 0, length: 0)])
  let password = FakeElement("AXTextField", "Password", ["AXSubrole": "AXSecureTextField"])
  let page = FakeElement("AXWebArea", "Page", [:])
  let button = FakeElement("AXButton", "Button", [:])
  var clock = 100.0
  var focus: FakeElement?
  var isInPage = true, isInBrowser = true
  /// Until then it handles nothing, but its fields can still be asked about, as those of a page can.
  var busyUntil = 0.0
  /// Whether it is as silent as an app of the Mac's own while it is busy.
  var isSilent = false
  /// Before the text is compared with what the field shows.
  var onLook: ((FakeApp) -> Void)?
  /// Right after that.
  var onLooked: ((FakeApp) -> Void)?
  /// Whether it drops the text it is sent.
  var isDeaf = false
  /// What Return does, by default a line break.
  var onReturn: ((FakeApp) -> Void)?
  var onTab: ((FakeApp) -> Void)?
  /// What a text or key with a Space does outside the text fields.
  var onSpace: ((FakeApp) -> Void)?
  /// What a text does that goes to anything but a field.
  var onOther: ((FakeApp, String) -> Void)?
  var onClick: ((FakeApp) -> Void)?
  /// The line break of a page's editor that keeps its last line open, and whether the caret is told behind it.
  var hasFiller = false, isBehindFiller = false
  /// The caret is at the end, but told before the line break there.
  var isToldBefore = false
  /// What went into the password field and into the other one.
  var leaked = "", moved = ""
  /// From then on the whole Mac stands still for a moment, once, in the middle of a pause.
  var stall: (at: Double, seconds: Double)?
  private(set) var sent: [String] = [], sentAt: [Double] = []
  private var waiting: [(at: Double, action: () -> Void)] = []
  private(set) var keys: TypingGuard<FakeElement>!

  init(_ value: String = "", page: Bool = true) {
    (focus, isInPage) = (city, page)
    hold(value)
    keys = TypingGuard(now: { [unowned self] in clock }, pause: { [unowned self] in rest($0) }, front: { 1 }) {
      [unowned self] in
      turn()
      if isSilent, clock < busyUntil { throw NoAnswer() }
      return try focused()
    }
  }

  /// What the app still has to do comes later by as much as the Mac stands still.
  private func rest(_ seconds: Double) {
    clock += seconds
    guard let (at, seconds) = stall, clock >= at else { return }
    stall = nil
    turn()
    clock += seconds
    busyUntil += seconds
    waiting = waiting.map { ($0.at + seconds, $0.action) }
  }

  func focused() throws -> KeyFocus<FakeElement> {
    KeyFocus(element: try focus.map(ElementBasics.init), isInPage: isInPage, isInBrowser: isInBrowser)
  }

  /// One that is no browser and draws the text itself: the field that takes the keys is too small to see.
  static func drawing(page: Bool = true, browser: Bool = false) -> FakeApp {
    let app = FakeApp("", page: page)
    app.isInBrowser = browser
    app.city.attributes["AXSize"] = CGSize(width: 1, height: 1)
    return app
  }

  var text: String { city.attributes["AXValue"] as? String ?? "" }
  var place: NSRange { city.attributes["AXSelectedTextRange"] as! NSRange }

  func hold(_ value: String, at place: NSRange? = nil) {
    city.attributes["AXValue"] = value
    city.attributes["AXSelectedTextRange"] = place ?? NSRange(location: value.utf16.count, length: 0)
  }

  func after(_ seconds: Double, _ action: @escaping () -> Void) { waiting.append((clock + seconds, action)) }

  /// What is due by now, in order, and each at its own time: what follows from it counts from there.
  func turn() {
    let now = clock
    while let next = waiting.indices.filter({ max(waiting[$0].at, busyUntil) <= now }).min(by: { waiting[$0].at < waiting[$1].at }) {
      let (at, action) = waiting.remove(at: next)
      clock = max(at, busyUntil)
      action()
    }
    clock = now
  }

  func add(_ text: String) {
    if isDeaf { return }
    switch focus {
    case let field? where field == city:
      if text.isEmpty { break }
      if hasFiller {
        hasFiller = false
        hold(String(self.text.dropLast()))
      }
      if isToldBefore { hold(self.text) }
      let place = NSIntersectionRange(place, NSRange(location: 0, length: self.text.utf16.count + 1))
      hold((self.text as NSString).replacingCharacters(in: place, with: text),
           at: NSRange(location: place.location + text.utf16.count, length: 0))
    case let field? where field == password: leaked += text
    case let field? where field == other:
      moved += text
      other.attributes["AXValue"] = moved
      other.attributes["AXSelectedTextRange"] = NSRange(location: moved.utf16.count, length: 0)
    default: break
    }
  }

  /// Return in such an editor.
  func addOpenLine() {
    add("\n")
    let end = text.utf16.count
    hold(text + "\n", at: NSRange(location: isBehindFiller ? end + 1 : end, length: 0))
    hasFiller = true
  }

  func receive(_ piece: String) {
    after(0.005) { [unowned self] in
      if piece == "\n" || piece == "\r\n", focus == city, let onReturn { return onReturn(self) }
      if piece == "\t", let onTab { return onTab(self) }
      if piece == "\t" { return focus = focus == city ? other : password }
      if piece.contains(" "), focus != city, focus != other, let onSpace { return onSpace(self) }
      if let onOther, focus != city, focus != other, focus != password { return onOther(self, piece) }
      add(piece == "\r\n" ? "\n" : piece)
    }
  }

  /// As `Input` does it.
  func type(_ text: String, _ permit: Permit? = nil) -> HelperFailure? {
    let end = clock + 9
    let permit = permit ?? Permit(isStopped: { false }, secondsLeft: { [unowned self] in end - clock })
    return LimitsTests.failure {
      try keys.begin(text, permit)
      try typeText(
        text, permit: permit, check: { try keys.check(beforePiece: $0, permit) },
        read: { known in
          onLook?(self)
          defer { onLooked?(self) }
          turn()
          if isSilent, clock < busyUntil { throw NoAnswer() }
          return try look(at: focused(), known)
        }, now: { clock }, pause: { clock += $0 }
      ) { piece in
        let piece = String(decoding: piece, as: UTF16.self)
        sent.append(piece)
        sentAt.append(clock)
        receive(piece)
        keys.sent(piece)
        clock += 0.004
      }
    }
  }

  func press(_ key: String, _ modifiers: [Modifier] = []) -> HelperFailure? {
    LimitsTests.failure {
      try keys.check(before: key, modifiers)
      sent.append(key)
      if let piece = ["return": "\n", "tab": "\t", "space": " "][key] ?? (key.count == 1 && modifiers.isEmpty ? key : nil) { receive(piece) }
      keys.sent(key: key, modifiers)
    }
  }

  /// `field` is what the app has at the place, nil for no text field.
  func click(_ field: FakeElement?, now: (() -> FakeElement?)? = nil) {
    let earlier = TypingGuard<FakeElement>.Earlier(element: focus.flatMap { try? ElementBasics($0) })
    after(0.005) { [unowned self] in
      if let onClick { return onClick(self) }
      if let field { focus = field }
    }
    keys.clicked(
      app: nil, from: 1, on: field == nil ? .other : .field, focus: earlier, field: field.map { ($0, now ?? { field }) })
  }

  func finish() {
    clock += 5
    turn()
  }
}

enum TypingTests {
  static func check(_ condition: Bool, _ message: @autoclosure () -> String) { ProtocolTests.check(condition, message()) }

  static func run() throws {
    texts()
    lines()
    passwords()
    refusals()
    editors()
    requests()
    unanswered()
    pages()
    suggestions()
    unread()
    openLines()
    openLinesInChromium()
    startedLines()
    drawnTexts()
    spaces()
    browsers()
    clicks()
    try clickedFields()
  }

  static func state(_ value: String?, _ place: Int? = nil, _ length: Int = 0) -> FieldState {
    FieldState(value: value, caret: place.map { NSRange(location: $0, length: length) })
  }

  static func texts() {
    func shows(
      _ before: FieldState, _ typed: String, _ after: String, _ shown: Shown, at caret: Int? = nil, editor: Bool = false
    ) {
      let answer = TextBefore(before)?.shows(typed, in: state(after, caret), isEditor: editor)
      check(answer == shown, "\(before) with \(typed.debugDescription) as \(after.debugDescription) at "
        + "\(String(describing: caret)): \(String(describing: answer))")
    }
    shows(state("a\n"), "xy\n", "a\n", .part)
    shows(state("a\n"), "xy\n", "a\nxy", .part)
    shows(state("a\n"), "xy\n", "a\nxy\n", .all)
    shows(state(""), "\n", "\r\n", .all)
    shows(state("a"), "b \n", "ab\u{A0}\r\n", .all)
    shows(state("e\u{301}"), "\u{E8}\n", "\u{E9}e\u{300}\n", .all)
    shows(state("ad"), "b\n", "ab\nd", .all)
    shows(state("x\nx\n"), "x\n", "x\nx\nx\n", .all)
    shows(state("ab", 0), "ab", "aabb", .all)
    // The line break that keeps the last line of an editor open, only with the caret there.
    for caret in [4, 5] { shows(state("ab", 2), "x\n", "abx\n\n", .all, at: caret) }
    for caret in [nil, 0, 3] { shows(state("ab", 2), "x\n", "abx\n\n", .part, at: caret) }
    shows(state("ab", 1, 1), "x\n", "ax\n\n", .all, at: 3)
    shows(state("ab", 2), "x\n", "abx\n\n\n", .otherwise, at: 4)
    shows(state("ab", 2), "x\n", "Abx\n\n", .otherwise, at: 4)
    shows(state("ab", 1), "x\n", "axb\n\n", .otherwise, at: 4)
    shows(state("ab", 2), "x\n", "- abx\n- ", .otherwise, at: 8)
    shows(state("ab", 2), "x\t", "abx\t\n", .otherwise, at: 4)
    // The start of the next line, with the caret behind it.
    let starts = ["  ", "\t", "\u{A0} ", "- ", "* ", "\u{2022}\t", "  12. ", " 3) ", "-", String(repeating: " ", count: 40)]
    for start in starts {
      let length = start.utf16.count
      shows(state("ab", 2), "x\n", "abx\n" + start, .all, at: 4 + length)
      shows(state("ab", 1), "x\n", "ax\n" + start + "b", .all, at: 3 + length)
      shows(state("ab", 1, 1), "x\n", "ax\r\n" + start, .all, at: 4 + length)
      shows(state("ab", 2), "x\n", "abx\n\n" + start, .all, at: 5 + length)
      for caret in [4, 5] { shows(state("ab", 2), "x\n", "abx\n" + start + "\n", .all, at: caret + length) }
      for caret in [nil, 4, 3 + length] where caret != 4 + length {
        shows(state("ab", 2), "x\n", "abx\n" + start, .part, at: caret)
      }
      shows(state("ab", 1), "x\n", "ax\n\n" + start + "b", .otherwise, at: 4 + length)
      shows(state("ab", 2), "x\n", "Abx\n" + start, .otherwise, at: 4 + length)
      shows(state("ab", 1), "x\n", "ax\n" + start + "B", .otherwise, at: 3 + length)
      shows(state("ab", 2), "x\t", "abx\t" + start, .otherwise, at: 4 + length)
    }
    for start in ["- - ", "1. 2. ", "12", "a. ", "> ", "or", " -x", "\n\n  ", "\n  \n", String(repeating: " ", count: 41)] {
      shows(state("ab", 2), "x\n", "abx\n" + start, .otherwise, at: 4 + start.utf16.count)
    }
    shows(state("ab\n  \n", 5), "x\n", "ab\n  x\n  \n", .all, at: 9)
    // It goes with the first character of that line, and comes back for the next.
    for before in [3, 4] {
      shows(state("ab\n\n", before), "xy\n", "ab\n", .part, at: 3)
      shows(state("ab\n\n", before), "xy\n", "ab\nxy", .part, at: 5)
      shows(state("ab\n\n", before), "xy\n", "ab\nxy\n", .part, at: 5)
      shows(state("ab\n\n", before), "xy\n", "ab\nxy\n", .all, at: 6)
      shows(state("ab\n\n", before), "xy\n", "ab\nxy\n\n", .all, at: 6)
      shows(state("ab\n\n", before), "xy\n", "ab\nx-\n\n", .otherwise, at: 6)
    }
    shows(state("\n", 0), "x\n", "x", .part, at: 1)
    shows(state("\n", 0), "x\n", "x\n\n", .all, at: 2)
    // One more than was typed elsewhere, and a text that was sent or rewritten.
    shows(state("ab"), "x\n", "a\nbx", .otherwise)
    shows(state("ab"), "x\n", "abx\n\n", .otherwise)
    shows(state("- a"), "x\n", "- ax\n- ", .otherwise)
    shows(state("hello"), "x\n", "", .otherwise)
    shows(state("hello"), "x\n", "Hellox\n", .otherwise)
    shows(state("one two three", 4, 3), "x\n", "one x\n three", .all)
    shows(state("one two three", 4, 3), "x\n", "one twox\n three", .otherwise)
    shows(state("one two three", 4, 3), "x\n", "one  three", .part)
    shows(state("all", 0, 3), "x\n", "x\n", .all)
    shows(state("a", 9, 9), "x\n", "ax\n", .all)
    check(TextBefore(state(nil, 3)) == nil && TextBefore(nil) == nil, "a text that is not told proves nothing")
    // What the Mac's own editors add and correct.
    shows(state("- a", 3), "x\n", "- ax\n- ", .all, editor: true)
    shows(state("", 0), "teh\n", "the", .part, editor: true)
    shows(state("", 0), "teh\n", "the\n", .all, editor: true)
    shows(state("ab\ncd", 2), "x\n", "abx\n  \ncd", .all, editor: true)
    shows(state("ab\ncd", 2), "x\n", "abx\ncd", .part, editor: true)
    shows(state("ab", 2), "x\n", "", .otherwise, editor: true)
    shows(state("ab", 2), "x\n", "x\n", .otherwise, editor: true)
    shows(state("ab"), "x\n", "abx\n  ", .otherwise, editor: true)
  }

  static func lines() {
    for page in [true, false] {
      let app = FakeApp("start ", page: page)
      let begun = app.clock
      check(app.type("one\ntwo\r\n\nthree\n") == nil && app.text == "start one\ntwo\n\nthree\n", "lines, in a page: \(page)")
      check(app.clock - begun < 3.5, "and quickly: \(app.clock - begun)")
      app.hold("one two three", at: NSRange(location: 4, length: 3))
      check(FakeApp.typed(app, "a\nb") && app.text == "one a\nb three", "the first line replaces what was selected")
    }
    let slow = FakeApp()
    slow.onReturn = { app in
      app.add("\n")
      app.busyUntil = app.clock + 0.9
    }
    check(slow.type("a\nb") == nil && slow.text == "a\nb", "a page that is busy after the Return")
    let app = FakeApp()
    app.busyUntil = app.clock + 20
    check(app.type("\nb")?.code == "input_failed" && app.sent == ["\n"], "one that never gets to it")
  }

  /// Return moves the keys to a password field, at once or a little later, and the page can be busy.
  static func passwords() {
    for page in [true, false] {
      for delay in [0, 0.1, 0.15] {
        for busy in [0, 0.3, 1, 2.5, 4] {
          for keepsBreak in [true, false] {
            let app = FakeApp("", page: page)
            func start() {
              app.onReturn = { app in
                if keepsBreak { app.add("\n") }
                if delay == 0 { app.focus = app.password } else { app.after(delay) { app.focus = app.password } }
              }
            }
            let about = "Return to a password field after \(delay), busy \(busy), break \(keepsBreak), page \(page)"
            start()
            app.after(0.51) { app.busyUntil = app.clock + busy }
            let failure = app.type("one\ntwo")
            app.finish()
            check(app.leaked.isEmpty && app.sent == ["one", "\n"], "\(about): \(app.leaked)")
            check(failure?.code == "input_failed" && failure?.message.contains("Part of the text was typed") == true, about)

            let next = FakeApp("", page: page)
            next.onReturn = app.onReturn
            check(next.type("one\n") == nil, "a Return at the end needs no proof")
            next.busyUntil = next.clock + busy
            let refused = next.type("two")
            next.finish()
            check(next.leaked.isEmpty && ["secure_field", "input_failed"].contains(refused?.code), "\(about), in the next text")
            check(refused?.message.contains("Part of") == false, "nothing of that was typed")

            let pressed = FakeApp("", page: page)
            pressed.onReturn = app.onReturn
            pressed.busyUntil = pressed.clock + busy
            check(pressed.press("return") == nil, "a Return as a key")
            check(pressed.press("x") != nil, "\(about), a letter after it")
            pressed.finish()
            check(pressed.leaked.isEmpty, about)
          }
        }
      }
    }
    let app = FakeApp()
    app.onReturn = { app in
      app.add("\n")
      app.after(0.4) { app.focus = app.password }
    }
    app.after(0.51) { app.busyUntil = app.clock + 0.6 }
    check(app.type("one\ntwo") != nil && app.leaked.isEmpty, "a page that was slow gets longer to move the keys")
  }

  static func refusals() {
    let ends: [(String, (FakeApp) -> Void)] = [
      ("swallowed", { _ in }), ("cleared", { $0.hold("") }), ("rewritten", { $0.hold("Done\n") }),
      ("moved to another field", { $0.focus = $0.other }), ("nowhere", { $0.focus = nil }),
      ("not told any more", { $0.add("\n"); $0.city.attributes["AXValue"] = nil; $0.city.attributes["AXNumberOfCharacters"] = 200_000 }),
      ("followed by a word of the page", { $0.add("\n  or") }), ("changed around it", { $0.hold("One\n  ") }),
      // Only after the line break has shown.
      ("moved a little later", { app in app.add("\n"); app.after(0.1) { app.focus = app.other } }),
      ("cleared a little later", { app in app.add("\n"); app.after(0.1) { app.hold("") } }),
      ("rewritten a little later", { app in app.add("\n"); app.after(0.1) { app.hold("One\n") } }),
    ]
    for (name, end) in ends {
      let app = FakeApp()
      app.onReturn = end
      let begun = app.clock
      let failure = app.type("one\ntwo")
      app.finish()
      check(failure?.code == "input_failed" && app.sent == ["one", "\n"], "Return \(name): \(app.sent)")
      check(failure?.message.contains("Part of the text was typed") == true, "and says so")
      check(app.clock - 5 - begun < 4.6, "in time: \(app.clock - 5 - begun)")
    }

    let many = FakeApp()
    let failure = many.type(String(repeating: "a\n", count: 40) + "b")
    check(failure?.code == "unsupported" && many.sent.isEmpty, "too many lines for the time are not begun")
    let part = FakeApp()
    check(part.type(String(repeating: "\n", count: 19) + "b", Permit(isStopped: { false }, secondsLeft: { 7.5 })) == nil,
          "every part the app sends fits")
    let stopped = FakeApp()
    stopped.onReturn = { _ in }
    var isStopped = false
    stopped.after(0.8) { isStopped = true }
    let begun = stopped.clock
    let ended = stopped.type("one\ntwo", Permit(isStopped: { stopped.turn(); return isStopped }, secondsLeft: { 9 }))
    check(ended?.code == "input_failed" && stopped.clock - begun < 0.9, "a stop ends the wait")
  }

  static func editors() {
    let app = FakeApp("- ", page: false)
    app.onReturn = { $0.add("\n- ") }
    check(app.type("one\ntwo\nthree") == nil && app.text == "- one\n- two\n- three", "an editor that goes on with a list")
    let corrects = FakeApp("", page: false)
    corrects.onReturn = { app in
      app.hold(app.text.replacingOccurrences(of: "teh", with: "the"))
      app.add("\n")
    }
    // It types on, and says at the end that the text is not as it was typed.
    let changed = corrects.type("x\nteh\ny")
    check(corrects.text == "x\nthe\ny" && changed?.code == "input_failed" && changed?.message.contains("the app changed it") == true,
          "one that corrects the last word: \(corrects.text.debugDescription) \(String(describing: changed))")
    // Notes tells no text for an empty note. In a page that proves nothing.
    for page in [false, true] {
      for length in [nil, 0, 7] as [Int?] {
        let note = FakeApp("", page: page)
        note.city.attributes["AXValue"] = nil
        note.city.attributes["AXNumberOfCharacters"] = length
        let failure = note.type("one\ntwo")
        let isKnown = !page && length != 7
        check(note.text == (isKnown ? "one\ntwo" : "one\n") && (failure == nil) == isKnown,
              "a field without a text, \(String(describing: length)) characters, page \(page): \(note.text.debugDescription)")
      }
    }
    let busy = FakeApp("", page: false)
    busy.isSilent = true
    busy.onReturn = { app in
      app.add("\n")
      app.busyUntil = app.clock + 1.2
    }
    check(busy.type("one\ntwo") == nil && busy.text == "one\ntwo", "one that says nothing for a while")
  }

  /// What an ordinary page does with a Return or a Tab, and how it goes on after that.
  static func pages() {
    // A click where the app shows no field, as in one that draws its text itself.
    for key in ["return", "tab"] {
      let app = FakeApp()
      app.onReturn = { _ in }
      app.onTab = { _ in }
      check(app.press(key) == nil && app.press("x")?.code == "input_failed", "\(key) that shows nothing")
      app.click(nil)
      let begun = app.clock
      check(app.press("x") == nil, "a click on no field makes that good")
      check((0.2...0.4).contains(app.clock - begun), "at once, as the time for the \(key) is over already: \(app.clock - begun)")
      check(app.type("yz") == nil && app.text == "xyz", "and for good")
    }
    clicksOnNoField()
    stalls()

    // Return in a search field loads the next page, and Space scrolls it.
    let search = FakeApp("news")
    search.onReturn = { app in app.after(0.4) { app.focus = app.page } }
    check(search.press("return") == nil && search.press("space") == nil && search.press("space") == nil, "Space on the next page")
    check(search.press("return") == nil && search.press("space") == nil && search.text == "news", "and Return there")
    let begun = search.clock
    check(search.press("x") == nil && search.clock - begun < 0.3, "with no wait but the pause: \(search.clock - begun)")
    for start in [\FakeApp.page, \FakeApp.button] {
      let app = FakeApp()
      app.focus = app[keyPath: start]
      check(app.press("return") == nil, "Return outside a field")
      let begun = app.clock
      check(app.press("x") == nil && app.clock - begun < 0.4, "has only the pause: \(app.clock - begun)")
      app.onReturn = { _ in }
      check(app.press("return") == nil, "Return outside a field")
      app.focus = nil
      check(app.press("x")?.code == "input_failed", "but not when the app does not say where the keys are")
      app.focus = app.password
      check(app.press("x")?.code == "secure_field", "nor in a password field")
    }
    let next = FakeApp("me@example.com")
    next.onReturn = { app in
      app.focus = app.page
      app.after(0.15) { app.focus = app.password }
    }
    check(next.press("return") == nil && next.type("x")?.code == "secure_field", "a next page that asks for the password")
    let lines = FakeApp()
    lines.onReturn = { $0.focus = $0.page }
    check(lines.type("one\ntwo")?.code == "input_failed" && lines.sent == ["one", "\n"], "within a text the page is another place")

    // Tab on a button moves the keys, also on a busy page.
    let tab = FakeApp()
    tab.focus = tab.button
    tab.busyUntil = tab.clock + 1
    check(tab.press("tab") == nil && tab.type("x")?.code == "secure_field", "Tab from a button to a password field")
    tab.finish()
    check(tab.leaked.isEmpty, "with nothing typed there")
    let only = FakeApp()
    only.focus = only.button
    only.onTab = { _ in }
    check(only.press("tab") == nil && only.press("space") == nil, "a button that Tab does not leave")
  }

  /// The page is busy with a key and moves the keyboard to its password field after that. Meanwhile there is
  /// a click on something that takes no focus.
  static func clicksOnNoField() {
    let texts: [(String, (FakeApp) -> HelperFailure?)] = [("text", { $0.type("abc") }), ("key", { $0.press("x") })]
    for (kind, send) in texts {
      for keys in [["return"], ["tab"], ["return", "tab"], ["tab", "return", "tab"]] {
        for (busy, delay) in [(0.8, 0.0), (0.8, 0.15), (2.5, 0.1)] {
          let app = FakeApp("me")
          let toPassword = { (app: FakeApp) in app.after(delay) { app.focus = app.password } }
          (app.onReturn, app.onTab) = (toPassword, toPassword)
          app.busyUntil = app.clock + busy + Double(keys.count - 1)
          for key in keys { _ = app.press(key) }
          app.click(nil)
          app.click(nil)
          let failure = send(app)
          app.finish()
          check(
            failure?.code == "secure_field" && app.leaked.isEmpty && app.text == "me",
            "\(keys), busy for \(busy) s, a click on no field, then a \(kind): \(failure?.code ?? "ok"), \(app.leaked.count) characters")
        }
      }
    }
    let moved = FakeApp("me")
    moved.busyUntil = moved.clock + 0.8
    let begun = moved.clock
    check(moved.press("tab") == nil, "Tab in a busy page")
    moved.click(nil)
    check(moved.type("abc") == nil && moved.moved == "abc", "a click on no field, and the Tab arrives")
    check(moved.clock - begun < 2.4, "with no longer wait than for that: \(moved.clock - begun)")
    let slow = FakeApp("me")
    slow.busyUntil = slow.clock + 0.8
    slow.click(slow.other)
    slow.click(nil)
    check(slow.type("abc") == nil && slow.moved == "abc" && slow.text == "me", "nor does it end the wait for a clicked field")
    // Only what follows a line break needs what the field held before.
    for (text, isRead) in [("a long text", false), ("one\ntwo", true), ("one\t", true)] {
      let app = FakeApp("me")
      let failure = LimitsTests.failure {
        try app.keys.begin(text)
        try app.keys.check(beforePiece: "one")
      }
      check(failure == nil && app.city.asked.contains("AXValue") == isRead, "\(text.debugDescription) reads the field: \(!isRead)")
    }
    // Nothing is shown, and the next key is an ordinary one again.
    let next = FakeApp()
    next.onReturn = { _ in }
    check(next.press("return") == nil, "a Return that shows nothing")
    next.click(nil)
    check(next.press("tab") == nil && next.type("abc") == nil && next.moved == "abc", "a click on no field, then Tab and a text")
    let once = FakeApp()
    once.onReturn = { _ in }
    check(once.press("return") == nil, "a Return that shows nothing")
    once.click(nil)
    check(once.type("abc") == nil, "a click on no field, then a text")
    let first = once.clock
    check(once.type("abc") == nil && once.clock - first < 1, "the wait runs out only once: \(once.clock - first)")
    // The app names nothing that has the keys, so what the second Tab did could never be told.
    for isPassword in [false, true] {
      let unnamed = FakeApp()
      unnamed.focus = nil
      unnamed.onTab = { $0.focus = isPassword ? $0.password : $0.other }
      unnamed.busyUntil = unnamed.clock + 2.5
      check(unnamed.press("tab") == nil && unnamed.press("tab") == nil, "two Tabs from nothing that is named")
      unnamed.click(nil)
      let failure = unnamed.type("abc")
      unnamed.finish()
      check(
        failure?.code == (isPassword ? "secure_field" : nil) && unnamed.leaked.isEmpty && unnamed.moved == (isPassword ? "" : "abc"),
        "then a click on no field and a text: \(failure?.code ?? "ok"), \(unnamed.moved)")
    }
    // A key that writes nothing waits as long as one that does.
    let down = FakeApp("me")
    down.onReturn = { $0.focus = $0.other }
    down.busyUntil = down.clock + 2.5
    check(down.press("return") == nil, "a Return in a busy page")
    down.click(nil)
    let pressed = down.clock
    check(down.press("down") == nil && down.clock - pressed > 2.4, "a key waits for it too: \(down.clock - pressed)")
    let silent = FakeApp()
    check(silent.press("tab") == nil, "a Tab")
    (silent.isSilent, silent.busyUntil) = (true, silent.clock + 60)
    silent.click(nil)
    check(silent.type("abc") != nil && silent.sent == ["tab"], "an app that then says nothing gets no text when the time is over")
  }

  /// The Mac stands still in the middle of a pause, and the page moves the focus only after it.
  static func stalls() {
    let kinds: [(String, (FakeApp) -> HelperFailure?)] = [
      ("Return, then a text", { _ = $0.press("return"); return $0.type("abc") }),
      ("Return in a text", { $0.type("one\nabc") }),
      ("Return and Tab, then a text", { _ = $0.press("return"); _ = $0.press("tab"); return $0.type("abc") }),
      ("Return, a click on no field, then a text", { _ = $0.press("return"); $0.click(nil); return $0.type("abc") }),
    ]
    for (kind, send) in kinds {
      for stall in stride(from: 0.0, to: 0.5, by: 0.02) {
        let app = FakeApp("me")
        let toPassword = { (app: FakeApp) in app.after(0.2) { app.focus = app.password } }
        app.onReturn = { app in
          app.add("\n")
          toPassword(app)
        }
        app.onTab = toPassword
        app.stall = (app.clock + stall, 0.6)
        let failure = send(app)
        app.finish()
        check(
          failure?.code == (kind == "Return in a text" ? "input_failed" : "secure_field") && app.leaked.isEmpty,
          "\(kind), the Mac stands still after \(stall) s: \(failure?.code ?? "ok"), \(app.leaked.count) characters")
      }
    }
    // In the pause that shows whether another field keeps the focus, and in the 3 s of a wait.
    for stall in stride(from: 0.0, to: 0.5, by: 0.02) {
      let app = FakeApp("ber")
      app.onReturn = { $0.hold("Berlin, Germany") }
      app.onTab = { app in
        app.focus = app.other
        app.after(0.2) { app.focus = app.password }
      }
      check(app.press("return") == nil && app.press("tab") == nil, "a suggestion, then Tab")
      app.stall = (app.clock + stall, 0.6)
      let failure = app.type("abc")
      app.finish()
      check(
        failure?.code == "secure_field" && app.leaked.isEmpty && app.moved.isEmpty,
        "the Mac stands still after \(stall) s: \(failure?.code ?? "ok"), \(app.leaked.count) characters")
    }
    let busy = FakeApp("me")
    busy.onReturn = { $0.focus = $0.password }
    busy.busyUntil = busy.clock + 2.5
    check(busy.press("return") == nil, "a Return in a busy page")
    busy.click(nil)
    busy.stall = (busy.clock + 1, 2)
    let refused = busy.type("abc")
    busy.finish()
    check(refused?.code == "secure_field" && busy.leaked.isEmpty, "the Mac stands still in its 3 s: \(refused?.code ?? "ok")")

    // The one second for a text that cannot be read is such a pause as well.
    let unread = FakeApp.drawing()
    unread.onReturn = { app in app.after(0.8) { app.focus = app.password } }
    check(unread.press("return") == nil, "a Return in a field that cannot be read")
    unread.stall = (unread.clock + 0.1, 1.5)
    let failure = unread.type("abc")
    check(failure?.code == "secure_field" && unread.leaked.isEmpty, "then the Mac stands still: \(failure?.code ?? "ok")")

    // The 3 s of a wait that may run out count from the key.
    for (gap, wait) in [(0.0, 3.2...3.4), (2.0, 1.2...1.4), (5.0, 0.2...0.4)] {
      let app = FakeApp("me")
      app.onReturn = { _ in }
      check(app.press("return") == nil, "a Return that shows nothing")
      app.clock += gap
      app.click(nil)
      let begun = app.clock
      check(app.type("abc") == nil && wait.contains(app.sentAt[0] - begun), "a text \(gap) s later: \(app.sentAt[0] - begun)")
    }
  }

  /// Return puts a suggestion in place of the text, and Tab goes to the next field.
  /// An app that does not answer before anything was sent.
  static func unanswered() {
    func silent(_ app: FakeApp, for seconds: Double) {
      app.isSilent = true
      app.busyUntil = app.clock + seconds
    }
    for text in ["abc", "one\nabc", "\nabc"] {
      for seconds in [0.05, 0.6, 2.5] {
        let app = FakeApp("me")
        silent(app, for: seconds)
        let failure = app.type(text)
        app.finish()
        check(failure == nil && app.text == "me" + text, "\(text.debugDescription) after \(seconds) s: \(failure?.code ?? "ok")")

        // From the first look at what the field holds, after the checks at the start. That one waits 0.3 s anyway.
        guard seconds > 0.3 else { continue }
        let later = FakeApp("me")
        later.onLook = { app in
          app.onLook = nil
          silent(app, for: seconds)
        }
        let second = later.type(text)
        later.finish()
        check(
          second == nil && later.text == "me" + text,
          "\(text.debugDescription), silent for \(seconds) s before the first character: \(second?.code ?? "ok")")
      }
    }

    let password = FakeApp("me")
    silent(password, for: 0.6)
    password.after(0) { password.focus = password.password }
    let secret = password.type("abc")
    check(secret?.code == "secure_field" && password.sent.isEmpty, "a password field meanwhile: \(secret?.code ?? "ok")")

    // While what the field holds is looked at again.
    let moving = FakeApp("me")
    moving.onLook = { app in
      if !app.isSilent { return silent(app, for: 0.6) }
      if app.clock >= app.busyUntil { app.focus = app.password }
    }
    let moved = moving.type("abc")
    moving.finish()
    check(moved?.code == "secure_field" && moving.leaked.isEmpty, "a password field after the wait: \(moved?.code ?? "ok")")

    // To another field while that is looked at: all of the text goes where the first piece does.
    for text in ["abc", "one\nabc", "one\ntwo\nabc"] {
      let app = FakeApp("me")
      app.onLook = { app in
        if !app.isSilent { return silent(app, for: 0.6) }
        if app.clock >= app.busyUntil { app.focus = app.other }
      }
      let failure = app.type(text)
      app.finish()
      check(
        failure == nil && app.moved == text && app.text == "me",
        "\(text.debugDescription), another field after the wait: \(failure?.code ?? "ok"), \(app.sent)")
    }

    // Between that look and the check after it, to a field that holds the text already.
    for (isDeaf, code) in [(true, "input_failed"), (false, nil)] {
      let app = FakeApp("me")
      app.isDeaf = isDeaf
      app.moved = "abc"
      app.other.attributes["AXValue"] = "abc"
      app.other.attributes["AXSelectedTextRange"] = NSRange(location: 3, length: 0)
      app.onLook = { app in if !app.isSilent { silent(app, for: 0.6) } }
      app.onLooked = { app in if app.clock >= app.busyUntil { app.focus = app.other } }
      let failure = app.type("abc")
      app.finish()
      check(
        failure?.code == code && app.moved == (isDeaf ? "abc" : "abcabc") && app.text == "me",
        "another field after the look, \(isDeaf ? "deaf" : "typed"): \(failure?.code ?? "ok"), \(app.moved)")
    }

    // To a password field at the same moment, and at the look that follows from a move.
    for isSecond in [false, true] {
      let app = FakeApp("me")
      var looks = 0
      app.onLook = { app in if !app.isSilent { silent(app, for: 0.6) } }
      app.onLooked = { app in
        guard app.clock >= app.busyUntil else { return }
        looks += 1
        app.focus = isSecond && looks == 1 ? app.other : app.password
      }
      let failure = app.type("abc")
      app.finish()
      check(
        failure?.code == "secure_field" && app.leaked.isEmpty && app.sent.isEmpty,
        "a password field after look \(isSecond ? 2 : 1): \(failure?.code ?? "ok")")
    }

    let stopped = FakeApp("me")
    let start = stopped.clock
    silent(stopped, for: 60)
    let stop = stopped.type("abc", Permit(isStopped: { stopped.clock >= start + 0.3 }, secondsLeft: { 9 }))
    check(
      stop?.message == "It was stopped. Nothing was typed." && stopped.sent.isEmpty && stopped.clock < start + 0.32,
      "a stop meanwhile: \(stop?.message ?? "ok") after \(stopped.clock - start) s")

    // One that comes while the app is asked, at the start and before the first piece.
    for isLater in [false, true] {
      let app = FakeApp("me")
      let start = app.clock
      var (isBusy, isStopped) = (!isLater, false)
      let keys = TypingGuard<FakeElement>(now: { app.clock }, pause: { app.clock += $0 }, front: { 1 }) {
        guard isBusy else { return try app.focused() }
        isStopped = true
        throw NoAnswer()
      }
      let permit = Permit(isStopped: { isStopped }, secondsLeft: { 9 })
      let failure = LimitsTests.failure {
        try keys.begin("abc", permit)
        isBusy = true
        try keys.check(beforePiece: "abc", permit)
      }
      check(
        failure?.message == "It was stopped. Nothing was typed." && app.clock == start,
        "a stop during a question: \(failure?.message ?? "ok") after \(app.clock - start) s")
    }

    // Waiting does not help without the permission.
    let still = FakeApp("me")
    let began = still.clock
    let denied = TypingGuard<FakeElement>(now: { still.clock }, pause: { still.clock += $0 }, front: { 1 }) {
      throw HelperFailure(code: "permission_denied", message: "Not allowed.")
    }
    let reason = LimitsTests.failure { try denied.begin("abc") }
    check(
      reason?.code == "permission_denied" && still.clock == began,
      "no permission: \(reason?.code ?? "ok") after \(still.clock - began) s")

    for (left, end) in [(9.0, 3.0), (2.5, 1.5)] {
      let app = FakeApp("me")
      let start = app.clock
      silent(app, for: 60)
      let failure = app.type("abc", Permit(isStopped: { false }, secondsLeft: { start + left - app.clock }))
      check(
        failure?.message == noAnswer.message && app.sent.isEmpty && abs(app.clock - start - end) < 0.05,
        "never an answer, \(left) s left: \(failure?.message ?? "ok") after \(app.clock - start) s")
    }

    // Once a part was sent nothing is asked again.
    let app = FakeApp("me")
    let first = LimitsTests.failure {
      try app.keys.begin("abcdef")
      silent(app, for: 0.6)
      try app.keys.check(beforePiece: "abc")
    }
    app.receive("abc")
    app.keys.sent("abc")
    silent(app, for: 0.6)
    let sentAt = app.clock
    let next = LimitsTests.failure { try app.keys.check(beforePiece: "def") }
    check(
      first == nil && next?.message == noAnswer.message && app.clock == sentAt,
      "between two pieces: \(first?.code ?? "ok"), \(next?.code ?? "ok") after \(app.clock - sentAt) s")

    // The wait takes the time that the lines need.
    let many = FakeApp("me")
    many.onLook = { app in
      app.onLook = nil
      silent(app, for: 2)
    }
    let lines = many.type(Array(repeating: "a", count: 23).joined(separator: "\n"))
    check(lines?.code == "unsupported" && many.sent.isEmpty, "many lines: \(lines?.code ?? "ok"), \(many.sent.count) pieces")

    // The question that is still open comes back late, with the field from before.
    var reads = 0
    let field = FakeApp("me")
    let late = TypingGuard<FakeElement>(
      now: { ProcessInfo.processInfo.systemUptime }, pause: { Thread.sleep(forTimeInterval: $0) }, front: { 1 }
    ) {
      reads += 1
      if reads == 1 {
        let before = try field.focused()
        Thread.sleep(forTimeInterval: 0.8)
        field.focus = field.password
        return before
      }
      return try field.focused()
    }
    let answer = LimitsTests.failure { try late.begin("abc") }
    check(answer?.code == "secure_field" && reads == 2, "a late answer: \(answer?.code ?? "ok"), \(reads) questions")
    // The tests after this need the question to be over.
    while LimitsTests.failure({ try late.begin("abc") })?.message == noAnswer.message { Thread.sleep(forTimeInterval: 0.01) }
  }

  static func suggestions() {
    let app = FakeApp("ber")
    app.onReturn = { $0.hold("Berlin, Germany") }
    app.onTab = { $0.focus = $0.other }
    check(app.press("return") == nil && app.press("down") == nil && app.press("tab") == nil, "a suggestion, then Tab")
    check(app.type("two") == nil && app.moved == "two" && app.text == "Berlin, Germany", "and the next field is typed into")

    let stays = FakeApp("ber")
    stays.onReturn = app.onReturn
    stays.onTab = { _ in }
    check(stays.press("return") == nil && stays.press("tab") == nil && stays.type("x")?.code == "input_failed", "not when Tab went nowhere")

    // Another field can be the work of the key before, with this one still to come.
    for (delay, isPassword) in [(0.1, true), (0.2, true), (0.2, false)] {
      let late = FakeApp("ber")
      late.onReturn = app.onReturn
      late.onTab = { app in
        app.focus = app.other
        app.after(delay) { app.focus = isPassword ? app.password : app.button }
      }
      check(late.press("return") == nil && late.press("tab") == nil, "a suggestion, then Tab")
      let begun = late.clock
      let failure = late.type("x")
      late.finish()
      check(late.leaked.isEmpty && late.moved.isEmpty, "a focus that goes on after \(delay) is waited for")
      check(isPassword ? failure?.code == "secure_field" : late.clock - 5 - begun > 0.45, "until it stays: \(String(describing: failure))")
    }
    let restless = FakeApp("ber")
    restless.onReturn = app.onReturn
    func swap(_ app: FakeApp) {
      app.focus = FakeElement("AXButton", "Next", [:])
      app.after(0.1) { swap(app) }
    }
    restless.onTab = { swap($0) }
    check(restless.press("return") == nil && restless.press("tab") == nil, "a suggestion, then Tab")
    let begun = restless.clock
    check(restless.type("x")?.code == "input_failed" && restless.clock - begun < 4.5, "one that never stays is refused in time")
  }

  /// The text of a field that cannot be read matters only to what follows a line break.
  static func unread() {
    for page in [true, false] {
      let app = FakeApp("", page: page)
      app.city.silentAbout = ["AXNumberOfCharacters"]
      let failure = app.type("a text without a break")
      check(app.text == "a text without a break" && failure?.code == "outcome_unknown", "typed, but not seen: \(String(describing: failure))")
      let lines = FakeApp("", page: page)
      lines.city.silentAbout = ["AXNumberOfCharacters"]
      check(lines.type("\ntwo")?.code == "input_failed" && lines.sent == ["\n"], "a text with a line break ends there")
      let tab = FakeApp("", page: page)
      tab.city.silentAbout = ["AXNumberOfCharacters"]
      check(tab.press("tab") == nil && tab.press("x") == nil, "Tab to another field shows itself")
      let secret = FakeApp("", page: page)
      secret.focus = secret.password
      secret.password.silentAbout = ["AXNumberOfCharacters"]
      check(secret.type("one")?.code == "secure_field" && secret.sent.isEmpty, "a password field stays one")

      // The keyboard goes elsewhere while the text is read: before a key, and before the line after a Return.
      for (isKey, toPassword) in [(true, true), (false, true), (false, false)] {
        let slow = FakeApp("", page: page)
        // The reads until the pause after the Return is over leave it where it is.
        var moves = isKey ? 0 : Double.infinity
        slow.onReturn = { app in
          app.add("\n")
          moves = app.clock + 0.2
        }
        slow.city.onRead = { [unowned slow] names in
          if names.contains("AXValue"), slow.clock >= moves { slow.focus = toPassword ? slow.password : slow.other }
        }
        let failure = isKey ? slow.press("return") : slow.type("\ntwo")
        slow.finish()
        check(slow.leaked.isEmpty && slow.moved.isEmpty && slow.sent == (isKey ? [] : ["\n"])
          && failure?.code == (isKey ? "secure_field" : "input_failed"),
          "moved during a read, key \(isKey), password \(toPassword): \(String(describing: failure)), sent \(slow.sent)")
      }
    }
  }

  /// An editor in a page that keeps its last line open with a line break of its own.
  static func openLines() {
    for isBehind in [false, true] {
      for isLate in [false, true] {
        let app = FakeApp()
        app.isBehindFiller = isBehind
        app.onReturn = { app in
          guard isLate else { return app.addOpenLine() }
          app.add("\n")
          app.after(0.1) { app.hold(String(app.text.dropLast())); app.addOpenLine() }
        }
        let failure = app.type("one\ntwo\nthree")
        check(failure == nil && app.text == "one\ntwo\nthree", "\(app.text.debugDescription), \(String(describing: failure))")
        check(app.type("\n") == nil && app.type("four") == nil && app.text == "one\ntwo\nthree\nfour", "and in requests of their own")
      }
    }
  }

  /// Chromium leaves that line break of the editor's own out, and tells the caret before the one that was typed.
  static func openLinesInChromium() {
    for isLate in [false, true] {
      let app = FakeApp()
      app.onReturn = { app in
        app.add("\n")
        let tell = { app.hold(app.text, at: NSRange(location: app.text.utf16.count - 1, length: 0)) }
        if isLate { app.after(0.1, tell) } else { tell() }
      }
      app.isToldBefore = true
      let failure = app.type("one\ntwo\nthree")
      check(failure == nil && app.text == "one\ntwo\nthree", "\(app.text.debugDescription), \(String(describing: failure))")
      check(app.type("\n") == nil && app.type("four") == nil && app.text == "one\ntwo\nthree\nfour", "and in requests of their own")
    }
  }

  /// Editors in a page that begin the next line themselves.
  static func startedLines() {
    for start in ["  ", "- ", "\t"] {
      for tail in ["", "\nend"] {
        for delay in [0, 0.1, 0.2] {
          let app = FakeApp()
          app.hold(tail, at: NSRange(location: 0, length: 0))
          app.onReturn = { app in
            guard delay > 0 else { return app.add("\n" + start) }
            app.add("\n")
            app.after(delay) { app.add(start) }
          }
          let failure = app.type("one\ntwo\nthree")
          let about = "a line begun with \(start.debugDescription) after \(delay), before \(tail.debugDescription)"
          check(failure == nil && app.text == "one\n\(start)two\n\(start)three\(tail)", "\(about): \(app.text.debugDescription) \(String(describing: failure))")
          check(app.type("\n") == nil && app.type("four") == nil && app.text.hasSuffix("three\n\(start)four\(tail)"), "\(about), in requests of their own")
        }
      }
    }
    // What came after the first look gets the whole pause again: the keyboard can still move.
    for (name, end) in [("moved", { $0.focus = $0.password }), ("cleared", { $0.hold("") })] as [(String, (FakeApp) -> Void)] {
      let late = FakeApp()
      late.onReturn = { app in
        app.add("\n")
        app.after(0.2) { app.add("  ") }
        app.after(0.4) { end(app) }
      }
      check(late.type("one\ntwo")?.code == "input_failed" && late.sent == ["one", "\n"] && late.leaked.isEmpty, "then \(name): \(late.sent)")
    }
    let restless = FakeApp()
    func grow(_ app: FakeApp) {
      app.add(app.text.count < 8 ? " " : "")
      if app.text.count >= 8 { app.hold("one\n") }
      app.after(0.1) { grow(app) }
    }
    restless.onReturn = { app in app.add("\n"); grow(app) }
    let begun = restless.clock
    check(restless.type("one\ntwo")?.code == "input_failed" && restless.sent == ["one", "\n"], "a line that never stays")
    check(restless.clock - begun < 4.6, "is refused in time: \(restless.clock - begun)")
  }

  /// Apps that are no browser and tell nothing about the text they draw.
  static func drawnTexts() {
    let app = FakeApp.drawing()
    var begun = app.clock
    let failure = app.type("one\ntwo\nthree")
    check(app.text == "one\ntwo\nthree" && failure?.code == "outcome_unknown", "typed, but not seen: \(app.text.debugDescription)")
    check((5..<6.5).contains(app.clock - begun), "with a second for every line: \(app.clock - begun)")
    check(app.press("return") == nil && app.type("four")?.code == "outcome_unknown" && app.text.hasSuffix("\nfour"), "and after a Return")
    check(app.type("a" + String(repeating: "\n", count: 7) + "b")?.code == "unsupported", "more than fits is not begun")
    for (page, browser) in [(true, true), (false, false)] {
      let strict = FakeApp.drawing(page: page, browser: browser)
      check(strict.type("one\ntwo")?.code == "outcome_unknown" && strict.sent == ["one"], "page \(page), browser \(browser): stops after a line")
      check(strict.type("\ntwo")?.code == "input_failed" && strict.sent == ["one", "\n"], "or after the Return")
    }
    for (name, end) in [("password", { $0.focus = $0.password }), ("other", { $0.focus = $0.other }), ("page", { $0.focus = $0.page })]
      as [(String, (FakeApp) -> Void)]
    {
      for delay in [0, 0.5, 0.95] {
        let moved = FakeApp.drawing()
        moved.onReturn = { app in app.after(delay) { end(app) } }
        begun = moved.clock
        check(moved.type("one\ntwo")?.code == "input_failed" && moved.sent == ["one", "\n"], "to \(name) after \(delay): \(moved.sent)")
        moved.finish()
        check(moved.leaked.isEmpty && moved.moved.isEmpty, "nothing goes there")
      }
    }
    let left = FakeApp.drawing()
    left.after(0.8) { left.focus = left.button }
    check(left.type("one\ntwo")?.code == "outcome_unknown" && left.sent == ["one"], "no Return into something else")
    // One that tells its text is held to it.
    let told = FakeApp()
    told.isInBrowser = false
    told.onReturn = { $0.hold("") }
    check(told.type("one\ntwo")?.code == "input_failed" && told.sent == ["one", "\n"], "a text that can be read has to be right")
  }

  /// Space presses the button that has the keys.
  static func spaces() {
    let toPassword = { (app: FakeApp) in app.after(0.22) { app.focus = app.password } }
    for start in [\FakeApp.button, \FakeApp.page] {
      let app = FakeApp()
      app.focus = app[keyPath: start]
      app.onSpace = toPassword
      check(app.press("space") == nil && app.type("x")?.code == "secure_field" && app.leaked.isEmpty, "Space, then a password field")
    }
    for role in ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuItem", "AXPopUpButton", "AXTabGroup"] {
      let typed = FakeApp()
      typed.focus = FakeElement(role, "Button", [:])
      typed.onSpace = { app in app.after(0.1) { app.focus = app.other } }
      let failure = typed.type("a b" + String(repeating: "c", count: 60))
      typed.finish()
      check(failure?.code == "input_failed" && typed.moved.isEmpty && typed.sent.count == 1, "within a text it ends that: \(typed.sent)")
    }
    // What is typed there is for the app, and it opens an editor or draws the text itself.
    let report = "Quarterly revenue report for the board"
    for role in ["AXCell", "AXGroup", "AXWindow", "AXWebArea", "AXLayoutArea", "AXImage", "AXTable"] {
      for opens in [true, false] {
        let app = FakeApp()
        app.focus = FakeElement(role, "Sheet", [:])
        var drawn = ""
        app.onOther = { app, piece in
          if opens { app.focus = app.other }
          if opens { app.add(piece) } else { drawn += piece }
        }
        let failure = app.type(report)
        app.finish()
        // Whether it arrived is not known where nothing shows it.
        check(failure?.code == (opens ? nil : "outcome_unknown"), "\(role): \(failure?.code ?? "ok")")
        check((opens ? app.moved : drawn) == report, "\(role) takes the whole text: \(app.sent)")
        let took = (app.sentAt.last ?? 0) - (app.sentAt.first ?? 0)
        check(app.sentAt.count > 1 && took < 0.05, "\(role) without a pause between its pieces: \(took)")
      }
    }
    let silent = FakeApp()
    silent.focus = silent.button
    check(silent.press("space") == nil, "Space on a button")
    silent.focus = nil
    check(silent.press("x")?.code == "input_failed", "Space, and then nothing is told")
    let player = FakeApp()
    player.focus = nil
    check((1...3).allSatisfy { _ in player.press("space") == nil }, "Space in an app that names nothing, as a player")
    let field = FakeApp("a")
    field.onSpace = { _ in }
    let begun = field.clock
    check(field.press("space") == nil && field.press("b") == nil && field.clock - begun < 0.25, "in a text field it is a character")
    check(field.type("c d") == nil && field.text == "a bc d", "also in a text: \(field.text)")
  }

  static func browsers() {
    func info(_ schemes: String...) -> [String: Any] { ["CFBundleURLTypes": [["CFBundleURLSchemes": schemes]]] }
    for (id, facts, isOne) in [
      ("com.google.Chrome", info("http", "https"), true), ("ai.perplexity.comet", info("HTTPS"), true),
      ("com.apple.SafariTechnologyPreview", [:], true), ("com.apple.Safari.WebApp.1", info("x"), true),
      ("com.google.Chrome.app.abc", ["CrAppModeShortcutID": "abc"], true), ("com.openai.codex", info("codex"), false),
      ("test.app", ["CFBundleName": "Test"], false), ("test.app", [:], true), ("test.app", nil, true), (nil, info("codex"), true),
    ] as [(String?, [String: Any]?, Bool)] {
      check(isBrowserApp(id, facts) == isOne, "browser: \(String(describing: id)) \(String(describing: facts))")
    }
  }

  static func requests() {
    let app = FakeApp()
    check(app.type("one\n") == nil && app.type("two\n") == nil && app.type("three") == nil && app.text == "one\ntwo\nthree",
          "lines in requests of their own")
    let form = FakeApp()
    // The text ends in another field than it began in, so whether all of it arrived is not known.
    check(form.type("one\ttwo")?.code == "outcome_unknown" && form.text == "one" && form.moved == "two",
          "a Tab to the next field")
    check(form.press("tab") == nil && form.type("x")?.code == "secure_field" && form.leaked.isEmpty, "and to a password field")

    let quick = FakeApp()
    quick.busyUntil = quick.clock + 1.5
    check(quick.press("tab") == nil && quick.press("tab") == nil, "a key that only moves the focus goes ahead")
    check(quick.type("x") != nil, "but the first Tab is not taken for the second")
    quick.finish()
    check(quick.leaked.isEmpty, "Tab, Tab, text")

    let sent = FakeApp()
    sent.onReturn = { $0.hold("") }
    check(sent.type("hello\n") == nil, "a message that is sent by Return")
    check(sent.type("next")?.code == "input_failed" && sent.text.isEmpty, "the next one waits for a click")
    sent.click(sent.city)
    check(sent.type("next") == nil && sent.text == "next", "and is typed after it")

    let lost = FakeApp()
    lost.onReturn = { _ in }
    check(lost.press("return") == nil && lost.press("escape") == nil, "Escape goes ahead")
    let begun = lost.clock
    check(lost.press("a")?.code == "input_failed" && lost.clock == begun, "and what is lost is not waited for again")
    check(lost.keys.mayPressEscape(), "which leaves the Escape of a stop alone")
  }

  static func clicks() {
    let app = FakeApp()
    app.busyUntil = app.clock + 1
    app.click(app.other)
    let begun = app.clock
    check(app.type("abc") == nil && app.moved == "abc" && app.text.isEmpty, "text waits for the clicked field")
    check(app.clock - begun > 2, "and longer after a slow click")

    let never = FakeApp()
    never.onClick = { _ in }
    never.click(never.other)
    let failure = never.type("abc")
    check(failure?.code == "input_failed" && never.sent.isEmpty, "a field that does not take the keys")
    check(failure?.message.contains("Part of") == false, "with nothing typed")
    check(never.press("tab") == nil, "a Tab is a way out")

    let secret = FakeApp()
    secret.busyUntil = secret.clock + 1
    secret.onClick = { $0.focus = $0.password }
    secret.click(secret.other)
    check(secret.type("abc")?.code == "secure_field" && secret.leaked.isEmpty, "a click that ends in a password field")

    let same = FakeApp("a")
    same.click(same.city)
    let before = same.clock
    check(same.type("b") == nil && same.text == "ab" && same.clock - before < 1.1, "a click in the field that has the keys")
    let button = FakeApp()
    button.click(nil)
    check(button.type("a") == nil && button.text == "a", "a click on no field has only the pause")
    let swapped = FakeApp()
    let old = FakeElement("AXTextField", "Old", [:])
    swapped.onClick = { $0.focus = $0.other }
    swapped.click(old, now: { swapped.other })
    check(swapped.type("a") == nil && swapped.moved == "a", "a page can put another field in its place")
    let inner = FakeElement("AXTextField", "Inner", [:])
    inner.attributes["AXParent"] = FakeElement("AXGroup", "", [:], children: [])
    (inner.attributes["AXParent"] as? FakeElement)?.attributes["AXParent"] = swapped.other
    swapped.click(inner, now: { nil })
    check(swapped.type("b") == nil && swapped.moved == "ab", "or have one inside another")
  }

  static func clickedFields() throws {
    let text = FakeElement("AXStaticText", "x", [:])
    let field = FakeElement("AXTextField", "", [:], children: [text])
    check(try textField(at: text, isInPage: true) == field, "the text of a field is in it")
    check(try textField(at: FakeElement("AXButton", "x", [:]), isInPage: true) == nil, "a button is none")
    check(try textField(at: FakeElement?.none, isInPage: false) == nil, "nor is nothing")
    _ = FakeElement("AXRow", "", [:], children: [FakeElement("AXCell", "", [:], children: [field])])
    let cell = field.attributes["AXParent"] as? FakeElement
    check(try cell != nil && textField(at: text, isInPage: false) == nil, "a name in a list of files is not for typing")
    check(try textField(at: text, isInPage: true) == field, "in a page it is")
  }
}

extension FakeApp {
  static func typed(_ app: FakeApp, _ text: String) -> Bool {
    app.click(app.city)
    app.onClick = { _ in }
    return app.type(text) == nil
  }
}
