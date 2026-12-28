// Switching on what makes browser-based apps show their page elements, and switching it off again.
// Free of platform calls; Browser.swift has the real apps.

import Foundation

/// An app that may have such a switch.
protocol AssistedApp {
  /// Whether it is an app that knows the switches. Others may react to them in other ways.
  func isBrowserBased() throws -> Bool
  func isOn(_ name: String) throws -> Bool
  func turn(_ name: String, on: Bool) -> Delivery
  /// Whether a page in the front window has something in it.
  func showsPage() -> Bool
}

/// Remembers what was switched on here, so that it, and nothing else, is switched off again.
final class Assistance {
  private struct Switch {
    let process: ProcessRef
    let name: String
    /// False while it may be on but should not be, or while the app has not said that it is.
    var isWanted = false
  }
  private var switches: [Switch] = []
  private var isOver = false
  /// Held while a switch is turned on, so the end of the helper never misses one.
  private let lock = NSLock()

  /// Made for Electron apps; Chrome does not know it.
  static let quiet = "AXManualAccessibility"
  /// What VoiceOver sets. It also changes how windows move and are placed, so it comes second.
  static let full = "AXEnhancedUserInterface"

  /// Gives whether the app shows its page elements, or at least took a switch for it. Once
  /// `secondsLeft` is used up nobody hears the answer, so nothing is left on then.
  ///
  /// Chromium and Electron take a switch at once and act on it two seconds later, counted anew from every
  /// further change. A page that shows before that proves nothing: Chromium shows one as soon as anything asks
  /// what is at a point in it, and presses in it then do nothing. So that time is waited out there.
  func start<App: AssistedApp>(
    _ app: App, _ process: ProcessRef, secondsLeft: () -> Double, waitUntil: (Double, () -> Bool) -> Bool
  ) throws -> Bool {
    if isWanted(process) { return true }
    guard try app.isBrowserBased() else { return app.showsPage() }
    let mine = names(process)
    if try [Self.quiet, Self.full].contains(where: { try !mine.contains($0) && app.isOn($0) }) { return true }

    let showedBefore = app.showsPage()
    var accepted: String?
    for (name, seconds) in [(Self.quiet, 3.0), (Self.full, 3.5)] {
      guard secondsLeft() > 0, let delivery = turnOn(name, app, process) else { return false }
      // Chromium may say no to the full switch and still do it. Electron does not show the quiet one as on.
      let isTaken = delivery == .done || (try? app.isOn(name)) == true
      let works: Bool
      if showedBefore {
        if isTaken { _ = waitUntil(min(seconds, secondsLeft()), { false }) }
        works = isTaken
      } else {
        let isUnknown = name == Self.quiet && delivery == .refused && !isTaken
        works = !isUnknown && secondsLeft() > 0 && waitUntil(min(seconds, secondsLeft()), app.showsPage)
      }
      if works, secondsLeft() > 0 {
        keep(name, process)
        return true
      }
      // Nothing yet: a page may still load, or the app says yes to a switch it ignores.
      if !turnOff(name, app, process) { turnOff(name, app, process) }
      if delivery == .done { accepted = accepted ?? name }
    }
    guard let accepted, secondsLeft() > 0, let delivery = turnOn(accepted, app, process) else { return false }
    guard delivery == .done, secondsLeft() > 0 else {
      if !turnOff(accepted, app, process) { turnOff(accepted, app, process) }
      return false
    }
    keep(accepted, process)
    return true
  }

  func stop<App: AssistedApp>(_ process: ProcessRef, app: App) {
    for name in names(process) { turnOff(name, app, process) }
  }

  /// Switches everything off and nothing on any more, whatever else is still going on. `app` gives
  /// nil for one that is gone. Apps are asked side by side, so one that hangs holds up no other.
  func stopAll<App: AssistedApp>(_ app: (ProcessRef) -> App?) {
    lock.lock()
    isOver = true
    let left = switches
    switches = []
    lock.unlock()
    DispatchQueue.concurrentPerform(iterations: left.count) { index in
      _ = app(left[index].process)?.turn(left[index].name, on: false)
    }
  }

  /// Written down whatever the app answers: it may be on all the same. Nil once the end has come.
  private func turnOn<App: AssistedApp>(_ name: String, _ app: App, _ process: ProcessRef) -> Delivery? {
    lock.lock()
    defer { lock.unlock() }
    guard !isOver else { return nil }
    if !switches.contains(where: { $0.process == process && $0.name == name }) {
      switches.append(Switch(process: process, name: name))
    }
    return app.turn(name, on: true)
  }

  /// Gives whether the app said that it is off and does not show it as on. Until then it stays
  /// written down.
  @discardableResult
  private func turnOff<App: AssistedApp>(_ name: String, _ app: App, _ process: ProcessRef) -> Bool {
    let isOff = app.turn(name, on: false) == .done && (try? app.isOn(name)) != true
    change(name, process) { isOff ? nil : Switch(process: process, name: name) }
    return isOff
  }

  private func keep(_ name: String, _ process: ProcessRef) {
    change(name, process) { Switch(process: process, name: name, isWanted: true) }
  }

  private func change(_ name: String, _ process: ProcessRef, _ new: () -> Switch?) {
    lock.lock()
    defer { lock.unlock() }
    guard let index = switches.firstIndex(where: { $0.process == process && $0.name == name }) else { return }
    switches.remove(at: index)
    if let new = new() { switches.append(new) }
  }

  private func names(_ process: ProcessRef) -> [String] {
    lock.lock()
    defer { lock.unlock() }
    return switches.filter { $0.process == process }.map(\.name)
  }

  private func isWanted(_ process: ProcessRef) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return switches.contains { $0.process == process && $0.isWanted }
  }
}
