// What keeps the helper from acting in the wrong place or leaving something switched on or held
// down: handles that went stale, password input, stopping, and the switches of browser-based apps.

import Foundation

enum SafetyTests {
  typealias Focus = KeyFocus<FakeElement>
  static let app = ProcessRef(pid: 1, appId: "one"), other = ProcessRef(pid: 2, appId: "two")

  static func check(_ condition: Bool, _ message: @autoclosure () -> String) { ProtocolTests.check(condition, message()) }
  static func failure(_ body: () throws -> Void) -> HelperFailure? {
    do { try body() } catch { return error as? HelperFailure }
    return nil
  }
  static func code(_ body: () throws -> Void) -> String? { HandsTests.code(body) }
  static func until(_ secondsLeft: @escaping () -> Double) -> Permit { Permit(isStopped: { false }, secondsLeft: secondsLeft) }

  static func run() throws {
    try places()
    try labels()
    try windows()
    try unknownOutcome()
    try timeouts()
    try menuTime()
    try pages()
    try latePages()
    try secureInput()
    try files()
    try passwordFocus()
    stopping()
    focusOnItsWay()
    try typedText()
    heldInput()
    lettingGo()
    stoppedDrags()
    try assistance()
    copies()
  }

  // MARK: Handles

  /// Rows without a name, as Safari gives a page's: only the words beside a button tell which it is.
  static func labels() throws {
    for isBelow in [false, true] {
      let texts = ["Ada", "Ben", "Cleo"].enumerated().map { index, name in
        FakeElement("AXStaticText", at: CGRect(x: 10, y: 10 + 60 * index, width: 50, height: 20), ["AXValue": name])
      }
      let buttons = (0..<3).map {
        FakeElement.button("Delete", at: CGRect(x: 100, y: 10 + 60 * $0 + (isBelow ? 25 : 0), width: 50, height: 20))
      }
      let page = FakeElement(
        "AXWebArea", at: CGRect(x: 0, y: 0, width: 300, height: 300), children: zip(texts, buttons).flatMap { [$0, $1] })
      let entries = choose(try walk([FakeElement.window([page])]), query: nil, max: 400).entries
      func press(_ index: Int) -> String? {
        let entry = entries.first { $0.candidate.element == buttons[index] }!
        let listed = Listed(element: buttons[index], context: entry.candidate.context, place: entry.place)
        return code { _ = try act(on: listed, ExpectedElement(role: .button, name: "Delete"), .press, pause: { _ in }) }
      }
      check(press(1) == nil && buttons[1].performed.count == 1, "a button beside its words")
      texts[1].attributes["AXValue"] = "Dan"
      check(press(1) == "stale_element" && buttons[1].performed.count == 1, "the words beside it changed")
    }

    // Each item is three lines: who it is, some detail, and the button on the last.
    func text(_ says: String, _ x: Int, _ y: Int, _ role: String = "AXStaticText") -> FakeElement {
      FakeElement(role, at: CGRect(x: x, y: y, width: 40, height: 20), ["AXValue": says])
    }
    typealias Row = (who: FakeElement, others: [FakeElement])
    func tryRows(_ kind: String, _ row: (_ name: String, _ y: Int) -> Row) throws {
      let rows = ["Ada", "Ben", "Cleo"].enumerated().map { row($1, 10 + 90 * $0) }
      let buttons = rows.indices.map {
        FakeElement.button("Delete", at: CGRect(x: 340, y: 60 + 90 * $0, width: 50, height: 20))
      }
      let page = FakeElement(
        "AXWebArea", at: CGRect(x: 0, y: 0, width: 400, height: 300),
        children: zip(rows, buttons).flatMap { [$0.who] + $0.others + [$1] })
      let entries = choose(try walk([FakeElement.window([page])]), query: nil, max: 400).entries
      func press(_ index: Int) -> String? {
        let entry = entries.first { $0.candidate.element == buttons[index] }!
        let listed = Listed(element: buttons[index], context: entry.candidate.context, place: entry.place)
        return code { _ = try act(on: listed, ExpectedElement(role: .button, name: "Delete"), .press, pause: { _ in }) }
      }
      check(press(2) == nil && buttons[2].performed.count == 1, "\(kind): nothing changed")
      rows[2].who.attributes["AXValue"] = "Dan"
      check(press(2) == "stale_element" && buttons[2].performed.count == 1, "\(kind): it is another's now")
    }
    // Chromium names a cell after what is in it, so the words themselves are left out as a repeat.
    func cell(_ says: String, _ x: Int, _ y: Int, _ inside: FakeElement) -> FakeElement {
      FakeElement("AXCell", says, at: CGRect(x: x, y: y, width: 60, height: 25), children: [inside])
    }
    let words = ["Ada", "Ben", "Cleo"].enumerated().map { text($1, 10, 10 + 30 * $0) }
    let inCells = (0..<3).map { FakeElement.button("Delete", at: CGRect(x: 200, y: 10 + 30 * $0, width: 50, height: 20)) }
    let cells = zip(words, inCells).enumerated().map { index, pair in
      [cell(pair.0.attributes["AXValue"] as! String, 10, 10 + 30 * index, pair.0), cell("Delete", 200, 10 + 30 * index, pair.1)]
    }
    let table = FakeElement(
      "AXWebArea", "People", at: CGRect(x: 0, y: 0, width: 400, height: 300),
      children: cells.enumerated().map {
        FakeElement("AXRow", at: CGRect(x: 0, y: 10 + 30 * $0, width: 400, height: 28), children: $1)
      })
    let found = choose(try walk([FakeElement.window([table])]), query: nil, max: 400).entries
    func pressInCell(_ index: Int) -> String? {
      let entry = found.first { $0.candidate.element == inCells[index] }!
      let listed = Listed(element: inCells[index], context: entry.candidate.context, place: entry.place)
      return code { _ = try act(on: listed, ExpectedElement(role: .button, name: "Delete"), .press, pause: { _ in }) }
    }
    table.attributes["AXTitle"] = "People (1)"
    check((0..<3).allSatisfy { pressInCell($0) == nil }, "cells named after their words: only the page's title changed")
    cells[1][0].attributes["AXTitle"] = "Dan"
    words[1].attributes["AXValue"] = "Dan"
    check(pressInCell(1) == "stale_element" && inCells[1].performed.count == 1, "cells named after their words: another's now")

    try tryRows("a card") { name, y in
      (text(name, 10, y), [
        text("Paid", 10, y + 25),
        FakeElement("AXLink", at: CGRect(x: 280, y: y + 50, width: 40, height: 20), ["AXTitle": "View"]),
      ])
    }
    try tryRows("a wide row") { name, y in
      (text(name, 10, y + 50), (1...6).map { text("Column \($0)", 10 + 45 * $0, y + 50) })
    }
    try tryRows("a row to edit") { name, y in
      (text(name, 10, y + 50, "AXTextField"), [text("Paid", 60, y + 50)])
    }
  }

  static func places() throws {
    // Handles by position, as AppKit gives them: the third row stays the third row.
    let names = ["Invoice A", "Invoice B", "Invoice C"]
    let texts = names.map { FakeElement("AXStaticText", ["AXValue": $0]) }
    let buttons = names.indices.map { FakeElement.button("Delete", at: CGRect(x: 200, y: 10 + 30 * $0, width: 50, height: 20)) }
    let rows = names.indices.map {
      FakeElement("AXRow", at: CGRect(x: 0, y: 10 + 30 * $0, width: 300, height: 25), children: [texts[$0], buttons[$0]])
    }
    let send = FakeElement.button("Send", at: CGRect(x: 10, y: 200, width: 50, height: 20))
    let window = FakeElement.window([FakeElement("AXTable", "Invoices", at: CGRect(x: 0, y: 0, width: 300, height: 100), children: rows), send])
    let entries = choose(try walk([window]), query: nil, max: 400).entries
    func listed(_ element: FakeElement) -> Listed<FakeElement> {
      let entry = entries.first { $0.candidate.element == element }!
      return Listed(element: element, context: entry.candidate.context, place: entry.place)
    }
    func press(_ element: FakeElement) -> String? {
      let name = element.attributes["AXTitle"] as! String
      return code { _ = try act(on: listed(element), ExpectedElement(role: .button, name: name), .press, pause: { _ in }) }
    }
    check(press(buttons[1]) == nil && buttons[1].performed.count == 1, "a row's button")
    for row in rows {  // Scrolled: everything moves together.
      for part in [row] + (row.attributes["AXChildren"] as! [FakeElement]) {
        let origin = part.attributes["AXPosition"] as! CGPoint
        part.attributes["AXPosition"] = CGPoint(x: origin.x, y: origin.y - 5)
      }
    }
    check(press(buttons[1]) == nil, "a row's button after scrolling")
    texts[1].attributes["AXValue"] = "Invoice C"
    texts[2].attributes["AXValue"] = "Invoice B"
    check(press(buttons[1]) == "stale_element" && buttons[1].performed.count == 2, "another row's button after a sort")
    check(code { _ = try readListed(listed(buttons[1])) } == "stale_element", "is not read either")
    check(press(buttons[0]) == nil, "a row that kept its place")
    buttons[0].attributes["AXPosition"] = CGPoint(x: 200, y: 160)
    check(press(buttons[0]) == "stale_element", "one of several that moved within its row")
    send.attributes["AXPosition"] = CGPoint(x: 90, y: 250)
    check(press(send) == nil, "the only one of its name may move")
    window.attributes["AXTitle"] = "Edited"
    check(press(send) == nil, "a window's title may change")

    var store = SnapshotStore<FakeElement>()
    store.add(.init(id: "s", process: app, window: window, windowListed: true, elements: ["e1": listed(send)]), isRunning: { _ in true })
    store.add(.init(id: "p", process: app, window: window, windowListed: false, elements: ["e1": listed(send)]), isRunning: { _ in true })
    func find(_ snapshot: String, _ open: [FakeElement]) -> String? {
      code { _ = try store.find(ElementTarget(process: app, snapshot: snapshot, ref: "e1"), windows: { _ in open }) }
    }
    check(find("s", [window]) == nil, "its window is open")
    check(find("s", [.window([])]) == "stale_element", "its window was closed")
    check(find("p", []) == nil, "a panel the app never counted as a window")
    check(code { _ = try store.find(ElementTarget(process: app, snapshot: "s", ref: "e1"), windows: { _ in throw NoAnswer() }) }
          == "NoAnswer()", "an app that hangs is not taken for open")
  }

  static func windows() throws {
    var registry = WindowRegistry<FakeElement>()
    var ids = IdSource()
    let one = FakeElement.window([]), two = FakeElement.window([])
    let first = registry.id(of: one, app, &ids), second = registry.id(of: two, app, &ids)
    check(first != second && registry.id(of: one, app, &ids) == first, "a window keeps its id")
    check(registry.id(of: one, other, &ids) != first, "each process has its own")
    func find(_ id: String, _ process: ProcessRef = app, _ open: [FakeElement] = [one, two]) -> String? {
      code { _ = try registry.find(id, of: process, windows: { _ in open }) }
    }
    check((try? registry.find(second, of: app, windows: { _ in [one, two] })) == two, "finds the window")
    check(find(first, app, [two]) == "not_found", "a closed window")
    check(find(first, other) == "not_found" && find("w9") == "not_found", "not another's, not unknown")
    // The window a request is for: the named one or none, and the front one only without a name.
    func chosen(_ id: String?, _ process: ProcessRef = app, open: [FakeElement] = [one, two]) throws -> FakeElement {
      try registry.choose(id, of: process, windows: { _ in open }, front: { two })
    }
    check(try chosen(first) == one && chosen(nil) == two, "the named window, else the front one")
    check(code { _ = try chosen(first, open: [two]) } == "not_found", "never the front one for a closed one")
    check(code { _ = try chosen(first, other) } == "not_found", "nor for another process's")
    registry.forget { $0 == other }
    check(find(first) == nil, "the others stay")
    registry.forget { $0 == app }
    check(find(first) == "not_found", "of a process that quit")
  }

  // MARK: Pages

