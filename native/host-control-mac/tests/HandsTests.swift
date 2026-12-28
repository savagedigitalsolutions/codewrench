// Working by name against the shared fixtures and against a made-up screen.

import CoreFoundation
import Foundation

/// An element of a made-up screen. It records what was asked of it.
final class FakeElement: ScreenElement {
  var attributes: [String: Any]
  var settable: Set<String> = []
  var actions: [String] = []
  var asked: Set<String> = []
  /// How many questions it was asked.
  var reads = 0
  var performed: [String] = []
  var gone = false
  /// Its app keeps the keys from others.
  var secureInput = false
  var silent = false
  /// Answers other questions, but not these: "actions", "settable", "text" or the name of
  /// an attribute.
  var silentAbout: Set<String> = []
  /// What happens while it is asked for these attributes.
  var onRead: (([String]) -> Void)?
  /// What happens on a write. By default the field takes it.
  var onSet: ((FakeElement, String, Any) -> Delivery)?
  var onPerform: ((FakeElement) -> Delivery)?

  init(_ role: String, _ title: String = "", at frame: CGRect = CGRect(x: 10, y: 10, width: 50, height: 20),
       _ more: [String: Any] = [:], children: [FakeElement] = []) {
    attributes = ["AXRole": role, "AXPosition": frame.origin, "AXSize": frame.size, "AXChildren": children]
    if !title.isEmpty { attributes["AXTitle"] = title }
    attributes.merge(more) { $1 }
    for child in children { child.attributes["AXParent"] = self }
  }

  convenience init(_ role: String, _ more: [String: Any], children: [FakeElement] = []) {
    self.init(role, "", more, children: children)
  }

  static func == (left: FakeElement, right: FakeElement) -> Bool { left === right }

  func read(_ names: [String]) throws -> [String: Any] {
    reads += 1
    onRead?(names)
    if gone { throw ElementGone() }
    if silent || !silentAbout.isDisjoint(with: names) { throw NoAnswer() }
    asked.formUnion(names)
    return attributes.filter { names.contains($0.key) }
  }
  func actionNames() throws -> [String] {
    if silentAbout.contains("actions") { throw NoAnswer() }
    return actions
  }
  func isSettable(_ name: String) throws -> Bool {
    if silentAbout.contains("settable") { throw NoAnswer() }
    return settable.contains(name)
  }
  func text(first length: Int) throws -> String? {
    if silentAbout.contains("text") { throw NoAnswer() }
    asked.insert("text")
    return (attributes["AXValue"] as? String).map { String($0.prefix(length)) }
  }
  func perform(_ action: String) -> Delivery {
    performed.append(action)
    return onPerform?(self) ?? .done
  }
  func isInSecureInput() -> Bool { secureInput }
  /// What a key does to it: the text replaces the selection and the caret ends up behind it.
  func insert(_ text: String) {
    let value = attributes["AXValue"] as? NSString
    let range = attributes["AXSelectedTextRange"] as? NSRange ?? NSRange(location: value?.length ?? 0, length: 0)
    attributes["AXValue"] = value?.replacingCharacters(in: range, with: text)
    if attributes["AXSelectedTextRange"] != nil {
      attributes["AXSelectedTextRange"] = NSRange(location: range.location + text.utf16.count, length: 0)
    }
  }
  func set(_ name: String, to value: Any) -> Delivery {
    performed.append("set \(name)")
    if let onSet { return onSet(self, name, value) }
    attributes[name] = value
    return .done
  }

  static func field(_ title: String, _ value: String, _ more: [String: Any] = [:]) -> FakeElement {
    let field = FakeElement("AXTextField", title, more.merging(["AXValue": value]) { $1 })
    field.settable = ["AXValue", "AXFocused"]
    return field
  }
  static func button(_ title: String, at frame: CGRect = CGRect(x: 10, y: 10, width: 50, height: 20)) -> FakeElement {
    let button = FakeElement("AXButton", title, at: frame)
    button.actions = ["AXPress"]
    return button
  }
  static func window(_ children: [FakeElement]) -> FakeElement {
    FakeElement("AXWindow", "Window", at: CGRect(x: 0, y: 0, width: 400, height: 300), children: children)
  }
}

