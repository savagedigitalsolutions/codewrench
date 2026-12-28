// Until when a request may do something. The owner can stop everything with any key or click, also what
// still waits its turn, and after a while nobody waits for the answer any more. Free of platform calls.

import Foundation

/// The desktop app waits ten seconds for an answer, counted from when it asks. This leaves room for
/// the last questions to an app that answers slowly.
let answerSeconds = 7.5

/// The one that everything asks which does something on the screen.
let stops = StopCount()

enum StopReason: Equatable {
  /// The owner pressed this mouse button.
  case ownersButton(String)
  /// The owner pressed Escape.
  case escape
  /// The desktop app turned the watch off: it is done here, or lets go of everything before a pause.
  case watchOff
  case other
}

/// Counts the times everything had to stop.
final class StopCount {
  private let lock = NSLock()
  private var count = 0
  private var presses: [String: Int] = [:]
  private var releases: [String: Int] = [:]
  /// Called after every stop, on the thread that asked for it. Set once, before anything can stop.
  var onStop: (StopReason) -> Void = { _ in }
  /// Called when the owner lets go of a mouse button. That stops nothing.
  var onOwnersRelease: (String) -> Void = { _ in }

  private var now: Int {
    lock.lock()
    defer { lock.unlock() }
    return count
  }

  func stop(_ reason: StopReason = .other) {
    lock.lock()
    count += 1
    if case .ownersButton(let button) = reason { presses[button, default: 0] += 1 }
    lock.unlock()
    onStop(reason)
  }

  /// How often the owner has pressed that mouse button.
  func ownersPresses(of button: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return presses[button] ?? 0
  }

  /// The owner let go of that mouse button.
  func ownerReleased(_ button: String) {
    lock.lock()
    releases[button, default: 0] += 1
    lock.unlock()
    onOwnersRelease(button)
  }

  /// How often they have.
  func ownersReleases(of button: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    return releases[button] ?? 0
  }

  /// For a request that comes in now.
  func permit(secondsLeft: @escaping () -> Double) -> Permit {
    let count = now
    return Permit(isStopped: { self.now != count }, secondsLeft: secondsLeft)
  }
}

/// Lets one request act until a stop or the end of its time. Letting go of what is held down needs none.
struct Permit {
  static let always = Permit(isStopped: { false }, secondsLeft: { .infinity })

  let isStopped: () -> Bool
  let secondsLeft: () -> Double

  /// Why nothing more may be done, once that is so.
  func refusal(leaving seconds: Double = 0) -> String? {
    if isStopped() { return "It was stopped." }
    return secondsLeft() <= seconds ? "It took too long." : nil
  }

  var isOver: Bool { refusal() != nil }

  /// Asked right before anything is sent, every time. `seconds` are kept for seeing what came of it.
  func check(leaving seconds: Double = 0, _ sofar: String = "Nothing was done.") throws {
    guard let refusal = refusal(leaving: seconds) else { return }
    throw HelperFailure(code: "input_failed", message: "\(refusal) \(sofar)")
  }
}
