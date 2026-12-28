import AVFoundation
import Darwin
import Foundation
import Speech

// A call already has echo-cancelled audio and its own utterance boundaries.
// One request consumes one utterance. Only a final result after EOF is authoritative.
final class CallSpeech {
  private lazy var request = SFSpeechAudioBufferRecognitionRequest()
  private var recognizer: SFSpeechRecognizer?
  private var task: SFSpeechRecognitionTask?
  private let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
  private var bytes = [UInt8](repeating: 0, count: 8192)
  private var pcm = CallPCM()
  private var ended = false

  private func fail(_ code: String) -> Never {
    emit(["type": "error", "code": code, "message": "On-device call speech unavailable."])
    exit(1)
  }

  func start(locale: Locale) {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized else {
      fail("permission_denied")
    }
    guard let recognizer = SFSpeechRecognizer(locale: locale),
          recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
      fail("on_device_unavailable")
    }
    guard let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1) else {
      fail("audio_failed")
    }
    self.recognizer = recognizer
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    if #available(macOS 13.0, *) { request.addsPunctuation = true }
    task = recognizer.recognitionTask(with: request) { result, error in
      DispatchQueue.main.async {
        guard error == nil, let result = result, !result.isFinal || self.ended else {
          self.fail("recognition_failed")
        }
        let text = result.bestTranscription.formattedString
        emit(["type": result.isFinal ? "final" : "partial", "text": text])
        if result.isFinal { exit(0) }
      }
    }
    input.setEventHandler { self.readPCM(format) }
    input.resume()
    emit(["type": "ready"])
    DispatchQueue.main.asyncAfter(deadline: .now() + 40) { self.fail("recognition_failed") }
  }

  // Only read on data or EOF, on the same serial queue as recognition callbacks.
  private func readPCM(_ format: AVAudioFormat) {
    let count = bytes.withUnsafeMutableBytes { raw in
      Darwin.read(STDIN_FILENO, raw.baseAddress!, raw.count)
    }
    if count < 0 {
      if errno == EINTR || errno == EAGAIN { return }
      fail("audio_failed")
    }
    if count == 0 {
      guard pcm.complete else { fail("audio_failed") }
      input.cancel()
      ended = true
      request.endAudio()
      return
    }
    do {
      if let buffer = try pcm.decode(bytes.prefix(count), format: format) {
        request.append(buffer)
      }
    } catch {
      fail("audio_failed")
    }
  }
}
