// What hands-probe.mjs asks the guest's Mac itself, without the helper under test.
//   pages <pid> <seconds>   the front window's document and its web areas' addresses, every 20 ms
//   switches <pid>          the two accessibility switches of an app
//   turn <pid> <name> <0|1> what the app answers to a switch, as an error number, and its value after
//   focus <pid>             who has the keyboard, by the system's word and by the app's, as error numbers
//   moves <pid>             each change of secure input and of what has the keyboard, as it happens, and the
//                           time for each line it is sent
//   escape                  press Escape the way the owner's keyboard does
//   escapes                 each Escape that is pressed, and whether the helper marked it as its own
//   ownclick <x> <y> [ms]   click the way the owner's mouse does, held for that long
//   hit <pid> <x> <y>       the roles from the element at a place up to its window
//   climb <pid> <x> <y>     how long the way from there up to the window takes, asked as the helper asks
//   awake <pid> <reads|caret|key>
//                           ask the field with the keyboard what a page that is busy may not answer: some
//                           reads, or the caret one place back, set or by its key, until it can be read there
//   field <pid>             the text and the caret of what has the keyboard, for a test page only
//   dismiss <app id> <title>...
//                           press the buttons of these names in the app's windows, such as its first questions
//   titles <app id>         the titles of an app's windows
//   opener <file>           the app that opens a file
//   held                    whether Shift, the A key or the left mouse button is down
//   pointer [pid]           where the pointer is, its display, whether a menu bar is in the list of windows
//                           there, whether an ordinary window of the app lies in its place, and how many
//                           menus are open
//   asker 0 <file> [look]   an app whose window notes each press in the file: of a button, or for "area" of
//                           a full screen that the app does not name. For "filled" it asks nothing
//   kind <pid> x y        what is at that place, from the innermost
//   controls 0 <file>       an app with one of each control. The file has where they are, on the screen, and
//                           what they were last set to, how often they were pressed, and so on
//   leave <x> <y> <to x> <to y> <0|1>
//                           press at the first place and let go at the second, with 1 after dragging there
//   pullback <x> <y>        as soon as the helper drags, drag back to that place as the owner's mouse would
//   front <app id>          which app is in front, and how many windows and which state another one has
//   secure <seconds>        keep secure input on, as some apps do in the background
//   keeper                  who keeps it on, by the window server's record of each session
import AppKit
import Carbon
import Foundation
import IOKit

setvbuf(stdout, nil, _IOLBF, 0)

func say(_ object: [String: Any]) {
  print(String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)!)
}

func now() -> Double { Date().timeIntervalSince1970 * 1000 }

