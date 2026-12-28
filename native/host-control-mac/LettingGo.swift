// How a stop lets go of held mouse buttons. Letting go over what was pressed would complete the click,
// and over what something was dragged to, the drop. Free of platform calls.

import Foundation

/// A mouse button going down.
struct Press {
  let at: CGPoint
  /// Whose window it reached, nil for the desktop or when that is not known.
  var app: Int32?
  /// The control it reached, when the app tells.
  var control: CGRect?
  /// A button of the system's own kind. It goes by the last drag to tell whether it is still pressed, and
  /// not by the place where the mouse button comes up.
  var isNativeButton = false
  /// A slider or text. The value and the selection go by the place where the mouse button comes up, and
  /// nothing is pressed by that.
  var endsInPlace = false
  /// `Mouse.drags` right before.
  var drags = 0
  /// `Mouse.ownersPresses` right before.
  var ownersPresses = 0
  /// `Mouse.ownersReleases` until then. `HeldInput` notes it.
  var ownersReleases = 0
  /// `Mouse.mayPressEscape` for the drag that this began, asked while it went on. An owner's click ends a
  /// drag in a moment, and the app can take longer to answer. Nil when it is not known.
  var mayEscape: Bool?
  /// How often that was asked without an answer.
  var unanswered = 0
}

struct ScreenWindow {
  let app: Int32
  /// 0 for ordinary windows, also those that fill the screen. Higher ones lie above lower ones.
  let layer: Int
  var isMenuBar = false
  let frame: CGRect
}

protocol Mouse {
  var location: CGPoint { get }
  var screens: [CGRect] { get }
  /// All that are on the screen, from front to back. Empty when they cannot be read.
  var windows: [ScreenWindow] { get }
  /// Grows whenever an app begins to drag something that can be dropped. Selecting text, a slider and
  /// moving a window leave it alone.
  var drags: Int { get }
  /// How often the owner has pressed that button themselves.
  func ownersPresses(of button: String) -> Int
  /// How often they have let go of it.
  func ownersReleases(of button: String) -> Int
  /// False when Escape could reach a password field, or something else than what was pressed.
  func mayPressEscape() -> Bool
  /// Takes the pointer to that point, too.
  func letGo(of button: String, at point: CGPoint) throws
  /// With the left button down.
  func drag(to point: CGPoint) throws
  func move(to point: CGPoint) throws
  func pressEscape() throws
  func wait(_ seconds: Double)
}

