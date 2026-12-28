// Lists what is visible in one window: walks the tree inside the window's edges, keeps what is
// worth telling, and cuts the list to the contract's limits. Free of platform calls.

import CoreFoundation
import Foundation

/// One element that may be listed.
struct Candidate<Element: ScreenElement> {
  let element: Element
  let context: ElementContext
  let facts: ElementFacts
  /// Its nearest container among the candidates, by position. Containers come first.
  let parent: Int?
}

/// A web page found in a window, and the address it gave then.
struct Page<Element: ScreenElement> {
  let element: Element
  let address: String?

  init(_ element: Element) throws {
    self.element = element
    address = try element.read(["AXURL"])["AXURL"] as? String
  }

  /// Whether it still is what it was found as. One that gave no address may be any page by now.
  var isUnchanged: Bool {
    guard let address, let now = try? element.read(["AXURL"])["AXURL"] as? String else { return false }
    return now == address
  }
}

struct Walk<Element: ScreenElement> {
  var candidates: [Candidate<Element>] = []
  /// The pages in the window, frames inside a page left out.
  var pages: [Page<Element>] = []
  /// Something went away during the walk, so a page may have been missed.
  var changed = false
  /// False when time or the size of the window ended it early.
  var complete = true
}

/// Where the walk is: an element still to look at and what is known from its ancestors.
private struct Step<Element: ScreenElement> {
  let element: Element
  /// Only what overlaps this can be seen.
  let clip: CGRect
  var context = ElementContext()
  var parent: Int?
  var parentName = ""
  var inPage = false
}

/// Scroll bars and the like: nothing in them is worth telling.
private let skipped: Set<String> = [
  "AXScrollBar", "AXSplitter", "AXGrowArea", "AXRuler", "AXRulerMarker", "AXValueIndicator", "AXColumn",
]
/// These hide whatever lies outside them.
private let clipping: Set<String> = ["AXWindow", "AXSheet", "AXScrollArea", "AXWebArea", "AXPopover"]

/// Lists the elements under `roots`, the window first. `expired` says when time is up.
func walk<Element: ScreenElement>(
  _ roots: [Element], valueLimit: Int = listedValueLimit, elementsMax: Int = 5_000,
  expired: () -> Bool = { false }
) throws -> Walk<Element> {
  var result = Walk<Element>()
  // An explicit stack: a deep web page must not run out of the thread's own.
  var waiting = roots.reversed().map { Step(element: $0, clip: .infinite) }
  var seen = 0
  var unanswered = 0
  while let step = waiting.popLast() {
    // An open menu given as a root of its own may also have been met inside the window.
    if step.parent == nil, result.candidates.contains(where: { $0.element == step.element }) { continue }
    guard seen < elementsMax, !expired() else {
      result.complete = false
      break
    }
    seen += 1
    do {
      waiting.append(contentsOf: try visit(step, &result, valueLimit, expired).reversed())
    } catch is ElementGone where seen > 1 {
      result.changed = true  // Screens change while they are read.
    } catch is NoAnswer where seen > 1 {
      result.complete = false
      unanswered += 1
      if unanswered == 2 { break }
    }
  }
  return result
}

/// Adds one element to the result and gives the ones inside it.
private func visit<Element: ScreenElement>(
  _ step: Step<Element>, _ result: inout Walk<Element>, _ valueLimit: Int, _ expired: () -> Bool
) throws -> [Step<Element>] {
  let basics = try ElementBasics(step.element)
  guard !skipped.contains(basics.axRole) else { return [] }
  let isMenu = basics.axRole == "AXMenu"
  let hasArea = basics.frame.map { $0.width > 0 && $0.height > 0 } ?? false
  // A closed menu has no size. An open one lies on top of the window and may reach outside it.
  if isMenu && !hasArea { return [] }
  let clip = isMenu ? .infinite : step.clip
  if let frame = basics.frame, hasArea {
    let visible = frame.intersection(clip)
    guard !visible.isNull, visible.width > 0, visible.height > 0 else { return [] }
  }

  var inside = Step(
    element: step.element, clip: clip, parent: step.parent, parentName: step.parentName, inPage: step.inPage)
  if basics.axRole == "AXWebArea" {
    if hasArea, !step.inPage { result.pages.append(try Page(step.element)) }
    // Also in one without a size: a frame in it is never the window's page.
    inside.inPage = true
  }
  if hasArea {
    let facts = try describe(basics, step.context, valueLimit: valueLimit, expired: expired)
    let repeats = facts.role == .text && facts.value == nil && facts.name == step.parentName
    if worthListing(facts), !repeats {
      result.candidates.append(
        Candidate(element: step.element, context: step.context, facts: facts, parent: step.parent))
      inside.parent = result.candidates.count - 1
      inside.parentName = facts.name
    }
    if let frame = basics.frame, clipping.contains(basics.axRole) || isMenu {
      inside = Step(
        element: inside.element, clip: frame.intersection(clip), parent: inside.parent,
        parentName: inside.parentName, inPage: inside.inPage)
    }
  }
  // What a text field holds is its value. A password field is never looked into.
  guard !basics.isSecure, !basics.takesText, basics.axRole != "AXStaticText" else { return [] }

  let context = ElementContext(
    inList: basics.axRole == "AXList",
    parentSelects: try elementRole(basics.axRole, subrole: nil, inList: false) == .list
      && step.element.isSettable("AXSelectedChildren"))
  return try visibleChildren(basics).map { child in
    Step(element: child, clip: inside.clip, context: context, parent: inside.parent,
         parentName: inside.parentName, inPage: inside.inPage)
  }
}

