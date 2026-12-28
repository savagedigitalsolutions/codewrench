// Windows by id, bringing one to the front, and the displays they are on.

import AppKit
import ApplicationServices
import Foundation

/// The windows of these apps only, the app in front first. Nothing of others is read.
func listWindows(
  of appIds: [String], _ known: inout WindowRegistry<AXNode>, _ ids: inout IdSource
) throws -> [[String: Any]] {
  guard AXIsProcessTrusted() else { throw needsAccessibility }
  known.forget { !isStillRunning($0) }
  let wanted = Set(appIds)
  let apps = NSWorkspace.shared.runningApplications.filter { wanted.contains(appId($0)) }
  let expired = deadline(4)
  var listed: [[String: Any]] = []
  for app in apps.filter(\.isActive) + apps.filter({ !$0.isActive }) where !expired() {
    let process = stamped(ProcessRef(pid: app.processIdentifier, appId: appId(app)))
    guard let root = try? applicationNode(process) else { continue }
    do {
      let focused = try root.read(["AXFocusedWindow"])["AXFocusedWindow"] as? AXNode
      for window in try root.children("AXWindows") where !expired() {
        let facts = try window.read(["AXTitle", "AXPosition", "AXSize", "AXMinimized"])
        guard let frame = rectangle(facts["AXPosition"], facts["AXSize"]), frame.width > 0, frame.height > 0
        else { continue }
        listed.append([
          "windowId": known.id(of: window, process, &ids), "pid": Int(process.pid), "appId": process.appId,
          "appName": cut(app.localizedName ?? process.appId, to: nameLimit),
          "title": encodeTitle(facts["AXTitle"] as? String), "bounds": Bounds(frame).encoded,
          "focused": app.isActive && window == focused, "minimized": flag(facts["AXMinimized"]) ?? false,
        ])
      }
    } catch is ElementGone {
      continue
    } catch is NoAnswer {
      continue  // One app that hangs must not hide the others' windows.
    }
  }
  return Array(listed.prefix(windowsLimit))
}

func focusWindow(_ process: ProcessRef, _ window: AXNode, _ permit: Permit) throws -> [String: Any] {
  let app = try verifiedApp(process)
  let root = try applicationNode(process)
  let isMinimized = flag(try window.read(["AXMinimized"])["AXMinimized"]) == true
  let steps: [() -> Void] = [
    { if isMinimized { _ = window.set("AXMinimized", to: false) } },
    { _ = window.set("AXMain", to: true) },
    { _ = window.perform("AXRaise") },
    { _ = root.set("AXFrontmost", to: true) },
    { if !app.isActive { app.activate(options: [.activateIgnoringOtherApps]) } },
  ]
  for (index, step) in steps.enumerated() {
    try permit.check(index == 0 ? "Nothing was done." : "The window may have come to the front.")
    step()
  }
  let inFront = waitUntil(1) {
    guard app.isActive, let now = try? root.read(["AXFocusedWindow", "AXMainWindow"]) else { return false }
    // With a sheet or a panel open, the window below it is the main one.
    return now["AXFocusedWindow"] as? AXNode == window || now["AXMainWindow"] as? AXNode == window
  }
  guard inFront else { throw outcomeUnknown("The window was not seen to come to the front.") }
  return [
    "app": appInfo(pid: process.pid, fallbackName: app.localizedName),
    "title": encodeTitle((try? window.read(["AXTitle"]))?["AXTitle"] as? String),
  ]
}

// MARK: Displays

struct Display {
  let id: CGDirectDisplayID
  let bounds: CGRect
  /// Pixels for each unit of input: 2 on a Retina display.
  let scale: Double

  var name: String { "d\(id)" }
  var isMain: Bool { id == CGMainDisplayID() }

  var encoded: [String: Any] {
    ["displayId": name, "main": isMain, "bounds": Bounds(bounds).encoded, "scale": scale]
  }
}

/// The main display first. One that only mirrors another shows nothing of its own.
func displays() -> [Display] {
  var ids = [CGDirectDisplayID](repeating: 0, count: displaysLimit)
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(UInt32(displaysLimit), &ids, &count) == .success else { return [] }
  let found = ids.prefix(Int(count)).filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }.map { id in
    let mode = CGDisplayCopyDisplayMode(id)
    let scale = mode.map { $0.width > 0 ? Double($0.pixelWidth) / Double($0.width) : 1 } ?? 1
    return Display(id: id, bounds: CGDisplayBounds(id), scale: min(max(scale, 0.25), 8))
  }
  return found.filter(\.isMain) + found.filter { !$0.isMain }
}