/// Returns what is still down, because there was no place for it. Nothing that fails keeps the rest from
/// being tried.
func letGo(of presses: [String: Press], after reason: StopReason, _ mouse: some Mouse) -> [String: Press] {
  guard !presses.isEmpty else { return [:] }
  var canDrop = false, drags = mouse.drags
  func hasBegun() -> Bool { presses.values.contains { $0.drags != drags } }
  // Only for a real drag, which takes the key for itself. After selecting text it would close the window
  // that the text is in. Nor after the owner let go: the drag is over then, and whatever has the keys
  // would get it.
  func cancelDrag(_ known: Bool? = nil) {
    let isSafe = known ?? mouse.mayPressEscape()
    let isOver = presses.contains { mouse.ownersReleases(of: $0.key) != $0.value.ownersReleases }
    canDrop = !isSafe || isOver || (try? mouse.pressEscape()) == nil
    mouse.wait(0.05)
  }
  var isDragging = hasBegun()
  if isDragging, reason != .escape {
    // At once: the owner's click drops it as soon as it ends.
    cancelDrag(presses["left"]?.mayEscape)
  } else {
    // For a drag to begin, and for the pointer to get where the press or the last move sent it.
    mouse.wait(0.05)
    if !isDragging {
      drags = mouse.drags
      isDragging = hasBegun()
      if isDragging, reason != .escape { cancelDrag() }
    }
  }
  // The owner holds this one down now, and their own release ends it. One from here would cut that off.
  var others = presses
  // An answer is for this stop only. The next try can be much later, and asks again.
  for button in others.keys { others[button]?.mayEscape = nil }
  if case .ownersButton(let button) = reason { others[button] = nil }
  /// They can also press it after the stop, at any time. Asked right before something is sent.
  func leaveOwners() { others = others.filter { mouse.ownersPresses(of: $0.key) == $0.value.ownersPresses } }
  leaveOwners()
  guard !others.isEmpty else { return [:] }
  /// A drag that was cancelled is over, also for the next try.
  func noteDrags() {
    if !canDrop { for button in others.keys { others[button]?.drags = drags } }
  }
  noteDrags()

  // Anywhere else it would be set to something else, or select more.
  if !isDragging, others["left"]?.endsInPlace == true, (try? mouse.letGo(of: "left", at: mouse.location)) != nil {
    others["left"] = nil
    guard !others.isEmpty else { return [:] }
  }

  var before = mouse.location, hasLetGo = false
  // Anything else would follow the drag: a slider, a selection, a window by its title bar, a file.
  func leaving() -> Press? { isDragging ? nil : others["left"].flatMap { $0.isNativeButton ? $0 : nil } }
  func place() -> CGPoint? {
    placeToLetGo(
      of: Array(others.values), leaving: leaving(), from: before, screens: mouse.screens, windows: mouse.windows,
      canDrop: canDrop)
  }
  // Without a place for it a button stays down. That is a nuisance, but letting go over the control would
  // do what the stop was to prevent.
  guard var away = place() else { return others }
  leaveOwners()
  if leaving() != nil {
    guard (try? mouse.drag(to: away)) != nil else { return others }
    mouse.wait(0.05)
    // The owner may have moved it since.
    before = backFrom(away, before: before, now: mouse.location)
    if mouse.drags != drags {
      // Some can be dragged themselves, such as a bookmark in a toolbar.
      drags = mouse.drags
      cancelDrag()
      noteDrags()
      others["left"]?.isNativeButton = false
      guard let safe = place() else {
        try? mouse.move(to: before)
        return others
      }
      away = safe
    } else {
      leaveOwners()
      guard others["left"] == nil || (try? mouse.drag(to: away)) != nil else { return others }
    }
  }
  for button in others.keys.sorted() {
    leaveOwners()
    if others[button] != nil, (try? mouse.letGo(of: button, at: away)) != nil { others[button] = nil; hasLetGo = true }
  }
  // Where the owner holds it, it stays.
  guard hasLetGo || !others.isEmpty else { return [:] }
  // Posting does not wait for the pointer to get there.
  for _ in 0..<20 where !hasLeft(before, for: away, now: mouse.location) { mouse.wait(0.005) }
  try? mouse.move(to: backFrom(away, before: before, now: mouse.location))
  return others
}

// MARK: Where to

