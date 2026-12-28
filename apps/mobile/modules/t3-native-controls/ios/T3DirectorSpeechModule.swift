import AVFoundation
import ExpoModulesCore
import Foundation
import Speech

public final class T3DirectorSpeechModule: Module, DirectorPhoneListener {
  // All state, including WAV writes and recognition completion, is confined to this queue.
  private let queue = DirectorPhone.shared.queue
  private var current: SpeechTurn?
  // The phone outlives this module: iOS can ring it before JavaScript runs.
  private var phone: DirectorCall { DirectorPhone.shared.calls }

  public func definition() -> ModuleDefinition {
    Name("T3DirectorSpeech")
    Events("onSpeech", "onCall", "onRing")

    OnCreate {
      // A crash or a reload can leave a recording behind that nobody will ask for again.
      self.queue.async {
        SpeechTurn.removeAbandonedFiles()
        DirectorPhone.shared.attach(self)
      }
    }

    AsyncFunction("start") { (id: String, monitoring: Bool, promise: Promise) in
      self.start(id: id, monitoring: monitoring, promise: promise)
    }.runOnQueue(queue)

    AsyncFunction("finish") { (id: String, promise: Promise) in
      self.finish(id: id, promise: promise)
    }.runOnQueue(queue)

    AsyncFunction("cancel") { (id: String) in
      guard let turn = self.current, turn.id == id else { return }
      self.discard(turn)
    }.runOnQueue(queue)

    AsyncFunction("promote") { (id: String, promise: Promise) in
      guard let turn = self.current, turn.id == id, turn.monitoring, turn.hasVoiceProcessing,
            turn.finishing == nil else {
        promise.reject("ERR_DIRECTOR_INACTIVE", "The speech monitor is no longer active.")
        return
      }
      // Keep the same tap and request, including the words that triggered the interruption.
      guard turn.inCall else {
        turn.monitoring = false
        turn.deadline = min(turn.started + 55, .now() + 25)
        promise.resolve()
        return
      }
      // A call may have no live words, so the recording has to hold what was just said.
      do {
        try turn.openWAV(sampleRate: DirectorSpeechConverter.sampleRate)
        let recent = try turn.takeRecent()
        try turn.file?.write(from: recent)
      } catch {
        self.fail(turn)
        promise.reject("ERR_DIRECTOR_AUDIO", "The microphone audio could not be kept.")
        return
      }
      turn.monitoring = false
      turn.deadline = DispatchTime.now() + 30.0
      promise.resolve()
    }.runOnQueue(queue)

    // The last seconds of a call's open turn as 16 kHz mono 16-bit samples. The turn goes on.
    AsyncFunction("snapshot") { (id: String) -> [String: Any]? in
      guard let turn = self.current, turn.id == id, !turn.samples.isEmpty else { return nil }
      let audio: Data = turn.samples.withUnsafeBufferPointer { samples in Data(buffer: samples) }
      return [
        "audioBase64": audio.base64EncodedString(),
        "sampleRate": Int(DirectorSpeechConverter.sampleRate),
      ]
    }.runOnQueue(queue)

    AsyncFunction("beginCall") { (id: String, promise: Promise) in
      if let turn = self.current { self.fail(turn) }
      let begin = { self.phone.begin(id: id) { promise.resolve($0) } }
      // Live words are optional in a call, but they can only be asked for on screen. An answered
      // ring may be on a locked phone, where the question would hold up the call.
      guard SFSpeechRecognizer.authorizationStatus() == .notDetermined,
            self.phone.answeredRing == nil else {
        begin()
        return
      }
      SFSpeechRecognizer.requestAuthorization { _ in self.queue.async { begin() } }
    }.runOnQueue(queue)

    // Before a ring is answered, this stops the ringing.
    AsyncFunction("endCall") { (id: String) in
      self.phone.end(id: id)
    }.runOnQueue(queue)

    // A call is open in the app without CallKit, which would let a ring end it.
    AsyncFunction("setInAppCall") { (active: Bool) in
      self.phone.setInAppCall(active)
    }.runOnQueue(queue)

    // The address for rings, an answered ring that waits for JavaScript, and how others ended.
    AsyncFunction("ringStatus") { () -> [String: Any] in
      DirectorPhone.shared.status()
    }.runOnQueue(queue)

    // The server knows how this ring ended.
    AsyncFunction("forgetRing") { (id: String) in
      DirectorPhone.shared.forget(id)
    }.runOnQueue(queue)

    // True once after Siri, the Action button or the app icon asked for a call.
    AsyncFunction("takeStartRequest") { () -> Bool in
      DirectorPhone.shared.takeStartRequest()
    }.runOnQueue(queue)

    AsyncFunction("setCallMuted") { (id: String, muted: Bool) in
      self.phone.setMuted(id: id, muted)
    }.runOnQueue(queue)

    AsyncFunction("answerPing") { (id: String) in
      self.phone.answered(id: id)
    }.runOnQueue(queue)

    AsyncFunction("queueAudio") { (id: String, utterance: String, audioBase64: String, sampleRate: Double) -> Bool in
      guard let audio = Data(base64Encoded: audioBase64) else { return false }
      return self.phone.play(id: id, utterance: utterance, audio: audio, sampleRate: sampleRate)
    }.runOnQueue(queue)

    AsyncFunction("endAudio") { (id: String, utterance: String) in
      self.phone.finishPlaying(id: id, utterance: utterance)
    }.runOnQueue(queue)

    AsyncFunction("stopAudio") { (id: String, utterances: [String]) in
      self.phone.stopPlaying(id: id, utterances: utterances)
    }.runOnQueue(queue)

    // JS removes its listener before calling finish, so listener removal is not cancellation.
    OnAppEntersBackground {
      self.queue.async {
        // Only a phone call may listen while another app is open.
        if let turn = self.current, !turn.inCall { self.fail(turn) }
      }
    }
    OnAppBecomesActive {
      self.queue.async { self.phone.appBecameActive() }
    }
    OnDestroy {
      self.queue.async {
        if let turn = self.current { self.discard(turn) }
        DirectorPhone.shared.detach(self)
      }
    }
  }