enum HandsTests {
  static func check(_ condition: Bool, _ message: @autoclosure () -> String) {
    ProtocolTests.check(condition, message())
  }

  /// The error code of `body`, or nil when it went through.
  static func code(_ body: () throws -> Void) -> String? {
    do { try body() } catch let failure as HelperFailure { return failure.code } catch { return "\(error)" }
    return nil
  }

  static func listing(_ root: FakeElement, query: String? = nil, max: Int = elementsLimit) throws -> [[String: Any]] {
    let found = try walk([root], valueLimit: query == nil ? listedValueLimit : fieldLimit)
    let listing = choose(found, query: query, max: max)
    return encodeListing(listing, snapshot: "s", title: nil, address: nil)["elements"] as! [[String: Any]]
  }
  static func names(_ elements: [[String: Any]]) -> [String] { elements.map { $0["name"] as! String } }

  static func run(_ fixtures: [String: Any]) throws {
    let hands = fixtures["hands"] as! [String: Any]
    requests(hands)
    addressRequests()
    try answers(hands)
    try passwords()
    try listings()
    try linkSchemes()
    try sharedLinks(hands["details"] as! [String: Any])
    try limits()
    try acting()
    try writing()
    try menus()
    try addresses()
    try snapshots()
    try SafetyTests.run()
    try LimitsTests.run()
    try TypingTests.run()
  }

  static func requests(_ hands: [String: Any]) {
    for (name, accepted) in [("requests", true), ("rejected", false)] {
      let all = hands[name] as! [[String: Any]]
      check(!all.isEmpty, "\(name) has fixtures")
      for request in all {
        let parsed = parseRequest(encodeLine(request)!)
        check(parsed.id == request["id"] as? Int, "\(name) \(request["id"]!) keeps its id")
        if case .success = parsed.request { check(accepted, "\(name) \(request["id"]!) was accepted") }
        else { check(!accepted, "\(name) \(request["id"]!) was rejected") }
      }
    }
  }

  static func addressRequests() {
    func window(_ more: [String: Any]) -> String? {
      let request = ["id": 1, "op": "pageAddress", "pid": 77, "appId": "a"].merging(more) { $1 }
      switch parseRequest(encodeLine(request)!).request {
      case .success(.hands(.pageAddress(_, let id))): return id ?? "front"
      default: return nil
      }
    }
    check(window([:]) == "front" && window(["windowId": "w9"]) == "w9", "an address is asked of one window")
    check(window(["windowId": ""]) == nil && window(["windowId": 9]) == nil, "an unusable id is not the front one")
  }

  static func facts(_ element: [String: Any]) -> ElementFacts? {
    guard let role = ElementRole(rawValue: element["role"] as! String) else { return nil }
    let box = element["bounds"] as! [String: Any]
    func side(_ key: String) -> Double { number(box[key])! }
    return ElementFacts(
      role: role, name: element["name"] as! String,
      bounds: Bounds(CGRect(x: side("x"), y: side("y"), width: side("width"), height: side("height"))),
      enabled: flag(element["enabled"])!, focused: flag(element["focused"])!, checked: flag(element["checked"]),
      selected: flag(element["selected"]), expanded: flag(element["expanded"]),
      secure: flag(element["secure"]) ?? false, value: element["value"] as? String,
      valueLength: number(element["valueLength"]).map { Int($0) },
      actions: (element["actions"] as! [String]).compactMap(ElementAction.init(rawValue:)),
      linkScheme: element["linkScheme"] as? String)
  }