/// The app whose window took the press gets the letting go as well, wherever that is, and compares the
/// place with its control. So the place must be outside all of that app's windows, also where another
/// window hides them. The first of these that there is:
/// 1. A menu bar that is really there. It takes no drop, and is the only place while something can be
///    dropped: elsewhere there can be a folder, the Dock or the Trash.
/// 2. Any other place without a window of the app. Not for a button that is left by a drag, `leaving`: one
///    that can be dragged itself may begin that late, and would be dropped there, on the desktop for one.
///    It goes to the edge of its own window that is farthest and not on what was pressed.
/// 3. The app fills every screen, but named the control that was pressed: the place farthest from the
///    press and the pointer that is not on it.
/// Otherwise nil: the control can reach anywhere.
func placeToLetGo(
  of presses: [Press], leaving: Press? = nil, from pointer: CGPoint, screens: [CGRect], windows: [ScreenWindow],
  canDrop: Bool
) -> CGPoint? {
  func distance(_ screen: CGRect) -> CGFloat {
    hypot(max(screen.minX - pointer.x, 0, pointer.x - screen.maxX), max(screen.minY - pointer.y, 0, pointer.y - screen.maxY))
  }
  guard let nearest = screens.first(where: { $0.contains(pointer) }) ?? screens.min(by: { distance($0) < distance($1) })
  else { return nil }
  // The main one comes first among the rest.
  let ordered = [nearest] + screens.filter { $0 != nearest }
  let apps = Set(presses.compactMap(\.app))
  let isKnown = presses.allSatisfy { $0.app != nil }

  func isInMenuBar(_ point: CGPoint) -> Bool {
    let there = windows.filter { $0.frame.contains(point) }
    guard let bar = there.firstIndex(where: \.isMenuBar) else { return false }
    // An ordinary window reaches up here only where the menu bar hides itself.
    return !there.contains { $0.layer == 0 && (!isKnown || apps.contains($0.app)) }
      && !there[..<bar].contains { apps.contains($0.app) }
  }
  func isOutside(_ point: CGPoint) -> Bool {
    isKnown && !windows.isEmpty && !windows.contains { apps.contains($0.app) && $0.frame.contains(point) }
  }

  let bars = ordered.map { menuBarPoint(in: $0, from: pointer) }
  if let bar = bars.first(where: isInMenuBar) { return bar }
  guard !canDrop else { return nil }
  var places = bars + ordered.flatMap(edgePoints)
  if let leaving {
    // Above the ordinary windows lies the Dock's, which is clear and covers the screen.
    let front = windows.filter { $0.layer < 20 || $0.app == leaving.app }
    guard let own = front.first(where: { $0.app == leaving.app && $0.frame.contains(leaving.at) }) else { return nil }
    places = edgePoints(of: own.frame).filter { place in
      screens.contains { $0.contains(place) } && front.first { $0.frame.contains(place) }?.app == leaving.app
    }
  } else if let place = places.first(where: isOutside) {
    return place
  }
  guard presses.allSatisfy({ $0.control != nil }) else { return nil }
  func room(_ place: CGPoint) -> CGFloat {
    (presses.map(\.at) + [pointer]).map { hypot(place.x - $0.x, place.y - $0.y) }.min() ?? 0
  }
  return places.filter { place in !presses.contains { $0.control?.contains(place) == true } }
    .max { room($0) < room($1) }
}

/// Never near a corner, as those can be set to do something, nor at the very edge, which brings out what
/// hides there.
private func menuBarPoint(in screen: CGRect, from pointer: CGPoint) -> CGPoint {
  // The middle is where a menu bar is emptiest. Whatever was pressed close to it can reach as far.
  var x = screen.midX
  if screen.contains(pointer), pointer.y < screen.minY + 100, abs(pointer.x - x) < screen.width / 8 {
    x += pointer.x < x ? screen.width / 4 : -screen.width / 4
  }
  return CGPoint(x: x.rounded(), y: screen.minY + 4)
}

private func edgePoints(of screen: CGRect) -> [CGPoint] {
  let columns = [0.25, 0.5, 0.75].map { (screen.minX + screen.width * $0).rounded() }
  let middle = screen.midY.rounded()
  return columns.map { CGPoint(x: $0, y: screen.minY + 4) }
    + [CGPoint(x: screen.minX + 4, y: middle), CGPoint(x: screen.maxX - 4, y: middle)]
    + columns.map { CGPoint(x: $0, y: screen.maxY - 4) }
}

private func hasLeft(_ before: CGPoint, for away: CGPoint, now: CGPoint) -> Bool {
  hypot(now.x - away.x, now.y - away.y) < hypot(now.x - before.x, now.y - before.y)
}

/// Where the pointer would be without the detour: the owner may be moving it all the while.
func backFrom(_ away: CGPoint, before: CGPoint, now: CGPoint) -> CGPoint {
  // It has not gone there yet. Sent after that move, this undoes it when it does.
  guard hasLeft(before, for: away, now: now) else { return now }
  return CGPoint(x: before.x + now.x - away.x, y: before.y + now.y - away.y)
}