/// A long table is asked for the rows in view, not for all of them.
private func visibleChildren<Element: ScreenElement>(_ basics: ElementBasics<Element>) throws -> [Element] {
  let element = basics.element
  switch basics.axRole {
  case "AXTable", "AXOutline":
    let parts = try element.read(["AXHeader", "AXVisibleRows"])
    if let rows = parts["AXVisibleRows"] as? [Element], !rows.isEmpty {
      return [parts["AXHeader"] as? Element].compactMap { $0 } + rows
    }
  case "AXList":
    let visible = try element.children("AXVisibleChildren")
    if !visible.isEmpty { return visible }
  default:
    break
  }
  return try element.children()
}

/// Boxes that only hold other things say nothing.
private func worthListing(_ facts: ElementFacts) -> Bool {
  if facts.secure { return true }
  switch facts.role {
  case .group, .image, .cell, .other, .text, .heading:
    return !facts.name.isEmpty || facts.value != nil || facts.actions.contains(.press)
  default:
    return true
  }
}

// MARK: Choosing what fits

/// Browsers offer these two on nearly everything, so they do not mark something to work with.
private func isPlain(_ facts: ElementFacts) -> Bool {
  !facts.secure && facts.value == nil
    && facts.actions.allSatisfy { $0 == .showMenu || $0 == .scrollIntoView }
}

struct Listing<Element: ScreenElement> {
  struct Entry {
    let ref: String
    let parent: String?
    let candidate: Candidate<Element>
    let place: Place<Element>?
  }
  let entries: [Entry]
  /// Something visible is missing from the list.
  let truncated: Bool
}

/// The elements that match `query`, at most `max` and within the contract's total of text. When
/// there are too many, those with an action or a value stay before plain ones.
func choose<Element: ScreenElement>(_ walk: Walk<Element>, query: String?, max: Int) -> Listing<Element> {
  let candidates = walk.candidates.map { candidate -> Candidate<Element> in
    guard let value = candidate.facts.value else { return candidate }
    var facts = candidate.facts
    facts.value = cut(value, to: listedValueLimit)
    if facts.value != value { facts.valueLength = facts.valueLength ?? value.utf16.count }
    return Candidate(
      element: candidate.element, context: candidate.context, facts: facts, parent: candidate.parent)
  }
  // The search covers the whole value the walk read, not only the part that is listed.
  let wanted = walk.candidates.indices.filter {
    let facts = walk.candidates[$0].facts
    return matches(query, [facts.name, facts.value].compactMap { $0 })
  }
  let ordered = wanted.filter { !isPlain(candidates[$0].facts) } + wanted.filter { isPlain(candidates[$0].facts) }
  var kept: Set<Int> = []
  var text = 0
  for index in ordered {
    let facts = candidates[index].facts
    text += facts.name.utf16.count + (facts.value?.utf16.count ?? 0)
    guard kept.count < max, text <= listedTextLimit else { break }
    kept.insert(index)
  }
  let positions = kept.sorted()
  let alike = Dictionary(candidates.map { (Look($0.facts), 1) }, uniquingKeysWith: +)
  let refs = Dictionary(uniqueKeysWithValues: zip(positions, positions.indices.map { "e\($0 + 1)" }))
  let entries = positions.map { index -> Listing<Element>.Entry in
    var parent = candidates[index].parent
    while let above = parent, refs[above] == nil { parent = candidates[above].parent }
    return .init(
      ref: refs[index]!, parent: parent.flatMap { refs[$0] }, candidate: candidates[index],
      place: place(
        of: index, in: candidates, isAlone: alike[Look(candidates[index].facts)] == 1))
  }
  return Listing(entries: entries, truncated: !walk.complete || kept.count < wanted.count)
}

