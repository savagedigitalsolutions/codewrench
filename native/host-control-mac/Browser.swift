// Apps built on a browser (Chrome, Comet, Claude, Codex) keep their page elements to themselves
// until something that assists the user asks for them. Assistance.swift decides when to.

import AppKit
import ApplicationServices
import Foundation

/// Every app built on Chromium carries this file.
func isBuiltOnChromium(_ bundle: URL?) -> Bool {
  guard let frameworks = bundle?.appendingPathComponent("Contents/Frameworks") else { return false }
  let names = (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)) ?? []
  return names.contains { name in
    name.hasSuffix(".framework") && FileManager.default.fileExists(
      atPath: frameworks.appendingPathComponent(name).appendingPathComponent("Resources/icudtl.dat").path)
  }
}

func isBuiltOnFirefox(_ bundle: URL?) -> Bool {
  bundle.map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("Contents/MacOS/XUL").path) } ?? false
}

struct BrowserApp: AssistedApp {
  private let process: ProcessRef
  private let app: AXNode
  /// The same with little patience, for looking again and again.
  private let glance: AXNode

  init(_ process: ProcessRef) throws {
    self.process = process
    app = try applicationNode(process)
    glance = try applicationNode(process, timeout: 0.4)
  }

  func isBrowserBased() throws -> Bool { isBuiltOnChromium(try verifiedApp(process).bundleURL) }

  func isBrowser() throws -> Bool {
    isBrowserApp(process.appId, try verifiedApp(process).bundleURL.flatMap(Bundle.init(url:))?.infoDictionary)
  }

  func isOn(_ name: String) throws -> Bool { flag(try app.read([name])[name]) == true }

  func turn(_ name: String, on: Bool) -> Delivery { app.set(name, to: on) }

  func showsPage() -> Bool {
    let expired = deadline(0.5)
    guard let window = try? frontWindow(glance) else { return false }
    var waiting = [window]
    while let node = waiting.popLast(), !expired() {
      guard let role = try? node.read(["AXRole"])["AXRole"] as? String, let inside = try? node.children()
      else { continue }
      if role == "AXWebArea" {
        if !inside.isEmpty { return true }
      } else {
        waiting.append(contentsOf: inside)
      }
    }
    return false
  }
}