func read(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func address(_ value: AnyObject?) -> Any {
  (value as? URL)?.absoluteString ?? (value as? String) ?? NSNull()
}

/// Notes each press in a file, then asks something and waits for the answer, as "Delete?" does.
final class Asker: NSObject {
  let file: String
  init(file: String) { self.file = file }
  @objc func note() {
    let handle = FileHandle(forWritingAtPath: file)!
    handle.seekToEndOfFile()
    handle.write("pressed\n".data(using: .utf8)!)
    handle.closeFile()
  }
  @objc func ask() {
    note()
    NSAlert().runModal()
  }
}

/// Pressed as a button is, by letting go anywhere on it, but nothing tells assistive apps about it.
final class Area: NSView {
  var press: () -> Void = {}
  override func mouseDown(with event: NSEvent) {}
  override func mouseUp(with event: NSEvent) {
    if bounds.contains(convert(event.locationInWindow, from: nil)) { press() }
  }
}

/// Goes where it is told, also under the menu bar, and stays as it is on Escape.
final class StillWindow: NSWindow {
  override func constrainFrameRect(_ frame: NSRect, to screen: NSScreen?) -> NSRect { frame }
  override func keyDown(with event: NSEvent) {}
  override func cancelOperation(_ sender: Any?) {}
}

/// Counts what other buttons than the left one do to it.
final class Counter: NSView {
  var counts = ["rightUp": 0, "rightDrag": 0, "middleUp": 0, "middleDrag": 0]
  private func count(_ name: String, _ event: NSEvent) {
    if name.hasSuffix("Drag") || bounds.contains(convert(event.locationInWindow, from: nil)) { counts[name]! += 1 }
  }
  override func rightMouseDown(with event: NSEvent) {}
  override func rightMouseUp(with event: NSEvent) { count("rightUp", event) }
  override func rightMouseDragged(with event: NSEvent) { count("rightDrag", event) }
  override func otherMouseDown(with event: NSEvent) {}
  override func otherMouseUp(with event: NSEvent) { count("middleUp", event) }
  override func otherMouseDragged(with event: NSEvent) { count("middleDrag", event) }
}

/// A button that can be dragged somewhere else itself, as a bookmark in a toolbar.
final class Carried: NSView, NSDraggingSource {
  var began = 0, ended = 0, dropped = 0
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .button }
  override func accessibilityLabel() -> String? { "Carried" }
  override func draw(_ dirtyRect: NSRect) {
    NSColor.systemOrange.setFill()
    bounds.fill()
  }
  override func mouseDown(with event: NSEvent) {}
  override func mouseDragged(with event: NSEvent) {
    guard began == ended else { return }
    began += 1
    let item = NSDraggingItem(pasteboardWriter: "carried" as NSString)
    item.setDraggingFrame(bounds, contents: NSImage(size: bounds.size))
    beginDraggingSession(with: [item], event: event, source: self)
  }
  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    .copy
  }
  func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) {
    ended += 1
    if !operation.isEmpty { dropped += 1 }
  }
}

/// One of each control, each with what became of it.
final class Controls: NSView, NSTableViewDataSource, NSTextViewDelegate {
  let slider = NSSlider(value: 50, minValue: 0, maxValue: 100, target: nil, action: nil)
  let toggle = NSSwitch(), counter = Counter(), carried = Carried(frame: .zero)
  let text = NSTextView(), box = NSButton(checkboxWithTitle: "Box", target: nil, action: nil)
  let button = NSButton(title: "Press", target: nil, action: nil)
  let off = NSButton(title: "Off", target: nil, action: nil)
  let radio = NSButton(radioButtonWithTitle: "Radio", target: nil, action: nil)
  let table = NSTableView(), scroll = NSScrollView(), link = NSTextView(), popUp = NSPopUpButton()
  var presses = 0, offPresses = 0, radioPresses = 0, rowClicks = 0, linkClicks = 0
  var file = URL(fileURLWithPath: "/dev/null")
  lazy var all: [(String, NSView)] = [
    ("button", button), ("off", off), ("box", box), ("switch", toggle), ("slider", slider), ("text", text),
    ("counter", counter), ("carried", carried),
    ("radio", radio), ("popup", popUp), ("table", scroll), ("link", link),
  ]

  @objc func press() { presses += 1 }
  @objc func pressOff() { offPresses += 1 }
  @objc func pressRadio() { radioPresses += 1 }
  @objc func clickRow() { if table.clickedRow >= 0 { rowClicks += 1 } }
  func numberOfRows(in tableView: NSTableView) -> Int { 2 }
  func tableView(_ tableView: NSTableView, objectValueFor column: NSTableColumn?, row: Int) -> Any? { "Row \(row)" }
  func textView(_ textView: NSTextView, clickedOnLink link: Any, at index: Int) -> Bool {
    linkClicks += 1
    return true
  }