  static func pages() throws {
    let page = "https://bank.example/pay", other = "https://other.example"
    let doubt = ["unsupported", "unsupported"]
    func area(_ address: String, _ children: [FakeElement] = []) -> FakeElement {
      FakeElement("AXWebArea", ["AXURL": address], children: children)
    }
    func address(_ window: FakeElement, _ document: String? = nil, _ change: () -> Void = {}) throws -> [String] {
      let walked = try walk([window]), found = try findPages(window, expired: { false })
      change()
      return [(walked.pages, walked.complete && !walked.changed), (found.pages, found.complete)].map { pages, complete in
        do { return try pageAddress(pages, complete: complete, isBrowserBased: false) { document } ?? "no page" }
        catch { return (error as? HelperFailure)?.code ?? "\(error)" }
      }
    }
    // A page without a size, and with none at all, holding a frame that has one.
    for size in [CGSize.zero, nil] {
      let top = area(page, [area("https://ads.example")])
      top.attributes["AXSize"] = size
      check(try address(.window([top]))[1] == "unsupported", "a page without a size is not no page")
      check(try address(.window([top]), page)[1] == page, "unless the window names it")
      check(try address(.window([top, area(other)])) == [other, other], "one with a size comes first")
      check(try walk([FakeElement.window([top])]).pages.isEmpty, "nor counted as one")
    }

    let shown = area(page)
    let window = FakeElement.window([shown])
    check(try address(window) == [page, page], "the same address when asked again")
    check(try address(window) { shown.attributes["AXURL"] = other } == doubt, "it went on to another")
    check(try address(window) { shown.gone = true } == doubt, "the page went away")
    shown.gone = false
    let group = FakeElement("AXGroup")
    group.gone = true
    check(try address(.window([shown, group])) == doubt, "what went away may have held a page")
    check(try address(.window([shown, group]), other) == [other, other], "the window names the one that was found")
    check(try address(.window([group])) == doubt, "none was found, but not everything was seen")
    check(try address(.window([shown, area(page)]), page) == doubt, "a page beside developer tools or a side panel")
    check(try address(.window([FakeElement("AXGroup")])) == ["no page", "no page"], "a window without a page")

    // For a moment after a new page is there, Chromium names the old one everywhere.
    func late(document: String?, _ change: @escaping () -> Void) throws -> String {
      shown.attributes["AXURL"] = page
      var (waits, document) = (0, document)
      let found = try findPages(window, expired: { false })
      let answer = Result {
        try pageAddress(found.pages, complete: true, isBrowserBased: false, document: { document }) {
          waits += 1
          change()
          if document != nil { document = shown.attributes["AXURL"] as? String }
        }
      }
      let said = (try? answer.get()) ?? "refused"
      return "\(said) after \(waits)"
    }
    check(try late(document: page) {} == "\(page) after 1", "it is asked again a little later")
    check(try late(document: page) { shown.attributes["AXURL"] = other } == "refused after 1", "the old page's")
    check(try late(document: nil) {} == "\(page) after 0", "a window without a document keeps up")
    // Between two pages there is none, and the window still names the old one.
    var (named, waits) = (page, 0)
    let between = try pageAddress([Page<FakeElement>](), complete: true, isBrowserBased: false, document: { named }) { waits += 1; named = other }
    check(between == other && waits == 1, "the old page's while there is no page")
    shown.attributes["AXURL"] = page

    // The window has moved and the page has not followed, or the page is scrolled out of sight.
    let away = area(page)
    away.attributes["AXPosition"] = CGPoint(x: 5_000, y: 10)
    check(try address(.window([away]))[1] == "unsupported", "a page outside the window is not no page")
    check(try address(.window([away]), page)[1] == page, "unless the window names it")
    check(try address(.window([away, area(other)])) == [other, other], "one in the window comes first")

    let silent = area(page)
    silent.attributes["AXURL"] = nil
    check(try !Page(silent).isUnchanged, "one that never said is not known to be the same")
  }

  /// Safari shows a page before it gives anyone the page's elements.
  static func latePages() throws {
    let page = "https://bank.example/pay"
    /// What a browser without documents answers, how often it was waited for, and what then happened.
    func answer(
      _ window: FakeElement, looks: Int = 5, _ change: @escaping (Int) -> Void = { _ in }
    ) throws -> String {
      var waits = 0
      let found = try awaitPages(window, expired: { waits >= looks }) {
        waits += 1
        change(waits)
      }
      let said: String
      do {
        said = try pageAddress(found.pages, complete: found.complete, isBrowserBased: false) { nil } ?? "no page"
      } catch { said = (error as? HelperFailure)?.code ?? "\(error)" }
      return "\(said) after \(waits)"
    }
    func area() -> FakeElement { FakeElement("AXWebArea", ["AXURL": page]) }
    /// Safari's window as it was recorded on a Mac, with this in its tab group.
    func safari(showing content: [FakeElement]) -> FakeElement {
      let tabs = FakeElement("AXTabGroup", [:], children: content)
      return named("SafariWindow?IsSecure=false", [FakeElement("AXSplitGroup", [:], children: [tabs]), FakeElement("AXToolbar", [:], children: [FakeElement("AXGroup")])])
    }
    func named(_ id: String, _ children: [FakeElement]) -> FakeElement {
      let window = FakeElement.window(children)
      window.attributes["AXIdentifier"] = id
      return window
    }
    /// Such a window and the view its page goes into.
    func safari(_ children: [FakeElement] = [], id: String = "BrowserView?IsPageLoaded=true") -> (window: FakeElement, view: FakeElement) {
      let view = FakeElement("AXGroup", ["AXIdentifier": id], children: children)
      return (safari(showing: [view]), view)
    }
    func scrolled(_ page: FakeElement...) -> FakeElement {
      FakeElement("AXGroup", [:], children: [FakeElement("AXScrollArea", [:], children: page)])
    }

    check(try answer(safari([scrolled(area())]).window) == "\(page) after 0", "a page that is there")
    check(try answer(safari([scrolled(area()), FakeElement("AXGroup")]).window) == "\(page) after 0", "beside an empty view")
    let late = safari()
    check(try answer(late.window) { waits in
      if waits == 3 { late.view.attributes["AXChildren"] = [scrolled(area())] }
    } == "\(page) after 3", "a page that comes a little later")
    check(try answer(safari().window) == "unsupported after 5", "a page that never comes is not no page")
    check(try answer(safari(id: "").window) == "unsupported after 5", "whatever its view is called")
    check(try answer(safari([scrolled()]).window) == "unsupported after 5", "nor while only what is around it is there")
    check(try findPages(safari().window, expired: { false }).pages.isEmpty, "nor one that was found")

    let moved = area()
    moved.attributes["AXPosition"] = CGPoint(x: 5_000, y: 10)
    let window = safari([moved]).window
    check(try answer(window) == "unsupported after 5", "a page that is still where the window was")
    check(try answer(window) { waits in
      if waits == 2 { moved.attributes["AXPosition"] = CGPoint(x: 10, y: 10) }
    } == "\(page) after 2", "until it follows")

    // Safari's start page and its bookmarks, as they were recorded.
    func start(_ id: String = "StartPageCollectionView", in role: String = "AXScrollArea") -> FakeElement {
      let list = FakeElement("AXList", ["AXIdentifier": id], children: [FakeElement("AXList", [:], children: [FakeElement("AXGroup")])])
      return FakeElement(role, ["AXIdentifier": "_NS:21"], children: [list, FakeElement("AXScrollBar")])
    }
    func bookmarks(_ id: String = "Bookmarks") -> FakeElement {
      let outline = FakeElement("AXOutline", ["AXIdentifier": id], children: [FakeElement("AXRow")])
      return FakeElement("AXGroup", ["AXIdentifier": "_NS:64"], children: [
        FakeElement("AXScrollArea", ["AXIdentifier": "_NS:68"], children: [outline]), FakeElement("AXButton", ["AXIdentifier": "NewFolder"]),
      ])
    }
    for content in [start(), bookmarks()] {
      check(try answer(safari(showing: [content])) == "no page after 0", "Safari without a page")
      check(try answer(safari(showing: [content, FakeElement("AXGroup")])) == "unsupported after 5", "unless there is something else too")
      check(try answer(safari(showing: [content, scrolled(area())])) == "\(page) after 0", "a page beside it")
    }
    // The start page has a button beside it, which alone tells nothing.
    func options(_ id: String = "customizationsPopoverButton", _ role: String = "AXButton") -> FakeElement {
      FakeElement(role, ["AXIdentifier": id])
    }
    check(try answer(safari(showing: [start(), options()])) == "no page after 0", "a start page with its button")
    for content in [[options()], [start(), options("Other")], [start(), options("customizationsPopoverButton", "AXGroup")],
                    [start(), options(), FakeElement("AXGroup")]] {
      check(try answer(safari(showing: content)) == "unsupported after 5", "a button that does not settle it")
    }
    let both = safari()
    let around = both.view.attributes["AXParent"] as! FakeElement
    around.attributes["AXChildren"] = [start(), options(), both.view]
    check(try answer(both.window) == "unsupported after 5", "a view for a page beside the start page")

    // An empty tab, as it was recorded: a view that no process draws for, and nothing in the address field.
    let noProcess = "BrowserView?IsPageLoaded=false&WebViewProcessID=0"
    func emptyTab(_ address: Any? = "", id: String = noProcess, holding children: [FakeElement] = [], beside: [FakeElement] = []) -> FakeElement {
      let window = safari(showing: [FakeElement("AXGroup", ["AXIdentifier": id], children: children)] + beside)
      let field = FakeElement("AXTextField", ["AXIdentifier": "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD"])
      field.attributes["AXValue"] = address
      let bar = (window.attributes["AXChildren"] as! [FakeElement])[1]
      bar.attributes["AXChildren"] = [FakeElement("AXGroup", [:], children: [field])]
      return window
    }
    check(try answer(emptyTab()) == "no page after 0", "an empty tab")
    check(try answer(emptyTab("example.com")) == "unsupported after 5", "a page that was not loaded yet")
    check(try answer(emptyTab(nil)) == "unsupported after 5", "an address field that does not tell")
    check(try answer(safari(id: noProcess).window) == "unsupported after 5", "nor without that field")
    check(try answer(emptyTab(id: "BrowserView?IsPageLoaded=false&WebViewProcessID=2087")) == "unsupported after 5", "a page that is loading")
    check(try answer(emptyTab(holding: [FakeElement("AXGroup")])) == "unsupported after 5", "something in the view")
    check(try answer(emptyTab(holding: [scrolled(area())])) == "\(page) after 0", "a page in the view")
    check(try answer(emptyTab(beside: [FakeElement("AXGroup")])) == "unsupported after 5", "something beside the view")
    let opened = emptyTab()
    let itsTabs = ((opened.attributes["AXChildren"] as! [FakeElement])[0].attributes["AXChildren"] as! [FakeElement])[0]
    let itsView = (itsTabs.attributes["AXChildren"] as! [FakeElement])[0]
    // The page starts between the look at the tabs and the one at the view.
    itsView.onRead = { [unowned itsView] _ in
      if itsView.reads > 2 { itsView.attributes["AXIdentifier"] = "BrowserView?IsPageLoaded=false&WebViewProcessID=2087" }
    }
    check(try answer(opened) == "unsupported after 5", "a page that starts during the look")
    let renamed = emptyTab()
    let itsGroup = ((renamed.attributes["AXChildren"] as! [FakeElement])[0].attributes["AXChildren"] as! [FakeElement])[0]
    let other = (itsGroup.attributes["AXChildren"] as! [FakeElement])[0]
    other.onRead = { [unowned other] names in other.attributes["AXIdentifier"] = names.contains("AXSize") ? "" : noProcess }
    check(try answer(renamed) == "unsupported after 5", "a view that is another one when the search gets to it")

    // The search goes through the window from its end, so each of these is read both ways round.
    for isReversed in [false, true] {
      func turned(_ element: FakeElement) -> FakeElement {
        let children = element.attributes["AXChildren"] as! [FakeElement]
        if isReversed { element.attributes["AXChildren"] = Array(children.reversed()) }
        return element
      }
      for address in ["bank.example", "", nil] as [String?] {
        let left = emptyTab(address)
        let group = ((left.attributes["AXChildren"] as! [FakeElement])[0].attributes["AXChildren"] as! [FakeElement])[0]
        group.attributes["AXPosition"] = CGPoint(x: 5_000, y: 10)
        check(try answer(turned(left)) == "unsupported after 5", "an empty tab that is still where the window was")
      }
      func fields(_ values: Any?..., change: (FakeElement) -> Void = { _ in }) -> FakeElement {
        let window = emptyTab()
        let bar = (window.attributes["AXChildren"] as! [FakeElement])[1]
        let all = values.map { value in
          let field = FakeElement("AXTextField", ["AXIdentifier": "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD"])
          field.attributes["AXValue"] = value
          return field
        }
        change(all[0])
        bar.attributes["AXChildren"] = all
        _ = turned(bar)
        return window
      }
      check(try answer(turned(fields(""))) == "no page after 0", "an empty tab, whichever comes first")
      check(try answer(fields("", "")) == "no page after 0", "two address fields, both empty")
      check(try answer(fields("bank.example", "")) == "unsupported after 5", "one of two address fields has an address")
      check(try answer(fields(nil, "")) == "unsupported after 5", "one of two address fields does not tell")
      // The field answers what it is, and then goes away or says nothing more.
      check(try answer(fields("", "") { field in
        field.onRead = { [unowned field] names in field.gone = names == ["AXValue"] }
      }) == "unsupported after 5", "an address field that goes away")
      check(((try? answer(fields("", "") { $0.silentAbout = ["AXValue"] })) ?? "failed") == "failed", "an address field without an answer")
    }

    // Whatever else is among the tabs may be a page on its way.
    let hidden = FakeElement("AXGroup", "", at: CGRect(x: 5_000, y: 10, width: 50, height: 20))
    let small = FakeElement("AXGroup", "", at: .zero)
    for content in [start("Other"), start(in: "AXGroup"), bookmarks("Other"), FakeElement("AXScrollArea"), FakeElement("AXList", ["AXIdentifier": "StartPageCollectionView"]),
                    FakeElement("AXGroup", [:], children: [FakeElement("AXButton", "Done")]), FakeElement("AXStaticText", "Loading"),
                    FakeElement("AXImage"), FakeElement("AXSplitter"), FakeElement("AXNew"), hidden, small] {
      check(try answer(safari(showing: [content])) == "unsupported after 5", "something unknown is not no page")
    }
    check(try answer(safari(showing: [start(), FakeElement("AXStaticText", "Loading")])) == "unsupported after 5", "each of them counts")
    check(try answer(safari(showing: [])) == "unsupported after 5", "nothing among the tabs yet")
    let coming = safari(showing: [])
    let tabs = (coming.attributes["AXChildren"] as! [FakeElement])[0].attributes["AXChildren"] as! [FakeElement]
    check(try answer(coming) { waits in
      if waits == 2 { tabs[0].attributes["AXChildren"] = [start()] }
    } == "no page after 2", "until the start page is there")
    tabs[0].attributes["AXPosition"] = CGPoint(x: 5_000, y: 10)
    tabs[0].attributes["AXChildren"] = [FakeElement("AXGroup")]
    check(try answer(coming) == "unsupported after 5", "tabs that are still where the window was")

    let leaving = FakeElement("AXGroup")
    leaving.gone = true
    let changing = safari(showing: [leaving])
    let its = (changing.attributes["AXChildren"] as! [FakeElement])[0].attributes["AXChildren"] as! [FakeElement]
    check(try answer(changing) { waits in
      if waits == 2 { its[0].attributes["AXChildren"] = [scrolled(area())] }
    } == "\(page) after 2", "what went from among the tabs makes room for a page")
    its[0].attributes["AXChildren"] = [leaving]
    its[0].attributes["AXPosition"] = CGPoint(x: 5_000, y: 10)
    check(try answer(changing) == "unsupported after 5", "also when the tabs are not in the window")

    // Firefox has the buttons of its tabs there.
    let fox = FakeElement.window([FakeElement("AXToolbar", [:], children: [FakeElement("AXTabGroup", [:], children: [FakeElement("AXRadioButton", "Bank")])])])
    check(try answer(fox) == "unsupported after 5", "tabs, and no page yet")
    let away = FakeElement("AXTabGroup", "", at: CGRect(x: 5_000, y: 10, width: 50, height: 20), [:], children: [FakeElement("AXRadioButton")])
    check(try answer(.window([away])) == "unsupported after 5", "nor when they are not in the window")

    // Without tabs, a window that Safari browses in, or one with a view for a page, is in doubt too.
    check(try answer(named("SafariWindow?IsSecure=false", [FakeElement("AXToolbar")])) == "unsupported after 5", "no tabs, and no page yet")
    check(try answer(named("SafariWindow?IsSecure=false", [scrolled(area())])) == "\(page) after 0", "no tabs, and a page")
    let view = FakeElement("AXGroup", ["AXIdentifier": "BrowserView?IsPageLoaded=true"], children: [scrolled()])
    check(try answer(.window([FakeElement("AXSplitGroup", [:], children: [view])])) == "unsupported after 5", "a view without its page")
    // Safari's settings and other windows without a page are told at once.
    let button = FakeElement("AXButton", "Done")
    for children in [[], [button], [FakeElement("AXGroup")], [FakeElement("AXGroup", [:], children: [button])]] {
      check(try answer(.window(children)) == "no page after 0", "a window without a page")
      check(try answer(named("_NS:111", children)) == "no page after 0", "a window of Safari's own")
    }
    // A window that is just opening replaces what is in it. Only a look at all of it tells.
    for (id, next, said) in [("_NS:111", button, "no page"), ("_NS:111", scrolled(area()), page), ("SafariWindow?IsSecure=false", button, "unsupported")] {
      let gone = FakeElement("AXGroup")
      gone.gone = true
      let opening = named(id, [gone, FakeElement("AXGroup")])
      check(try answer(opening) == "unsupported after 5", "not everything was seen")
      check(try answer(opening) { waits in
        if waits == 2 { opening.attributes["AXChildren"] = [next] }
      } == "\(said) after \(said == "unsupported" ? 5 : 2)", "until all of it was")
    }
    let half = FakeElement("AXGroup")
    half.gone = true
    let changed = FakeElement.window([scrolled(area()), half])
    check(try answer(changed) { waits in
      if waits == 1 { half.gone = false }
    } == "\(page) after 1", "a page beside something that went away")
    check(try answer(safari().window, looks: 0) == "unsupported after 0", "no time to look")
  }

