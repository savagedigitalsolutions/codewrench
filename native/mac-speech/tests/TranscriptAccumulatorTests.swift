import Foundation

// Run without Apple frameworks:
// swiftc native/mac-speech/TranscriptAccumulator.swift native/mac-speech/tests/TranscriptAccumulatorTests.swift -o /tmp/mac-speech-tests && /tmp/mac-speech-tests native/mac-speech/tests/transcript-trace.json
@main
struct TranscriptAccumulatorTests {
  struct TraceStep: Decodable {
    let segmentId: String
    let text: String
    let startMs: Double?
    let endMs: Double?
    let pause: Bool?
    let expected: String
  }

  static func main() throws {
    var transcript = TranscriptAccumulator()
    func range(_ start: Double, _ end: Double) -> TranscriptAccumulator.AudioRange {
      TranscriptAccumulator.AudioRange(start: start, end: end)
    }
    transcript.update("First sentence.", range: range(0, 2000))
    transcript.update("A long incorrect hypothesis", range: range(3000, 6000))
    transcript.update("No.", range: range(3100, 4000))
    precondition(transcript.text == "First sentence. No.")
    transcript.update("No.", range: range(5000, 6000))
    precondition(transcript.text == "First sentence. No. No.")
    transcript.update("First sentence. No. No.", range: range(0, 6000))
    precondition(transcript.text == "First sentence. No. No.")
    transcript.pause()
    transcript.update("Continue", range: nil)
    transcript.update("Continue now.", range: nil)
    precondition(transcript.text == "First sentence. No. No. Continue now.")
    transcript.update("First sentence. No. No. Continue now.", range: nil)
    transcript.update("First sentence", range: nil)
    precondition(transcript.text == "First sentence. No. No. Continue now.")
    transcript.update("", range: nil)
    precondition(transcript.text == "First sentence. No. No. Continue now.")

    var untimed = TranscriptAccumulator()
    untimed.update("Keep this.", range: nil)
    untimed.pause()
    untimed.update("Continue", range: nil)
    untimed.update("Keep this. Continue now.", range: range(0, 3000))
    precondition(untimed.text == "Keep this. Continue now.")
    untimed.update("Keep", range: range(0, 1000))
    precondition(untimed.text == "Keep this. Continue now.")
    var delayed = TranscriptAccumulator()
    delayed.update("A", range: range(0, 1000))
    delayed.update("B", range: range(5000, 6000))
    delayed.update("A", range: range(0, 1000))
    precondition(delayed.text == "A B")
    delayed.update("A corrected", range: range(0, 1000))
    precondition(delayed.text == "A corrected B")
    delayed.update("ambiguous", range: range(500, 2000))
    precondition(delayed.text == "A corrected B")
    delayed.update("A corrected B", range: range(0, 6000))
    precondition(delayed.text == "A corrected B")
    // The desktop integration test reads the same trace. Check the native
    // cumulative final against the live segment stream at every callback.
    let fixture = CommandLine.arguments[1]
    let trace = try JSONDecoder().decode([TraceStep].self, from: Data(contentsOf: URL(fileURLWithPath: fixture)))
    var current = TranscriptAccumulator()
    var requestId = ""
    var completed = ""
    var lastText = ""
    var lastRange: TranscriptAccumulator.AudioRange?
    for step in trace {
      if step.segmentId != requestId {
        completed = [completed, current.text].filter { !$0.isEmpty }.joined(separator: " ")
        current = TranscriptAccumulator()
        requestId = step.segmentId
        lastText = ""
        lastRange = nil
      }
      let audioRange = step.startMs.flatMap { start in step.endMs.map { range(start, $0) } }
      if step.text != lastText || audioRange != lastRange {
        current.update(step.text, range: audioRange)
        lastText = step.text
        lastRange = audioRange
      }
      let cumulative = [completed, current.text].filter { !$0.isEmpty }.joined(separator: " ")
      precondition(cumulative == step.expected, "Native/desktop trace mismatch: \(cumulative)")
      if step.pause == true { current.pause() }
    }
    print("TranscriptAccumulator native regression tests passed")
  }
}