  func fill() {
    (button.target, button.action) = (self, #selector(press))
    (off.target, off.action) = (self, #selector(pressOff))
    off.isEnabled = false
    (radio.target, radio.action) = (self, #selector(pressRadio))
    popUp.addItems(withTitles: ["One", "Two", "Three"])
    for name in ["a", "b"] {
      let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(name))
      column.title = name
      column.width = 80
      // Makes its head something to press: it sorts.
      column.sortDescriptorPrototype = NSSortDescriptor(key: name, ascending: true)
      table.addTableColumn(column)
    }
    (table.dataSource, table.target, table.action) = (self, self, #selector(clickRow))
    scroll.documentView = table
    link.isEditable = false
    link.delegate = self
    link.textStorage?.setAttributedString(
      NSAttributedString(string: "A link that is long enough", attributes: [.link: "test:link"]))
    text.string = "Some words that can be selected with the mouse"
    for (index, (_, view)) in all.enumerated() {
      let row = CGFloat(index / 2), column = CGFloat(index % 2)
      view.frame = NSRect(x: 30 + column * 240, y: 400 - row * 70, width: 200, height: 32)
      addSubview(view)
    }
    scroll.frame.size.height = 66
    toggle.frame.size = toggle.fittingSize
  }

  @objc func write() {
    guard let window else { return }
    // From the lower left corner, as AppKit counts, to the upper left, as the mouse does.
    let height = NSScreen.screens[0].frame.height
    func place(_ frame: NSRect) -> [String: Double] {
      ["x": frame.minX, "y": height - frame.maxY, "width": frame.width, "height": frame.height]
    }
    var places: [String: Any] = ["window": place(window.frame)]
    for (name, view) in all { places[name] = place(window.convertToScreen(view.convert(view.bounds, to: nil))) }
    if let head = table.headerView {
      places["column"] = place(window.convertToScreen(head.convert(head.headerRect(ofColumn: 0), to: nil)))
    }
    places["row"] = place(window.convertToScreen(table.convert(table.rect(ofRow: 0), to: nil)))
    var values: [String: Any] = [
      "radio": radioPresses, "popup": popUp.indexOfSelectedItem, "row clicks": rowClicks, "link": linkClicks,
      "selected row": table.selectedRow,
      "sorted": table.sortDescriptors.first.map { "by \($0.key ?? "?"), up \($0.ascending)" } ?? "not",
      "columns": table.tableColumns.map(\.identifier.rawValue).joined(),
      "button": presses, "off": offPresses, "box": box.state.rawValue, "switch": toggle.state.rawValue,
      "slider": slider.doubleValue.rounded(), "text": text.selectedRange().length,
      "began": carried.began, "ended": carried.ended, "dropped": carried.dropped,
    ]
    for (name, count) in counter.counts { values[name] = count }
    let state: [String: Any] = ["places": places, "values": values]
    try? JSONSerialization.data(withJSONObject: state).write(to: file, options: .atomic)
  }
}

let arguments = CommandLine.arguments
let number = arguments.count > 2 ? Double(arguments[2]) ?? 0 : 0
let app = AXUIElementCreateApplication(pid_t(number))

switch arguments.count > 1 ? arguments[1] : "" {
case "pages":
  let end = now() + (Double(arguments[3]) ?? 1) * 1000
  while now() < end {
    let at = now()
    var urls: [Any] = []
    var titles: [Any] = []
    var document: Any = NSNull()
    var window: Any = NSNull()
    if let front = read(app, "AXFocusedWindow") {
      document = address(read(front as! AXUIElement, "AXDocument"))
      window = read(front as! AXUIElement, "AXTitle") as? String ?? NSNull()
      var waiting = [front as! AXUIElement]
      var seen = 0
      while let element = waiting.popLast(), seen < 400 {
        seen += 1
        if read(element, "AXRole") as? String == "AXWebArea" {
          urls.append(address(read(element, "AXURL")))
          titles.append(read(element, "AXTitle") as? String ?? NSNull())
        } else {
          waiting += read(element, "AXChildren") as? [AXUIElement] ?? []
        }
      }
    }
    say(["at": at, "document": document, "urls": urls, "window": window, "titles": titles])
    usleep(20_000)
  }
case "switches":
  say([
    "manual": read(app, "AXManualAccessibility") as? Bool ?? NSNull(),
    "enhanced": read(app, "AXEnhancedUserInterface") as? Bool ?? NSNull(),
  ])
case "turn":
  let name = arguments[3]
  let answer = AXUIElementSetAttributeValue(app, name as CFString, (arguments[4] == "1") as CFTypeRef)
  usleep(300_000)
  say(["error": answer.rawValue, "value": read(app, name) as? Bool ?? NSNull()])
case "focus":
  // A page can have a process of its own, and the system can name nothing.
  func ask(_ element: AXUIElement, _ name: String) -> (Int32, AXUIElement?) {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return (error.rawValue, nil) }
    return (error.rawValue, (value as! AXUIElement))
  }
  let system = AXUIElementCreateSystemWide()
  let window = ask(app, "AXFocusedWindow")
  let own = ask(app, "AXFocusedUIElement")
  let told = ask(system, "AXFocusedUIElement")
  var owner: pid_t = 0
  if let element = own.1 { AXUIElementGetPid(element, &owner) }
  var facts: [String: Any] = ["systemElement": told.0, "element": own.0]
  facts["systemApp"] = ask(system, "AXFocusedApplication").0
  facts["ownProcess"] = owner == pid_t(number)
  facts["secureInput"] = IsSecureEventInputEnabled()
  if let element = own.1 {
    if let named = told.1 { facts["same"] = CFEqual(element, named) }
    let around = ask(element, "AXWindow")
    facts["window"] = around.0
    if let holder = around.1, let front = window.1 { facts["inWindow"] = CFEqual(holder, front) }
    for name in ["AXRole", "AXSubrole"] { facts[name] = read(element, name) as? String }
    facts["AXFocused"] = read(element, "AXFocused") as? Bool
  }
  say(facts)
case "moves":
  let whole = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(whole, 1)
  let saying = NSLock()
  func tell(_ change: [String: Any]) {
    saying.lock()
    say(change)
    saying.unlock()
  }
  // In a thread of its own, as a busy page keeps the other one waiting.
  Thread.detachNewThread {
    var last: Bool?
    while true {
      let isOn = IsSecureEventInputEnabled()
      if isOn != last { tell(["secure": isOn, "at": now()]) }
      last = isOn
      usleep(500)
    }
  }
  // Asked as the helper asks. What an answer says became so between `asked` and `at`, or before. Left out
  // where the helper itself is at work, as these reads would keep the app's picture fresh for it.
  Thread.detachNewThread {
    if arguments.contains("secure") { return }
    var known: [(element: AXUIElement, id: String)] = []
    var last = ""
    var isSecure = false
    // The read just before, which said something else. One that began after a move and still names the
    // old field is a late picture, and one that only took long is not.
    var wrong: [String: Double] = [:]
    while true {
      usleep(1000)
      let asked = now()
      guard let answer = read(whole, "AXFocusedUIElement") ?? read(app, "AXFocusedUIElement") else {
        wrong = ["asked": asked, "at": now()]
        continue
      }
      let at = now()
      let element = answer as! AXUIElement
      var id = known.first { CFEqual($0.element, element) }?.id
      if id == nil, let own = read(element, "AXDOMIdentifier") as? String {
        known.append((element, own))
        id = own
      }
      if let id, id != last {
        tell(["focus": id, "asked": asked, "at": at, "wrong": wrong])
        (last, isSecure) = (id, false)
      }
      wrong = ["asked": asked, "at": at]
      if last == "p", !isSecure {
        let asked = now()
        isSecure = read(element, "AXSubrole") as? String == "AXSecureTextField"
        if isSecure { tell(["isSecureField": true, "asked": asked, "at": now()]) }
      }
    }
  }
  while readLine() != nil { tell(["clock": now()]) }
case "escape":
  let source = CGEventSource(stateID: .hidSystemState)
  let at = now()
  for down in [true, false] {
    CGEvent(keyboardEventSource: source, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
  }
  say(["at": at])
  usleep(50_000)
case "escapes":
  // Until it is ended. Where the helper listens, and with the same permission.
  let watch = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .defaultTap,
    eventsOfInterest: CGEventMask(1) << CGEventType.keyDown.rawValue,
    callback: { _, type, event, _ in
      // `ownEventTag` in Input.swift.
      let helpersTag: Int64 = 0x4357_484f_5354
      if type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 53 {
        say(["ours": event.getIntegerValueField(.eventSourceUserData) == helpersTag])
      }
      return Unmanaged.passUnretained(event)
    }, userInfo: nil)
  if let watch {
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, watch, 0), .commonModes)
    CGEvent.tapEnable(tap: watch, enable: true)
  }
  say(["listening": watch != nil])
  if watch != nil { CFRunLoopRun() }
case "ownclick":
  // A click the way the owner's mouse does it.
  let source = CGEventSource(stateID: .hidSystemState)
  let point = CGPoint(x: number, y: Double(arguments[3])!)
  let at = now()
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
      .post(tap: .cghidEventTap)
    if type == .leftMouseDown, arguments.count > 4 { usleep(UInt32(arguments[4])! * 1000) }
  }
  say(["at": at])
  usleep(50_000)
