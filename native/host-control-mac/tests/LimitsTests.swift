// What ends or refuses an action: a stop, the end of its time, a click on something the app does not
// tell about, and files and keys that do more than they say.

import CoreFoundation
import Foundation

enum LimitsTests {
  typealias Focus = KeyFocus<FakeElement>

  static func check(_ condition: Bool, _ message: @autoclosure () -> String) { ProtocolTests.check(condition, message()) }
  static func failure(_ body: () throws -> Void) -> HelperFailure? { SafetyTests.failure(body) }
  static func code(_ body: () throws -> Void) -> String? { HandsTests.code(body) }

  static func run() throws {
    permits()
    actions()
    try clickTargets()
    pressedControls()
    escapes()
    doubts()
    busy()
    keys()
    deliveries()
    processes()
    try files()
    openers()
    try pages()
  }

  // MARK: Stop and time

  static func permits() {
    let stops = StopCount()
    var left = 9.0
    let early = stops.permit { left }
    check(!early.isOver && failure { try early.check() } == nil, "nothing stopped it")
    stops.stop()
    let late = stops.permit { left }
    check(failure { try early.check() }?.message == "It was stopped. Nothing was done.", "a stop ends what came before it")
    check(failure { try early.check() }?.code == "input_failed", "with the code that may stop partway")
    check(!late.isOver, "and not what comes after it")
    left = 0.5
    check(failure { try late.check() } == nil, "there is still time")
    check(failure { try late.check(leaving: 1) }?.message == "It took too long. Nothing was done.", "but not enough to see what came of it")
    left = 0
    check(late.isOver && late.refusal() == "It took too long.", "the time is over")
  }

  /// Every operation by name asks right before it sends.
  static func actions() {
    let endings: [(String, () -> Permit)] = [
      ("stopped", { Permit(isStopped: { true }, secondsLeft: { 9 }) }),
      ("too late", { Permit(isStopped: { false }, secondsLeft: { 0 }) }),
    ]
    for (why, over) in endings {
      let field = FakeElement.field("City", "Rome")
      field.actions = ["AXPress"]
      let city = ExpectedElement(role: .textField, name: "City")
      for action in [ElementAction.press, .focus] {
        let refused = code { _ = try act(on: Listed(element: field), city, action, permit: over(), pause: { _ in }) }
        check(refused == "input_failed" && field.performed.isEmpty && field.attributes["AXFocused"] == nil, "\(action), \(why)")
      }
      let set = code {
        _ = try setFieldText(of: Listed(element: field), city, expected: "Rome", text: "Oslo", permit: over(), pause: { _ in })
      }
      check(set == "input_failed" && field.attributes["AXValue"] as? String == "Rome", "text of a field, \(why)")
    }

    // The app takes something else than it was given, and the owner stops everything before it is put back.
    let stops = StopCount()
    let field = FakeElement.field("City", "Rome")
    var writes = 0
    field.onSet = { field, name, _ in
      guard name == "AXValue" else { return .done }
      writes += 1
      field.attributes["AXValue"] = "OSL"
      stops.stop()
      return .done
    }
    let left = code {
      _ = try setFieldText(
        of: Listed(element: field), ExpectedElement(role: .textField, name: "City"), expected: "Rome", text: "Oslo",
        permit: stops.permit { 9 }, pause: { _ in })
    }
    check(left == "outcome_unknown" && writes == 1, "after a stop nothing is written, not even the old text")

    // One that is stopped while it waits does not go on waiting.
    var clock = 0.0
    let keys = TypingGuard<FakeElement>(now: { clock }, pause: { clock += $0 }, front: { 1 }) { Focus() }
    keys.clicked(app: 2, from: 1)
    let permit = Permit(isStopped: { clock > 0.05 }, secondsLeft: { 9 })
    check(failure { try keys.settle(permit) } == nil && clock < 0.1, "the wait for a clicked app ends with the stop")
  }

  // MARK: What was clicked

