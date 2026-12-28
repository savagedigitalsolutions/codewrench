// Answers and events: one JSON object a line on stdout. Requests are answered from more than one
// thread, so lines are written one at a time.

import Darwin
import Foundation

private let outputLock = NSLock()
/// Once nobody reads any more.
private var isClosed = false

func write(_ object: [String: Any]) {
  guard var line = encodeLine(object) else {
    // Never leave a request unanswered.
    if object["ok"] as? Bool == true {
      fail(object["id"] as? Int, "input_failed", "The answer could not be written.")
    }
    return
  }
  line += "\n"
  guard let bytes = line.data(using: .utf8) else { return }
  outputLock.lock()
  defer { outputLock.unlock() }
  guard !isClosed, !writeAll(bytes) else { return }
  // The app is gone. Keys may be held down and assistance be on.
  isClosed = true
  DispatchQueue.main.async { quit() }
}

private func writeAll(_ bytes: Data) -> Bool {
  bytes.withUnsafeBytes { buffer in
    var sent = 0
    while sent < buffer.count {
      let count = Darwin.write(STDOUT_FILENO, buffer.baseAddress! + sent, buffer.count - sent)
      if count > 0 {
        sent += count
      } else if count == 0 || errno != EINTR {
        return false
      }
    }
    return true
  }
}

func answer(_ id: Int, _ result: [String: Any]) {
  write(["id": id, "ok": true, "result": result])
}

func fail(_ id: Int?, _ code: String, _ message: String) {
  guard let id else { return }
  write(["id": id, "ok": false, "error": ["code": code, "message": message]])
}
