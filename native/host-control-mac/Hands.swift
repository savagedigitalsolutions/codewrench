// Working by name on the real screen: the operations of HandsRequest. They run one at a time on
// their own queue, so a slow app never holds up the input watch on the main thread.

import AppKit
import Foundation

final class Hands {
  private let queue = DispatchQueue(label: "hands", qos: .userInitiated)
  /// Has a lock of its own, so that the end of the helper need not wait for the queue.
  private let assistance = Assistance()
  // Everything below is used on the queue only.
  private var ids = IdSource()
  private var snapshots = SnapshotStore<AXNode>()
  private var windows = WindowRegistry<AXNode>()

  /// Listing a typical window takes a fraction of this.
  private static let listingSeconds = 1.5

  func handle(id: Int, _ request: HandsRequest) {
    let permit = stops.permit(secondsLeft: countdown(answerSeconds))
    // Typing has a queue of its own, and waits from now on.
    if request.canMoveFocus { input.otherBegins() }
    queue.async { [self] in
      defer { if request.canMoveFocus { input.otherEnds() } }
      do {
        guard permit.secondsLeft() > 0 else {
          throw HelperFailure(code: "input_failed", message: "An earlier request took too long. Nothing was done.")
        }
        if request.canMoveFocus {
          try permit.check()
          input.noticeFocus()
        }
        answer(id, try perform(request.replacingProcess(stamped), permit))
      } catch let failure as HelperFailure {
        fail(id, failure.code, failure.message)
      } catch is ElementGone {
        fail(id, "not_found", "The app or its window was closed.")
      } catch is NoAnswer {
        fail(id, noAnswer.code, noAnswer.message)
      } catch {
        // The system's own words can name files and apps.
        fail(id, "input_failed", "The operation failed.")
      }
    }
  }

  /// Leaves every app as it was. Each gets a second to answer; work on the queue is not waited for.
  func finish() { assistance.stopAll { try? BrowserApp($0) } }

  private func perform(_ request: HandsRequest, _ permit: Permit) throws -> [String: Any] {
    switch request {
    case .elements(let process, let windowId, let query, let max):
      return try elements(process, windowId: windowId, query: query, max: max)
    case .element(let target):
      return try readListed(try find(target)).encoded(ref: target.ref, parent: nil)
    case .act(let target, let expect, let action):
      let after = try act(on: try find(target), expect, action, permit: permit, pause: pause)
      return ["element": after?.encoded(ref: target.ref, parent: nil) ?? NSNull()]
    case .setText(let target, let expect, let expected, let text):
      return try setFieldText(
        of: try find(target), expect, expected: expected, text: text, permit: permit, pause: pause
      ).encoded(ref: target.ref, parent: nil)
    case .menu(let process, let path):
      guard let bar = try applicationNode(process).read(["AXMenuBar"])["AXMenuBar"] as? AXNode else {
        throw HelperFailure(code: "not_found", message: "The app has no menu bar.")
      }
      try chooseMenu(path, from: bar, permit: permit)
      return [:]
    case .assist(let process, let on):
      let app = try BrowserApp(process)
      guard on else {
        assistance.stop(process, app: app)
        return ["on": false]
      }
      return ["on": try assistance.start(app, process, secondsLeft: permit.secondsLeft, waitUntil: waitUntil)]
    case .pageAddress(let process, let windowId):
      let window = try chosenWindow(windowId, of: process, try applicationNode(process))
      return ["address": try address(of: window, process, seconds: 1) ?? NSNull()]
    case .installedApps(let query):
      return try listInstalledApps(query: query, permit.secondsLeft)
    case .launchApp(let launchId):
      return try launchApp(launchId, permit)
    case .openTarget(let target, let appId):
      return ["app": try openTarget(target, appId: appId, permit) ?? NSNull()]
    case .windows(let appIds):
      return ["windows": try listWindows(of: appIds, &windows, &ids)]
    case .focusWindow(let process, let windowId):
      return try focusWindow(process, try windows.find(windowId, of: process, windows: openWindows), permit)
    case .displays:
      return ["displays": displays().map(\.encoded)]
    }
  }

