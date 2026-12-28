// What the helper keeps between requests: the elements it listed and the windows it named. Each is
// checked again before it is used. Free of platform calls.

import Foundation

// MARK: Elements

/// Where a listed element was. Some handles only say "the button in the third row": after the table
/// is sorted they stand for another row's button, with the same name.
struct Place<Element: ScreenElement> {
  /// The nearest element around it that has a name, such as its row.
  let container: Element
  let context: ElementContext
  /// Nil when the container's name says nothing about the element.
  let name: String?
  /// From the corner of the container, so scrolling a row does not matter. Nil when the listing held
  /// nothing else that looks the same.
  let offset: CGPoint?
  /// The words beside it, when others look the same. A page can keep its buttons and give their rows
  /// other words, and a row without a name of its own does not show that.
  var labels: [Label] = []

  struct Label {
    let element: Element
    let context: ElementContext
    let says: String
  }

  /// Whether the element, as it is now, is still where it was listed.
  func holds(_ now: ElementFacts) throws -> Bool {
    let container = try current(container, context)
    if let name, container.name != name { return false }
    for label in labels where try current(label.element, label.context).says != label.says { return false }
    guard let offset else { return true }
    let found = now.bounds.offset(from: container.bounds)
    return abs(found.x - offset.x) <= 2 && abs(found.y - offset.y) <= 2
  }
}

struct Listed<Element: ScreenElement> {
  let element: Element
  var context = ElementContext()
  var place: Place<Element>?
}

/// What a listing found, kept so that its refs can be acted on. Each process keeps its last four
/// listings; one that is gone keeps none.
struct SnapshotStore<Element: ScreenElement> {
  struct Snapshot {
    let id: String
    let process: ProcessRef
    let window: Element
    /// The app counted the window among its own, so it no longer doing so means it was closed.
    let windowListed: Bool
    let elements: [String: Listed<Element>]
  }
  private var snapshots: [Snapshot] = []

  mutating func add(_ snapshot: Snapshot, isRunning: (ProcessRef) -> Bool) {
    snapshots.append(snapshot)
    let mine = snapshots.indices.filter { snapshots[$0].process == snapshot.process }
    let old = Set(mine.dropLast(4).map { snapshots[$0].id })
    snapshots.removeAll { old.contains($0.id) || !isRunning($0.process) }
  }

  /// The listed element, only for the process it was listed for and while its window is open.
  func find(_ target: ElementTarget, windows: (ProcessRef) throws -> [Element]) throws -> Listed<Element> {
    guard let snapshot = snapshots.last(where: { $0.id == target.snapshot && $0.process == target.process }),
      let found = snapshot.elements[target.ref]
    else { throw staleElement }
    let open = try windows(target.process)
    if snapshot.windowListed, !open.contains(snapshot.window) { throw staleElement }
    return found
  }
}

// MARK: Windows

/// Gives every window one id for the life of the helper.
struct WindowRegistry<Element: ScreenElement> {
  private var known: [(id: String, process: ProcessRef, window: Element)] = []

  mutating func id(of window: Element, _ process: ProcessRef, _ ids: inout IdSource) -> String {
    if let entry = known.first(where: { $0.process == process && $0.window == window }) { return entry.id }
    let id = ids.next("w")
    known.append((id, process, window))
    return id
  }

  /// A window that is still open and belongs to `process`.
  func find(_ id: String, of process: ProcessRef, windows: (ProcessRef) throws -> [Element]) throws -> Element {
    guard let entry = known.first(where: { $0.id == id && $0.process == process }),
      try windows(process).contains(entry.window)
    else { throw HelperFailure(code: "not_found", message: "That window is closed.") }
    return entry.window
  }

  /// The window a request is for: the one it names, or the front one when it names none.
  func choose(
    _ id: String?, of process: ProcessRef, windows: (ProcessRef) throws -> [Element], front: () throws -> Element
  ) throws -> Element {
    guard let id else { return try front() }
    return try find(id, of: process, windows: windows)
  }

  mutating func forget(_ isGone: (ProcessRef) -> Bool) { known.removeAll { isGone($0.process) } }
}