/// What an app names when it wants to act on an element.
private struct Look: Hashable {
  let role: ElementRole
  let name: String
  init(_ facts: ElementFacts) { (role, name) = (facts.role, facts.name) }
}

private func place<Element: ScreenElement>(
  of index: Int, in candidates: [Candidate<Element>], isAlone: Bool
) -> Place<Element>? {
  guard let nearest = candidates[index].parent else { return nil }
  var named = nearest
  while candidates[named].facts.name.isEmpty, let above = candidates[named].parent { named = above }
  let container = candidates[named]
  // The titles of windows and pages change while someone works in them.
  let keepsName = ![.window, .webArea].contains(container.facts.role)
  guard keepsName || !isAlone else { return nil }
  return Place(
    container: container.element, context: container.context, name: keepsName ? container.facts.name : nil,
    offset: isAlone ? nil : candidates[index].facts.bounds.offset(from: container.facts.bounds),
    labels: isAlone ? [] : words(beside: index, in: candidates).map {
      .init(element: candidates[$0].element, context: candidates[$0].context, says: candidates[$0].facts.says)
    })
}

private let wordLimit = 20

/// What tells this element's row from the others that look the same: the words between the one
/// before it and the one after it, and those on its line. They can include words of the next row, so
/// a change there also makes the reference old.
private func words<Element: ScreenElement>(beside index: Int, in candidates: [Candidate<Element>]) -> [Int] {
  let own = candidates[index].facts
  func nearest(_ order: some Sequence<Int>) -> [Int] {
    var found: [Int] = []
    for other in order {
      if found.count == wordLimit { break }
      if Look(candidates[other].facts) == Look(own) {
        // The row that one is in may be named, and is its own.
        var above = candidates[other].parent
        while let row = above { found.removeAll { $0 == row }; above = candidates[row].parent }
        break
      }
      if candidates[other].facts.tellsApart { found.append(other) }
    }
    return found
  }
  let frame = own.bounds
  let sameLine = candidates.indices.filter {
    let other = candidates[$0].facts
    return $0 != index && other.tellsApart && Look(other) != Look(own)
      && other.bounds.y < frame.y + frame.height && frame.y < other.bounds.y + other.bounds.height
  }.sorted {
    abs(candidates[$0].facts.bounds.x - frame.x) < abs(candidates[$1].facts.bounds.x - frame.x)
  }.prefix(wordLimit)
  let around = nearest(candidates.indices[..<index].reversed()) + nearest(candidates.indices[(index + 1)...])
  return Set(around + sameLine).sorted()
}

extension ElementFacts {
  /// What it shows: its name, and for a field the start of its text.
  var says: String { takesText ? "\(name)\n\((value ?? "").prefix(200))" : name }
  fileprivate var takesText: Bool { role == .textField || role == .textArea }
  /// Whatever its role: Chromium gives the words of a table's cell to the cell. The titles of windows
  /// and pages change while someone works in them.
  fileprivate var tellsApart: Bool {
    ![.window, .webArea].contains(role) && !(takesText ? name + (value ?? "") : name).isEmpty
  }
}

func encodeListing<Element: ScreenElement>(
  _ listing: Listing<Element>, snapshot: String, title: String?, address: String?
) -> [String: Any] {
  var result: [String: Any] = [
    "snapshot": snapshot,
    "title": encodeTitle(title),
    "elements": listing.entries.map { $0.candidate.facts.encoded(ref: $0.ref, parent: $0.parent) },
    "truncated": listing.truncated,
  ]
  result["address"] = address
  return result
}

/// Null when there is no title.
func encodeTitle(_ title: String?) -> Any {
  let title = oneLine(title ?? "")
  return title.isEmpty ? NSNull() : cut(title, to: titleLimit)
}

// MARK: The page's address