  private func elements(
    _ process: ProcessRef, windowId: String?, query: String?, max: Int
  ) throws -> [String: Any] {
    let app = try applicationNode(process)
    let window = try chosenWindow(windowId, of: process, app)
    let searching = !(query ?? "").allSatisfy(\.isWhitespace)
    let found = try walk(
      [window] + [openMenu(app)].compactMap { $0 },
      valueLimit: searching ? fieldLimit : listedValueLimit, expired: deadline(Self.listingSeconds))
    let listing = choose(found, query: query, max: max)
    let snapshot = ids.next("s")
    let elements = listing.entries.map {
      ($0.ref, Listed(element: $0.candidate.element, context: $0.candidate.context, place: $0.place))
    }
    // Left out when it cannot be told.
    let complete = found.complete && !found.changed
    let isBrowserBased = try BrowserApp(process).isBrowserBased()
    var address = try? pageAddress(found.pages, complete: complete, isBrowserBased: isBrowserBased) {
      try document(window)
    }
    if address == nil, !complete, found.pages.allSatisfy(\.isUnchanged) {
      // A long page can use up the time. Its address is then looked for by itself, which is quick.
      address = try? self.address(of: window, process, seconds: 0.5)
    }
    snapshots.add(
      .init(
        id: snapshot, process: process, window: window,
        windowListed: try app.children("AXWindows").contains(window),
        elements: Dictionary(uniqueKeysWithValues: elements)),
      isRunning: isStillRunning)
    return encodeListing(
      listing, snapshot: snapshot, title: try window.read(["AXTitle"])["AXTitle"] as? String,
      address: address)
  }

  private func find(_ target: ElementTarget) throws -> Listed<AXNode> {
    try snapshots.find(target, windows: openWindows)
  }

  private func chosenWindow(_ id: String?, of process: ProcessRef, _ app: AXNode) throws -> AXNode {
    try windows.choose(id, of: process, windows: openWindows, front: { try frontWindow(app) })
  }

  private func address(of window: AXNode, _ process: ProcessRef, seconds: Double) throws -> String? {
    let app = try BrowserApp(process), expired = deadline(seconds)
    let isBrowserBased = try app.isBrowserBased()
    // Built on Chromium, a browser names the page of its window itself, and has tabs without one.
    let search = try app.isBrowser() && !isBrowserBased && document(window) == nil
      ? awaitPages(window, expired: expired, pause: { pause(0.05) })
      : findPages(window, expired: expired)
    // The old address was there for up to 66 ms on a Mac.
    return try pageAddress(
      search.pages, complete: search.complete, isBrowserBased: isBrowserBased,
      document: { try document(window) }, settle: { pause(0.15) })
  }
}

private func document(_ window: AXNode) throws -> String? {
  let document = try window.read(["AXDocument"])["AXDocument"]
  // An app that has one and fails to give it is not one without.
  if document is UnreadableAttribute { throw unsupported("The app does not say which page this window shows.") }
  return document as? String
}

func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }

/// Says how many seconds are left of these, never less than none.
func countdown(_ seconds: Double) -> () -> Double {
  let end = DispatchTime.now().uptimeNanoseconds + UInt64(seconds * 1e9)
  return {
    let now = DispatchTime.now().uptimeNanoseconds
    return now < end ? Double(end - now) / 1e9 : 0
  }
}

/// Says whether this many seconds have passed since it was made.
func deadline(_ seconds: Double) -> () -> Bool {
  let end = DispatchTime.now() + seconds
  return { DispatchTime.now() >= end }
}

/// Asks until the answer is yes, for at most this many seconds.
func waitUntil(_ seconds: Double, _ condition: () -> Bool) -> Bool {
  let expired = deadline(seconds)
  while !condition() {
    if expired() { return false }
    pause(0.025)
  }
  return true
}