  static func answers(_ hands: [String: Any]) throws {
    func same(_ left: [String: Any], _ right: [String: Any]) -> Bool {
      func line(_ object: [String: Any]) -> Data? {
        try? JSONSerialization.data(withJSONObject: object, options: .sortedKeys)
      }
      return line(left) == line(right)
    }
    func roundTrip(_ element: [String: Any]) -> [String: Any]? {
      facts(element).map { $0.encoded(ref: element["ref"] as! String, parent: element["parent"] as? String) }
    }
    func elements(_ line: [String: Any]) -> [[String: Any]] {
      let result = line["result"] as! [String: Any]
      switch line["op"] as! String {
      case "element", "setText": return [result]
      case "act": return [result["element"] as? [String: Any]].compactMap { $0 }
      case "elements": return result["elements"] as! [[String: Any]]
      default: return []
      }
    }
    var compared = 0
    for line in hands["answers"] as! [[String: Any]] {
      for element in elements(line) {
        compared += 1
        check(roundTrip(element).map { same($0, element) } ?? false, "\(line["op"]!) \(element["ref"]!) encodes the same")
      }
    }
    check(compared >= 5, "elements were compared")
    for line in hands["rejectedAnswers"] as! [[String: Any]] {
      let refused = elements(line)
      if line["op"] as! String == "elements" {
        // Too long a value: the listing cuts it.
        let walked = Walk(candidates: refused.map {
          Candidate(element: FakeElement("AXTextField"), context: ElementContext(), facts: facts($0)!, parent: nil)
        })
        let listed = encodeListing(choose(walked, query: nil, max: 400), snapshot: "s", title: nil, address: nil)
        for element in listed["elements"] as! [[String: Any]] {
          let value = element["value"] as? String ?? ""
          check(value.utf16.count <= listedValueLimit, "listed value is cut")
          check(number(element["valueLength"]).map { Int($0) > value.utf16.count } ?? true, "length only when cut")
        }
      } else {
        for element in refused {
          check(roundTrip(element).map { !same($0, element) } ?? true, "cannot produce: \(line["why"]!)")
        }
      }
    }
  }

  static func passwords() throws {
    let kinds: [[String: Any]] = [
      ["AXSubrole": "AXSecureTextField"], ["AXProtectedContent": true], ["AXDescription": "Password"],
      ["AXPlaceholderValue": "Your PIN"], ["AXSubrole": UnreadableAttribute()],
      ["AXTitleUIElement": FakeElement("AXStaticText", ["AXValue": "Password"])],
    ]
    for (index, kind) in kinds.enumerated() {
      let field = FakeElement.field("", "hunter2", kind)
      field.actions = ["AXShowMenu"]
      field.attributes["AXNumberOfCharacters"] = 7
      field.attributes["AXChildren"] = [FakeElement("AXStaticText", ["AXValue": "hunter2"])]
      let listed = try listing(.window([field]))
      let element = listed.first { $0["role"] as? String == "text_field" }
      check(flag(element?["secure"]) == true, "password kind \(index) is secure")
      check(element?["value"] == nil && element?["valueLength"] == nil, "password kind \(index) has no value")
      check((element?["actions"] as? [String]) == [], "password kind \(index) has no action")
      check(!String(describing: listed).contains("hunter2"), "password kind \(index) does not leak")
      let read = try current(field, ElementContext())
      check(read.secure && read.value == nil, "password kind \(index) is answered, not refused")
      let expect = ExpectedElement(role: .textField, name: read.name)
      for wrong in [expect, ExpectedElement(role: .button, name: "x")] {
        check(code { _ = try act(on: Listed(element: field), wrong, .focus, pause: { _ in }) } == "secure_field",
              "password kind \(index) act")
        check(code { _ = try setFieldText(of: Listed(element: field), wrong, expected: "x", text: "y", pause: { _ in }) }
              == "secure_field", "password kind \(index) set")
      }
      check(field.asked.isDisjoint(with: ["AXValue", "AXNumberOfCharacters", "text", "AXChildren"]),
            "password kind \(index) was never asked for its value")
      check(field.performed.isEmpty, "password kind \(index) was left alone")
      check(blocksTyping(KeyFocus(element: try ElementBasics(field))), "no typing in kind \(index)")
    }
  }