case "hit":
  // From the element at a place up to its window. Nothing it holds is printed.
  var found: AXUIElement?
  let error = AXUIElementCopyElementAtPosition(app, Float(arguments[3])!, Float(arguments[4])!, &found)
  var roles: [String] = []
  while let element = found, roles.count < 12 {
    let names = ["AXRole", "AXSubrole"].compactMap { read(element, $0) as? String }
    roles.append(names.joined(separator: "/"))
    found = read(element, "AXParent").map { $0 as! AXUIElement }
  }
  say(["error": error.rawValue, "roles": roles])
case "climb":
  let start = now()
  var hit: AXUIElement?
  AXUIElementCopyElementAtPosition(app, Float(arguments[3])!, Float(arguments[4])!, &hit)
  var levels = 0
  // `pressedControl` in Clicking.swift.
  let asked = ["AXRole", "AXSubrole", "AXEnabled", "AXPosition", "AXSize", "AXParent"]
  while let element = hit, levels < 80 {
    levels += 1
    var answers: CFArray?
    AXUIElementCopyMultipleAttributeValues(element, asked as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &answers)
    guard let values = answers as [AnyObject]?, values.count == asked.count, values[0] as? String != "AXWindow" else { break }
    hit = CFGetTypeID(values[5]) == AXUIElementGetTypeID() ? (values[5] as! AXUIElement) : nil
  }
  say(["levels": levels, "ms": (now() - start).rounded()])
