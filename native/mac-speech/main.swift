// codewrench-speech: on-device dictation for the CodeWrench desktop app (macOS only).
//
// Normally reads the default microphone itself and prints newline-delimited JSON on stdout:
//   {"type":"ready"}                          listening has begun
//   {"type":"segment", "sessionId":..., "segmentId":..., "revision":..., "text":..., "final":...}
//   {"type":"final","text":"..."}             the whole transcript, once, then the helper exits
//   {"type":"silence"}                        about 2 s without new words after some speech
//   {"type":"error","code":"...","message":"..."}
// Error codes: on_device_unavailable, permission_denied, audio_failed, recognition_failed.
// A `stop` line on stdin (or SIGTERM/SIGINT, or stdin closing) ends the recording cleanly.
// `--probe` prints {"supported":..,"onDevice":..,"locale":..,"engine":..} and exits.
// `--locale <id>` overrides the system locale.
//
// Audio never leaves this computer: recognition is refused unless the locale supports
// on-device recognition, and `requiresOnDeviceRecognition` is always set.
//
// Uses SFSpeechRecognizer (macOS 10.15+). Follow-up: macOS 26's SpeechAnalyzer/SpeechTranscriber
// is faster and needs no per-language download dance, but is not used here until it can be
// checked on a Mac.
//
// Compile with native/mac-speech/build.sh (needs the Xcode command line tools).

import AVFoundation
import Foundation
import Speech

func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []),
    var line = String(data: data, encoding: .utf8)
  else { return }
  line += "\n"
  if let bytes = line.data(using: .utf8) { FileHandle.standardOutput.write(bytes) }
}

let arguments = CommandLine.arguments
var locale = Locale.current
if let index = arguments.firstIndex(of: "--locale"), index + 1 < arguments.count {
  locale = Locale(identifier: arguments[index + 1])
}

// Also pass --probe so an older binary that ignores --stdin-pcm16 exits
// without starting microphone dictation or requesting any permissions.
if arguments.contains("--stdin-pcm16") {
  let call = CallSpeech()
  call.start(locale: locale)
  dispatchMain()
}

if arguments.contains("--probe") {
  let recognizer = SFSpeechRecognizer(locale: locale)
  emit([
    "supported": recognizer != nil,
    "onDevice": recognizer?.supportsOnDeviceRecognition ?? false,
    "locale": locale.identifier,
    "engine": "sfspeech",
  ])
  exit(0)
}

final class Dictation {
  private let locale: Locale
  private let engine = AVAudioEngine()
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var timer: DispatchSourceTimer?
  private let sessionId = UUID().uuidString
  // The audio tap and main queue share the request pointer and measured level.
  private let requestLock = NSLock()
  private var recognizer: SFSpeechRecognizer?
  private var segment = 0
  private var revision = 0
  private var completed = ""
  private var text = ""
  private var audioRange: TranscriptAccumulator.AudioRange?
  private var transcript = TranscriptAccumulator()
  private var requestStarted = Date()
  private var rms: Float = 0
  private var consecutiveFailures = 0
  private var receivedAudio = false
  private var tapInstalled = false
  private var configurationObserver: NSObjectProtocol?
  private var lastChange = Date()
  private var silenceSent = false
  private var stopping = false
  private var finished = false

  init(locale: Locale) { self.locale = locale }

  private func fail(_ code: String, _ message: String) {
    if finished { return }
    finished = true
    emit(["type": "error", "code": code, "message": message])
    cleanup()
    exit(1)
  }

  private func cleanup() {
    timer?.cancel()
    if let observer = configurationObserver { NotificationCenter.default.removeObserver(observer) }
    configurationObserver = nil
    engine.stop()
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    requestLock.lock()
    request?.endAudio()
    request = nil
    requestLock.unlock()
    task?.cancel()
  }