  // MARK: Files

  static func files() throws {
    let manager = FileManager.default
    let real = realpath(manager.temporaryDirectory.path, nil)!
    defer { free(real) }
    let folder = String(cString: real) + "/hands-\(UUID().uuidString)"
    defer { try? manager.removeItem(atPath: folder) }
    try manager.createDirectory(atPath: folder + "/Real É", withIntermediateDirectories: true)
    try Data().write(to: URL(fileURLWithPath: folder + "/Real É/a.txt"))
    try manager.createSymbolicLink(atPath: folder + "/Link", withDestinationPath: folder + "/Real É")
    try manager.createSymbolicLink(atPath: folder + "/b.txt", withDestinationPath: folder + "/Real É/a.txt")
    check(isRealPath(folder + "/Real É/a.txt") && isRealPath(folder + "/Real É"), "a file and a folder")
    check(!isRealPath(folder + "/Link/a.txt") && !isRealPath(folder + "/Link"), "through a linked folder")
    check(!isRealPath(folder + "/b.txt"), "a link itself")
    check(!isRealPath(folder + "/Real É/../Real É/a.txt") && !isRealPath(folder + "/none"), "a detour, and nothing there")

    for name in ["a.webloc", "a.inetloc", "a.FileLoc", "a.command", "a.terminal", "a.tool", "a.b.ftploc", "a.url", "a.sh"] {
      check(runsOrRedirects("/Users/someone/" + name), "\(name) is refused")
    }
    for name in ["a.txt", "a.pdf", "a.docx", "a.html", "command", "webloc", "tool.txt", "Folder"] {
      check(!runsOrRedirects("/Users/some.command/" + name), "\(name) is not")
    }
  }

  static func copies() {
    let paths = ["/Users/a/Applications/X.app", "/System/Applications/X.app", "/Applications/Suite/X.app", "/Applications/Y.app", "/Applications/X.app"]
    let wanted = ["/Applications/X.app", "/Applications/Y.app", "/Applications/Suite/X.app", "/System/Applications/X.app", "/Users/a/Applications/X.app"]
    check(paths.sorted(by: isPreferredCopy) == wanted, "the same copy every time")
    check(paths.reversed().sorted(by: isPreferredCopy) == wanted, "in whatever order they are found")

    let sealed = "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app"
    for path in ["/Applications/Safari.app", "/System/Cryptexes/App/System/Applications/Safari.app", sealed] {
      check(isSafariPlace(path), "\(path) is Apple's place for Safari")
    }
    for path in [
      "/Users/a/Applications/Safari.app", "/Applications/Suite/Safari.app", "/Applications/Other.app",
      "/Applications/safari.app", "/Applications/Safari.app/", "/Users/a" + sealed, sealed + "/Contents/X.app",
      "/Volumes/Disk/Applications/Safari.app", "/Applications/../Applications/Safari.app", "",
    ] {
      check(!isSafariPlace(path), "\(path) is not")
    }
  }

  // MARK: Acting

  /// "outcome_unknown" for all that was sent and may have happened, and for nothing else.
  static func unknownOutcome() throws {
    let city = ExpectedElement(role: .textField, name: "City")
    func does(_ action: ElementAction, _ answer: Delivery, _ change: @escaping (FakeElement) -> Void = { _ in }) -> String? {
      let field = FakeElement.field("City", "")
      field.actions = ["AXPress"]
      field.onSet = { field, _, _ in change(field); return answer }
      field.onPerform = { field in change(field); return answer }
      return code { _ = try act(on: Listed(element: field), city, action, pause: { _ in }) }
    }
    check(does(.press, .done) == nil, "an answer")
    check(does(.press, .unanswered) == "outcome_unknown", "no answer to a press")
    check(does(.press, .unanswered, { $0.gone = true }) == "outcome_unknown", "no answer, and then it was gone")
    check(does(.focus, .unanswered) == "outcome_unknown", "no answer and no sign of it")
    check(does(.focus, .unanswered, { $0.attributes["AXFocused"] = true }) == nil, "no answer, but it shows")
    check(does(.focus, .done, { $0.silentAbout = ["settable"] }) == "outcome_unknown", "an app that then hangs")
    check(does(.press, .refused) == "unsupported", "a refusal is no maybe")

    func writes(_ answer: Delivery, _ change: @escaping (FakeElement, Any) -> Void) -> String? {
      let field = FakeElement.field("City", "Miami")
      field.onSet = { field, _, value in change(field, value); return answer }
      return code { _ = try setFieldText(of: Listed(element: field), city, expected: "Miami", text: "Tampa", pause: { _ in }) }
    }
    check(writes(.unanswered, { _, _ in }) == "outcome_unknown", "the text may still arrive")
    check(writes(.unanswered, { $0.attributes["AXValue"] = $1 }) == nil, "no answer, but the field holds it")
    check(writes(.unanswered, { field, _ in field.gone = true }) == "outcome_unknown", "the field went away")
    check(writes(.refused, { _, _ in }) == "unsupported", "refused, and the field holds what it held")
    check(writes(.done, { field, _ in field.silentAbout = ["settable"] }) == "outcome_unknown", "it cannot be read back")

    // Out of time: before anything is sent nothing is done, and after it nobody knows.
    var late = true
    let field = FakeElement.field("City", "Miami")
    field.onSet = { _, _, _ in late = true; return .done }
    func write() -> String? {
      code { _ = try setFieldText(of: Listed(element: field), city, expected: "Miami", text: "Tampa", permit: until { late ? 0 : 9 }, pause: { _ in }) }
    }
    check(write() == "input_failed" && late, "too late to write")
    late = false
    check(write() == "outcome_unknown", "too late to read it back")
    field.actions = ["AXPress"]
    check(code { _ = try act(on: Listed(element: field), city, .press, permit: until { 0 }, pause: { _ in }) } == "input_failed"
      && !field.performed.contains("AXPress"), "too late to press")

    func opening(_ domain: String, _ number: Int, under: NSError? = nil) -> NSError {
      NSError(domain: domain, code: number, userInfo: under.map { [NSUnderlyingErrorKey: $0] } ?? [:])
    }
    let noProgram = opening("NSOSStatusErrorDomain", -10827)
    check(provesNothingOpened(noProgram) && provesNothingOpened(opening("NSCocoaErrorDomain", 256, under: noProgram)), "an app that cannot run")
    check(!provesNothingOpened(opening("NSCocoaErrorDomain", 256, under: opening("NSOSStatusErrorDomain", -1712))), "an app that did not answer")
    check(!provesNothingOpened(opening("NSCocoaErrorDomain", -10827)), "another kind of number")
  }

  static func timeouts() throws {
    for kind in ["actions", "settable", "text"] {
      let fields = (1...4).map { FakeElement.field("Field \($0)", "x") }
      for field in fields { field.attributes["AXNumberOfCharacters"] = 100_000 }
      for field in fields[1...] { field.silentAbout = [kind] }
      let found = try walk([FakeElement.window(fields)])
      check(!found.complete, "no answer about \(kind) is noticed")
      check(!found.candidates.contains { $0.element == fields[3] }, "and a second one ends the listing")
    }
    let slow = FakeElement.button("")
    slow.attributes["AXChildren"] = [FakeElement("AXStaticText", ["AXValue": "Deep"])]
    check(code { _ = try describe(try ElementBasics(slow), ElementContext(), valueLimit: 10, expired: { true }) }
          == "NoAnswer()", "one element cannot use more than the time left")
    for odd in [Double.nan, .infinity, -.infinity, 1e300] {
      let field = FakeElement.field("Body", "text")
      field.attributes["AXNumberOfCharacters"] = odd
      check(try current(field, ElementContext()).value == "text", "a count of \(odd)")
    }
  }