case "awake":
  let asked = now()
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 2)
  guard let answer = read(system, "AXFocusedUIElement") ?? read(app, "AXFocusedUIElement") else {
    say(["asked": asked, "field": "none"])
    exit(0)
  }
  let field = answer as! AXUIElement
  AXUIElementSetMessagingTimeout(field, 2)
  func rounded(_ ms: Double) -> Double { (ms * 10).rounded() / 10 }
  func caret() -> Int? {
    guard let range = read(field, "AXSelectedTextRange"), CFGetTypeID(range) == AXValueGetTypeID() else { return nil }
    var place = CFRange()
    return AXValueGetValue(range as! AXValue, .cfRange, &place) ? place.location : nil
  }
  var told: [String: Any] = ["asked": asked, "focusMs": rounded(now() - asked)]
  told["secure"] = IsSecureEventInputEnabled()
  told["field"] = read(field, "AXDOMIdentifier") as? String ?? "none"
  if arguments[3] == "reads" {
    func time(_ name: String, _ question: () -> Void) {
      let start = now()
      question()
      told[name] = rounded(now() - start)
    }
    var start = CFRange(location: 0, length: 1)
    let first = AXValueCreate(.cfRange, &start)!
    var place = CGPoint.zero
    time("valueMs") { _ = read(field, "AXValue") }
    time("caretMs") { _ = caret() }
    time("positionMs") {
      if let at = read(field, "AXPosition") { AXValueGetValue(at as! AXValue, .cgPoint, &place) }
    }
    time("boundsMs") {
      var bounds: CFTypeRef?
      AXUIElementCopyParameterizedAttributeValue(field, "AXBoundsForRange" as CFString, first, &bounds)
    }
    time("placeMs") {
      var hit: AXUIElement?
      AXUIElementCopyElementAtPosition(app, Float(place.x + 20), Float(place.y + 20), &hit)
    }
  } else if let before = caret(), before > 0 {
    let goal = before - 1
    let sent = now()
    if arguments[3] == "caret" {
      var range = CFRange(location: goal, length: 0)
      let value = AXValueCreate(.cfRange, &range)!
      told["error"] = AXUIElementSetAttributeValue(field, "AXSelectedTextRange" as CFString, value).rawValue
      told["setMs"] = rounded(now() - sent)
    } else {
      for down in [true, false] {
        CGEvent(keyboardEventSource: nil, virtualKey: 123, keyDown: down)?.post(tap: .cghidEventTap)
      }
    }
    var isThere = false
    while !isThere, now() < sent + 1500 {
      usleep(2000)
      isThere = caret() == goal
    }
    if isThere { told["seen"] = now() }
  } else {
    told["caret"] = "none"
  }
  say(told)