  func phoneEvent(_ event: [String: Any]) { sendEvent("onCall", event) }

  func ringsChanged() { sendEvent("onRing") }

  func phoneHeard(_ buffer: AVAudioPCMBuffer) {
    guard let turn = current, turn.inCall, turn.starting == nil, turn.finishing == nil else { return }
    consume(buffer, turn: turn)
  }

  func phoneSilenced() {
    guard let turn = current, turn.inCall else { return }
    fail(turn)
  }

  private func start(id: String, monitoring: Bool, promise: Promise) {
    if phone.active {
      guard current == nil, !id.isEmpty, phone.listening else {
        promise.resolve(false)
        return
      }
      startInCall(SpeechTurn(
        id: id, monitoring: monitoring, inCall: true,
        recognizer: SFSpeechRecognizer(locale: .current), starting: promise
      ))
      return
    }
    guard current == nil, !id.isEmpty, AVAudioApplication.shared.recordPermission == .granted,
          let recognizer = SFSpeechRecognizer(locale: .current),
          recognizer.supportsOnDeviceRecognition else {
      promise.resolve(false)
      return
    }
    let turn = SpeechTurn(
      id: id, monitoring: monitoring, inCall: false, recognizer: recognizer, starting: promise
    )
    current = turn
    if !monitoring && SFSpeechRecognizer.authorizationStatus() == .notDetermined {
      SFSpeechRecognizer.requestAuthorization { [weak self, weak turn] _ in
        guard let self, let turn else { return }
        self.queue.async {
          if self.current === turn { self.begin(turn) }
        }
      }
    } else {
      begin(turn)
    }
  }

  /// The call's microphone is already open. This only starts keeping what it hears, with
  /// live words when the phone can make them on its own and without them when it cannot.
  private func startInCall(_ turn: SpeechTurn) {
    current = turn
    do {
      if !turn.monitoring { try turn.openWAV(sampleRate: DirectorSpeechConverter.sampleRate) }
    } catch {
      discard(turn)
      return
    }
    recognizeInCall(turn)
    watch(turn, limit: turn.monitoring ? 600 : 30)
  }