  static func menuTime() throws {
    var questions = 0
    func menu(_ limit: Int) -> (HelperFailure?, FakeElement) {
      let item = FakeElement("AXMenuItem", "Save")
      let file = FakeElement("AXMenuBarItem", "File", children: [FakeElement("AXMenu", "", children: [item])])
      questions = 0
      let failed = failure {
        _ = try chooseMenu(["File", "Save"], from: FakeElement("AXMenuBar", "", children: [file]), permit: until {
          questions += 1
          return questions > limit ? 0 : 9
        })
      }
      return (failed, item)
    }
    check(menu(.max).1.performed == ["AXPress"], "in time")
    let all = questions
    check(all > 4, "the time is looked at between questions")
    for limit in 0..<all {
      let (failed, item) = menu(limit)
      check(failed?.code == "input_failed" && failed?.message.hasSuffix("Nothing was chosen.") == true, "out of time")
      check(item.performed.isEmpty, "and nothing was chosen")
    }
  }

  // MARK: Typing

  /// A field drawn by its app that holds a password, given away only by secure input.
  static func secureInput() throws {
    let field = FakeElement.field("Code", "hunter2", ["AXFocused": true])
    func set() -> String? {
      code {
        _ = try setFieldText(
          of: Listed(element: field), ExpectedElement(role: .textField, name: "Code"), expected: "hunter2", text: "x",
          pause: { _ in })
      }
    }
    field.secureInput = true
    let listed = try walk([FakeElement.window([field])]).candidates.first { $0.element == field }?.facts
    check(listed?.secure == true && listed?.value == nil && listed?.actions.isEmpty == true, "listed without its value")
    check(try current(field, ElementContext()).value == nil, "read without it")
    check(set() == "secure_field" && field.performed.isEmpty, "never written")
    check(!field.asked.contains("AXValue") && !field.asked.contains("text"), "never even asked for it")
    field.attributes["AXFocused"] = nil
    check(try current(field, ElementContext()).secure, "one that does not say whether it has focus")
    field.attributes["AXFocused"] = false
    check(try !current(field, ElementContext()).secure, "the other fields of the app stay as they are")
    field.attributes["AXFocused"] = true
    field.secureInput = false
    check(try current(field, ElementContext()).value == "hunter2" && set() == nil, "once secure input is off")
  }

  static func passwordFocus() throws {
    let plain = try ElementBasics(FakeElement.field("City", ""))
    func focus(_ element: ElementBasics<FakeElement>?, _ processes: Set<Int32>) -> Focus {
      Focus(element: element, processes: processes, secureInput: true)
    }
    // Terminal's sudo and a password control the app draws itself both look like this.
    check(blocksTyping(focus(plain, [7])), "a plain field during secure input, whoever asked for it")
    check(blocksTyping(focus(plain, [])), "an unknown focus")
    check(blocksTyping(focus(nil, [7])), "an app that does not say what has focus")
    check(!blocksTyping(Focus(element: plain, processes: [7])), "no secure input")
    check(!blocksTyping(Focus()), "shortcuts work without a focus")

    let secret = try ElementBasics(FakeElement.field("", "", ["AXSubrole": "AXSecureTextField"]))
    check(try passwordHasFocus { focus(secret, [7]) }, "a password field")
    check(try !passwordHasFocus { Focus(element: plain) }, "an ordinary field")
    check(failure { _ = try passwordHasFocus { () throws -> Focus in throw NoAnswer() } }?.code == "input_failed", "a focus that cannot be read")
    let answered = DispatchSemaphore(value: 0)
    let start = Date()
    let slow = failure { _ = try passwordHasFocus(within: 0.05) { () -> Focus in answered.wait(); return Focus() } }
    check(slow?.code == "input_failed" && Date().timeIntervalSince(start) < 2, "an app that hangs is given up on")
    var reads = 0
    let meanwhile = Date()
    check(failure { _ = try passwordHasFocus(within: 5) { () -> Focus in reads += 1; return Focus() } }?.code == "input_failed"
          && Date().timeIntervalSince(meanwhile) < 1, "refused at once while it still hangs")
    answered.signal()
    var again: Bool?
    for _ in 0..<200 where again == nil {
      again = try? passwordHasFocus { () -> Focus in reads += 1; return Focus() }
      if again == nil { Thread.sleep(forTimeInterval: 0.01) }
    }
    check(again == false && reads == 1, "works again once it answered, and nothing was left waiting")
  }

  static func stopping() {
    let text = String(repeating: "a", count: 100)
    var sent = 0
    let stops = StopCount()
    let permit = stops.permit { 9 }
    let stopped = failure {
      try sendText(text, permit: permit, check: { _ in }) { sent += $0.count; if sent == 40 { stops.stop() } }
    }
    check(sent == 40 && stopped?.code == "input_failed", "a stop ends the text")
    check(stopped?.message.contains("Part of the text was typed") == true, "and says that part of it is there")
    let waiting = failure { try sendText(text, permit: permit, check: { _ in }) { _ in sent += 1 } }
    check(sent == 40 && waiting?.message == "It was stopped. Nothing was typed.", "a text still waiting is not begun")
    check(failure { try sendText("ok", permit: stops.permit { 9 }, check: { _ in }) { _ in sent += 1 } } == nil && sent == 41, "later text goes on")
    var checks = 0
    let moved = failure { try sendText(text, permit: .always, check: { _ in checks += 1; if checks == 3 { throw secureField } }) { _ in } }
    check(moved?.code == "input_failed" && moved?.message.contains("Part of") == true, "focus moves to a password field")
    check(failure { try sendText(text, permit: .always, check: { _ in throw secureField }) { _ in } }?.message == secureField.message, "refused at the start")
  }

  /// An app names the old field for a while after a click or a Tab, but the keys go to the new one.
  static func focusOnItsWay() {
    let city = FakeElement("AXTextField", "City")
    let password = FakeElement("AXTextField", "Password", at: CGRect(x: 10, y: 50, width: 50, height: 20),
                               ["AXSubrole": "AXSecureTextField"])
    var clock = 0.0
    var focus = city
    var moving: (to: FakeElement, at: Double)?
    var typed: [String] = []
    var (front, coming): (Int32, (app: Int32, at: Double)?) = (1, nil)
    var keys: TypingGuard<FakeElement>!
    func move(to field: FakeElement, slowly seconds: Double = 0.1) { moving = (field, clock + seconds) }
    func type(_ text: String, _ permit: Permit = .always) -> HelperFailure? {
      typed = []
      return failure {
        try sendText(text, permit: permit, check: { try keys.check(beforePiece: $0, permit) }) { piece in
          let piece = String(decoding: piece, as: UTF16.self)
          typed.append(piece)
          if piece == "\t" { move(to: password) }
          keys.sent(piece)
        }
      }
    }
    func start() {
      (focus, moving, clock) = (city, nil, clock + 10)
      (front, coming) = (1, nil)
      keys = TypingGuard(now: { clock }, pause: { clock += $0 }, front: {
        if let next = coming, clock >= next.at { (front, coming) = (next.app, nil) }
        return front
      }) {
        if let next = moving, clock >= next.at { focus = next.to; moving = nil }
        return Focus(element: try ElementBasics(focus))
      }
    }

    start()
    check(type("abc") == nil && typed == ["abc"] && clock == 10, "nothing moved the focus, so there is no wait")

    start()
    move(to: password)
    keys.focusMayMove()
    check(type("abc")?.code == "secure_field" && typed.isEmpty, "text right after a click on a password field")

    start()
    let tabbed = type("bob\tsecret")
    check(tabbed?.code == "input_failed" && typed == ["bob", "\t"], "a Tab inside a text leads to a password field")
    check(tabbed?.message.contains("Part of the text was typed") == true, "and says that part of it is there")

    for (key, modifiers) in [("tab", []), ("return", []), ("l", [.meta])] as [(String, [Modifier])] {
      start()
      move(to: password)
      keys.sent(key: key, modifiers)
      check(type("abc")?.code == "secure_field" && typed.isEmpty, "text right after \(key)")
      start()
      move(to: password)
      keys.sent(key: key, modifiers)
      check(failure { try keys.check(before: "x") }?.code == "secure_field", "a letter right after \(key)")
    }
    start()
    keys.sent(key: "a", [])
    let quick = clock
    check(failure { try keys.check(before: "b") } == nil && clock == quick, "letters do not wait for each other")
    keys.sent(key: "tab", [])
    check(failure { try keys.check(before: "tab") } == nil && clock > quick + 0.19, "but any key waits after one that can move the focus")
    for key in ["space", "backspace", "delete", "return"] {
      start()
      move(to: password)
      keys.focusMayMove()
      check(failure { try keys.check(before: key) }?.code == "secure_field", "\(key) changes a field too")
    }

    start()
    keys.focusMayMove()
    var asks = 0
    let stopped = type("abc", Permit(isStopped: { asks += 1; return asks > 3 }, secondsLeft: { 9 }))
    check(stopped?.message == "It was stopped. Nothing was typed." && typed.isEmpty, "the owner can stop the wait")

    // A click in a window of another app: until that app is in front, the keys go to the one before.
    start()
    coming = (2, clock + 0.6)
    keys.clicked(app: 2, from: 1)
    let clickedAt = clock
    check(type("abc") == nil && front == 2 && clock >= clickedAt + 0.8, "text waits for the clicked app, then for its field")
    let after = clock
    check(type("abc") == nil && clock == after, "and only once")
    start()
    coming = (2, clock + 0.6)
    move(to: password, slowly: 0.7)
    keys.clicked(app: 2, from: 1)
    check(type("abc")?.code == "secure_field" && typed.isEmpty, "its field can be a password's")
    for key in ["a", "return", "tab", "escape"] {
      start()
      coming = (2, clock + 0.6)
      keys.clicked(app: 2, from: 1)
      check(failure { try keys.check(before: key) } == nil && front == 2, "\(key) waits for the clicked app too")
    }

    start()
    keys.clicked(app: 2, from: 1)
    let never = clock
    let refused = type("abc")
    check(refused?.code == "input_failed" && typed.isEmpty && clock < never + 1.1, "it never came to the front")
    check(refused?.message.contains("Part of") == false, "and nothing was typed")
    check(failure { try keys.check(before: "v") }?.code == "input_failed", "nor does a paste go to the app before it")
    check(failure { try keys.check(before: "tab") }?.code == "input_failed", "nor any other key")
    check(failure { try keys.check(before: "escape") } == nil, "a menu it opened can still be closed")
    keys.sent(key: "escape", [])
    check(type("abc")?.code == "input_failed", "that does not change where the keys go")
    keys.clicked(app: 1, from: 1)
    check(type("abc") == nil, "a click in the app in front ends it")
    keys.clicked(app: 2, from: 1)
    keys.focusMayMove()
    check(type("abc") == nil, "so does bringing an app to the front some other way")
    start()
    keys.clicked(app: 2, from: 1)
    (front, clock) = (3, clock + 5)
    check(type("abc") == nil && front == 3, "and so does somebody else bringing a third app there")
    (front, clock) = (1, clock + 5)
    check(type("abc") == nil, "for good")
    start()
    keys.clicked(app: 1, from: 1)
    (front, clock) = (3, clock + 5)
    check(type("abc") == nil, "a click in the app in front is not waited for once another is there")
    start()
    keys.clicked(app: 2, from: 1)
    coming = (2, clock + 0.6)
    keys.watchClickedApp()
    (front, coming, clock) = (1, nil, clock + 5)
    check(type("abc") == nil, "an app that came and was left again is not waited for")
  }

  /// A made-up app: `keys` is what it does with typed text, `focus` which field has the keys.
  final class FakeDesktop {
    var focus: FakeElement?
    var keys: (FakeDesktop, String) -> Void
    /// Runs at every look after the first key, as an app that needs a while would.
    var later: ((FakeDesktop, Int) -> Void)?
    var sent = ""
    var looks = 0
    var clock = 0.0
    var stopped = false

    init(_ focus: FakeElement?, keys: @escaping (FakeDesktop, String) -> Void = { $0.focus?.insert($1) }) {
      self.focus = focus
      self.keys = keys
    }