case "field":
  let focused = read(app, "AXFocusedUIElement").map { $0 as! AXUIElement }
  var caret = CFRange(location: -1, length: 0)
  if let range = focused.flatMap({ read($0, "AXSelectedTextRange") }), CFGetTypeID(range) == AXValueGetTypeID() {
    AXValueGetValue(range as! AXValue, .cfRange, &caret)
  }
  func told(_ name: String) -> String { focused.flatMap { read($0, name) as? String } ?? "none" }
  say(["role": told("AXRole"), "text": told("AXValue"), "caret": caret.location, "selected": caret.length])
case "dismiss":
  var pressed = 0
  for running in NSRunningApplication.runningApplications(withBundleIdentifier: arguments[2]) {
    let app = AXUIElementCreateApplication(running.processIdentifier)
    AXUIElementSetMessagingTimeout(app, 1)
    var waiting = read(app, "AXWindows") as? [AXUIElement] ?? []
    var seen = 0
    while let element = waiting.popLast(), seen < 400 {
      seen += 1
      if read(element, "AXRole") as? String == "AXButton",
        [read(element, "AXTitle"), read(element, "AXDescription")].contains(where: { name in
          arguments.dropFirst(3).contains(name as? String ?? "")
        })
      {
        if AXUIElementPerformAction(element, "AXPress" as CFString) == .success { pressed += 1 }
      } else {
        waiting += read(element, "AXChildren") as? [AXUIElement] ?? []
      }
    }
  }
  say(["pressed": pressed])
case "titles":
  let pids = NSRunningApplication.runningApplications(withBundleIdentifier: arguments[2]).map(\.processIdentifier)
  let titles = pids.flatMap { pid -> [String] in
    let windows = read(AXUIElementCreateApplication(pid), "AXWindows") as? [AXUIElement] ?? []
    return windows.map { read($0, "AXTitle") as? String ?? "" }
  }
  say(["titles": titles])
case "opener":
  let opener = NSWorkspace.shared.urlForApplication(toOpen: URL(fileURLWithPath: arguments[2]))
  say(["id": opener.flatMap { Bundle(url: $0)?.bundleIdentifier } ?? "none"])
case "held":
  say([
    "shift": CGEventSource.keyState(.combinedSessionState, key: 56),
    "letter": CGEventSource.keyState(.combinedSessionState, key: 0),
    "button": CGEventSource.buttonState(.combinedSessionState, button: .left),
  ])
case "pointer":
  // The menus are those open anywhere.
  let at = CGEvent(source: nil)!.location
  var display = CGMainDisplayID(), found: UInt32 = 0
  CGGetDisplaysWithPoint(at, 1, &display, &found)
  let bounds = CGDisplayBounds(display)
  let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  let menu = Int(CGWindowLevelForKey(.popUpMenuWindow)), bar = Int(CGWindowLevelForKey(.mainMenuWindow))
  let top = CGPoint(x: bounds.midX, y: bounds.minY + 4)
  let hasBar = windows.contains { window -> Bool in
    guard window[kCGWindowLayer as String] as? Int == bar,
      window[kCGWindowOwnerName as String] as? String == "Window Server",
      let frame = window[kCGWindowBounds as String] as? NSDictionary
    else { return false }
    return CGRect(dictionaryRepresentation: frame as CFDictionary)?.contains(top) == true
  }
  let isCovered = windows.contains { window -> Bool in
    guard window[kCGWindowLayer as String] as? Int == 0,
      window[kCGWindowOwnerPID as String] as? Int == Int(number),
      let frame = window[kCGWindowBounds as String] as? NSDictionary
    else { return false }
    return CGRect(dictionaryRepresentation: frame as CFDictionary)?.contains(top) == true
  }
  say([
    "x": Double(at.x), "y": Double(at.y),
    "left": Double(bounds.minX), "top": Double(bounds.minY), "width": Double(bounds.width),
    "menus": windows.filter { $0[kCGWindowLayer as String] as? Int == menu }.count,
    "bar": hasBar, "covered": isCovered,
  ])