  static func linkSchemes() throws {
    let long = String(repeating: "a", count: 32)
    let addresses: [(Any?, String?)] = [
      ("https://example.org/a?b=mailto:c", "https"), ("MailTo:someone@example.org", "mailto"), ("slack://open", "slack"),
      ("web+a-b.2:x", "web+a-b.2"), (long + ":x", long), (long + "a:x", nil), ("/path", nil), ("", nil), (":x", nil),
      ("2a:x", nil), ("/a b:x", nil), ("h\u{e9}:x", nil),
      // The name of a host in front of its port is part of the address.
      ("intranet-host:8443/x", nil), ("intranet-host:8443", nil), ("intranet-host:8443?a", nil), ("intranet-host:8443#a", nil),
      ("tel:911", "tel"), ("TEL:5551234", "tel"), ("tel:+15551234", "tel"), ("sms:5551234?body=x", "sms"), ("callto:911", "callto"),
      ("facetime:911", "facetime"), ("facetime-audio:911", "facetime-audio"), ("iMessage:911", "imessage"),
      ("telephone:911", nil), ("tel.intranet:911", nil),
      ("slack:8443x/1", "slack"), ("slack:/8443", "slack"), ("slack:", "slack"), (7, nil), (UnreadableAttribute(), nil), (nil, nil),
    ]
    for (index, (address, scheme)) in addresses.enumerated() {
      func on(_ role: String) -> FakeElement { FakeElement(role, "There", address.map { ["AXURL": $0] } ?? [:]) }
      let (link, button) = (on("AXLink"), on("AXButton"))
      let listed = try listing(.window([link, button]))
      let found = listed.first { $0["role"] as? String == "link" }
      check(found != nil && found?["linkScheme"] as? String == scheme, "address \(index): \(found?["linkScheme"] ?? "no scheme")")
      check(listed.filter { $0["linkScheme"] != nil }.count == (scheme == nil ? 0 : 1), "address \(index): only on the link")
      check(!String(describing: listed).contains("example.org"), "address \(index): only the scheme is told")
      // The button has the same questions to answer but for the address.
      check(link.reads == button.reads, "address \(index): \(link.reads) questions, \(button.reads) without")
    }
  }

  /// The shared examples of links: every scheme there is told as it is there, and none that is refused.
  static func sharedLinks(_ details: [String: Any]) throws {
    func told(_ address: String) throws -> String? {
      try listing(.window([FakeElement("AXLink", "There", ["AXURL": address])]))
        .first { $0["role"] as? String == "link" }?["linkScheme"] as? String
    }
    var (schemes, refused): ([String], [String]) = ([], [])
    for line in details["answers"] as! [[String: Any]] where line["os"] as! String != "windows" {
      for element in (line["result"] as! [String: Any])["elements"] as! [[String: Any]] {
        let encoded = facts(element)?.encoded(ref: element["ref"] as! String, parent: element["parent"] as? String)
        check(encoded.map { NSDictionary(dictionary: $0) == NSDictionary(dictionary: element) } ?? false,
          "shared \(element["ref"]!) encodes the same")
        guard let scheme = element["linkScheme"] as? String else { continue }
        schemes.append(scheme)
        check(try told(scheme.uppercased() + ":there") == scheme, "shared scheme \(scheme)")
      }
    }
    for line in details["rejectedAnswers"] as! [[String: Any]] {
      guard let scheme = (line["result"] as! [String: Any])["linkScheme"] as? String else { continue }
      refused.append(scheme)
      for address in [scheme, scheme + ":there"] {
        check(try told(address) != scheme, "\(line["why"]!): \(address.debugDescription)")
      }
    }
    check(schemes == ["https", "mailto"] && refused.count == 4, "shared links: \(schemes), \(refused)")
  }

