import CoreGraphics
import Foundation

/// The shared event source can carry Command from a preceding shortcut. Virtual key 0
/// is A, so a literal replacement after Select All can otherwise select everything again.
func setUnicodeInput(_ units: [UniChar], on event: CGEvent?, modifiers: CGEventFlags = []) {
  event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
  event?.flags = modifiers
}