case "controls":
  let controls = Controls(frame: NSRect(x: 0, y: 0, width: 500, height: 470))
  controls.file = URL(fileURLWithPath: arguments[3])
  controls.fill()
  let window = NSWindow(
    contentRect: NSRect(x: 300, y: 250, width: 500, height: 470), styleMask: [.titled, .closable],
    backing: .buffered, defer: false)
  window.title = "Controls"
  window.contentView = controls
  // Also while a control has the mouse, which keeps the run loop in a mode of its own.
  let timer = Timer(timeInterval: 0.03, target: controls, selector: #selector(Controls.write), userInfo: nil, repeats: true)
  RunLoop.main.add(timer, forMode: .common)
  NSApplication.shared.setActivationPolicy(.regular)
  window.makeKeyAndOrderFront(nil)
  NSApplication.shared.activate(ignoringOtherApps: true)
  NSApplication.shared.run()
case "kind":
  // What is at that place, as the helper is told: the innermost first.
  var hit: AXUIElement?
  AXUIElementCopyElementAtPosition(app, Float(arguments[3])!, Float(arguments[4])!, &hit)
  var kinds: [String] = []
  while let element = hit, kinds.count < 4 {
    let role = read(element, "AXRole") as? String ?? "?"
    kinds.append(role + ((read(element, "AXSubrole") as? String).map { ":" + $0 } ?? ""))
    if role == "AXWindow" { break }
    hit = read(element, "AXParent").map { $0 as! AXUIElement }
  }
  say(["kinds": kinds.joined(separator: " in ")])
case "leave":
  let source = CGEventSource(stateID: .hidSystemState)
  let from = CGPoint(x: number, y: Double(arguments[3])!)
  let to = CGPoint(x: Double(arguments[4])!, y: Double(arguments[5])!)
  func send(_ type: CGEventType, _ point: CGPoint) {
    CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
      .post(tap: .cghidEventTap)
    usleep(150_000)
  }
  send(.leftMouseDown, from)
  if arguments[6] == "1" { send(.leftMouseDragged, to) }
  send(.leftMouseUp, to)
  say(["done": true])
case "pullback":
  // Only the first one: what comes after it is to count.
  let watch = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
    eventsOfInterest: CGEventMask(1) << CGEventType.leftMouseDragged.rawValue,
    callback: { _, _, event, _ in
      // `ownEventTag` in Input.swift.
      guard event.getIntegerValueField(.eventSourceUserData) == 0x4357_484f_5354 else {
        return Unmanaged.passUnretained(event)
      }
      let source = CGEventSource(stateID: .hidSystemState)
      let back = CGPoint(x: Double(arguments[2])!, y: Double(arguments[3])!)
      CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: back, mouseButton: .left)?
        .post(tap: .cghidEventTap)
      say(["pulled": true])
      usleep(20_000)
      exit(0)
    }, userInfo: nil)
  if let watch {
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, watch, 0), .commonModes)
    CGEvent.tapEnable(tap: watch, enable: true)
  }
  say(["listening": watch != nil])
  if watch != nil { CFRunLoopRun() }