  static func listings() throws {
    let below = FakeElement.button("Below", at: CGRect(x: 10, y: 500, width: 50, height: 20))
    let scrolled = FakeElement.button("Scrolled Away", at: CGRect(x: 10, y: 150, width: 50, height: 20))
    let area = FakeElement(
      "AXScrollArea", at: CGRect(x: 0, y: 0, width: 400, height: 100),
      children: [.button("Inside"), scrolled])
    let closed = FakeElement("AXMenu", at: .zero, children: [FakeElement("AXMenuItem", "Hidden")])
    let field = FakeElement.field("", "Miami", ["AXTitleUIElement": FakeElement("AXStaticText", ["AXValue": "City"])])
    let hint = FakeElement.field("", "", ["AXPlaceholderValue": "Search"])
    let gone = FakeElement.button("Gone")
    gone.gone = true
    let link = FakeElement("AXLink", children: [FakeElement("AXStaticText", ["AXValue": "Read more"])])
    link.actions = ["AXPress"]
    let row = FakeElement("AXRow", ["AXSelected": false], children: [
      FakeElement("AXCell", children: [FakeElement("AXStaticText", ["AXValue": "Report.pdf"])])])
    row.settable = ["AXSelected"]
    let table = FakeElement("AXTable", ["AXVisibleRows": [row]], children: [row, FakeElement("AXRow", "Not in View")])
    let box = FakeElement("AXCheckBox", "Agree", ["AXValue": 1])
    let odd = FakeElement("AXSomethingNew", "Odd", at: CGRect(x: -3.6, y: 2.4, width: 20.5, height: 9.5))
    let window = FakeElement.window(
      [area, below, closed, field, hint, gone, link, table, box, odd, FakeElement("AXGroup")])
    let listed = try listing(window)
    let found = names(listed)
    for name in ["Window", "Inside", "City", "Search", "Read more", "Report.pdf", "Agree", "Odd"] {
      check(found.contains(name), "listed: \(name)")
    }
    for name in ["Below", "Scrolled Away", "Hidden", "Gone", "Not in View", ""] {
      check(name.isEmpty ? listed.allSatisfy { $0["name"] as? String != "" || $0["role"] as? String == "list" }
              : !found.contains(name), "not listed: \(name)")
    }
    func element(_ name: String) -> [String: Any] { listed.first { $0["name"] as? String == name } ?? [:] }
    check(listed.first?["role"] as? String == "window", "the window comes first")
    check(element("City")["value"] as? String == "Miami", "a field's value")
    check(element("City")["parent"] as? String == listed.first?["ref"] as? String, "a field's parent")
    check(flag(element("Agree")["checked"]) == true, "a checked box")
    check(element("Odd")["role"] as? String == "other", "an unknown role")
    check((element("Odd")["bounds"] as? [String: Int]) == ["x": -4, "y": 2, "width": 21, "height": 10], "whole numbers")
    check((element("Report.pdf")["actions"] as? [String])?.contains("select") == true, "a row can be selected")
    check(found.filter { $0 == "Read more" }.count == 1, "a link's text is not repeated")
    check(encodeLine(["elements": listed]) != nil, "a listing can be written")

    check(names(try listing(window, query: "CITY")) == ["City"], "query by name")
    check(names(try listing(window, query: "mia")) == ["City"], "query by value")
    check(try listing(window, query: "city report").isEmpty, "every word in one text")
  }

  static func limits() throws {
    let long = FakeElement.field("Body", "aa" + String(repeating: "é😀", count: 700))
    long.attributes["AXNumberOfCharacters"] = 2_102
    let listed = try listing(.window([long]))[1]
    let value = listed["value"] as! String
    check(value.utf16.count == 999, "a value is cut between characters")
    check(listed["valueLength"] as? Int == 2_102, "and gives its length")
    let whole = try current(long, ElementContext())
    check(whole.value?.utf16.count == 2_102 && whole.valueLength == nil, "read alone it is whole")
    let late = FakeElement.field("Body", String(repeating: "a", count: 5_000) + " needle")
    let match = try listing(.window([late]), query: "needle")
    check(match.count == 1 && (match[0]["value"] as! String).utf16.count == 1_000, "found past the cut, still cut")
    check(match.first?["valueLength"] as? Int == 5_007, "with its length")

    let texts = (1...20).map { FakeElement("AXStaticText", ["AXValue": "Text \($0)"]) }
    let buttons = (1...5).map { FakeElement.button("Button \($0)") }
    let full = choose(try walk([FakeElement.window(texts + buttons)]), query: nil, max: 7)
    check(full.truncated && full.entries.count == 7, "stops at max")
    check(full.entries.filter { $0.candidate.facts.role == .button }.count == 5, "keeps what can be used")
    let words = (1...100).map { _ in FakeElement.field("F", String(repeating: "a", count: 1_000)) }
    let heavy = choose(try walk([FakeElement.window(words)]), query: nil, max: 400)
    let total = heavy.entries.reduce(0) { $0 + $1.candidate.facts.name.utf16.count + ($1.candidate.facts.value?.utf16.count ?? 0) }
    check(heavy.truncated && total <= listedTextLimit && total > 55_000, "stops at the total of text")

    var calls = 0
    let late2 = try walk([FakeElement.window(buttons)], expired: { calls += 1; return calls > 6 })
    check(!late2.complete && late2.candidates.count == 3, "stops when time is up")
    check(choose(late2, query: nil, max: 400).truncated, "and says so")
    buttons[1].silent = true
    buttons[2].silent = true
    let hung = try walk([FakeElement.window(buttons)])
    check(!hung.complete && hung.candidates.count == 2, "stops at an app that hangs")
    let silent = FakeElement.window([])
    silent.silent = true
    check(code { _ = try walk([silent]) } == "NoAnswer()", "a silent window is an error")
    var deep = FakeElement.button("Deep")
    for _ in 0..<4_000 { deep = FakeElement("AXGroup", children: [deep]) }
    check(names(try listing(.window([deep]))).contains("Deep"), "a deep page")
  }