  static func clickTargets() throws {
    let password = FakeElement("AXTextField", "Password", ["AXSubrole": "AXSecureTextField"])
    let inside = FakeElement("AXStaticText", ["AXValue": "x"])
    let field = FakeElement("AXTextField", ["AXTitle": "City"], children: [inside])
    let button = FakeElement.button("Go")
    let empty = FakeElement("AXGroup")
    _ = FakeElement("AXWebArea", [:], children: [password, field, button, empty])
    func target(_ hit: FakeElement?, pages: Bool) -> ClickTarget { clickTarget(hit, showsPages: pages) }
    for pages in [true, false] {
      check(target(password, pages: pages) == .password, "a password field")
      check(target(field, pages: pages) == .field && target(inside, pages: pages) == .field, "a field, and the text in it")
      check(target(button, pages: pages) == .other && target(empty, pages: pages) == .other, "a button, and between things")
    }

    // A browser keeps the elements of its pages to itself until it is asked for them.
    let web = FakeElement("AXWebArea")
    let shell = FakeElement("AXGroup", [:], children: [web])
    _ = FakeElement.window([shell])
    check(target(shell, pages: true) == .unknown && target(web, pages: true) == .unknown, "only what is around a page")
    check(target(nil, pages: true) == .unknown && target(nil, pages: false) == .other, "nothing at all")
    check(target(web, pages: false) == .unknown, "an empty page in an app that is no browser")
    check(target(shell, pages: false) == .other, "an app without pages has nothing to hide")
    button.silent = true
    check(target(button, pages: false) == .unknown, "an app that does not answer")
    check(clickTarget(field, showsPages: false, expired: { true }) == .unknown, "or not in time")

    // Whoever stops it waits for this to end, so nothing more is asked once it is over.
    var deep = FakeElement("AXGroup")
    let bottom = deep
    var all = [deep]
    for _ in 0..<20 {
      deep = FakeElement("AXGroup", [:], children: [deep])
      all.append(deep)
    }
    let questions = { all.reduce(0) { $0 + $1.reads } }
    check(clickTarget(bottom, showsPages: true) == .unknown && questions() > 20, "one that lies deep takes many questions")
    for limit in 0..<4 {
      for node in all { node.reads = 0 }
      check(clickTarget(bottom, showsPages: true, expired: { questions() >= limit }) == .unknown, "stopped after \(limit)")
      check(questions() <= limit, "stopped after \(limit): \(questions()) questions were asked")
    }
  }