    func type(_ text: String) -> HelperFailure? {
      SafetyTests.failure {
        try typeText(
          text, permit: Permit(isStopped: { self.stopped }, secondsLeft: { 9 }), check: { _ in nil },
          read: { (known: FakeElement?) -> FieldLook<FakeElement> in
            if !self.sent.isEmpty { self.looks += 1; self.later?(self, self.looks) }
            return try look(at: KeyFocus(element: self.focus.map { try ElementBasics($0) }), known)
          },
          now: { self.clock }, pause: { self.clock += $0 }
        ) { piece in
          let text = String(decoding: piece, as: UTF16.self)
          self.sent += text
          self.keys(self, text)
        }
      }
    }
  }

  static func box(_ value: String?, caret: Int? = nil, selected: Int = 0, width: CGFloat = 200) -> FakeElement {
    let box = FakeElement("AXTextArea", "", at: CGRect(x: 10, y: 10, width: width, height: 20))
    box.attributes["AXValue"] = value
    if let place = caret ?? value?.utf16.count {
      box.attributes["AXSelectedTextRange"] = NSRange(location: place, length: selected)
    }
    return box
  }

  static func typedText() throws {
    func code(_ desktop: FakeDesktop, _ text: String) -> String { desktop.type(text)?.code ?? "ok" }
    let long = String(repeating: "many words ", count: 20)

    // It arrived.
    check(code(FakeDesktop(box("")), "hello") == "ok", "an empty field")
    check(code(FakeDesktop(box("ab", caret: 1)), long) == "ok", "between other text")
    check(code(FakeDesktop(box("hello", caret: 0, selected: 5)), "hello") == "ok", "over the same text")
    check(code(FakeDesktop(box("Hi hello")), " hello") == "ok", "text that was there once already")
    check(code(FakeDesktop(box("")), "w\u{F6}rld e\u{301}") == "ok", "accents")
    check(code(FakeDesktop(box("")) { $0.focus?.insert($1.replacingOccurrences(of: "'", with: "\u{2019}")) }, "don't") == "ok",
          "a curly quote is the quote that was typed")
    check(code(FakeDesktop(box("")) { $0.focus?.insert($1.replacingOccurrences(of: " ", with: "\u{A0}")) }, "a b") == "ok",
          "pages keep spaces as another kind")
    let unnumbered = box("old ")
    unnumbered.attributes["AXSelectedTextRange"] = nil
    check(code(FakeDesktop(unnumbered) { $0.focus?.attributes["AXValue"] = "old " + $1 }, "new") == "ok", "a field without a caret")
    check(code(FakeDesktop(box("")) { desktop, text in
      desktop.focus?.attributes["AXValue"] = "example.com"
      desktop.focus?.attributes["AXSelectedTextRange"] = NSRange(location: 3, length: 8)
    }, "exa") == "ok", "an address the app completes")
    let slow = FakeDesktop(box("")) { _, _ in }
    slow.later = { if $1 == 20 { $0.focus?.insert("hello") } }
    check(code(slow, "hello") == "ok", "an app that takes a while")

    // It did not, or not as typed.
    let lost = FakeDesktop(box("")) { _, _ in }
    let missing = lost.type("hello")
    check(missing?.code == "input_failed", "text that never arrives is a failure")
    check(missing?.message.contains("hello") == false && lost.clock < 3, "it does not repeat the text or wait long")
    check(code(FakeDesktop(box("hello", caret: 0)) { _, _ in }, "hello") == "input_failed", "nor does text that was there before count")
    check(code(FakeDesktop(unnumbered) { _, _ in }, "new") == "input_failed", "without a caret either")
    check(code(FakeDesktop(box("")) { $0.focus?.insert(String($1.dropFirst(2))) }, "hello") == "input_failed", "the first letters are lost")
    var pieces = 0
    check(code(FakeDesktop(box("")) { pieces += 1; if pieces != 3 { $0.focus?.insert($1) } }, long) == "input_failed", "a piece is lost")
    check(code(FakeDesktop(box("")) { $0.focus?.insert($1.capitalized) }, "one two ") == "input_failed", "capital letters the app made")
    let corrected = FakeDesktop(box(""))
    corrected.later = { if $1 == 3 { $0.focus?.attributes["AXValue"] = "One " } }
    check(code(corrected, "one ") == "input_failed", "a correction just after the text was there")
    let late = FakeDesktop(box(""))
    late.later = { desktop, _ in if desktop.clock > 0.28 { desktop.focus?.attributes["AXValue"] = "One " } }
    check(code(late, "one ") == "input_failed", "a correction that takes the app a moment")

    // Notes: the field is only named once it holds something, or is replaced when it is corrected.
    func unnamed(_ change: @escaping (FakeDesktop) -> Void) -> FakeDesktop {
      let desktop = FakeDesktop(nil) { desktop, text in
        if desktop.focus == nil { desktop.focus = box("") }
        desktop.focus?.insert(text)
      }
      desktop.later = { if $1 == 3 { change($0) } }
      return desktop
    }
    check(code(unnamed { _ in }, "wait -- what... ") == "ok", "a field first named with its text")
    check(code(unnamed { $0.focus?.attributes["AXValue"] = "Wait — what… " }, "wait -- what... ") == "input_failed",
          "a correction there")
    check(code(unnamed { $0.focus?.attributes["AXValue"] = "I saw the cat " }, "I saw teh cat ") == "input_failed",
          "a word corrected there")
    check(code(unnamed { $0.focus?.attributes["AXValue"] = "" }, "hello") == "ok", "a field there that passed its text on")
    check(code(unnamed { $0.focus?.insert(" world") }, "hello") == "ok", "a field there that completes the text")
    let replaced = FakeDesktop(box(""))
    replaced.later = { if $1 == 3 { $0.focus?.gone = true; $0.focus = box("Wait — what… ") } }
    check(code(replaced, "wait -- what... ") == "input_failed", "a correction in a new field")
    let moved = FakeDesktop(box(""))
    moved.later = { if $1 == 3 { $0.focus?.gone = true; $0.focus = box("Miami") } }
    check(code(moved, "hello") == "ok", "the next field, which holds something else")

    // Nobody can tell.
    let mute = box(nil)
    check(code(FakeDesktop(mute), "hello") == "outcome_unknown", "a field that tells nothing")
    check(code(FakeDesktop(nil), "hello") == "outcome_unknown", "no field has the keys")
    check(code(FakeDesktop(box("", width: 1)) { _, _ in }, "hello") == "outcome_unknown", "the hidden field of an editor that draws its own text")
    let caretOnly = box(nil, caret: 4)
    check(code(FakeDesktop(caretOnly), "hello") == "ok", "a caret that moved by the text")
    check(code(FakeDesktop(box(nil, caret: 4)) { _, _ in }, "hello") == "input_failed", "a caret that did not move")
    let hung = FakeDesktop(box(""))
    hung.keys = { desktop, _ in desktop.focus?.silent = true }
    check(code(hung, "hello") == "outcome_unknown", "an app that stops answering")
    let secret = FakeDesktop(box(""))
    secret.keys = { desktop, _ in desktop.focus?.attributes["AXSubrole"] = "AXSecureTextField"; desktop.focus?.asked = [] }
    check(code(secret, "hello") == "outcome_unknown" && secret.focus?.asked.contains("AXValue") == false,
          "a field that turns into a password field is not read")

    // The keys go to another field.
    let (first, second) = (box("old"), box(""))
    check(code(FakeDesktop(first) { $0.focus = second; second.insert($1) }, "hello") == "ok", "a click before it still had to move the focus")
    let same = box("hello", caret: 0)
    check(code(FakeDesktop(box("old")) { desktop, _ in desktop.focus = same }, "hello") == "input_failed", "the other field held it all along")
    let digits = [box(""), box("")]
    check(code(FakeDesktop(digits[0]) { desktop, text in
      for (box, digit) in zip(digits, text) { box.insert(String(digit)) }
      desktop.focus = digits[1]
    }, "42") == "ok", "a box for every digit")
    let focused = box("")
    var before = 0
    var looksBeforeKeys = 0
    let waited = failure {
      try typeText("hello", permit: .always, check: { _ in nil }, read: { (known: FakeElement?) in
        before += 1
        return try look(at: KeyFocus(element: before < 4 ? nil : try ElementBasics(focused)), known)
      }, now: { Double(before) / 100 }, pause: { _ in }) { looksBeforeKeys = before; focused.insert(String(decoding: $0, as: UTF16.self)) }
    }
    check(waited == nil && looksBeforeKeys == 4 && focused.attributes["AXValue"] as? String == "hello", "waits for a field that is about to get the keys")

    // Return can send the text away.
    let chat = box("")
    let sends: (FakeDesktop, String) -> Void = { desktop, text in
      for letter in text {
        if letter == "\n" { desktop.focus?.attributes["AXValue"] = ""; desktop.focus?.attributes["AXSelectedTextRange"] = NSRange(location: 0, length: 0) } else { desktop.focus?.insert(String(letter)) }
      }
    }
    check(code(FakeDesktop(chat, keys: sends), "hello\n") == "ok", "a message that is sent with Return")
    check(code(FakeDesktop(box("")) { _, _ in }, "hello\n") == "input_failed", "its text never arrived")
    check(code(FakeDesktop(box("")), "one\ntwo\n\nthree") == "ok", "lines in a text box")
    let joins: (FakeDesktop, String) -> Void = { if $1 != "\n" { $0.focus?.insert($1) } }
    check(code(FakeDesktop(box(""), keys: joins), "one\ntwo") == "input_failed", "a line break the app ignored")
    check(code(FakeDesktop(box("")), "a\na\naa") == "ok", "lines that look like two others joined")
    check(code(FakeDesktop(box("")) { $0.focus?.insert($1.replacingOccurrences(of: "\n", with: "\n    ")) }, "one {\ntwo") == "ok", "an editor that indents")
    var halves = 0
    check(code(FakeDesktop(box("")) { halves += 1; if halves == 1 { $0.focus?.insert($1) } }, "one\ntwo") == "input_failed", "the later lines are lost")
    check(code(FakeDesktop(box(""), keys: sends), "one\ntwo\n") == "outcome_unknown", "later lines that were sent away")

    // The owner stops it while the text is looked for.
    let stopping = FakeDesktop(box("")) { _, _ in }
    stopping.later = { desktop, _ in desktop.stopped = true }
    check(stopping.type("hello")?.message.hasPrefix("It was stopped.") == true, "a stop ends the wait")
  }

