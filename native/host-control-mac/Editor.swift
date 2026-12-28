// The guarded editor: reads and replaces the focused text of one approved app, bound to one
// process, window and control.

import AppKit
import ApplicationServices
import Carbon
import Foundation

// Retry a busy AX server once, on the same element and attribute only.
// Never repeat a write or re-resolve the target to work around a refusal.
func readAX(_ read: () -> AXError) -> AXError {
  let result = read()
  return result == .cannotComplete ? read() : result
}

func readAttribute(_ element: AXUIElement, _ name: String) throws -> EditorAttributeRead {
  var value: CFTypeRef?
  let result = readAX { AXUIElementCopyAttributeValue(element, name as CFString, &value) }
  switch result {
  case .success: return .value(value)
  case .attributeUnsupported, .noValue: return .value(nil)
  case .failure, .cannotComplete, .notImplemented, .illegalArgument: return .unavailable
  default: throw fieldFailure("Mac could not check \(name). Retry.")
  }
}

func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
  try readAttribute(element, name).required(name)
}

func ownedElement(_ parent: AXUIElement, _ name: String, _ pid: pid_t) throws -> AXUIElement {
  guard let raw = try attribute(parent, name), CFGetTypeID(raw) == AXUIElementGetTypeID()
  else { throw fieldFailure("Focus the page (\(name)).") }
  let element = raw as! AXUIElement
  var owner: pid_t = 0
  guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { throw changedField }
  return element
}

/// The element the app itself names. A page can have a process of its own.
func focusedControl(_ application: AXUIElement) throws -> AXUIElement {
  guard let raw = try attribute(application, kAXFocusedUIElementAttribute),
    CFGetTypeID(raw) == AXUIElementGetTypeID()
  else { throw fieldFailure("Focus the page (\(kAXFocusedUIElementAttribute)).") }
  return raw as! AXUIElement
}

/// Safari names none for a moment after its page got the focus. Bounded, because the main thread waits.
private func nextFocusedControl(_ application: AXUIElement) throws -> AXUIElement {
  let end = ProcessInfo.processInfo.systemUptime + 1
  while true {
    do {
      let control = try focusedControl(application)
      // It was not known at the first check, and can be a password field.
      try refusePassword()
      return control
    } catch let failure as HelperFailure
      where failure.code == "editor_unavailable" && ProcessInfo.processInfo.systemUptime < end
    {
      pause(0.05)
    }
  }
}

/// A page may not name its window. Its parents lead there.
func isInside(_ element: AXUIElement, _ window: AXUIElement) throws -> Bool {
  if let named = try attribute(element, kAXWindowAttribute) { return CFEqual(named, window) }
  var next = element
  for _ in 0..<100 {
    guard let parent = try attribute(next, kAXParentAttribute),
      CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
    if CFEqual(parent, window) { return true }
    next = parent as! AXUIElement
  }
  return false
}

/// Whether nothing else has the keyboard. While Safari is in front the system may name neither app
/// nor element; the app in front and what it says itself then have to do.
func keyboardIsOn(_ control: AXUIElement, _ pid: pid_t) -> Bool {
  let system = AXUIElementCreateSystemWide()
  if let app = try? attribute(system, kAXFocusedApplicationAttribute),
    CFGetTypeID(app) == AXUIElementGetTypeID() {
    var owner: pid_t = 0
    guard AXUIElementGetPid(app as! AXUIElement, &owner) == .success, owner == pid else { return false }
  }
  guard let element = try? attribute(system, kAXFocusedUIElementAttribute) else { return true }
  return CFEqual(element, control)
}

/// Asked before anything else about a field, so a password always gets the same answer. Its text is
/// never read.
func refusePassword() throws {
  if try passwordHasFocus(within: 1, readFocus) { throw secureField }
}

func editorSelection(_ element: AXUIElement) throws -> CFRange? {
  guard let raw = try attribute(element, kAXSelectedTextRangeAttribute),
    CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  let value = raw as! AXValue
  var range = CFRange(location: 0, length: 0)
  guard AXValueGetType(value) == .cfRange, AXValueGetValue(value, .cfRange, &range)
  else { return nil }
  return range
}

func verifyEditorAccess(_ element: AXUIElement, appId: String) throws -> EditorWriteMode {
  guard let role = try attribute(element, kAXRoleAttribute) as? String else {
    throw fieldFailure("Click in the page and retry.")
  }
  let subrole = try attribute(element, kAXSubroleAttribute)
  let enabled = try attribute(element, kAXEnabledAttribute)
  func writable(_ name: String) throws -> Bool {
    var flag = DarwinBoolean(false)
    let result = readAX { AXUIElementIsAttributeSettable(element, name as CFString, &flag) }
    guard result == .success else { throw fieldFailure("Mac could not check write access.") }
    return flag.boolValue
  }
  let mode = try verifyTextControl(
    appId: appId, role: role, subrole: subrole, enabled: enabled,
    writable: writable(kAXValueAttribute),
    canReplaceSelection: {
      try writable(kAXSelectedTextAttribute) && writable(kAXSelectedTextRangeAttribute)
    }, selection: { try editorSelection(element) })
  try verifyEditorMetadata(appId: appId, role: role,
    read: { try readAttribute(element, $0) }, selection: { try editorSelection(element) })
  return mode
}