/// The address of the page in a window, from the pages found in it and from `document`, what the
/// window itself says it shows. Nil means there is no page: the whole window was seen, and neither
/// it nor its document is one. Whenever that or the page's address is in doubt, it throws
/// `unsupported`, so that nobody takes a page that could not be read for a window without one.
func pageAddress(
  _ pages: [String?], complete: Bool, isBrowserBased: Bool, document: String?
) throws -> String? {
  let doubt = unsupported("Which page this window shows cannot be told for certain.")
  // Chrome draws some of its own bubbles and bars as pages.
  let pages = pages.filter { page in
    guard let parts = page.flatMap({ URLComponents(string: $0) }) else { return true }
    return !(parts.scheme?.lowercased() == "chrome" && parts.host?.hasSuffix(".top-chrome") == true)
  }
  guard let page = pages.first else {
    // An app built on Chromium has an empty document while its page is still on its way.
    guard complete, document != "" else { throw doubt }
    // Without a page the window's document can also be a file.
    guard let document, ["http", "https"].contains(URLComponents(string: document)?.scheme?.lowercased())
    else { return nil }
    return try fitting(document)
  }
  guard pages.count == 1, let page, !page.isEmpty else { throw doubt }
  if let document {
    // Built on Chromium, the page's own address stays old after the page changes it. Such an app has
    // a document for its window, which is empty when it does not say, and then nothing shows the lag.
    guard isSameAddress(document, page) else { throw doubt }
  } else {
    // Safari's windows have none, and its page's address keeps up.
    guard complete, !isBrowserBased else { throw doubt }
  }
  return try fitting(page)
}

/// The same for pages just found. Each must still have the address it was found with: the window may
/// have gone on to another page since.
///
/// An app built on Chromium shows a new page a moment before it stops naming the old one, both as the
/// page's address and as the window's document. In between it may have no page at all. `settle` is
/// the wait that tells.
func pageAddress<Element: ScreenElement>(
  _ pages: [Page<Element>], complete: Bool, isBrowserBased: Bool, document read: () throws -> String?, settle: () -> Void = {}
) throws -> String? {
  var document = try read()
  if document != nil {
    settle()
    document = try read()
  }
  guard pages.allSatisfy(\.isUnchanged) else { throw unsupported("The page changed while it was read.") }
  return try pageAddress(pages.map(\.address), complete: complete, isBrowserBased: isBrowserBased, document: document)
}

/// An address the contract has room for: without its fragment and then its query when it is too long,
/// as those of sign-in and search pages can be. Never with less than its path, which rules look at.
private func fitting(_ address: String) throws -> String {
  var address = address[...]
  for end in ["#", "?"] as [Character] where address.utf16.count > addressLimit {
    address = address.prefix { $0 != end }
  }
  guard address.utf16.count <= addressLimit else { throw unsupported("The page's address is too long.") }
  return String(address)
}

/// Whether two addresses differ only in ways that never lead to another page.
private func isSameAddress(_ one: String, _ other: String) -> Bool {
  func plain(_ address: String) -> String {
    guard var parts = URLComponents(string: address) else { return address }
    parts.scheme = parts.scheme?.lowercased()
    parts.host = parts.host?.lowercased()
    if (parts.scheme == "https" && parts.port == 443) || (parts.scheme == "http" && parts.port == 80) {
      parts.port = nil
    }
    if parts.path.isEmpty, parts.host != nil { parts.path = "/" }
    return parts.string ?? address
  }
  return one == other || plain(one) == plain(other)
}

/// What a search for the pages of a window found.
struct PageSearch<Element: ScreenElement> {
  var pages: [Page<Element>]
  /// The whole window was seen, and each page in it.
  var complete: Bool
  /// Another look may tell more: the window shows a page that is not among its elements yet, or cannot be
  /// seen where it says it is, or something in the window went away during the search.
  var isUnsettled = false
}