  private func recognizeInCall(_ turn: SpeechTurn) {
    guard let recognizer = turn.recognizer, recognizer.isAvailable,
          recognizer.supportsOnDeviceRecognition,
          SFSpeechRecognizer.authorizationStatus() == .authorized else { return }
    recognize(turn, with: recognizer)
  }

  private func recognize(_ turn: SpeechTurn, with recognizer: SFSpeechRecognizer) {
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    turn.request = request
    turn.task = recognizer.recognitionTask(with: request) { [weak self, weak turn] result, error in
      guard let self, let turn else { return }
      let text = result?.bestTranscription.formattedString
      let final = result?.isFinal == true
      let failed = error != nil
      self.queue.async {
        guard self.current === turn, turn.request === request else { return }
        self.recognized(turn, text: text, final: final, failed: failed)
      }
    }
  }

  private func watch(_ turn: SpeechTurn, limit: Double) {
    turn.started = .now()
    turn.lastBuffer = turn.started
    turn.deadline = turn.started + limit
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + .milliseconds(80), repeating: .milliseconds(80))
    timer.setEventHandler { [weak self, weak turn] in
      guard let self, let turn, self.current === turn, turn.finishing == nil else { return }
      let now = DispatchTime.now()
      // A change of route leaves a call without audio for a moment.
      guard now < turn.deadline, now < turn.lastBuffer + (turn.inCall ? 4 : 1.5),
            turn.hasVoiceProcessing else {
        self.fail(turn)
        return
      }
      self.emit(turn)
      turn.db = -120
    }
    turn.timer = timer
    timer.resume()
    turn.starting?.resolve(true)
    turn.starting = nil
  }

  private func begin(_ turn: SpeechTurn) {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized,
          AVAudioApplication.shared.recordPermission == .granted,
          let recognizer = turn.recognizer,
          recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
      discard(turn)
      return
    }
    do {
      try turn.configureAudio()
      let input = turn.engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.channelCount > 0, (8_000...48_000).contains(format.sampleRate),
            format.commonFormat == .pcmFormatFloat32, !format.isInterleaved,
            let mono = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1)
      else { throw DirectorAudioError.unsupportedFormat }
      if !turn.monitoring { try turn.openWAV(sampleRate: format.sampleRate) }
      recognize(turn, with: recognizer)

      input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak turn] buffer, _ in
        guard let self, let turn, buffer.frameLength > 0 else { return }
        guard let copy = copyDirectorMicrophone(buffer, as: mono) else {
          self.queue.async {
            if self.current === turn, turn.finishing == nil { self.fail(turn) }
          }
          return
        }
        self.queue.async {
          guard self.current === turn, turn.finishing == nil else { return }
          self.consume(copy, turn: turn)
        }
      }
      turn.tapped = true
      try turn.engine.start()
      guard turn.hasVoiceProcessing else { throw DirectorAudioError.unavailable }
      watch(turn, limit: turn.monitoring ? 45 : 30)
    } catch {
      discard(turn)
    }
  }

  private func consume(_ buffer: AVAudioPCMBuffer, turn: SpeechTurn) {
    turn.lastBuffer = .now()
    guard buffer.frameLength > 0 else { return }
    if turn.inCall { turn.keep(buffer) }
    do {
      try turn.file?.write(from: buffer)
    } catch {
      fail(turn)
      return
    }
    turn.request?.append(buffer)
    if let samples = buffer.floatChannelData?[0] {
      let count = Int(buffer.frameLength)
      var power = 0.0
      for i in 0..<count {
        let sample = Double(samples[i])
        power += sample * sample
      }
      let db = 10 * log10(max(1e-12, power / Double(count)))
      if db.isFinite { turn.db = max(turn.db, db) }
      if db.isFinite && db >= -36 {
        turn.lastVoice = turn.lastBuffer
        // Speech may finalize on a pause. Once the request has ended it
        // cannot include more words. Use the whole WAV or listen again.
        if turn.final {
          turn.final = false
          turn.text = ""
        }
      }
    }
  }

  private func recognized(_ turn: SpeechTurn, text: String?, final: Bool, failed: Bool) {
    if failed {
      // A normal turn can keep gathering audio and levels even if Speech exits early.
      turn.text = ""
      turn.stopRecognition()
      if turn.finishing != nil {
        complete(turn)
      } else if turn.inCall {
        listenAgain(turn)
      } else if turn.url == nil {
        fail(turn)
      }
      return
    }
    // bestTranscription replaces the whole hypothesis, including revisions to earlier words.
    guard let text, final || text != turn.text else { return }
    turn.text = text
    // A final racing a new word can arrive just after its buffer.
    let stillSpeaking = turn.lastVoice.map { DispatchTime.now() < $0 + 0.15 } ?? false
    turn.final = final && (turn.finishing != nil || !stillSpeaking)
    if final && !turn.final { turn.text = "" }
    emit(turn)
    if final {
      turn.request = nil
      if turn.finishing != nil {
        complete(turn)
      } else if turn.inCall {
        listenAgain(turn)
      }
    }
  }

  /// A monitor without live words cannot notice an interruption. In a call it outlasts
  /// one recognition.
  private func listenAgain(_ turn: SpeechTurn) {
    guard turn.monitoring else { return }
    turn.recognitions += 1
    guard turn.recognitions < 30 else { return }
    queue.asyncAfter(deadline: .now() + 0.3) { [weak self, weak turn] in
      guard let self, let turn, self.current === turn, turn.monitoring,
            turn.finishing == nil, turn.request == nil else { return }
      turn.task = nil
      self.recognizeInCall(turn)
    }
  }

  private func emit(_ turn: SpeechTurn, failed: Bool = false) {
    var event: [String: Any] = [
      "id": turn.id, "db": turn.db, "text": turn.text, "final": turn.final,
    ]
    if failed { event["failed"] = true }
    sendEvent("onSpeech", event)
  }

  private func finish(id: String, promise: Promise) {
    guard let turn = current, turn.id == id, turn.finishing == nil else {
      promise.resolve(SpeechTurn.emptyResult)
      return
    }
    turn.finishing = promise
    guard turn.starting == nil, !turn.monitoring else {
      discard(turn)
      return
    }
    turn.stopCapture()
    guard let request = turn.request else {
      complete(turn)
      return
    }
    request.endAudio()
    queue.asyncAfter(deadline: .now() + 1.2) { [weak self, weak turn] in
      guard let self, let turn, self.current === turn else { return }
      self.complete(turn)
    }
  }

  private func complete(_ turn: SpeechTurn) {
    current = nil
    turn.stopRecognition()
    // Once handed off, the caller owns the temporary file.
    var result = SpeechTurn.emptyResult
    // A second recognition only knows the later words. The recording has all of them.
    result["text"] = turn.final && turn.recognitions == 0 ? turn.text : ""
    if let url = turn.url { result["uri"] = url.absoluteString }
    turn.finishing?.resolve(result)
    turn.finishing = nil
  }

  private func fail(_ turn: SpeechTurn) {
    if turn.starting == nil { emit(turn, failed: true) }
    discard(turn)
  }

  private func discard(_ turn: SpeechTurn) {
    current = nil
    turn.stopCapture()
    turn.stopRecognition()
    if let url = turn.url { try? FileManager.default.removeItem(at: url) }
    turn.starting?.resolve(false)
    turn.finishing?.resolve(SpeechTurn.emptyResult)
    turn.starting = nil
    turn.finishing = nil
  }
}

