// Checks the Mac helper's protocol half against the shared examples.
// Run: swiftc -parse-as-library native/host-control-mac/Protocol.swift \
//   native/host-control-mac/tests/ProtocolTests.swift -o /tmp/host-control-tests \
//   && /tmp/host-control-tests native/host-control-protocol/fixtures.json
// (native/host-control-mac/build.sh --test does both.)

import Foundation

@main
struct ProtocolTests {
  static var failures = 0

  static func check(_ condition: Bool, _ message: @autoclosure () -> String) {
    if !condition {
      failures += 1
      print("FAIL: \(message())")
    }
  }

  static func main() throws {
    let path = CommandLine.arguments.dropFirst().first ?? "native/host-control-protocol/fixtures.json"
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let fixtures = try JSONSerialization.jsonObject(with: data) as! [String: Any]

    // Every request the app may send must be understood.
    for request in fixtures["requests"] as! [[String: Any]] {
      let line = encodeLine(request)!
      let parsed = parseRequest(line)
      check(parsed.id == request["id"] as? Int, "id of \(line)")
      if case .failure(let error) = parsed.request { check(false, "\(line): \(error)") }
    }

    // Things the app must be told are wrong, with the id kept so it can be answered.
    let unknown = parseRequest(#"{"id":7,"op":"teleport"}"#)
    check(unknown.id == 7, "unknown op keeps its id")
    if case .success = unknown.request { check(false, "unknown op accepted") }
    if case .success = parseRequest(#"{"id":8,"op":"windowAt","x":1.5,"y":2}"#).request {
      check(false, "fractional coordinate accepted")
    }
    if case .success = parseRequest(#"{"id":9,"op":"input","event":{"type":"key","key":"launch","modifiers":[],"action":"press"}}"#).request {
      check(false, "unknown key name accepted")
    }
    check(parseRequest("not json").id == nil, "garbage has no id")

    // A button without a point presses where the cursor is.
    if case .success(.input(.button(_, "down", 1, nil))) = parseRequest(
      #"{"id":10,"op":"input","event":{"type":"button","button":"left","action":"down"}}"#
    ).request {} else { check(false, "button without a point") }

    // Every line shape this helper prints appears in the shared examples.
    let shapes = Set((fixtures["lines"] as! [[String: Any]]).map { line -> String in
      if let event = line["event"] as? String {
        let input = (line["input"] as? [String: Any]).map { "/" + ($0["kind"] as! String) } ?? ""
        return "event:\(event)\(input)"
      }
      return (line["ok"] as? Bool) == true ? "ok" : "error:" + ((line["error"] as! [String: Any])["code"] as! String)
    })
    for shape in ["event:ready", "event:input/mouse", "event:input/button", "event:input/key", "ok",
                  "error:permission_denied"] {
      check(shapes.contains(shape), "fixtures show \(shape)")
    }

    check(keyCode(for: "escape") == 53, "escape key code")
    check(keyCode(for: "A") == 0, "letters ignore case")
    check(keyCode(for: "é") == nil, "non-layout characters are typed as text")
    check(fittedSize(width: 1512, height: 982, maxWidth: 1280, maxHeight: 800) == (1232, 800), "fit to height")
    check(fittedSize(width: 400, height: 300, maxWidth: 1280, maxHeight: 800) == (400, 300), "never upscale")
    let chunks = textChunks(String(repeating: "a", count: 19) + "😀b")
    check(chunks.count == 2 && chunks[0].count == 19 && chunks[1].count == 3, "a surrogate pair is never split")

    if failures > 0 {
      print("\(failures) failed")
      exit(1)
    }
    print("host-control-mac protocol tests passed")
  }
}