/// The pages under `root`, without looking into them. One without a size may be loading or hidden, and
/// one outside the window may have been left where the window was before. Such a page is given only
/// when there is no other, and then the search does not count as complete.
///
/// A window with tabs shows a page, unless it is known to show something else. So does a browser window
/// of Safari in which no tabs were found.
func findPages<Element: ScreenElement>(_ root: Element, expired: () -> Bool) throws -> PageSearch<Element> {
  var found = PageSearch<Element>(pages: [], complete: true)
  var unseen: [Page<Element>] = []
  var showsPage = false
  var hasTabs = false
  var isSafariWindow = false
  // Empty tabs that a tab group named, and views of such tabs that the search got to.
  var emptyTabs = 0
  var emptyViews = 0
  // A field counts before it is read, so one that does not tell is never taken for an empty one.
  var addressFields = 0
  var emptyAddressFields = 0
  var waiting = [(element: root, clip: CGRect.infinite)]
  var seen = 0
  while let (element, clip) = waiting.popLast() {
    guard seen < 2_000, !expired() else {
      found.complete = false
      return found
    }
    seen += 1
    do {
      let facts = try element.read(["AXRole", "AXPosition", "AXSize", "AXIdentifier"])
      let role = facts["AXRole"] as? String ?? ""
      let frame = rectangle(facts["AXPosition"], facts["AXSize"])
      let hasArea = frame.map { $0.width > 0 && $0.height > 0 } ?? false
      let visible = hasArea && frame!.intersects(clip)
      let name = facts["AXIdentifier"] as? String ?? ""
      if seen == 1 { isSafariWindow = name.hasPrefix("SafariWindow") }
      if name == viewWithoutProcess, try element.children().isEmpty {
        emptyViews += 1
      } else if name.hasPrefix("BrowserView") {
        showsPage = true
      }
      if role == "AXTextField", name == "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD" {
        addressFields += 1
        if try element.read(["AXValue"])["AXValue"] as? String == "" { emptyAddressFields += 1 }
      }
      if role == "AXWebArea" {
        let page = try Page(element)
        if visible { found.pages.append(page) } else { unseen.append(page) }
        continue
      }
      let leaf = ["AXStaticText", "AXTextField", "AXTextArea", "AXImage", "AXMenu"].contains(role)
      if skipped.contains(role) || leaf { continue }
      if role == "AXTabGroup" {
        hasTabs = true
        let shown = try element.children().map(tabContent).filter { $0 != .startPageButton }
        if shown.isEmpty || shown.contains(.unknown) { showsPage = true }
        emptyTabs += shown.filter { $0 == .emptyTab }.count
      }
      if hasArea, !visible { continue }
      let children = try element.children()
      let inside = visible && clipping.contains(role) ? frame!.intersection(clip) : clip
      waiting.append(contentsOf: children.map { ($0, inside) })
    } catch is ElementGone where seen > 1 {
      // It may have been, or have held, a page.
      found.complete = false
      found.isUnsettled = true
    }
  }
  guard found.pages.isEmpty else { return found }
  if !unseen.isEmpty { return PageSearch(pages: unseen, complete: false, isUnsettled: true) }
  let hasNoAddress = addressFields > 0 && emptyAddressFields == addressFields
  let mayFillTab = emptyViews < emptyTabs || (emptyViews > 0 && !hasNoAddress)
  if showsPage || mayFillTab || (isSafariWindow && !hasTabs) { found.isUnsettled = true }
  return found
}

/// What Safari was recorded to have among its tabs instead of a page: the roles from there down to the
/// element with this identifier. First its start page, also in a private window, then its bookmarks.
private let withoutPage: [(roles: [String], identifier: String)] = [
  (["AXScrollArea", "AXList"], "StartPageCollectionView"),
  (["AXGroup", "AXScrollArea", "AXOutline"], "Bookmarks"),
]
/// The view of a tab that nothing was opened in, when new tabs are set to be empty. A page that was not
/// loaded yet may have the same view, so it only counts while every address field is empty too.
private let viewWithoutProcess = "BrowserView?IsPageLoaded=false&WebViewProcessID=0"

private enum TabContent { case noPage, startPageButton, emptyTab, unknown }

private func tabContent<Element: ScreenElement>(_ element: Element) throws -> TabContent {
  func leads(_ element: Element, _ roles: ArraySlice<String>, to identifier: String) throws -> Bool {
    let facts = try element.read(["AXRole", "AXIdentifier"])
    guard facts["AXRole"] as? String == roles.first else { return false }
    guard roles.count > 1 else { return facts["AXIdentifier"] as? String == identifier }
    return try element.children().contains { try leads($0, roles.dropFirst(), to: identifier) }
  }
  do {
    if try leads(element, ["AXButton"], to: "customizationsPopoverButton") { return .startPageButton }
    if try leads(element, ["AXGroup"], to: viewWithoutProcess) { return .emptyTab }
    return try withoutPage.contains { try leads(element, $0.roles[...], to: $0.identifier) } ? .noPage : .unknown
  } catch is ElementGone {
    return .unknown  // Whatever takes its place may be a page.
  }
}

/// The same for a browser that has no document for its windows, such as Safari. Safari makes the elements of
/// a page only when somebody asks for them, however long the page has been there, and has them about
/// 0.1 s later. Until then its window looks like one without a page, so it is looked at again. So is a
/// window that changed meanwhile, as one does that is just opening. In a window whose page never came, or
/// that never came to rest, the search does not count as complete.
func awaitPages<Element: ScreenElement>(
  _ root: Element, expired: () -> Bool, pause: () -> Void
) throws -> PageSearch<Element> {
  var found = try findPages(root, expired: expired)
  while found.isUnsettled, !expired() {
    pause()
    let again = try findPages(root, expired: expired)
    // Cut short, it tells less than the one before.
    if !expired() { found = again }
  }
  if found.isUnsettled { found.complete = false }
  return found
}