case "front":
  // Read from the app itself and from the window server, which can disagree. No titles.
  let running = NSRunningApplication.runningApplications(withBundleIdentifier: arguments[2])
  let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
  say([
    "front": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "none",
    "button": CGEventSource.buttonState(.combinedSessionState, button: .left),
    "running": running.map { app -> [String: Any] in
      let element = AXUIElementCreateApplication(app.processIdentifier)
      AXUIElementSetMessagingTimeout(element, 2)
      var windows: CFTypeRef?
      let error = AXUIElementCopyAttributeValue(element, "AXWindows" as CFString, &windows)
      let own = list.filter { $0[kCGWindowOwnerPID as String] as? pid_t == app.processIdentifier }
      let shown = own.filter { $0[kCGWindowIsOnscreen as String] as? Bool == true }
      let roles = (windows as? [AXUIElement] ?? []).map { read($0, "AXSubrole") as? String ?? "?" }
      return [
        "active": app.isActive, "hidden": app.isHidden, "launched": app.isFinishedLaunching, "answer": error.rawValue,
        "roles": roles,
        "focused": read(element, "AXFocusedWindow") != nil,
        "listed": own.count, "shown": shown.count,
      ]
    },
  ])
case "secure":
  EnableSecureEventInput()
  say(["on": IsSecureEventInputEnabled()])
  Thread.sleep(forTimeInterval: number)
  DisableSecureEventInput()
case "keeper":
  // Who has the keys to itself, as the window server tells it.
  let root = IORegistryGetRootEntry(kIOMainPortDefault)
  let users = IORegistryEntryCreateCFProperty(root, "IOConsoleUsers" as CFString, kCFAllocatorDefault, 0)
  let sessions = users?.takeRetainedValue() as? [[String: Any]] ?? []
  say([
    "on": IsSecureEventInputEnabled(),
    "front": Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
    "sessions": sessions.map { session -> [String: Any] in
      ["console": session["kCGSSessionOnConsoleKey"] ?? "none", "keeper": session["kCGSSessionSecureInputPID"] ?? "none"]
    },
  ])
case "asker":
  let asker = Asker(file: arguments[3])
  let button = NSButton(title: "Ask", target: asker, action: #selector(Asker.ask))
  // "full": fills the screen. "hidden": the menu bar hides itself, and the window reaches up to the top.
  // Either way the button covers the upper part, also where the menu bar is otherwise, and leaves a part of
  // the window below it. "filled": as "hidden", without that part.
  // "area": fills the screen as well, with something in it that has no name and no role.
  let look = arguments.count > 4 ? arguments[4] : ""
  let window: NSWindow
  if look.isEmpty {
    button.frame = NSRect(x: 100, y: 80, width: 100, height: 40)
    window = NSWindow(
      contentRect: NSRect(x: 300, y: 300, width: 300, height: 200), styleMask: [.titled, .closable],
      backing: .buffered, defer: false)
  } else {
    let screen = NSScreen.main!.frame, below = (screen.height * 0.3).rounded()
    var frame = screen
    if look == "hidden" || look == "filled" {
      frame.origin.y += below
      frame.size.height -= below
    }
    window = StillWindow(
      contentRect: frame, styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
      backing: .buffered, defer: false)
    window.titlebarAppearsTransparent = true
    window.collectionBehavior = .fullScreenPrimary
    window.setFrame(frame, display: false)
    button.bezelStyle = .regularSquare
    button.frame = window.contentView!.bounds
    if look != "filled" {
      let clear = look == "full" ? below : 80
      button.frame.origin.y += clear
      button.frame.size.height -= clear
    } else {
      button.action = #selector(Asker.note)
    }
    button.autoresizingMask = [.width, .height]
  }
  window.title = "Asker"
  if look == "area" {
    let area = Area(frame: window.contentView!.bounds)
    area.press = asker.note
    area.autoresizingMask = [.width, .height]
    window.contentView!.addSubview(area)
  } else {
    window.contentView!.addSubview(button)
  }
  NSApplication.shared.setActivationPolicy(.regular)
  window.makeKeyAndOrderFront(nil)
  NSApplication.shared.activate(ignoringOtherApps: true)
  DispatchQueue.main.async {
    if look == "full" || look == "area" { window.toggleFullScreen(nil) }
    if look == "hidden" || look == "filled" {
      NSApplication.shared.presentationOptions = [.autoHideMenuBar, .autoHideDock]
    }
  }
  NSApplication.shared.run()
default:
  exit(2)
}