private final class SpeechTurn {
  static var emptyResult: [String: Any] { ["text": "", "uri": NSNull()] }
  /// Enough to hold the words that made the interruption noticeable.
  static let lookback = 3.0
  private static let kept = Int(DirectorSpeechConverter.sampleRate) * 8

  let id: String
  let inCall: Bool
  var monitoring: Bool
  var starting: Promise?
  var finishing: Promise?
  let recognizer: SFSpeechRecognizer?
  var request: SFSpeechAudioBufferRecognitionRequest?
  var task: SFSpeechRecognitionTask?
  var text = ""
  var final = false
  var recognitions = 0
  /// The last seconds heard, 16-bit. Only kept during a phone call.
  private(set) var samples: [Int16] = []

  /// Unused during a phone call, which has an engine of its own.
  lazy var engine = AVAudioEngine()
  var tapped = false
  var file: AVAudioFile?
  var url: URL?
  var timer: DispatchSourceTimer?
  var db = -120.0
  var started = DispatchTime.now()
  var lastVoice: DispatchTime?
  var lastBuffer = DispatchTime.now()
  var deadline = DispatchTime.distantFuture
  private var restoreSession: (() -> Void)?

  init(
    id: String, monitoring: Bool, inCall: Bool, recognizer: SFSpeechRecognizer?, starting: Promise
  ) {
    self.id = id
    self.monitoring = monitoring
    self.inCall = inCall
    self.recognizer = recognizer
    self.starting = starting
    if !inCall { _ = engine }
  }

