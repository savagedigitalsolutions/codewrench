import AVFoundation

// macOS, no microphone or speech permission required:
// swiftc native/mac-speech/CallPCM.swift native/mac-speech/tests/CallPCMTests.swift -o /tmp/call-pcm-tests && /tmp/call-pcm-tests
@main
struct CallPCMTests {
  static func main() throws {
    let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1)!
    let bytes: [UInt8] = [0, 128, 0, 0, 255, 127, 0, 192, 0, 64]
    let expected: [Float] = [-1, 0, 32767.0 / 32768.0, -0.5, 0.5]
    for split in 0...bytes.count {
      var pcm = CallPCM()
      var samples: [Float] = []
      precondition(!pcm.complete)
      for chunk in [bytes.prefix(split), bytes.dropFirst(split)] {
        if let buffer = try pcm.decode(chunk, format: format) {
          let data = UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength))
          samples.append(contentsOf: data)
        }
      }
      precondition(pcm.complete && samples == expected)
    }

    var truncated = CallPCM()
    _ = try truncated.decode(bytes.dropLast(), format: format)
    precondition(!truncated.complete)

    var capped = CallPCM()
    let second = [UInt8](repeating: 0, count: 32000)
    for _ in 0..<30 { _ = try capped.decode(second[...], format: format) }
    do {
      _ = try capped.decode(bytes.prefix(2), format: format)
      preconditionFailure("Accepted more than 30 seconds of PCM")
    } catch CallPCM.Failure.invalidInput {}
  }
}