  static func heldInput() {
    let queue = DispatchQueue(label: "held"), stops = StopCount()
    var sent: [String] = [], hasPlace = true, down: Set = ["left", "right"]
    let held = HeldInput(
      queue: queue, stops: stops, key: { sent.append($0); throw noAnswer },
      buttons: {
        sent += $0.keys.sorted() + ($1 == .other ? [] : ["\($1)"])
        return hasPlace ? [:] : $0
      }, isDown: { down.contains($0) })
    let press = Press(at: CGPoint(x: 800, y: 500), app: 7)
    /// What is let go of by the time the queue comes to what follows a stop.
    func afterStop(_ reason: StopReason = .other) -> [String] {
      sent = []
      stops.stop(reason)
      return queue.sync { sent }
    }
    /// How the "up" for a button or a key is answered: true done already, false still to do, nil refused.
    func up(_ name: String) -> Bool? {
      queue.sync { try? name == "left" || name == "right" ? held.wasStopped(button: name) : held.wasStopped(key: name) }
    }
    check(afterStop() == [], "nothing is held")
    queue.sync {
      for key in ["shift", "a", "b"] { held.pressed(key: key) }
      for button in ["left", "right"] { held.pressed(button: button, press) }
      held.released(key: "b")
    }
    check(afterStop() == ["a", "shift", "left", "right"], "a stop lets go of everything, whatever fails")
    check(queue.sync { held.keys.isEmpty && held.buttons.isEmpty }, "and nothing is held any more")
    check(afterStop() == [], "once")
    check(up("a") == nil && up("left") == nil, "an up that was to complete something is refused after a stop")
    let refusal = failure { _ = try queue.sync { try held.wasStopped(button: "left") } }
    check(refusal?.code == "input_failed" && refusal?.message.hasPrefix("It was stopped.") == true, "saying that it was stopped, every time")
    check(afterStop(.watchOff) == [], "turning the watch off finds nothing held")
    check(up("a") == true && up("left") == true, "from then on it is the desktop app letting go, and that is done")
    check(up("a") == false && up("left") == false, "that one time")
    check(up("b") == false, "nor for what was up before the stop")
    queue.sync { held.pressed(key: "shift"); held.pressed(button: "right", press) }
    check(up("shift") == false && up("right") == false, "pressed again it is held again")
    check(afterStop(.watchOff) == ["shift", "right", "watchOff"], "turning the watch off lets go too")
    check(up("shift") == true && up("right") == true, "and the up after that is done already")

    for reason in [StopReason.ownersButton("left"), .escape] {
      queue.sync { held.pressed(button: "left", press) }
      check(afterStop(reason) == ["left", "\(reason)"], "what stopped it is passed on")
    }
    // The owner stops with two inputs in a row: only the first one finds something to do.
    queue.sync { held.pressed(button: "left", press); sent = []; stops.stop(.escape); stops.stop() }
    check(queue.sync { sent } == ["left", "escape"], "the first stop decides")

    // The stop comes while a press is on its way to the app: past the permit, not yet noted as held.
    let began = DispatchSemaphore(value: 0), stopped = DispatchSemaphore(value: 0)
    sent = []
    queue.async {
      began.signal()
      stopped.wait()
      held.pressed(button: "left", press)
    }
    began.wait()
    stops.stop()
    stopped.signal()
    check(queue.sync { sent } == ["left"], "a press in flight does not stay down, and nobody waits for it")
    check(up("left") == nil, "and its up is refused as well")

    // No place to let go of a button: it stays down.
    /// What was tried before the next use of the mouse, and whether that may go on.
    func next() -> ([String], Bool) {
      sent = []
      let refusal = failure { try queue.sync { try held.freeMouse() } }
      check(refusal == nil || refusal?.code == "input_failed", "refused as failed")
      return (queue.sync { sent }, refusal == nil)
    }
    func getStuck(_ buttons: [String] = ["left"]) {
      hasPlace = false
      queue.sync { for button in buttons { held.pressed(button: button, press) } }
      check(afterStop() == buttons.sorted(), "a stop tries to let go")
    }
    check(next() == ([], true), "with nothing down the mouse is free")
    getStuck()
    check(next() == (["left"], false), "a button that is still down is tried again before the mouse is used, which is refused")
    check(next() == (["left"], false), "every time")
    let still = failure { _ = try queue.sync { try held.wasStopped(button: "left") } }
    check(still?.code == "input_failed" && still?.message.contains("still down") == true, "its up is refused, saying that it is down")
    check(afterStop() == [], "the owner's typing does not send the pointer away each time")
    hasPlace = true
    check(next() == (["left"], true), "once there is a place it is let go of")
    check(next() == ([], true), "once")
    getStuck()
    check(afterStop(.watchOff) == [] && up("left") == true, "the desktop app letting go is answered as done")
    check(next() == (["left"], false), "but the button is still down")
    check(afterStop(.ownersButton("right")) == [] && next() == (["left"], false), "another button of the owner's changes nothing")
    check(afterStop(.ownersButton("left")) == [] && next() == ([], true), "the owner's click ends it")
    getStuck(["left", "right"])
    queue.sync { stops.onOwnersRelease("left") }
    check(next() == (["right"], false), "and so does their letting go, for that button")
    queue.sync { stops.onOwnersRelease("right") }
    check(next() == ([], true), "each for itself")
    getStuck(["left", "right"])
    check(afterStop(.watchOff) == [], "with the watch off nobody hears the owner's click")
    down = ["right"]
    check(up("left") == true && next() == (["right"], false), "one that is up is not let go of again, the other one is")
    down = []
    check(next() == ([], true), "with none down the mouse is free, and nothing is sent")

    // The owner's own presses.
    let presses = StopCount()
    for button in ["left", "right", "left"] { presses.stop(.ownersButton(button)) }
    for reason in [StopReason.other, .escape, .watchOff] { presses.stop(reason) }
    check(["left", "right", "middle"].map(presses.ownersPresses) == [2, 1, 0], "each button is counted, and other stops are not")
  }

  static let menuBar = ScreenWindow(app: 1, layer: 24, isMenuBar: true, frame: CGRect(x: 0, y: 0, width: 1440, height: 25))
  static func window(of app: Int32, _ x: Double, _ y: Double, _ width: Double, _ height: Double, layer: Int = 0) -> ScreenWindow {
    ScreenWindow(app: app, layer: layer, frame: CGRect(x: x, y: y, width: width, height: height))
  }

  /// Two displays next to each other and one above, each with a menu bar, and a window of app 7 below it.
  /// The pointer arrives where it is sent `delay` later.
  final class FakeMouse: Mouse {
    var screens = [
      CGRect(x: 0, y: 0, width: 1440, height: 900), CGRect(x: -1920, y: -200, width: 1920, height: 1080),
      CGRect(x: 100, y: -1080, width: 1000, height: 1080),
    ]
    lazy var windows = screens.map {
      ScreenWindow(app: 1, layer: 24, isMenuBar: true, frame: CGRect(x: $0.minX, y: $0.minY, width: $0.width, height: 25))
    } + [window(of: 7, 0, 25, 1440, 875)]
    var drags = 0
    /// The first drag from here begins to drag something that can be dropped.
    var beginsDrag = false
    var failingDrag: Int?
    /// The owner presses the left button after this many things were done.
    var ownerPressesAfter: Int?
    func ownersPresses(of button: String) -> Int {
      button == "left" && ownerPressesAfter.map { did.count >= $0 } == true ? 1 : 0
    }
    var isEscapeSafe = true
    /// How long the app takes to tell, and how often it was asked.
    var answerSeconds = 0.0, asked = 0
    func mayPressEscape() -> Bool {
      asked += 1
      wait(answerSeconds)
      return isEscapeSafe
    }
    /// The owner lets go of the left button this long after the stop.
    var ownerReleasesAt = Double.infinity
    /// How often they had let go of it before.
    var releasesBefore = 0
    func ownersReleases(of button: String) -> Int { releasesBefore + (button == "left" && clock >= ownerReleasesAt ? 1 : 0) }
    private(set) var escapedAt: Double?
    private(set) var location: CGPoint
    var did: [String] = []
    var fails = false
    private let delay: Double
    /// How far the owner moves the pointer in each wait.
    private let owner: CGPoint
    private var clock = 0.0
    private var coming: [(at: Double, to: CGPoint)] = []

    init(at x: Double, _ y: Double, delay: Double = 0, owner: CGPoint = .zero) {
      (location, self.delay, self.owner) = (CGPoint(x: x, y: y), delay, owner)
    }
    func letGo(of button: String, at point: CGPoint) throws {
      did.append("\(button) \(Int(point.x)),\(Int(point.y))")
      if fails { throw noAnswer }
      go(to: point)
    }
    func drag(to point: CGPoint) throws {
      did.append("drag \(Int(point.x)),\(Int(point.y))")
      if did.filter({ $0.hasPrefix("drag") }).count == failingDrag { throw noAnswer }
      if beginsDrag { (drags, beginsDrag) = (drags + 1, false) }
      go(to: point)
    }
    func move(to point: CGPoint) throws { did.append("move"); go(to: point) }
    func pressEscape() throws { did.append("escape"); escapedAt = clock; if fails { throw noAnswer } }
    func wait(_ seconds: Double) {
      clock += seconds
      location = CGPoint(x: location.x + owner.x, y: location.y + owner.y)
      arrive()
    }
    func settled() -> CGPoint {
      clock = .infinity
      arrive()
      return location
    }
    func go(to point: CGPoint) {
      coming.append((clock + delay, point))
      arrive()
    }
    /// When an app begins to drag something that can be dropped.
    var beginsAt = Double.infinity
    private func arrive() {
      if clock >= beginsAt { (drags, beginsAt) = (drags + 1, .infinity) }
      while let next = coming.first, next.at <= clock {
        location = next.to
        coming.removeFirst()
      }
    }
  }

  /// The owner's click on a file that is being dragged drops it after 150 ms, unless Escape comes first.
  static func stoppedDrags() {
    let queue = DispatchQueue(label: "drags"), stops = StopCount()
    var mouse = FakeMouse(at: 800, 500)
    let held = HeldInput(
      queue: queue, stops: stops, key: { _ in }, buttons: { letGo(of: $0, after: $1, mouse) }, isDown: { _ in true })
    /// Moves with these answers of the app, the drag running from the second one on. Then the owner clicks.
    /// Returns how often the app was asked before that.
    func click(
      after answers: [Bool?], safe: Bool = true, slow seconds: Double = 0, reason: StopReason = .ownersButton("left")
    ) -> Int {
      mouse = FakeMouse(at: 800, 500)
      (mouse.isEscapeSafe, mouse.answerSeconds, mouse.ownerReleasesAt) = (safe, seconds, 0.15)
      mouse.releasesBefore = stops.ownersReleases(of: "left")
      var asked = 0
      queue.sync {
        held.pressed(button: "left", Press(at: CGPoint(x: 700, y: 400), app: 7))
        held.prepareEscape(drags: 0) { asked += 100; return true }
        for answer in answers { held.prepareEscape(drags: 1) { asked += 1; return answer } }
      }
      mouse.drags = 1
      stops.stop(reason)
      queue.sync {}
      return asked
    }

    check(click(after: [true, true], slow: 0.5) == 1, "the app is asked once a drag has begun, and once only")
    check(mouse.did == ["escape"] && mouse.escapedAt == 0 && mouse.asked == 0, "a click then cancels it at once, however slow the app is")
    check(click(after: [nil, true, true], slow: 0.5) == 2 && mouse.escapedAt == 0, "without an answer the next move asks again")
    check(click(after: [nil, nil, true, true]) == 2, "after two moves without one no other move is held up")
    check(mouse.did == ["escape"] && mouse.asked == 1, "the click still asks then")
    _ = click(after: [])
    check(mouse.did == ["escape"] && mouse.escapedAt == 0 && mouse.asked == 1, "with no move since it began the click asks, without a wait")
    _ = click(after: [nil], slow: 0.1)
    check(mouse.did == ["escape"] && mouse.escapedAt == 0.1, "in time when the app answers before the owner lets go")
    _ = click(after: [nil], slow: 0.5)
    check(mouse.did == [], "none after the owner let go: the drag is over, and something else would get it")
    _ = click(after: [false])
    check(mouse.did == [] && mouse.asked == 0, "none into a password field")
    _ = click(after: [nil], safe: false)
    check(mouse.did == [], "nor when it stays unknown")
    _ = click(after: [true], slow: 0.5, reason: .other)
    check(mouse.did == ["escape", "left 720,4", "move"], "another stop lets go of the button too")

    stops.ownerReleased("left")
    _ = click(after: [true])
    check(mouse.did == ["escape"], "what the owner let go of before the press does not count")

    // Still down after a stop. By the next try the keyboard can be somewhere else.
    for (first, then) in [(true, false), (false, true)] {
      mouse = FakeMouse(at: 800, 500)
      (mouse.drags, mouse.fails, mouse.isEscapeSafe) = (1, true, then)
      let down = letGo(of: ["left": Press(at: CGPoint(x: 700, y: 400), app: 7, mayEscape: first)], after: .other, mouse)
      (mouse.did, mouse.fails) = ([], false)
      _ = letGo(of: down, after: .other, mouse)
      check(down.count == 1 && mouse.asked == 1 && mouse.did.contains("escape") == then, "the next try asks again, first \(first)")
    }

    // A drag that is only beginning.
    mouse = FakeMouse(at: 800, 500)
    mouse.beginsAt = 0.03
    _ = letGo(of: ["left": Press(at: CGPoint(x: 700, y: 400), app: 7)], after: .ownersButton("left"), mouse)
    check(mouse.did == ["escape"] && mouse.escapedAt == 0.05, "one that is only beginning is waited for")

    var releases: [String] = []
    let counted = StopCount()
    counted.onOwnersRelease = { releases.append($0) }
    for button in ["left", "right", "left"] { counted.ownerReleased(button) }
    check(["left", "right", "middle"].map(counted.ownersReleases) == [2, 1, 0] && releases.count == 3, "each letting go is counted and told")
  }