  /// All of what a press is on, as the app tells it.
  static func pressedControls() {
    let area = CGRect(x: 100, y: 0, width: 600, height: 40), words = CGRect(x: 120, y: 10, width: 50, height: 20)
    func on(_ role: String, _ more: [String: Any] = [:], children: [FakeElement] = []) -> FakeElement {
      FakeElement(role, "", at: area, more, children: children)
    }
    let label = FakeElement("AXStaticText", "Go", at: words)
    let picture = FakeElement("AXImage", "", at: CGRect(x: 90, y: 5, width: 20, height: 20))
    let button = on("AXButton", children: [FakeElement("AXGroup", "", at: words, children: [label]), picture])
    let window = FakeElement("AXWindow", "", at: CGRect(x: 0, y: 0, width: 1000, height: 1000), children: [button])
    check(pressedControl(button).frame == area, "a button")
    check(pressedControl(label).frame == area, "the words in a button press all of it")
    check(pressedControl(picture).frame == area.union(CGRect(x: 90, y: 5, width: 20, height: 20)), "a picture that sticks out of it")
    check(pressedControl(window).frame == nil, "a window is no control")
    check(pressedControl(on("AXSlider")).frame == area, "whatever else has the pointer on it")
    check(pressedControl(on("AXGroup")).frame == nil, "a group tells nothing")

    // Which of them a drag may leave.
    func isNative(_ hit: FakeElement) -> Bool { pressedControl(hit).isNativeButton }
    func inside(_ role: String, _ content: FakeElement) -> FakeElement {
      _ = FakeElement(role, [:], children: [content])
      return content
    }
    check(isNative(button) && isNative(label) && isNative(picture), "a button in a window, and what is on it")
    for role in ["AXCheckBox", "AXRadioButton", "AXDisclosureTriangle"] {
      check(isNative(inside("AXWindow", on(role))), "\(role) is one, too")
    }
    for role in ["AXSlider", "AXTextArea", "AXCell", "AXImage", "AXLink", "AXPopUpButton", "AXScrollBar", "AXSplitter", "AXGroup"] {
      check(!isNative(inside("AXWindow", on(role))), "\(role) would follow the drag, or is not known not to")
    }
    for (role, kind) in [
      ("AXButton", "AXSortButton"), ("AXRadioButton", "AXTabButton"), ("AXCheckBox", "AXSwitch"), ("AXButton", "AXSomethingNew"),
    ] {
      check(!isNative(inside("AXWindow", on(role, ["AXSubrole": kind]))), "\(kind) can follow, or is not known not to")
    }
    for kind in ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"] {
      check(isNative(inside("AXWindow", on("AXButton", ["AXSubrole": kind]))), "\(kind) does not")
    }
    check(!pressedControl(button, appId: "com.apple.dock").isNativeButton, "what the Dock shows moves along")
    check(pressedControl(button, appId: "com.apple.dock").frame == area, "though it is a control")
    check(pressedControl(button, appId: "com.apple.finder").isNativeButton, "unlike in any other app")
    check(!isNative(inside("AXWindow", on("AXButton", ["AXEnabled": false]))), "a button that is off hands the drag to its window")
    check(isNative(inside("AXWindow", on("AXButton", ["AXEnabled": true]))), "one that is on does not")
    let inRow = on("AXButton"), text = on("AXStaticText")
    _ = inside("AXWindow", on("AXCell", children: [inRow, text]))
    check(isNative(inRow) && !isNative(text), "a button in a row, but not the row")
    func deep(_ content: FakeElement, _ levels: Int) -> FakeElement {
      (0..<levels).reduce(content) { inner, _ in FakeElement("AXGroup", [:], children: [inner]) }
    }
    let far = on("AXButton"), page = on("AXButton"), lost = on("AXButton")
    _ = inside("AXWindow", deep(far, 30))
    _ = inside("AXWindow", deep(FakeElement("AXWebArea", [:], children: [deep(page, 30)]), 3))
    _ = deep(lost, 3)
    check(isNative(far), "one that lies deep")

    // Which are let go of right where they are.
    func ends(_ hit: FakeElement) -> Bool { pressedControl(hit).endsInPlace }
    for (role, slides) in [("AXSlider", true), ("AXValueIndicator", true), ("AXTextArea", false), ("AXTextField", false)] {
      check(ends(inside("AXWindow", on(role))), "\(role) goes by the place of the letting go")
      for around in ["AXRow", "AXCell", "AXLink", "AXButton"] {
        let (listed, below) = (on(role), on(role))
        _ = inside("AXWindow", on(around, children: [listed]))
        check(ends(listed) == slides, "\(role) in \(around): only a click on text does more there")
        _ = inside("AXWindow", on(around, children: [deep(below, 12)]))
        check(ends(below) == slides, "\(role) deep in \(around)")
      }
      let (low, lowest) = (on(role), on(role))
      _ = inside("AXWindow", deep(low, 30))
      check(ends(low), "\(role) that lies deep")
      var asked = 0
      check(!pressedControl(low, expired: { asked += 1; return asked > 20 }).endsInPlace, "\(role), when the way up takes too long")
      _ = inside("AXWindow", deep(lowest, 90))
      check(!ends(lowest), "\(role), when the way up is too long")
    }
    let written = on("AXStaticText"), linked = on("AXStaticText"), field = on("AXTextArea", children: [written])
    _ = inside("AXWindow", field)
    check(ends(written), "the words in a field")
    _ = inside("AXWindow", on("AXTextArea", children: [on("AXLink", children: [linked])]))
    check(!ends(linked), "but not a link in it")
    for role in ["AXButton", "AXStaticText", "AXGroup", "AXCell", "AXSplitter", "AXUnknown"] {
      check(!ends(inside("AXWindow", on(role))), "\(role) is not let go of where it is")
    }
    check(!ends(on("AXSlider")), "not certain without the way up")
    check(!isNative(page), "one in a page goes by where the mouse button comes up, and a page can do anything with a drag")
    check(!isNative(lost), "not certain without the way up to its window")
    var asked = 0
    check(!pressedControl(far, expired: { asked += 1; return asked > 20 }).isNativeButton, "nor when that takes too long")