struct FocusedField {
  let app: NSRunningApplication
  let window: AXUIElement
  let control: AXUIElement
  let mode: EditorWriteMode

  init(_ process: ProcessRef) throws {
    guard AXIsProcessTrusted() else {
      throw HelperFailure(code: "permission_denied", message: "CodeWrench needs Accessibility permission.")
    }
    app = try verifiedApp(process)
    guard app.isActive, app.isEqual(NSWorkspace.shared.frontmostApplication)
    else { throw changedField }
    try refusePassword()
    guard !IsSecureEventInputEnabled() else {
      throw fieldFailure("Secure Input is on. Leave the secure field.")
    }
    let application = AXUIElementCreateApplication(process.pid)
    let window = try ownedElement(application, kAXFocusedWindowAttribute, process.pid)
    let control = try nextFocusedControl(application)
    guard try attribute(window, kAXRoleAttribute) as? String == kAXWindowRole,
      try attribute(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
      try allowsEditorFocus(
        window: { try attribute(window, $0) as? Bool },
        control: { try attribute(control, $0) as? Bool }),
      try isInside(control, window), keyboardIsOn(control, process.pid)
    else { throw fieldFailure("Close dialogs, then click in the page.") }
    self.window = window
    self.control = control
    mode = try verifyEditorAccess(control, appId: process.appId)
  }

  func matches(_ other: FocusedField) -> Bool {
    mode == other.mode && app.isEqual(other.app) && CFEqual(window, other.window)
      && CFEqual(control, other.control)
  }
}

// Keep one local AX identity. Notifications also revoke it on focus-away-and-back.
final class TextTarget {
  let token = UUID().uuidString
  let process: ProcessRef
  let field: FocusedField
  private let observer: AXObserver

  init(_ process: ProcessRef) throws {
    self.process = process
    field = try FocusedField(process)
    var created: AXObserver?
    guard AXObserverCreate(process.pid, { sender, _, _, _ in
      if let active = textTarget, CFEqual(sender, active.observer) { textTarget = nil }
    }, &created) == .success, let created else { throw fieldFailure("Focus tracking failed. Restart the editor.") }
    observer = created
    let application = AXUIElementCreateApplication(process.pid)
    for name in [kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification,
                 kAXApplicationDeactivatedNotification] {
      guard AXObserverAddNotification(created, application, name as CFString, nil) == .success
      else { throw fieldFailure("Focus tracking failed. Restart the editor.") }
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
  }

  deinit {
    CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
  }

  func validate() throws {
    guard field.matches(try FocusedField(process)) else { throw changedField }
  }

  func read() throws -> String {
    try validate()
    guard let value = try attribute(field.control, kAXValueAttribute) as? String,
      value.utf16.count <= fieldLimit else { throw fieldFailure("Unreadable text. Try a new document.") }
    return value
  }

  private func checkWriteTarget() throws {
    // AX has no atomic compare-and-set. Recheck focus immediately before addressing
    // the retained element, never redirect the write to a freshly focused field.
    guard textTarget === self,
      try verifyEditorAccess(field.control, appId: process.appId) == field.mode
    else { throw changedField }
    try refusePassword()
    let application = AXUIElementCreateApplication(process.pid)
    guard !IsSecureEventInputEnabled(), field.app.isActive, !field.app.isTerminated,
      try CFEqual(ownedElement(application, kAXFocusedWindowAttribute, process.pid), field.window),
      try CFEqual(focusedControl(application), field.control),
      try isInside(field.control, field.window), keyboardIsOn(field.control, process.pid)
    else { throw changedField }
  }

  func write(_ text: String, replacing expected: String) throws {
    let name: String
    switch field.mode {
    case .value:
      name = kAXValueAttribute
      try checkWriteTarget()
    case .selection:
      name = kAXSelectedTextAttribute
      try prepareReplacementSelection(expected: expected, select: { desired in
        try checkWriteTarget()
        var range = desired
        guard let value = AXValueCreate(.cfRange, &range),
          AXUIElementSetAttributeValue(field.control, kAXSelectedTextRangeAttribute as CFString, value) == .success
        else { throw changedField }
      }, read: read, selection: {
        try checkWriteTarget()
        return try editorSelection(field.control)
      })
    }
    guard AXUIElementSetAttributeValue(field.control, name as CFString, text as CFString) == .success
    else { throw HelperFailure(code: "input_failed", message: "Could not replace field text.") }
  }
}

var textTarget: TextTarget?