  static func acting() throws {
    let expect = ExpectedElement(role: .button, name: "Save")
    var waited = 0.0
    func press(_ button: FakeElement, _ expect: ExpectedElement = expect, _ action: ElementAction = .press) throws -> ElementFacts? {
      try act(on: Listed(element: button), expect, action, pause: { waited += $0 })
    }
    let save = FakeElement.button("Save")
    check(try press(save)?.name == "Save" && save.performed == ["AXPress"], "press")
    save.attributes["AXTitle"] = "Delete"
    check(code { _ = try press(save) } == "stale_element" && save.performed.count == 1, "a button that changed")
    save.attributes["AXTitle"] = "Save"
    check(code { _ = try press(save, expect, .select) } == "unsupported", "an action it does not offer")
    save.attributes["AXEnabled"] = false
    check(code { _ = try press(save) } == "unsupported" && save.performed.count == 1, "a disabled button")
    save.gone = true
    check(code { _ = try press(save) } == "stale_element", "a button that is gone")

    let close = FakeElement.button("Save")
    close.onPerform = { $0.gone = true; return .done }
    check(try press(close) == nil, "gone after the press")
    let dialog = FakeElement.button("Save")
    dialog.onPerform = { _ in .unanswered }
    check(code { _ = try press(dialog) } == "outcome_unknown" && dialog.performed.count == 1, "no answer: said, and sent once")
    let refuses = FakeElement.button("Save")
    refuses.onPerform = { _ in .refused }
    check(code { _ = try press(refuses) } == "unsupported", "refused by the app")

    let item = FakeElement("AXGroup", "Second")
    let list = FakeElement("AXList", children: [item])
    list.settable = ["AXSelectedChildren"]
    let candidate = try walk([FakeElement.window([list])]).candidates.last!
    check(candidate.facts.role == .listItem && candidate.facts.actions == [.select], "a list item")
    _ = try act(on: Listed(element: item, context: candidate.context), ExpectedElement(role: .listItem, name: "Second"), .select, pause: { _ in })
    check(list.attributes["AXSelectedChildren"] as? [FakeElement] == [item], "is selected through its list")
    check(waited > 0, "waits before reading back")
  }