  private func complete() {
    if finished { return }
    finished = true
    emitSegment(final: true)
    emit(["type": "final", "text": [completed, transcript.text].filter { !$0.isEmpty }.joined(separator: " ")])
    cleanup()
    exit(0)
  }

  func begin() {
    if stopping || finished { return }
    guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.supportsOnDeviceRecognition
    else {
      fail(
        "on_device_unavailable",
        "On-device speech recognition is not available for \(locale.identifier).")
      return
    }
    SFSpeechRecognizer.requestAuthorization { status in
      DispatchQueue.main.async {
        guard status == .authorized else {
          self.fail(
            "permission_denied",
            "Speech Recognition is turned off for CodeWrench. Allow it in System Settings > Privacy & Security > Speech Recognition."
          )
          return
        }
        self.requestMicrophone(recognizer)
      }
    }
  }

  private func requestMicrophone(_ recognizer: SFSpeechRecognizer) {
    let denied =
      "Microphone access is turned off for CodeWrench. Allow it in System Settings > Privacy & Security > Microphone."
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      listen(recognizer)
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .audio) { granted in
        DispatchQueue.main.async {
          if granted { self.listen(recognizer) } else { self.fail("permission_denied", denied) }
        }
      }
    default:
      fail("permission_denied", denied)
    }
  }

  private func listen(_ recognizer: SFSpeechRecognizer) {
    if stopping || finished { return }
    guard recognizer.isAvailable else {
      fail("on_device_unavailable", "Speech recognition is not available right now.")
      return
    }
    self.recognizer = recognizer
    startRequest(recognizer)

    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      fail("audio_failed", "No microphone input is available.")
      return
    }
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      var sum: Float = 0
      let count = Int(buffer.frameLength)
      if let samples = buffer.floatChannelData?[0], count > 0 {
        for index in 0..<count { sum += samples[index] * samples[index] }
      }
      self.requestLock.lock()
      self.rms = count > 0 ? min(1, sqrt(sum / Float(count))) : 0
      self.request?.append(buffer)
      self.requestLock.unlock()
      DispatchQueue.main.async {
        guard !self.receivedAudio, !self.stopping, !self.finished else { return }
        self.receivedAudio = true
        emit(["type": "ready"])
      }
    }
    tapInstalled = true
    engine.prepare()
    do { try engine.start() } catch {
      fail("audio_failed", "The microphone could not be opened: \(error.localizedDescription)")
      return
    }

    configurationObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
    ) { [weak self] _ in
      guard let self = self, !self.stopping else { return }
      self.fail("audio_failed", "The microphone configuration changed. Please start dictation again.")
    }
    startSilenceTimer()
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
      guard let self = self, !self.receivedAudio, !self.stopping, !self.finished else { return }
      self.fail("audio_failed", "The microphone opened but supplied no audio. Check your input device and try again.")
    }
  }

  private func emitSegment(final: Bool) {
    revision += 1
    var event: [String: Any] = ["type": "segment", "sessionId": sessionId, "segmentId": String(segment),
          "revision": revision, "text": text, "final": final]
    if let range = audioRange {
      event["startMs"] = range.start
      event["endMs"] = range.end
    }
    emit(event)
  }

  private func startRequest(_ recognizer: SFSpeechRecognizer) {
    let next = SFSpeechAudioBufferRecognitionRequest()
    next.shouldReportPartialResults = true
    next.requiresOnDeviceRecognition = true
    if #available(macOS 13.0, *) { next.addsPunctuation = true }
    requestLock.lock()
    let previous = request
    request = next
    requestLock.unlock()
    previous?.endAudio()
    task?.cancel()
    requestStarted = Date()
    let identity = segment
    task = recognizer.recognitionTask(with: next) { result, error in
      DispatchQueue.main.async {
        guard identity == self.segment else { return }
        self.receive(result, error)
      }
    }
  }

  private func rollRequest() {
    guard !stopping, !finished, let recognizer = recognizer else { return }
    emitSegment(final: true)
    completed = [completed, transcript.text].filter { !$0.isEmpty }.joined(separator: " ")
    text = ""
    audioRange = nil
    transcript = TranscriptAccumulator()
    segment += 1
    revision = 0
    startRequest(recognizer)
  }

  private func receive(_ result: SFSpeechRecognitionResult?, _ error: Error?) {
    if finished { return }
    if let result = result {
      let transcription = result.bestTranscription
      let next = transcription.formattedString
      var range: TranscriptAccumulator.AudioRange?
      if let first = transcription.segments.first, let last = transcription.segments.last {
        let start = first.timestamp * 1000
        let end = (last.timestamp + last.duration) * 1000
        if start.isFinite && end.isFinite && start >= 0 && end > start {
          range = TranscriptAccumulator.AudioRange(start: start, end: end)
        }
      }
      // Identical words at a later audio position are intentional repetitions.
      // Empty partials reset Apple's hypothesis, not the speaker's earlier words.
      if !next.isEmpty && (next != text || range != audioRange) {
        text = next
        audioRange = range
        transcript.update(next, range: range)
        consecutiveFailures = 0
        lastChange = Date()
        silenceSent = false
        emitSegment(final: false)
      }
      if result.isFinal {
        if stopping { complete() } else { rollRequest() }
        return
      }
    }
    if let error = error {
      if stopping { complete(); return }
      // Apple's no-speech timeout is a request boundary, not the end of dictation.
      let failure = error as NSError
      if failure.code != 1110 || Date().timeIntervalSince(requestStarted) < 1.0 { consecutiveFailures += 1 }
      if consecutiveFailures >= 3 {
        fail("recognition_failed", "Speech recognition stopped unexpectedly: \(error.localizedDescription)")
      } else {
        rollRequest()
      }
    }
  }

  private func startSilenceTimer() {
    let source = DispatchSource.makeTimerSource(queue: .main)
    source.schedule(deadline: .now() + 0.1, repeating: 0.1)
    source.setEventHandler { [weak self] in
      guard let self = self, !self.stopping, !self.finished else { return }
      self.requestLock.lock()
      let level = self.rms
      self.requestLock.unlock()
      emit(["type": "level", "rms": level])
      if !self.engine.isRunning {
        self.fail("audio_failed", "The microphone stopped unexpectedly. Please start dictation again.")
        return
      }
      if !self.silenceSent && (!self.text.isEmpty || !self.completed.isEmpty) && Date().timeIntervalSince(self.lastChange) >= 2.0 {
        self.silenceSent = true
        // Outside-app voice commands still stop on this signal. In-app dictation rolls on.
        self.transcript.pause()
        emit(["type": "silence"])
        self.rollRequest()
      } else if Date().timeIntervalSince(self.requestStarted) >= 50.0 {
        self.rollRequest()
      }
    }
    source.resume()
    timer = source
  }

  func stop() {
    if stopping || finished { return }
    stopping = true
    guard request != nil else {
      // Stopped before listening began: nothing was heard.
      complete()
      return
    }
    engine.stop()
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    request?.endAudio()
    // The recognizer normally delivers its final result right after endAudio; do not wait forever.
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in self?.complete() }
  }
}

let dictation = Dictation(locale: locale)
// Dispatch sources stop firing once released, so keep them for the life of the process.
var signalSources: [DispatchSourceSignal] = []

for signalNumber in [SIGTERM, SIGINT] {
  signal(signalNumber, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
  source.setEventHandler { dictation.stop() }
  source.resume()
  signalSources.append(source)
}

DispatchQueue.global().async {
  while let line = readLine() {
    if line.trimmingCharacters(in: .whitespacesAndNewlines) == "stop" {
      DispatchQueue.main.async { dictation.stop() }
      return
    }
  }
  // The app closed our stdin or died: finish rather than keep the microphone open.
  DispatchQueue.main.async { dictation.stop() }
}

DispatchQueue.main.async { dictation.begin() }
dispatchMain()
