// codewrench-host-control: lets the CodeWrench desktop app drive this Mac for an agent, inside
// a session the owner approved (macOS only). It speaks the newline-delimited JSON protocol in
// apps/desktop/src/hostControl/helperProtocol.ts: requests on stdin, answers and events on
// stdout. It decides nothing: the app checks the block list and the session before every request.
//
// - Screenshots use ScreenCaptureKit with a filter of only the requested apps' windows, so
//   anything else on screen, the app's own banner included, never reaches an image.
// - Input is posted as CGEvents tagged with eventSourceUserData, and the input watch (an event
//   tap) skips tagged events, so it only ever reports the owner's own mouse and keyboard.
// - Needs Accessibility (input and the watch) and Screen Recording (capture, window titles),
//   both granted to CodeWrench, which macOS holds responsible for this helper.
//
// Working by name (the buttons, fields, menus and windows of an app) is in Hands.swift and the files
// it uses. ElementFacts, ElementListing and ElementActions hold its rules without platform calls.
//
// Compile with native/host-control-mac/build.sh (needs the Xcode command line tools).

import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

let hands = Hands()
let input = Input()

// MARK: Requests

func handle(id: Int, request: Request) {
  do {
    switch request {
    case .hello:
      // Displays are captured with ScreenCaptureKit, so all of it works from macOS 14.
      var hello: [String: Any] = [
        "protocol": protocolVersion, "os": "mac", "version": "1.1.0", "semantic": true,
      ]
      if #available(macOS 14.0, *) { hello["hands"] = true }
      answer(id, hello)
    case .configure(let pids):
      textTarget = nil
      ignorePids = Set(pids)
      answer(id, [:])
    case .permissions:
      answer(id, ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
    case .apps:
      answer(id, ["apps": runningApps()])
    case .frontmost:
      answer(id, frontmost())
    case .activateApp(let process):
      textTarget = nil
      try activateApp(process, id: id)
    case .focusedText(let process):
      do {
        let active: TextTarget
        if let existing = textTarget, existing.process == process,
          existing.field.matches(try FocusedField(process))
        {
          active = existing
        } else {
          active = try TextTarget(process)
        }
        let text = try active.read()
        try active.validate()
        textTarget = active
        answer(id, ["target": active.token, "text": text])
      } catch {
        textTarget = nil
        throw error
      }
    case .replaceText(let process, let target, let expected, let text):
      do {
        try refusePassword()
        guard let active = textTarget, active.process == process else { throw changedField }
        let actual = try replaceVerifiedText(
          target: target, expected: expected, text: text,
          currentTarget: { textTarget?.token }, read: active.read,
          write: { try active.write($0, replacing: expected) })
        try active.validate()
        answer(id, ["target": active.token, "text": actual])
      } catch {
        textTarget = nil
        throw error
      }
    case .windowAt(let point):
      answer(id, windowAt(point))
    case .cursor:
      let location = cursorLocation()
      answer(id, ["x": Int(location.x.rounded()), "y": Int(location.y.rounded())])
    case .capture(let appIds, let maxWidth, let maxHeight, let region, let displayId):
      guard #available(macOS 14.0, *) else {
        throw HelperFailure(code: "unsupported", message: "Screenshots for agents need macOS 14 or later.")
      }
      Task { @MainActor in
        do {
          answer(id, try await capture(
            appIds: appIds, maxWidth: maxWidth, maxHeight: maxHeight, region: region, displayId: displayId))
        } catch let failure as HelperFailure {
          fail(id, failure.code, failure.message)
        } catch {
          fail(id, "capture_failed", error.localizedDescription)
        }
      }
    case .input(let event):
      input.handle(id: id, event)
    case .watch(let on):
      try setWatch(on)
      answer(id, [:])
    case .hands(let request):
      hands.handle(id: id, request)
    }
  } catch let failure as HelperFailure {
    fail(id, failure.code, failure.message)
  } catch {
    fail(id, "input_failed", error.localizedDescription)
  }
}

/// Leaves the Mac as it was found.
func quit() -> Never {
  stops.stop()
  try? setWatch(false)
  input.finish()
  hands.finish()
  exit(0)
}

// Writing to an app that is gone must end in `quit`, not at once.
signal(SIGPIPE, SIG_IGN)
// The app ends this helper with SIGTERM.
signal(SIGTERM, SIG_IGN)
let terminated = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
terminated.setEventHandler { quit() }
terminated.resume()

write(["event": "ready", "protocol": protocolVersion, "os": "mac"])

DispatchQueue.global().async {
  while let line = readLine() {
    guard !line.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
    let parsed = parseRequest(line)
    DispatchQueue.main.async {
      switch parsed.request {
      case .success(let request):
        if let id = parsed.id { handle(id: id, request: request) }
      case .failure(.invalid(let message)):
        fail(parsed.id, "invalid_request", message)
      }
    }
  }
  // The app closed our stdin or quit.
  DispatchQueue.main.async { quit() }
}

// The main run loop serves the event tap, the queue and NSWorkspace's frontmost-app updates.
CFRunLoopRun()