  static func removeAbandonedFiles() {
    let files = FileManager.default
    let folder = files.temporaryDirectory
    let names = (try? files.contentsOfDirectory(atPath: folder.path)) ?? []
    for name in names where name.hasPrefix("director-") && name.hasSuffix(".wav") {
      try? files.removeItem(at: folder.appendingPathComponent(name))
    }
  }

  var hasVoiceProcessing: Bool {
    // The call checks its own engine and ends the turn when that stops.
    if inCall { return true }
    let session = AVAudioSession.sharedInstance()
    return engine.isRunning && engine.inputNode.isVoiceProcessingEnabled
      && !engine.inputNode.isVoiceProcessingBypassed
      && session.category == .playAndRecord && session.mode == .voiceChat
  }

  func configureAudio() throws {
    let session = AVAudioSession.sharedInstance()
    let category = session.category
    let mode = session.mode
    let options = session.categoryOptions
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker])
    restoreSession = {
      // Expo owns playback and activation. Do not deactivate or undo a newer audio mode.
      if session.category == .playAndRecord && session.mode == .voiceChat {
        try? session.setCategory(category, mode: mode, options: options)
      }
    }
    try session.setActive(true)
    guard session.isInputAvailable else { throw DirectorAudioError.unavailable }
    try engine.inputNode.setVoiceProcessingEnabled(true)
    guard engine.inputNode.isVoiceProcessingEnabled else { throw DirectorAudioError.unavailable }
  }

  func openWAV(sampleRate: Double) throws {
    // Mono PCM16 stays below the voice API's base64 limit even at 48 kHz for 30 seconds.
    guard let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: sampleRate,
                                  channels: 1, interleaved: true) else {
      throw DirectorAudioError.unsupportedFormat
    }
    let path = FileManager.default.temporaryDirectory
      .appendingPathComponent("director-\(UUID().uuidString).wav")
    url = path
    file = try AVAudioFile(forWriting: path, settings: pcm.settings,
                           commonFormat: .pcmFormatFloat32, interleaved: false)
  }

  func keep(_ buffer: AVAudioPCMBuffer) {
    guard let source = buffer.floatChannelData?[0] else { return }
    for i in 0..<Int(buffer.frameLength) {
      samples.append(Int16(max(-1, min(1, source[i])) * 32_767))
    }
    // Trimmed a second at a time, not on every buffer.
    if samples.count > Self.kept + 16_000 { samples.removeFirst(samples.count - Self.kept) }
  }

  /// Forgets everything before the interruption, which was mostly the Director talking.
  func takeRecent() throws -> AVAudioPCMBuffer {
    let last = Array(samples.suffix(Int(Self.lookback * DirectorSpeechConverter.sampleRate)))
    samples = last
    guard let format = DirectorSpeechConverter.format else { throw DirectorAudioError.unsupportedFormat }
    guard let buffer = AVAudioPCMBuffer(
      pcmFormat: format, frameCapacity: AVAudioFrameCount(max(1, last.count))
    ), let output = buffer.floatChannelData?[0] else { throw DirectorAudioError.unsupportedFormat }
    for (i, sample) in last.enumerated() { output[i] = Float(sample) / 32_767 }
    buffer.frameLength = AVAudioFrameCount(last.count)
    return buffer
  }

  func stopCapture() {
    timer?.cancel()
    timer = nil
    if tapped {
      engine.inputNode.removeTap(onBus: 0)
      tapped = false
    }
    if !inCall, engine.isRunning { engine.stop() }
    file?.close()
    file = nil
    restoreSession?()
    restoreSession = nil
  }

  func stopRecognition() {
    request = nil
    task?.cancel()
    task = nil
  }
}