  static func writing() throws {
    func write(_ field: FakeElement, _ expected: String, _ text: String) throws -> ElementFacts {
      try setFieldText(of: Listed(element: field), ExpectedElement(role: .textField, name: "City"),
                       expected: expected, text: text, pause: { _ in })
    }
    let city = FakeElement.field("City", "Miami")
    check(try write(city, "Miami", "Tampa").value == "Tampa", "sets and reads back")
    check(code { _ = try write(city, "", "Orlando") } == "text_changed", "expects an empty field")
    check(code { _ = try write(city, "Miami", "Orlando") } == "text_changed", "expects another text")
    check(city.attributes["AXValue"] as? String == "Tampa", "nothing was written")
    city.attributes["AXValue"] = "line\r\ncafe\u{301}\n"
    check(try write(city, "line\ncafé", "ok").value == "ok", "line endings and accents")

    let ignores = FakeElement.field("City", "Miami")
    ignores.onSet = { _, _, _ in .done }
    check(code { _ = try write(ignores, "Miami", "Tampa") } == "unsupported", "accepted and ignored")
    let shortens = FakeElement.field("City", "Miami")
    shortens.onSet = { field, name, value in
      field.attributes[name] = String((value as! String).prefix(5))
      return .done
    }
    check(code { _ = try write(shortens, "Miami", "Jacksonville") } == "unsupported", "taken in part")
    check(shortens.attributes["AXValue"] as? String == "Miami", "is put back")
    let breaks = FakeElement.field("City", "Miami")
    breaks.onSet = { field, name, _ in field.attributes[name] = "?"; return .done }
    check(code { _ = try write(breaks, "Miami", "Tampa") } == "outcome_unknown", "not put back is said")
    let reverts = FakeElement.field("City", "Miami")
    var reads = 0
    reverts.onSet = { field, name, value in field.attributes[name] = value; return .done }
    check(code {
      _ = try setFieldText(of: Listed(element: reverts), ExpectedElement(role: .textField, name: "City"),
                           expected: "Miami", text: "Tampa", pause: { _ in
        reads += 1
        if reads == 2 { reverts.attributes["AXValue"] = "Miami" }
      })
    } == "unsupported", "a page that puts its own text back")
    let fixed = FakeElement.field("City", "Miami")
    fixed.settable = []
    check(code { _ = try write(fixed, "Miami", "Tampa") } == "unsupported" && fixed.performed.isEmpty, "read only")
    let huge = FakeElement.field("City", String(repeating: "a", count: fieldLimit + 1))
    check(code { _ = try write(huge, String(repeating: "a", count: fieldLimit), "x") } == "text_changed", "too long")
    let turns = FakeElement.field("City", "Miami")
    turns.onSet = { field, _, _ in field.attributes["AXSubrole"] = "AXSecureTextField"; return .done }
    check(code { _ = try write(turns, "Miami", "Tampa") } == "outcome_unknown", "turned into a password field")
  }

  static func menus() throws {
    let save = FakeElement("AXMenuItem", "Save…")
    let dimmed = FakeElement("AXMenuItem", "Undo", ["AXEnabled": false])
    let recent = FakeElement("AXMenuItem", "Open Recent", children: [
      FakeElement("AXMenu", children: [FakeElement("AXMenuItem", "Clear Menu")])])
    let file = FakeElement("AXMenuBarItem", "File", children: [FakeElement("AXMenu", children: [save, dimmed, recent])])
    let bar = FakeElement("AXMenuBar", children: [file])
    func choose(_ path: String...) -> String? { code { _ = try chooseMenu(path, from: bar) } }
    check(choose("File", "Save...") == nil && save.performed == ["AXPress"], "three dots are an ellipsis")
    check(file.performed.isEmpty, "no menu is opened")
    check(choose("File", "Save") == "not_found", "Save is not Save…")
    check(choose("Edit", "Undo") == "not_found", "no such menu")
    check(choose("File", "Undo") == "unsupported" && dimmed.performed.isEmpty, "a dimmed item")
    check(choose("File", "Open Recent") == "unsupported", "a menu is not an item")
    check(choose("File", "Open Recent", "Clear Menu") == nil, "a submenu")
    check(choose("File", "Save…", "Now") == "not_found", "no submenu there")
    save.onPerform = { _ in .unanswered }
    check(choose("File", "Save…") == "outcome_unknown" && save.performed.count == 2, "an item that opens a dialog")
    save.onPerform = { _ in .refused }
    check(choose("File", "Save…") == "unsupported", "refused by the app")
  }