    label.silent = true
    check(pressedControl(label).frame == nil, "an app that does not answer")
    check(pressedControl(button, expired: { true }).frame == nil, "or not in time")
  }

  /// The Escape that ends a drag on a stop. Nobody asked for it, so it never goes to a password field.
  static func escapes() {
    let city = FakeElement("AXTextField", "City"), page = FakeElement("AXWebArea")
    let password = FakeElement("AXTextField", "Password", ["AXSubrole": "AXSecureTextField"])
    var clock = 0.0
    var focus: FakeElement? = city
    var front: Int32 = 1
    var secureInput = false
    var answers = true
    func start() -> TypingGuard<FakeElement> {
      (focus, front, secureInput, answers) = (city, 1, false, true)
      return TypingGuard(now: { clock }, pause: { clock += $0 }, front: { front }) {
        guard answers else { throw NoAnswer() }
        return Focus(element: try focus.map { try ElementBasics($0) }, processes: [front], secureInput: secureInput)
      }
    }
    var keys = start()
    check(keys.mayPressEscape(), "a text field")
    focus = password
    check(!keys.mayPressEscape() && keys.escapeAnswer() == false, "a password field")
    focus = page
    check(keys.mayPressEscape(), "a page")
    secureInput = true
    check(!keys.mayPressEscape(), "an app that keeps the keys from others")
    keys = start()
    answers = false
    check(!keys.mayPressEscape() && keys.escapeAnswer() == nil, "an app that does not answer")

    let earlier = TypingGuard<FakeElement>.Earlier(element: try? ElementBasics(city))
    for target in [ClickTarget.password, .unknown] {
      keys = start()
      keys.clicked(app: 1, from: 1, on: target, focus: earlier)
      keys.watchClickedApp()
      check(!keys.mayPressEscape(), "\(target): the focus can still move to the password")
      check(keys.escapeAnswer() == nil, "\(target): which is not known yet")
      focus = FakeElement("AXTextField", "Note")
      check(keys.mayPressEscape(), "\(target): it was seen on another field")
    }
    keys = start()
    keys.clicked(app: 2, from: 1, on: .other, focus: earlier)
    check(!keys.mayPressEscape() && keys.escapeAnswer() == nil, "the clicked app is not in front yet")
    front = 2
    keys.watchClickedApp()
    check(keys.mayPressEscape(), "and now it is")
  }

  /// A page that is busy for longer than any wait: the focus stays where it was before the click.
  static func doubts() {
    let city = FakeElement("AXTextField", "City"), note = FakeElement("AXTextArea", "Note")
    let password = FakeElement("AXTextField", "Password", ["AXSubrole": "AXSecureTextField"])
    var clock = 0.0
    var focus: FakeElement? = city
    var front: Int32 = 1
    var keys: TypingGuard<FakeElement>!
    func start() throws -> TypingGuard<FakeElement>.Earlier {
      (focus, front) = (city, 1)
      keys = TypingGuard(now: { clock }, pause: { clock += $0 }, front: { front }) {
        Focus(element: try focus.map { try ElementBasics($0) }, processes: [front])
      }
      return .init(element: try ElementBasics(city))
    }
    func text() -> String? { code { try keys.check() } }
    func key(_ name: String, _ modifiers: [Modifier] = []) -> String? { code { try keys.check(before: name, modifiers) } }
    func click(_ target: ClickTarget, app: Int32? = nil) {
      keys.clicked(app: app, from: front, on: target, focus: focus.flatMap { try? .init(element: ElementBasics($0)) })
    }

    for (target, refusal) in [(ClickTarget.password, "secure_field"), (.unknown, "input_failed")] {
      guard let earlier = try? start() else { return check(false, "a focus to begin with") }
      keys.clicked(app: nil, from: nil, on: target, focus: earlier)
      clock += 5
      check(text() == refusal && key("x") == refusal && key("v", [.meta]) == refusal, "\(target): the old focus is not believed")
      check(key("backspace") == refusal && key("space") == refusal, "\(target): nor for a key that changes a field")
      check((key("tab") == nil) == (target == .unknown), "\(target): a key that writes nothing")
      focus = note
      check(text() == nil, "\(target): the focus is seen on another field")
      focus = city
      check(text() == nil, "\(target): and from then on believed")

      _ = try? start()
      keys.clicked(app: nil, from: nil, on: target, focus: earlier)
      focus = nil
      check(text() == refusal, "\(target): no focus at all proves nothing")
      focus = FakeElement("AXWebArea")
      check(text() == refusal, "\(target): nor does the page around the field")
      focus = password
      check(text() == "secure_field", "\(target): it arrives on the password")

      _ = try? start()
      keys.clicked(app: nil, from: nil, on: target)
      focus = note
      check(text() == refusal, "\(target): without the focus before the click nothing can be compared")
      click(.field)
      check(text() == refusal, "\(target): nor does a click on a text field, which can be a disabled one")
      focus = city
      check(text() == nil, "\(target): but the focus from before that click can be compared with")

      // The page is still busy with the first click, and the second one is on a field that takes no focus.
      for second in [ClickTarget.field, .other] {
        for app in [Int32(1), nil] {
          _ = try? start()
          click(target, app: app)
          clock += 5
          click(second, app: app)
          clock += 5
          check(text() == refusal, "\(target), then \(second): the first click can still arrive")
          focus = password
          check(text() == "secure_field", "\(target), then \(second): and it does")

          _ = try? start()
          click(target, app: app)
          click(second, app: app)
          focus = note
          check(text() == nil, "\(target), then \(second): the focus is seen on another field")

          _ = try? start()
          click(target, app: app)
          focus = password
          click(second, app: app)
          focus = city
          check(text() == nil, "\(target), then \(second): the first click had arrived before the second one")
        }
      }

      _ = try? start()
      click(target, app: 1)
      click(.other, app: 1)
      check(text() == refusal, "\(target): the page can still be busy with the click before this one")
      front = 3
      check(text() == nil, "\(target): another app has the keys")
      front = 1
      check(text() == refusal, "\(target): and then it has them again")
    }
    refusedThenBack()
    _ = try? start()
    click(.other)
    check(text() == nil, "a click on a button leaves the field its focus")
  }

  /// A page that moves the focus from the password back to the field before it, after a refusal.
  static func refusedThenBack() {
    typealias Keys = TypingGuard<FakeElement>
    let city = FakeElement("AXTextField", "City"), page = FakeElement("AXWebArea")
    let password = FakeElement("AXTextField", "Password", ["AXSubrole": "AXSecureTextField"])
    func basics(_ element: FakeElement?) -> ElementBasics<FakeElement>? { element.flatMap { try? ElementBasics($0) } }
    let told = Focus(element: basics(password), processes: [1]), back = Focus(element: basics(city), processes: [1])
    let untold = Focus(element: nil, processes: [1], secureInput: true)
    let silent = Focus(element: basics(page), processes: [1])
    /// The answers to a text, with the focus at each of `seen` in turn after the click.
    func answers(_ target: ClickTarget, _ earlier: Keys.Earlier, app: Int32? = 1, _ seen: [Focus]) -> [String?] {
      var clock = 0.0
      var focus = back
      let keys = Keys(now: { clock }, pause: { clock += $0 }, front: { 1 }) { focus }
      keys.clicked(app: app, from: 1, on: target, focus: earlier)
      return seen.map { next in
        focus = next
        return code { try keys.check() }
      }
    }
    for (target, refusal) in [(ClickTarget.password, "secure_field"), (.unknown, "input_failed")] {
      let before = Keys.Earlier(element: basics(city))
      check(answers(target, before, [back, told, back]) == [refusal, "secure_field", nil], "\(target): seen on the password")
      check(answers(target, before, [untold, back]) == ["secure_field", nil], "\(target): seen by secure input only")
      check(answers(target, .init(element: basics(page)), [silent, untold, silent]) == [refusal, "secure_field", nil],
            "\(target): an app that does not tell about its fields")
      check(answers(target, .init(element: basics(page), secureInput: true), [untold, silent]) == ["secure_field", refusal],
            "\(target): from one password to another nothing is seen to move")
      check(answers(target, before, app: nil, [untold, back]) == ["secure_field", refusal],
            "\(target): the password can be another app's than the one clicked")
      check(answers(target, before, [Focus(element: nil, processes: [2], secureInput: true), back])
              == ["secure_field", refusal], "\(target): or is another app's")

      // Nobody types, but something else is about to move the focus.
      var (clock, focus) = (0.0, told)
      let keys = Keys(now: { clock }, pause: { clock += $0 }, front: { 1 }) { focus }
      keys.clicked(app: nil, from: nil, on: target, focus: before)
      keys.noticeFocus()
      focus = back
      check(code { try keys.check(before: "tab") } == nil, "\(target): noticed without typing")
    }
  }

  // MARK: Waiting

  /// A press by name takes a while to come back, and the app moves the focus before it does.
  static func busy() {
    var clock = 0.0
    var focus = FakeElement("AXTextField", "City")
    let password = FakeElement("AXTextField", "Password", ["AXSubrole": "AXSecureTextField"])
    var ends = 1.0
    var keys: TypingGuard<FakeElement>!
    keys = TypingGuard(now: { clock }, pause: {
      clock += $0
      if clock >= ends { ends = .infinity; focus = password; keys.otherEnds() }
    }, front: { 1 }) { Focus(element: try ElementBasics(focus)) }
    keys.otherBegins()
    check(code { try keys.check() } == "secure_field" && clock >= 1.2, "text waits for the press, and for the focus after it")
    let after = clock
    keys.sent(key: "tab", [])
    check(code { try keys.settle() } == nil && clock > after + 0.19, "every key waits, not only text")
    keys.otherBegins()
    keys.otherBegins()
    keys.otherEnds()
    let begun = clock
    check(failure { try keys.settle(Permit(isStopped: { clock > begun + 1 }, secondsLeft: { 9 })) } == nil && clock > begun + 1,
          "one of two is still going on")
  }

  static func keys() {
    func isAccepted(_ key: String) -> Bool {
      let event: [String: Any] = ["type": "key", "key": key, "modifiers": [String](), "action": "press"]
      if case .success = parseRequest(encodeLine(["id": 1, "op": "input", "event": event])!).request { return true }
      return false
    }
    for key in ["\t", "\n", "\r", "\r\n", "\u{1B}", "\u{8}", "\u{7F}", "\u{85}", "\u{2028}", "\u{2029}"] {
      check(!isAccepted(key), "a control character is no key: \(key.unicodeScalars.map(\.value))")
    }
    for key in ["a", "\u{E9}", "\u{1F600}", "tab", "return", "escape", "space"] { check(isAccepted(key), "\(key) is one") }
  }

  // MARK: Answers

  static func deliveries() {
    check(Delivery(error: 0) == .done, "success")
    for error: Int32 in [-25201, -25205, -25206, -25208, -25211] { check(Delivery(error: error) == .refused, "\(error) is a no") }
    for error: Int32 in [-25200, -25202, -25204, -25212, 1] { check(Delivery(error: error) == .unanswered, "\(error) proves nothing") }
  }

  /// A number is given to another process later, also to another start of the same app.
  static func processes() {
    let first = ProcessRef(pid: 7, appId: "com.example.app", startedAt: 1)
    check(first != ProcessRef(pid: 7, appId: "com.example.app", startedAt: 2), "another start is another process")
    let target = ElementTarget(process: ProcessRef(pid: 7, appId: "com.example.app"), snapshot: "s", ref: "e1")
    guard case .element(let changed) = HandsRequest.element(target).replacingProcess({ _ in first }) else {
      return check(false, "it stays the same request")
    }
    check(changed.process == first && changed.snapshot == "s" && changed.ref == "e1", "only the process is replaced")
  }

  // MARK: Files

  static func files() throws {
    let volumes = [("/", true), ("/Volumes/Disk", true), ("/Volumes/Disk/Share", false), ("/Volumes/Server", false)]
      .map { (path: $0.0, isLocal: $0.1) }
    for (path, isLocal) in [
      ("/Users/a/b.txt", true), ("/Volumes/Disk/b.txt", true), ("/Volumes/Disk/Share/b.txt", false),
      ("/Volumes/Server/b.txt", false), ("/volumes/SERVER/b.txt", false), ("/Volumes/Server 2/b.txt", true),
    ] { check(isOnLocalVolume(path, volumes) == isLocal, "\(path)") }
    check(!isOnLocalVolume("/a.txt", []), "without a list nothing is known to be local")

    let manager = FileManager.default
    let real = realpath(manager.temporaryDirectory.path, nil)!
    defer { free(real) }
    let folder = String(cString: real) + "/limits-\(UUID().uuidString)"
    defer { try? manager.removeItem(atPath: folder) }
    try manager.createDirectory(atPath: folder + "/Real", withIntermediateDirectories: true)
    try manager.createSymbolicLink(atPath: folder + "/Link", withDestinationPath: folder + "/Real")
    for (name, mode) in [("a.txt", 0o644), ("mine.txt", 0o744), ("others.txt", 0o645)] {
      check(manager.createFile(atPath: folder + "/Real/" + name, contents: Data(), attributes: [.posixPermissions: mode]), name)
      check(isMarkedToRun(folder + "/Real/" + name) == (mode != 0o644), "\(name) marked to run")
    }
    check(!isMarkedToRun(folder + "/Real"), "a folder is marked too, and does not run")
    check(isMarkedToRun(folder + "/none"), "what cannot be looked at")
    check(checkSteps(folder + "/Real/a.txt") == .plain && checkSteps(folder + "/Real/none.txt") == .missing, "there, and not there")
    check(checkSteps(folder + "/Link/a.txt") == .leadsElsewhere, "through a linked folder")
    check(checkSteps(folder + "/Real/../Real/a.txt") == .leadsElsewhere, "a detour")

    for ending in ["dmg", "iso", "sparseimage", "img", "cdr", "docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "ppsm", "potm", "DOCM"] {
      check(runsOrRedirects("/Users/a/b." + ending), "\(ending) is refused")
    }
    for ending in ["html", "htm", "xhtml", "svg", "docx", "xlsx", "pptx", "csv"] {
      check(!runsOrRedirects("/Users/a/b." + ending), "\(ending) is not")
    }
  }

  static func openers() {
    for id in ["com.apple.Terminal", "com.apple.ScriptEditor2", "org.python.PythonLauncher", "com.googlecode.iterm2",
               "com.apple.JavaLauncher", "dev.warp.Warp-Stable", "com.apple.installer"] {
      check(runsItsFiles(id, roles: ["Editor"]), "\(id) does what a file says")
    }
    check(runsItsFiles("com.example.unheard-of", roles: ["Viewer", "Shell"]), "one that says itself that it is a shell")
    for id in ["com.apple.TextEdit", "com.apple.Preview", "com.apple.Safari", "com.google.Chrome", "com.apple.terminals"] {
      check(!runsItsFiles(id, roles: ["Editor", "Viewer"]), "\(id) does not")
    }
  }

  // MARK: Pages

  static func pages() throws {
    func address(_ pages: [String], browser: Bool, _ document: @escaping () throws -> String?) -> String {
      do {
        return try pageAddress(
          pages.map { try Page(FakeElement("AXWebArea", ["AXURL": $0])) },
          complete: true, isBrowserBased: browser, document: document) ?? "no page"
      } catch { return (error as? HelperFailure)?.code ?? "\(error)" }
    }
    let page = "https://bank.example/pay"
    check(address([page], browser: false) { nil } == page, "an app that never names a document")
    check(address([page], browser: true) { nil } == "unsupported", "a browser does, so one that did not cannot be told")
    check(address([page], browser: true) { page } == page, "and with it the page is known")
    check(address([page], browser: false) { throw NoAnswer() } != page, "a document that cannot be read is no missing one")
  }
}