  static func lettingGo() {
    /// What the last stop left down.
    var down: [String: Press] = [:]
    /// The press was of app 7 at (800, 500), when nothing had been dragged yet.
    func stop(
      _ buttons: [String] = ["left"], by reason: StopReason = .other, app: Int32? = 7, control: CGRect? = nil,
      native: Bool = false, inPlace: Bool = false, on mouse: FakeMouse
    ) -> [String] {
      let press = Press(
        at: CGPoint(x: 800, y: 500), app: app, control: control, isNativeButton: native, endsInPlace: inPlace)
      down = letGo(of: Dictionary(uniqueKeysWithValues: buttons.map { ($0, press) }), after: reason, mouse)
      return mouse.did
    }
    func at(_ x: Double = 800, _ y: Double = 500, drags: Int = 0, windows: [ScreenWindow]? = nil, screens: Int = 3) -> FakeMouse {
      let mouse = FakeMouse(at: x, y)
      mouse.screens = Array(mouse.screens.prefix(screens))
      mouse.drags = drags
      if let windows { mouse.windows = windows }
      return mouse
    }
    let send = CGPoint(x: 800, y: 500)

    var mouse = at()
    check(stop(on: mouse) == ["left 720,4", "move"], "a button that is held is let go of in the menu bar, not where it was pressed")
    check(mouse.settled() == send, "and the pointer is back")
    check(stop(["right", "left", "middle"], on: at()) == ["left 720,4", "middle 720,4", "right 720,4", "move"], "all at once")
    check(stop([], on: at(drags: 1)) == [], "without a button nothing happens")

    // Escape
    mouse = at(drags: 1)
    check(stop(on: mouse) == ["escape", "left 720,4", "move"], "a drag is cancelled before that")
    check(mouse.settled() == send, "the pointer is back after a drag too")
    check(stop(on: at(300, 200)) == ["left 720,4", "move"], "selecting text is no drag: Escape would close the window it is in")
    check(stop(by: .escape, on: at(drags: 1)) == ["left 720,4", "move"], "the owner's Escape is not followed by another")
    mouse = at(drags: 1)
    mouse.isEscapeSafe = false
    check(stop(on: mouse) == ["left 720,4", "move"], "nor is one sent into a password field, or what may be one")

    // The owner's own press of the same button
    check(stop(by: .ownersButton("left"), on: at()) == [], "the button that the owner holds down now is theirs to let go of")
    check(stop(by: .ownersButton("left"), on: at(drags: 1)) == ["escape"], "though a drag is still cancelled")
    check(stop(by: .ownersButton("right"), on: at()) == ["left 720,4", "move"], "another button of the owner's changes nothing")
    check(stop(["left", "right"], by: .ownersButton("right"), on: at()) == ["left 720,4", "move"], "each for itself")

    mouse = at(drags: 1)
    mouse.fails = true
    check(stop(on: mouse) == ["escape", "left 720,4", "move"], "what fails keeps nothing else from being tried")
    check(down["left"] != nil, "and the button counts as down")
    check(mouse.settled() == send, "nor the pointer from staying")

    // A full screen app, and a menu bar that hides itself: the app reaches up to the top.
    let full = window(of: 7, 0, 0, 1440, 900), button = CGRect(x: 760, y: 480, width: 80, height: 40)
    check(stop(on: at(windows: [full], screens: 1)) != ["left 720,4", "move"], "the top of a full screen app is not neutral")
    check(stop(control: button, on: at(windows: [full], screens: 1)) == ["left 4,450", "move"], "without any other place it is the farthest one")
    check(down.isEmpty, "and nothing is still down")
    let wide = CGRect(x: 0, y: 100, width: 1440, height: 800), top = CGRect(x: 300, y: 0, width: 900, height: 120)
    check(stop(control: wide, on: at(windows: [full], screens: 1)) == ["left 360,4", "move"], "but not on the control, however far that reaches")
    check(stop(control: top, on: at(windows: [full], screens: 1)) == ["left 4,450", "move"], "also when it lies along the top")
    check(stop(control: full.frame, on: at(windows: [full], screens: 1)) == [], "one that covers them all is never let go of on it")
    check(down.keys.sorted() == ["left"], "and stays down")
    check(stop(["left", "right"], on: at(windows: [full], screens: 1)) == [], "nor is one that the app did not name: it can be as large as the window")
    check(down.keys.sorted() == ["left", "right"], "each stays down")
    check(stop(["left", "right"], by: .ownersButton("left"), on: at(windows: [full], screens: 1)) == [] && down.keys.sorted() == ["right"], "but not the owner's")
    // Something that can be dropped, with Escape refused or not sent.
    for (windows, what) in [([full], "a full screen app"), ([window(of: 7, 300, 100, 600, 600)], "beside its windows"), ([], "no list")] {
      mouse = at(drags: 1, windows: windows, screens: 1)
      mouse.isEscapeSafe = false
      check(stop(control: button, on: mouse) == [] && down["left"]?.drags == 0, "what can be dropped stays where it is: \(what)")
      mouse.windows += [menuBar]
      mouse.windows.removeAll { $0.frame == full.frame }
      check(letGo(of: down, after: .other, mouse).isEmpty && mouse.did == ["left 720,4", "move"], "until there is a menu bar: \(what)")
    }
    mouse = at(drags: 1, windows: [full], screens: 1)
    check(stop(on: mouse) == ["escape"] && down["left"] != nil, "a cancelled drag can stay down as well")
    check(letGo(of: down, after: .other, mouse).count == 1 && mouse.did == ["escape"], "and is not cancelled again by the next try")
    check(stop(control: button, on: at(windows: [menuBar, full], screens: 1)) == ["left 4,450", "move"], "a menu bar that is listed although it hides does not count")
    check(stop(control: button, on: at(windows: [window(of: 9, 0, 0, 1440, 300), full], screens: 1)) == ["left 4,450", "move"], "nor does a window that only hides the app's")
    check(stop(control: button, on: at(windows: [window(of: 7, 200, 0, 1000, 900)], screens: 1)) == ["left 4,450", "move"], "beside the app's windows it is neutral")
    check(stop(on: at(windows: [window(of: 7, 200, 25, 1000, 875, layer: 101), menuBar], screens: 1)) == ["left 720,4", "move"], "a menu of the app lies elsewhere")
    check(stop(control: button, on: at(windows: [window(of: 7, 0, 0, 1440, 900, layer: 101), menuBar], screens: 1)) == ["left 4,450", "move"], "one above the menu bar counts")
    check(stop(on: at(windows: [menuBar, window(of: 7, 0, 0, 1440, 900, layer: 20)], screens: 1)) == ["left 720,4", "move"], "the Dock's clear window lies below it")

    // The system's buttons are pressed wherever the mouse button comes up, unless a drag left them before.
    let left = ["drag 720,4", "drag 720,4", "left 720,4", "move"]
    mouse = at()
    check(stop(native: true, on: mouse) == left, "a native button is left by a drag, then let go of")
    check(mouse.settled() == send && down.isEmpty, "with the pointer back and nothing down")
    check(stop(by: .escape, native: true, on: at()) == left, "after the owner's Escape as well")
    check(stop(["left", "right", "middle"], native: true, on: at()) == left[..<3] + ["middle 720,4", "right 720,4", "move"], "one drag for all of them")
    check(stop(["right", "middle"], native: true, on: at()) == ["middle 720,4", "right 720,4", "move"], "and none for the others alone")
    check(stop(by: .ownersButton("left"), native: true, on: at()) == [], "nor for the owner's own press")
    check(
      stop(control: button, native: true, on: at(windows: [full], screens: 1)) == ["drag 4,450", "drag 4,450", "left 4,450", "move"],
      "in a full screen app too")
    check(stop(control: full.frame, native: true, on: at(windows: [full], screens: 1)) == [], "without a place there is no drag either")
    check(stop(native: true, on: at(drags: 1)) == ["escape", "left 720,4", "move"], "what is being dragged already has left it")
    for failing in [1, 2] {
      mouse = at()
      mouse.failingDrag = failing
      check(stop(native: true, on: mouse) == Array(left[..<failing]) && down["left"]?.isNativeButton == true, "one that cannot be left stays down: \(failing)")
    }
    // A slider or text: right where the pointer is.
    check(stop(inPlace: true, on: at(840, 510)) == ["left 840,510"] && down.isEmpty, "a slider stays as it is")
    check(stop(inPlace: true, on: at(windows: [])) == ["left 800,500"] && down.isEmpty, "it needs no other place")
    check(
      stop(["left", "right"], inPlace: true, on: at()) == ["left 800,500", "right 720,4", "move"],
      "the other buttons go elsewhere")
    check(
      stop(inPlace: true, on: at(drags: 1)) == ["escape", "left 720,4", "move"],
      "text that is really dragged is not dropped there")
    do {
      let mouse = at()
      mouse.ownerPressesAfter = 0
      check(stop(inPlace: true, on: mouse) == [] && down.isEmpty, "nor is the owner's press of it let go of")
    }
    // The owner's own press after the stop: never carried along, nor cut off.
    func pressing(_ buttons: [String] = ["left"], after count: Int, starting: Bool = false) -> [String] {
      let mouse = at()
      (mouse.ownerPressesAfter, mouse.beginsDrag) = (count, starting)
      return stop(buttons, native: true, on: mouse)
    }
    check(pressing(after: 0) == [] && down.isEmpty, "a press of the owner's before the drag leaves it all to them")
    check(pressing(after: 1) == Array(left[..<1]) && down.isEmpty, "one after the first drag is not dragged again")
    check(pressing(after: 2) == Array(left[..<2]) && down.isEmpty, "nor let go of after the second")
    check(pressing(["left", "right"], after: 0) == ["right 720,4", "move"], "the other buttons are still let go of")
    check(pressing(["left", "right"], after: 1) == ["drag 720,4", "right 720,4", "move"], "then, too")
    check(pressing(after: 1, starting: true) == ["drag 720,4", "escape"], "a drag that began is still cancelled")
    mouse = at()
    mouse.ownerPressesAfter = 0
    check(stop(on: mouse) == [], "so it is without a drag")

    // Without a menu bar such a button stays in its own window, never over the desktop: a drag can begin late.
    let small = window(of: 7, 700, 400, 300, 200), dock = window(of: 1, 0, 0, 1440, 900, layer: 20)
    let inside = ["drag 996,500", "drag 996,500", "left 996,500", "move"]
    check(stop(control: button, native: true, on: at(windows: [small], screens: 1)) == inside, "it goes to an edge of its window")
    check(stop(control: button, native: true, on: at(windows: [dock, small], screens: 1)) == inside, "also below the Dock's clear window")
    check(stop(control: button, on: at(windows: [small], screens: 1)) == ["left 720,4", "move"], "what is not dragged goes outside as before")
    let over = window(of: 9, 900, 300, 400, 400)
    check(
      stop(control: button, native: true, on: at(windows: [over, small], screens: 1)) == ["drag 850,404", "drag 850,404", "left 850,404", "move"],
      "not where another app's window hides it")
    check(stop(control: small.frame, native: true, on: at(windows: [small], screens: 1)) == [] && down.count == 1, "stays down when it fills its window")
    check(stop(native: true, on: at(windows: [small], screens: 1)) == [] && down.count == 1, "or its place is not known")

    // A bookmark in a toolbar is a button that can be dragged itself.
    func starting(_ mouse: FakeMouse) -> FakeMouse {
      mouse.beginsDrag = true
      return mouse
    }
    for reason in [StopReason.other, .escape] {
      check(stop(by: reason, native: true, on: starting(at())) == ["drag 720,4", "escape", "left 720,4", "move"], "a drag that this begins is cancelled")
    }
    mouse = starting(at(windows: [window(of: 7, 300, 100, 600, 600)], screens: 1))
    mouse.isEscapeSafe = false
    check(stop(control: button, native: true, on: mouse) == ["drag 450,104", "move"], "or stays down where it can be dropped")
    check(mouse.settled() == send && down["left"]?.drags == 0, "with the pointer back")
    mouse.windows += [menuBar]
    check(letGo(of: down, after: .other, mouse).isEmpty && mouse.did == ["drag 450,104", "move", "left 720,4", "move"], "until there is a menu bar")
    mouse = FakeMouse(at: 800, 500, owner: CGPoint(x: 3, y: 2))
    check(stop(native: true, on: mouse) == left, "with the owner moving it comes up where the last drag went")
    check(mouse.settled() == CGPoint(x: 806, y: 504), "and what the owner moved is kept")

    // A second display
    let second = window(of: 7, -1920, -200, 1920, 1080)
    mouse = at(-900, 300, windows: [menuBar, second], screens: 2)
    check(stop(on: mouse) == ["left 720,4", "move"], "full screen on the second display: the menu bar of the main one")
    check(mouse.settled() == CGPoint(x: -900, y: 300), "and back to the other display")
    check(stop(on: at(-900, 300, windows: [full, second], screens: 2)) != ["left -960,-196", "move"], "full screen on both: not the top either")
    check(stop(on: at(-900, 300, windows: [second, window(of: 9, 0, 0, 1440, 900)], screens: 2)) == ["left 720,4", "move"], "another app's display does, too")
    mouse = at(-900, 300, drags: 1, windows: [second, window(of: 9, 0, 0, 1440, 900)], screens: 2)
    mouse.isEscapeSafe = false
    check(stop(on: mouse) == [], "but not for what could be dropped there")

    // What is not known
    check(stop(app: nil, on: at()) == ["left 720,4", "move"], "pressed on the desktop: the menu bar")
    check(stop(app: nil, on: at(windows: [menuBar, full], screens: 1)) == [], "unless a window is there")
    check(stop(control: button, on: at(windows: [], screens: 1)) == ["left 4,450", "move"], "no list of windows proves nothing")
    check(stop(on: at(screens: 0)) == [], "without a display there is no place but the pointer's, and that is the control's")

    // The owner moves on while the pointer is away, or before it has gone.
    mouse = FakeMouse(at: 800, 500, delay: 0.012, owner: CGPoint(x: 3, y: 2))
    check(stop(on: mouse) == ["left 720,4", "move"], "with the owner moving")
    check(mouse.settled() == CGPoint(x: 803, y: 502), "what the owner moved before the pointer jumped went with the jump")
    let bar = CGPoint(x: 720, y: 4)
    check(backFrom(bar, before: send, now: CGPoint(x: 735, y: 1)) == CGPoint(x: 815, y: 497), "the owner's movement is kept")
    check(backFrom(bar, before: send, now: send) == send, "not gone yet: where it is")
    check(backFrom(bar, before: send, now: CGPoint(x: 790, y: 505)) == CGPoint(x: 790, y: 505), "also with the owner moving")
    mouse = FakeMouse(at: 800, 500, delay: 5)
    check(stop(on: mouse) == ["left 720,4", "move"], "a pointer that does not get there is waited for only so long")
    check(mouse.settled() == send, "and is back once it did")

    mouse = FakeMouse(at: 100, 500, delay: 0.012)
    mouse.go(to: CGPoint(x: 700, y: 10))
    check(stop(on: mouse) == ["left 1080,4", "move"], "a press that is still on its way counts as the place of the pointer")
    check(mouse.settled() == CGPoint(x: 700, y: 10), "and that is where it is back")

    // Displays
    func neutral(_ x: Double, _ y: Double) -> String? { stop(on: at(x, y)).first }
    check(neutral(-5, 300) == "left -960,-196", "the display the pointer is on, left of the main one")
    check(neutral(600, -10) == "left 600,-1076", "or above it")
    check(neutral(0, 0) == "left 720,4", "a corner is on its own display")
    check(neutral(1500, 400) == "left 720,4", "off every display: the nearest")
    check(neutral(700, 10) == "left 1080,4" && neutral(740, 90) == "left 360,4", "not where the pointer is itself")
    check(neutral(100, 10) == "left 720,4", "elsewhere in the menu bar the middle is far enough")
    // With windows of the app everywhere and nowhere.
    let screens = at().screens
    for windows in [nil, screens.map { window(of: 7, $0.minX, $0.minY, $0.width, $0.height) }, [window(of: 9, 0, 0, 10, 10)]] {
      for display in screens {
        for x in stride(from: display.minX, to: display.maxX, by: 31) {
          for y in [display.minY, display.minY + 50, display.midY, display.maxY - 1] {
            let away = CGPoint(x: x, y: y)
            let point = placeToLetGo(
              of: [Press(at: away, app: 7, control: CGRect(x: x, y: y, width: 1, height: 1))], from: away, screens: screens, windows: windows ?? at().windows, canDrop: false)
            guard let point, let on = screens.first(where: { $0.contains(point) }), hypot(point.x - x, point.y - y) >= 40,
              max(min(point.x - on.minX, on.maxX - point.x), min(point.y - on.minY, on.maxY - point.y)) >= on.width / 4 - 1
            else {
              check(false, "clear of the corners and of the pointer at \(x), \(y)")
              return
            }
          }
        }
      }
    }
    check(true, "always clear of the corners and of the pointer")
  }

