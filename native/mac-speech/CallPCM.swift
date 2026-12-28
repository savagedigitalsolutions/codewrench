import AVFoundation

// A pipe read can end halfway through a sample. Hold only that byte between reads.
struct CallPCM {
  enum Failure: Error { case invalidInput, allocation }
  private var lowByte: UInt8?
  private var received = 0
  var complete: Bool { received > 0 && lowByte == nil }

  mutating func decode(_ bytes: ArraySlice<UInt8>, format: AVAudioFormat) throws -> AVAudioPCMBuffer? {
    received += bytes.count
    guard received <= 30 * 16000 * 2 else { throw Failure.invalidInput }
    let frames = (bytes.count + (lowByte == nil ? 0 : 1)) / 2
    guard frames > 0 else {
      if let byte = bytes.first { lowByte = byte }
      return nil
    }
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
          let samples = buffer.floatChannelData?[0] else { throw Failure.allocation }
    buffer.frameLength = AVAudioFrameCount(frames)
    var index = 0
    for byte in bytes {
      if let low = lowByte {
        let bits = UInt16(low) | (UInt16(byte) << 8)
        samples[index] = Float(Int16(bitPattern: bits)) / 32768
        index += 1
        lowByte = nil
      } else {
        lowByte = byte
      }
    }
    return buffer
  }
}