  static func addresses() throws {
    let page = "https://example.com/a"
    func address(_ pages: [String?], complete: Bool = true, _ document: String? = nil, browser: Bool = false) -> String {
      do { return try pageAddress(pages, complete: complete, isBrowserBased: browser, document: document) ?? "no page" }
      catch let failure as HelperFailure {
        check(!failure.message.contains("example"), "an error never holds an address")
        return failure.code
      } catch { return "\(error)" }
    }
    let doubt = "unsupported", other = "https://other.example"
    check(address([page]) == page, "one page")
    check(address([page], page) == page && address([], page) == page, "from the window")
    check(address(["https://example.com"], "HTTPS://Example.com:443/") == "https://example.com", "written another way")

    check(address([]) == "no page", "the whole window was seen, and holds none")
    check(address([], "") == doubt, "a window that shows pages, and whose page has not come yet")
    check(address([], "file:///Users/someone/a.txt") == "no page", "a file is no page")
    check(address(["chrome://bubble.top-chrome/"]) == "no page", "nor are the browser's own bubbles")
    check(address(["chrome://bubble.top-chrome/", page]) == page, "a page beside such a bubble")

    check(address([], complete: false) == doubt && address([], complete: false, page) == doubt, "a page may still have come")
    check(address([page], complete: false) == doubt, "cut short, and the window does not say")
    check(address([page], complete: false, page) == page, "cut short, but the window says the same")
    check(address([page], complete: false, other) == doubt, "cut short, and the window says otherwise")
    for document in [nil, page, other] {
      check(address([page, other], document) == doubt, "two pages, whatever the window says")
      check(address([page, other], complete: false, document) == doubt, "two pages of perhaps more")
      check(address([nil], document) == doubt && address([""], document) == doubt, "a page that does not say")
    }
    check(address(["https://x.top-chrome/", page]) == doubt, "only the browser itself has such addresses")
    check(address([page], "") == doubt, "a window that could say, and does not")
    for other in ["https://example.com/A", "https://example.com/a?x", "https://example.com/a#x", "http://example.com/a",
                  "https://example.com:8443/a", other] {
      check(address([page], other) == doubt, "another page: \(other)")
    }

    func long(_ start: String, _ length: Int = addressLimit) -> String {
      start + String(repeating: "a", count: length - start.utf16.count)
    }
    let whole = long("https://shop.example/pay?item=#")
    check(address([whole]) == whole, "whole, with its path")
    let query = "https://shop.example/pay?item=1"
    check(address([long(query + "#")  + "a"]) == query, "too long: without its fragment")
    check(address([long(query) + "a#b"]) == "https://shop.example/pay", "still too long: without its query")
    check(address([], long(query) + "a") == "https://shop.example/pay", "the same from the window")
    check(address([long(query) + "a"], long(query) + "b") == doubt, "compared before anything is dropped")
    let path = long("https://shop.example/")
    check(address([path + "?a#b"]) == path && address([path + "a?b"]) == doubt, "never without its path")
    let frame = FakeElement("AXWebArea", ["AXURL": "https://ads.example"])
    var isAsked = false
    // Every element is asked for it along with the rest. The address of a page is a question of its own.
    frame.onRead = { if $0 == ["AXURL"] { isAsked = true } }
    let area = FakeElement("AXWebArea", ["AXURL": page], children: [frame])
    let window = FakeElement.window([area])
    check(try walk([window]).pages.map(\.address) == [page], "a frame is not a page of its own")
    check(try findPages(window, expired: { false }).pages.map(\.address) == [page], "found without looking inside")
    check(area.attributes["AXURL"] as? String == page && !isAsked, "frames are not asked")
  }

  static func snapshots() throws {
    var store = SnapshotStore<FakeElement>()
    let one = ProcessRef(pid: 1, appId: "one"), two = ProcessRef(pid: 2, appId: "two")
    let button = FakeElement.button("Save")
    func add(_ id: String, _ process: ProcessRef, running: Set<Int32> = [1, 2]) {
      store.add(.init(id: id, process: process, window: button, windowListed: true,
                      elements: ["e1": Listed(element: button)]), isRunning: { running.contains($0.pid) })
    }
    func finds(_ id: String, _ process: ProcessRef, _ ref: String = "e1") -> String? {
      code { _ = try store.find(ElementTarget(process: process, snapshot: id, ref: ref), windows: { _ in [button] }) }
    }
    add("b", two)
    for index in 1...5 { add("a\(index)", one) }
    check(finds("a1", one) == "stale_element", "the fifth pushes out the first")
    check((2...5).allSatisfy { finds("a\($0)", one) == nil }, "four are kept")
    check(finds("b", two) == nil, "each process has its own four")
    check(finds("a5", two) == "stale_element", "not for another process")
    check(finds("a5", one, "e9") == "stale_element", "no such element")
    add("c", two, running: [2])
    check(finds("a5", one) == "stale_element", "a process that quit keeps none")
    var ids = IdSource(), later = IdSource()
    let first = ids.next("s"), second = ids.next("s")
    check(first != second && first != later.next("s"), "ids are never reused")
  }
}