  // MARK: Browser-based apps

  final class FakeApp: AssistedApp {
    var on: Set<String> = []
    var turned: [String] = []
    var browserBased = true
    var answers: [String: Delivery] = [:]
    /// Switches it says no to and turns all the same.
    var obeysRefused: Set<String> = []
    /// Says yes to off and stays on.
    var sticks = false
    /// The switch that makes the page show, if any.
    var fills: String?
    /// Shows a page without any switch, but only a part of what it can do.
    var showsPart = false
    /// Switches it takes without saying afterwards that they are on, as Electron does.
    var hides: Set<String> = []
    /// Seconds until a switch does something, on a clock that only moves while the helper waits.
    var delay = 0.0
    private var clock = 0.0
    private var since: [String: Double] = [:]
    func isBrowserBased() throws -> Bool { browserBased }
    func isOn(_ name: String) throws -> Bool { on.contains(name) && !hides.contains(name) }
    func works(_ name: String) -> Bool { on.contains(name) && (delay == 0 || clock - (since[name] ?? 0) > delay) }
    func wait(_ seconds: Double, until condition: () -> Bool) -> Bool {
      let end = clock + seconds
      while !condition() {
        if clock >= end { return false }
        clock += 0.025
      }
      return true
    }
    func turn(_ name: String, on wanted: Bool) -> Delivery {
      turned.append("\(name) \(wanted)")
      if wanted { since[name] = clock }
      let answer = answers["\(name) \(wanted)"] ?? .done
      if answer != .refused || obeysRefused.contains(name) { if wanted { on.insert(name) } else if !sticks { on.remove(name) } }
      return answer
    }
    func showsPage() -> Bool { showsPart || fills.map(works) ?? false }
  }

  static func assistance() throws {
    let quiet = Assistance.quiet, full = Assistance.full
    func start(_ assistance: Assistance, _ app: FakeApp, _ process: ProcessRef = app) throws -> Bool {
      try assistance.start(app, process, secondsLeft: { 1 }, waitUntil: { $1() })
    }

    var fake = FakeApp()
    fake.fills = quiet
    var assistance = Assistance()
    check(try start(assistance, fake) && fake.on == [quiet], "the quiet switch comes first")
    check(try start(assistance, fake) && fake.turned.count == 1, "asked twice, switched once")
    assistance.stop(app, app: fake)
    check(fake.on.isEmpty, "and off again")

    fake = FakeApp()
    fake.fills = full
    check(try start(assistance, fake) && fake.on == [full], "the second one, with the first off again")

    // Chromium shows a page once anything asked what is at a point in it. Its buttons do nothing then.
    fake = FakeApp()
    fake.showsPart = true
    fake.answers = ["\(quiet) true": .refused, "\(full) true": .refused, "\(full) false": .refused]
    fake.obeysRefused = [full]
    assistance = Assistance()
    check(try start(assistance, fake) && fake.on == [full], "a page that shows already does not replace the switch")
    assistance.stop(app, app: fake)
    check(fake.on.isEmpty, "and that is switched off again")

    fake = FakeApp()
    fake.showsPart = true
    assistance = Assistance()
    check(try start(assistance, fake) && fake.on == [quiet], "the quiet switch is enough when the app says it is on")

    fake = FakeApp()
    fake.showsPart = true
    fake.answers = ["\(quiet) true": .refused, "\(full) true": .refused]
    assistance = Assistance()
    check(try !start(assistance, fake) && fake.on.isEmpty, "no switch works: a page in part is not called on")

    // Chromium and Electron say yes at once and turn the page on two seconds later.
    for showsPart in [false, true] {
      let when = showsPart ? "a page in part" : "no page"
      let electron = FakeApp()
      (electron.delay, electron.fills, electron.showsPart, electron.hides) = (2, quiet, showsPart, [quiet])
      check(
        try Assistance().start(electron, app, secondsLeft: { 8 }, waitUntil: electron.wait)
          && electron.on == [quiet] && electron.works(quiet),
        "Electron, \(when): on is said once the quiet switch works")
      let chrome = FakeApp()
      (chrome.delay, chrome.fills, chrome.showsPart, chrome.obeysRefused) = (2, full, showsPart, [full])
      chrome.answers = ["\(quiet) true": .refused, "\(full) true": .refused, "\(full) false": .refused]
      check(
        try Assistance().start(chrome, app, secondsLeft: { 8 }, waitUntil: chrome.wait)
          && chrome.on == [full] && chrome.works(full),
        "Chrome, \(when): on is said once the full switch works")
    }

    fake = FakeApp()
    fake.showsPart = true
    fake.browserBased = false
    check(try start(Assistance(), fake) && fake.turned.isEmpty, "other browsers show all of it without a switch")

    // The app took the switch but answered too late.
    fake = FakeApp()
    fake.answers = ["\(quiet) true": .refused, "\(full) true": .unanswered, "\(full) false": .unanswered]
    assistance = Assistance()
    check(try !start(assistance, fake), "no answer is not called on")
    fake.on = [full]
    assistance.stopAll { _ in fake }
    check(fake.on.isEmpty, "but it is switched off at the end")

    fake = FakeApp()
    fake.answers = ["\(quiet) true": .refused, "\(full) true": .refused]
    assistance = Assistance()
    check(try !start(assistance, fake) && fake.on.isEmpty, "refused")

    // Chromium says no to a switch and then does it.
    fake = FakeApp()
    fake.answers = ["\(quiet) true": .refused, "\(full) true": .refused, "\(full) false": .refused]
    fake.obeysRefused = [full]
    fake.fills = full
    assistance = Assistance()
    check(try start(assistance, fake) && fake.on == [full], "a no is not believed when the page shows")
    assistance.stopAll { _ in fake }
    check(fake.on.isEmpty, "and it is switched off again")

    // Switching off that got no answer is tried again.
    fake = FakeApp()
    fake.fills = quiet
    assistance = Assistance()
    _ = try start(assistance, fake)
    fake.answers = ["\(quiet) false": .unanswered]
    assistance.stop(app, app: fake)
    fake.turned = []
    assistance.stopAll { _ in fake }
    check(fake.turned == ["\(quiet) false"], "off again until the app says so")

    fake = FakeApp()
    fake.on = [full]
    assistance = Assistance()
    check(try start(assistance, fake) && fake.turned.isEmpty, "switched on by someone else")
    assistance.stopAll { _ in fake }
    check(fake.on == [full], "is left on")

    fake = FakeApp()
    fake.browserBased = false
    assistance = Assistance()
    check(try !start(assistance, fake) && fake.turned.isEmpty, "other apps are left alone")

    fake = FakeApp()
    fake.fills = quiet
    assistance.stopAll { _ in fake }
    check(try !start(assistance, fake) && fake.turned.isEmpty, "nothing is switched on after the end")

    // Whenever the time runs out, nothing is left on.
    for (fills, answer) in [(quiet, Delivery.done), (full, .done), (full, .refused), (nil, .done), (nil, .unanswered)] {
      var isOnInTime = false
      for limit in 0..<20 {
        fake = FakeApp()
        fake.fills = fills
        fake.obeysRefused = [quiet, full]
        fake.answers = ["\(quiet) true": answer, "\(full) true": answer]
        assistance = Assistance()
        var asked = 0
        let inTime = { asked < limit }
        let isOn = try assistance.start(
          fake, app, secondsLeft: { asked += 1; return inTime() ? 1 : 0 }, waitUntil: { $1() })
        check(isOn || fake.on.isEmpty, "on without saying so, time up after \(limit)")
        check(!isOn || inTime(), "said to be on after the time was up")
        isOnInTime = isOnInTime || isOn
      }
      check(isOnInTime == (fills != nil || answer == .done), "on when there is time")
    }
    // No wait is longer than what is left.
    fake = FakeApp()
    var clock = 0.0
    _ = try Assistance().start(fake, app, secondsLeft: { max(0, 2 - clock) }, waitUntil: { seconds, _ in clock += seconds; return false })
    check(clock == 2 && fake.on.isEmpty, "waits end in time")
    // An app that says yes to off and stays on is asked once more, and again at the end.
    fake = FakeApp()
    fake.sticks = true
    assistance = Assistance()
    _ = try assistance.start(fake, app, secondsLeft: { 0 }, waitUntil: { $1() })
    check(fake.turned.isEmpty, "nothing begins without time")
    clock = 0
    _ = try assistance.start(fake, app, secondsLeft: { max(0, 1 - clock) }, waitUntil: { seconds, _ in clock += seconds; return false })
    check(fake.turned == ["\(quiet) true", "\(quiet) false", "\(quiet) false"], "asked twice to go off")
    fake.sticks = false
    assistance.stopAll { _ in fake }
    check(fake.on.isEmpty, "and at the end")

    // One that hangs does not hold up the others or the end.
    let hung = Assistance()
    let first = FakeApp(), second = FakeApp()
    first.fills = quiet
    second.fills = quiet
    _ = try start(hung, first)
    _ = try start(hung, second, other)
    hung.stopAll { $0 == app ? nil : second }
    check(second.on.isEmpty, "an app that is gone does not matter")
  }
}
