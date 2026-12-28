// Run on macOS with native/host-control-mac/build.sh --test.

#if canImport(CoreGraphics)
import CoreGraphics
#endif
import CoreFoundation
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

  static func metadataTests() {
    func rejection(
      appId: String = "com.apple.TextEdit", role: String = "AXTextArea",
      unavailable: Set<String> = ["AXDescription"], fatal: String? = nil,
      values: [String: CFTypeRef] = [:], caret: CFRange? = CFRange(location: 0, length: 0)
    ) -> String? {
      do {
        try verifyEditorMetadata(appId: appId, role: role, read: { name in
          if name == fatal { throw changedField }
          if unavailable.contains(name) { return .unavailable }
          return .value(values[name])
        }, selection: { caret })
        return nil
      } catch let failure as HelperFailure { return failure.message }
      catch { return "unexpected" }
    }

    check(rejection() == nil, "writable TextEdit page can lack a readable AXDescription")
    check(rejection(unavailable: ["AXDescription", "AXPlaceholderValue", "AXDOMIdentifier"]) == nil,
          "optional presentation hints can fail together")
    check(rejection(appId: "other") != nil, "no exemption for another app")
    check(rejection(role: "AXTextField") != nil, "no exemption for single-line controls")
    check(rejection(caret: nil) != nil, "missing description needs a verified selection")
    check(rejection(caret: CFRange(location: kCFNotFound, length: 0)) != nil, "invalid caret refused")
    check(rejection(fatal: "AXDescription") == changedField.message, "fatal AX errors always stop")
    for name in ["AXIdentifier", "AXTitle", "AXProtectedContent", "AXEditable"] {
      check(rejection(unavailable: [name]) != nil, "strict check failed open: \(name)")
    }
    for name in ["AXIdentifier", "AXTitle", "AXDescription", "AXPlaceholderValue", "AXDOMIdentifier"] {
      check(rejection(unavailable: [], values: [name: "Password" as NSString]) == secureField.message,
            "a field named Password is refused as one: \(name)")
    }
    check(rejection(unavailable: [], values: ["AXDescription": NSNumber(value: 1)]) != nil,
          "malformed hint refused")
    check(rejection(values: ["AXPlaceholderValue": "PIN" as NSString]) == secureField.message,
          "later sensitive hint still checked")
    check(rejection(values: ["AXProtectedContent": NSNumber(value: false),
                             "AXEditable": NSNumber(value: true)]) == nil, "editable document")
    check(rejection(values: ["AXEditable": NSNumber(value: 1)]) != nil, "malformed editability")
    check(rejection(values: ["AXProtectedContent": NSNumber(value: true)]) == secureField.message,
          "protected content is refused as a password")
    check(rejection(values: ["AXProtectedContent": "yes" as NSString]) == "Protected or read-only text.",
          "malformed protection refused")
    check(rejection(values: ["AXEditable": NSNumber(value: false)]) != nil,
          "explicit read-only state still checked")
  }

  static func semanticTests() throws {
    metadataTests()
    // The focused window and the keyboard-focus owner are separate AX elements.
    let document = ["AXMain": true, "AXModal": false]
    let editor = ["AXFocused": true]
    func focus(_ window: [String: Bool], _ control: [String: Bool]) -> Bool {
      allowsEditorFocus(window: { window[$0] }, control: { control[$0] })
    }
    check(focus(document, editor), "the document need not advertise keyboard focus")
    check(focus(["AXMain": true, "AXModal": false, "AXFocused": false], editor),
          "only the text area holds keyboard focus")
    check(!focus(["AXMain": false, "AXModal": false, "AXFocused": true], editor),
          "reject a nonmain window even if it reports keyboard focus")
    check(!focus(["AXMain": true, "AXModal": true], editor), "reject a modal window")
    check(!focus(["AXMain": true], editor), "unknown modality refused")
    check(!focus(["AXModal": false], editor), "unknown main window refused")
    check(!focus(document, ["AXFocused": false]), "blurred editor refused")
    check(!focus(document, [:]), "unknown keyboard focus refused")

    func rejection(
      appId: String = "com.apple.TextEdit", role: String = "AXTextArea",
      subrole: CFTypeRef? = nil, enabled: CFTypeRef? = nil, writable: Bool = true,
      selection: CFRange? = CFRange(location: 0, length: 0)
    ) -> String? {
      do {
        try verifyTextControl(appId: appId, role: role, subrole: subrole, enabled: enabled,
                              writable: writable, selection: { selection })
        return nil
      } catch let error as HelperFailure {
        let code = subrole as? String == "AXSecureTextField" ? "secure_field" : "editor_unavailable"
        check(error.code == code, "refused as \(error.code), not \(code)")
        return error.message
      } catch {
        check(false, "unexpected editor failure")
        return "unexpected"
      }
    }
    // An insertion point at zero in a new document is a valid range.
    check(rejection() == nil, "writable TextEdit area can omit AXEnabled")
    check(rejection(selection: CFRange(location: 5, length: 0)) == nil, "caret after typing")
    for subrole in ["", "AXUnknown"] {
      check(rejection(subrole: subrole as NSString) == nil, "generic TextEdit area")
      check(rejection(subrole: subrole as NSString, selection: nil) != nil, "range required")
      check(rejection(role: "AXTextField", subrole: subrole as NSString) != nil, "single-line")
      check(rejection(appId: "other", subrole: subrole as NSString) != nil, "other app")
    }
    for subrole in ["AXSecureTextField", "AXSearchField", "AXOther"] {
      check(rejection(subrole: subrole as NSString) != nil, "specialized subrole")
    }
    check(rejection(subrole: NSNumber(value: 1)) != nil, "malformed subrole")
    check(rejection(appId: "other") == "Mac could not verify editor access.",
          "another app must report AXEnabled")
    check(rejection(role: "AXTextField") != nil, "single-line field must report AXEnabled")
    check(rejection(role: "AXWebArea", enabled: kCFBooleanTrue) != nil, "unexpected role")
    check(rejection(enabled: kCFBooleanFalse) == "This editor is disabled.", "explicitly disabled")
    check(rejection(enabled: NSNumber(value: 1)) != nil, "numbers cannot masquerade as AXEnabled")
    check(rejection(enabled: "yes" as NSString) != nil, "malformed AXEnabled")
    check(rejection(writable: false) != nil, "missing AXEnabled cannot override read-only")
    check(rejection(selection: nil) != nil, "missing AXEnabled needs selection evidence")
    check(rejection(selection: CFRange(location: 1, length: fieldLimit - 1)) == nil, "range ends at limit")
    for range in [CFRange(location: fieldLimit, length: 1), CFRange(location: kCFNotFound, length: 0), CFRange(location: 0, length: -1),
                  CFRange(location: Int.max, length: 1), CFRange(location: 1, length: Int.max)] {
      check(rejection(selection: range) != nil, "invalid selection range")
    }
    for role in ["AXTextField", "AXTextArea"] {
      check(rejection(appId: "other", role: role, enabled: kCFBooleanTrue, selection: nil) == nil,
            "plain enabled text needs no selection fallback")
      check(rejection(role: role, subrole: "AXSecureTextField" as NSString, enabled: kCFBooleanTrue) != nil,
            "secure subrole refused")
      check(rejection(role: role, enabled: kCFBooleanFalse) != nil, "disabled")
      check(rejection(role: role, enabled: kCFBooleanTrue, writable: false) != nil, "read only")
    }
    func mode(
      appId: String = "com.apple.TextEdit", role: String = "AXTextArea",
      value: Bool = false, text: Bool = true, range: Bool = true,
      enabled: CFTypeRef? = nil, selection: CFRange? = CFRange(location: 0, length: 0)
    ) -> EditorWriteMode? {
      try? verifyTextControl(appId: appId, role: role, subrole: nil, enabled: enabled,
                             writable: value, canReplaceSelection: { text && range },
                             selection: { selection })
    }
    check(mode() == .selection, "verified writable selection in a blank TextEdit page")
    check(mode(value: true) == .value, "prefer the whole-value operation")
    check(mode(appId: "other", enabled: kCFBooleanTrue) == nil, "no other app may use selection")
    check(mode(role: "AXTextField", enabled: kCFBooleanTrue) == nil, "no single-line selection")
    check(mode(enabled: kCFBooleanFalse) == nil, "disabled editors stay blocked")
    check(mode(text: false) == nil && mode(range: false) == nil, "both setters required")
    check(mode(enabled: kCFBooleanTrue, selection: nil) == nil, "selection must be readable")
    var marked = CFRange(location: 0, length: 0)
    var markedCount = 0
    func prepare(_ expected: String, _ observed: String, drift: Bool = false) -> Bool {
      do {
        try prepareReplacementSelection(expected: expected, select: { range in
          markedCount += 1
          marked = range
        }, read: { observed }, selection: { drift ? nil : marked })
        return true
      } catch { return false }
    }
    check(prepare("", "") && markedCount == 0, "blank document needs no selection change")
    check(prepare("é😀", "é😀") && marked.length == 3 && marked.location == 0, "select UTF-16 range")
    check(!prepare("hello", "other"), "intervening edit blocks replacement")
    check(!prepare("hello", "hello", drift: true), "lost selection blocks replacement")
    check(!prepare("é", "e\u{301}"), "selection requires exact code units")
    check(!prepare("", ""), "blank requires a verified caret at zero")
    for wrong in [CFRange(location: 0, length: 3), CFRange(location: 1, length: 5)] {
      do {
        try prepareReplacementSelection(expected: "hello", select: { _ in },
          read: { "hello" }, selection: { wrong })
        check(false, "partial or moved selection allowed")
      } catch let failure as HelperFailure {
        check(failure.code == changedField.code, "selection drift must abort the operation")
      }
    }

    for hint in ["Message body", "Shipping address", "Opinion"] {
      check(!sensitiveFieldHint(hint), "ordinary field metadata")
    }
    for hint in ["Password", "api_key", "One-Time Code", "Credit Card Number", "PIN", "Your PIN:", "user_otp"] {
      check(sensitiveFieldHint(hint), "sensitive field metadata")
    }
    let process = ProcessRef(pid: 42, appId: "com.example.Editor")
    let base: [String: Any] = ["id": 13, "pid": 42, "appId": process.appId]
    func request(_ fields: [String: Any]) -> Result<Request, ProtocolError> {
      let parsed = parseRequest(encodeLine(base.merging(fields) { _, new in new })!)
      check(parsed.id == 13, "semantic request retains id")
      return parsed.request
    }
    let activate = try request(["op": "activateApp"]).get()
    let focused = try request(["op": "focusedText"]).get()
    check(activate == .activateApp(process), "activation preserves exact process")
    check(focused == .focusedText(process), "focus preserves exact process")
    let limit = String(repeating: "😀", count: 8_000)
    let edit: [String: Any] = ["op": "replaceText", "target": "opaque", "expected": limit, "text": ""]
    let parsed = try request(edit).get()
    check(parsed == .replaceText(process, target: "opaque", expected: limit, text: ""),
          "exact UTF-16 limit and clearing text")
    let invalid: [[String: Any]] = [
      ["pid": true], ["pid": 0], ["pid": -1], ["pid": 1.5], ["pid": NSNull()],
      ["appId": " "], ["appId": NSNull()], ["target": ""], ["target": NSNull()],
      ["expected": NSNull()], ["text": 1], ["expected": limit + "a"], ["text": limit + "a"],
    ]
    for change in invalid {
      if case .success = request(edit.merging(change) { _, new in new }) {
        check(false, "invalid semantic request accepted")
      }
    }

    var token: String? = "opaque"
    var value = "é"
    var writes = 0
    func replace(_ expected: String, _ text: String, loseFocus: Bool = false, normalize: Bool = false) throws -> String {
      try replaceVerifiedText(
        target: "opaque", expected: expected, text: text, currentTarget: { token },
        read: {
          if loseFocus { token = nil }
          return value
        },
        write: { new in
          writes += 1
          value = normalize ? new.precomposedStringWithCanonicalMapping : new
        })
    }
    token = "different"
    check((try? replace(value, "")) == nil, "stale token refused")
    token = "opaque"
    check((try? replace("e\u{301}", "")) == nil, "canonical equivalence is not an exact match")
    check((try? replace("é", "new", loseFocus: true)) == nil, "lost focus before write")
    check(writes == 0, "no mutation on failed preconditions")
    token = "opaque"
    let result = try replace("é", "line one\n😀")
    check(result == "line one\n😀" && writes == 1, "verified multiline replacement")
    check((try? replace(result, "e\u{301}", normalize: true)) == nil && writes == 2,
          "changed readback fails without retrying the write")
  }

  static func main() throws {
    try semanticTests()
    let path = CommandLine.arguments.dropFirst().first ?? "native/host-control-protocol/fixtures.json"
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let fixtures = try JSONSerialization.jsonObject(with: data) as! [String: Any]
    try HandsTests.run(fixtures)

    // Every request the app may send must be understood.
    for request in fixtures["requests"] as! [[String: Any]] {
      let line = encodeLine(request)!
      let parsed = parseRequest(line)
      check(parsed.id == request["id"] as? Int, "fixture request id")
      if case .failure = parsed.request { check(false, "fixture request rejected") }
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
    check(textChunks("a\tb\n\nc\r\nd").map { String(decoding: $0, as: UTF16.self) } == ["a", "\t", "b", "\n", "\n", "c", "\r\n", "d"],
          "what can move the focus is sent alone")

    #if canImport(CoreGraphics)
    // Inspect both events without posting input to the machine running the tests.
    for down in [true, false] {
      guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else {
        check(false, "create keyboard event")
        continue
      }
      event.flags = [.maskCommand, .maskShift]
      let units = Array("Red\nBlue\nGreen".utf16)
      setUnicodeInput(units, on: event)
      check(event.flags.isEmpty, "literal text must not inherit shortcut flags")
      var count = 0
      var result = [UniChar](repeating: 0, count: units.count)
      event.keyboardGetUnicodeString(maxStringLength: units.count, actualStringLength: &count, unicodeString: &result)
      check(count == units.count && result == units, "literal text keeps its newlines")
      setUnicodeInput(Array("é".utf16), on: event, modifiers: .maskAlternate)
      check(event.flags == .maskAlternate, "explicit Unicode key keeps its requested modifier")
    }
    #endif

    if failures > 0 {
      print("\(failures) failed")
      exit(1)
    }
    print("host-control-mac protocol tests passed")
  }
}
