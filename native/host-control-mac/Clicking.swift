// What a click is about to reach. A page can take a second to move the focus after a click and names the
// field before it until then, so where the keys will go is asked before the click, at its place. Free of
// platform calls.

import Foundation

enum ClickTarget {
  /// A text field, and not a password's.
  case field
  /// Anything else that is known.
  case other
  case password
  /// The app does not say, or not in time.
  case unknown
}

/// What an app gives when it does not tell what is inside.
private let containers: Set<String> = [
  "", "AXUnknown", "AXApplication", "AXWindow", "AXGroup", "AXSplitGroup", "AXScrollArea", "AXLayoutArea", "AXWebArea",
]

/// Whether an element with this role can be the one that gets the keys, and not only something around it.
func tellsFocus(_ role: String) -> Bool { !containers.contains(role) }

/// `hit` is the element at the place of the click. An app that shows pages gives something around them
/// while it keeps their elements to itself, and that tells nothing.
func clickTarget<Element: ScreenElement>(
  _ hit: Element?, showsPages: Bool, expired: () -> Bool = { false }
) -> ClickTarget {
  guard let hit else { return showsPages ? .unknown : .other }
  do {
    var node = hit
    var isKnown = !showsPages
    for level in 0..<60 {
      if expired() { return .unknown }
      // The text inside a field is an element of its own.
      if level < 4 {
        let basics = try ElementBasics(node)
        if basics.isSecure { return .password }
        if basics.takesText { return .field }
        if level == 0, tellsFocus(basics.axRole) { isKnown = true }
      } else if isKnown {
        return .other
      }
      // Asked again between the questions: each can take as long as the app is given.
      if expired() { return .unknown }
      let facts = try node.read(["AXRole", "AXParent"])
      if facts["AXRole"] as? String == "AXWebArea" {
        guard !expired(), try !node.children().isEmpty else { return .unknown }
        isKnown = true
      }
      guard let parent = facts["AXParent"] as? Element else { break }
      node = parent
    }
    return isKnown ? .other : .unknown
  } catch {
    return .unknown
  }
}

/// The text field that a click there gives the keys to, nil when there is none. In a list of the Mac's own the
/// names are fields as well, and a click on one selects its row.
func textField<Element: ScreenElement>(at hit: Element?, isInPage: Bool, expired: () -> Bool = { false }) throws -> Element? {
  var node = hit
  var field: Element?
  for _ in 0..<4 {
    guard let element = node, !expired() else { break }
    if field == nil, try ElementBasics(element).takesText {
      field = element
      if isInPage { break }
    }
    let facts = try element.read(["AXRole", "AXParent"])
    if field != nil, let role = facts["AXRole"] as? String, ["AXCell", "AXRow", "AXOutline", "AXTable"].contains(role) {
      return nil
    }
    node = facts["AXParent"] as? Element
  }
  return field
}

/// What a click on something inside them presses.
private let pressable: Set<String> = [
  "AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXMenuButton", "AXPopUpButton", "AXMenuItem", "AXMenuBarItem",
  "AXDisclosureTriangle", "AXCell", "AXImage",
]

/// Whether Space presses what has the keys. A cell is not pressed but opened, by whatever is typed first.
func isPressedBySpace(_ role: String) -> Bool {
  ["AXRadioGroup", "AXTabGroup", "AXColorWell"].contains(role)
    || pressable.contains(role) && !["AXCell", "AXImage"].contains(role)
}

/// Those of them that take a drag away from them as a change of mind, and nothing else.
private let leavable: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle"]
/// Of the special kinds only those of a window's own. Dragging the head of a column moves it, as it does a
/// tab, and turns a switch.
private let leavableKinds: Set<String> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]

/// For `Press.endsInPlace`: a slider, and the knob of one or of a scroll bar.
private let sliding: Set<String> = ["AXSlider", "AXValueIndicator"]
/// And text. In a row, a link or a button a click on it does more.
private let holdingText: Set<String> = ["AXTextArea", "AXTextField"]

/// Where the control is, all of it, nil when the app does not say. And what it is for `Press.isNativeButton`
/// and `Press.endsInPlace`, both false when that is not certain.
typealias PressedControl = (frame: CGRect?, isNativeButton: Bool, endsInPlace: Bool)

/// The control at the place of a press, in the app `appId`.
func pressedControl<Element: ScreenElement>(
  _ hit: Element, appId: String? = nil, expired: () -> Bool = { false }
) -> PressedControl {
  var control: CGRect?
  /// Of the innermost control, nil until there is one.
  /// What the Dock shows (its icons, the windows in Mission Control) is called a button, but moves along
  /// without a drag that others can see.
  var isButton: Bool? = appId == "com.apple.dock" ? false : nil
  var endsInPlace: Bool?
  var slides = false
  var node = hit
  // The rest of the way up only tells what the other two answers are. In a web page a control can lie deep.
  for level in 0..<80 where level < 8 || isButton == true || endsInPlace == true {
    guard !expired(),
      let facts = try? node.read(["AXRole", "AXSubrole", "AXEnabled", "AXPosition", "AXSize", "AXParent"])
    else { return (control, false, false) }
    let role = facts["AXRole"] as? String ?? ""
    if role == "AXWebArea" { isButton = false }
    if role == "AXWindow" { return (control, isButton == true, endsInPlace == true) }
    // The text of a field can be an element of its own.
    if endsInPlace == nil, role != "AXStaticText" {
      slides = sliding.contains(role)
      endsInPlace = slides || holdingText.contains(role)
    }
    if !slides, pressable.contains(role) || role == "AXRow" { endsInPlace = false }
    if level < 8, pressable.contains(role) || (level == 0 && tellsFocus(role)) {
      if let frame = rectangle(facts["AXPosition"], facts["AXSize"]) { control = control?.union(frame) ?? frame }
      // Words or a picture can be what a button shows. A button that is off lets its window be dragged.
      if isButton == nil, role != "AXImage", role != "AXStaticText" {
        isButton = leavable.contains(role) && (facts["AXSubrole"] as? String).map(leavableKinds.contains) != false
          && facts["AXEnabled"] as? Bool != false
      }
    }
    guard let parent = facts["AXParent"] as? Element else { return (control, false, false) }
    node = parent
  }
  return (control, false, false)
}
