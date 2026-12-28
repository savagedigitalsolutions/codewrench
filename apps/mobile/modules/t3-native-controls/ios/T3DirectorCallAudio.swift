import AVFoundation
import Foundation

enum DirectorAudioError: Error {
  case unavailable, unsupportedFormat
}

/// Hands one buffer to the converter once. The converter calls back before it returns.
private final class PendingBuffer: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?
  init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }
  func take() -> AVAudioPCMBuffer? {
    defer { buffer = nil }
    return buffer
  }
}

/// Turns whatever the current microphone delivers into one format, so a turn
/// survives a change from the phone to AirPods or the car.
final class DirectorSpeechConverter {
  static let sampleRate = 16_000.0
  static let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1)

  private let converter: AVAudioConverter
  private let ratio: Double

  init?(sampleRate: Double) {
    guard let input = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
          let format = Self.format,
          let converter = AVAudioConverter(from: input, to: format) else { return nil }
    self.converter = converter
    ratio = Self.sampleRate / sampleRate
  }

  /// Nil means the audio is unusable. An empty buffer only means the converter wants more.
  func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 64
    guard let format = Self.format,
          let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
      return nil
    }
    let pending = PendingBuffer(buffer)
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, inputStatus in
      guard let next = pending.take() else {
        inputStatus.pointee = .noDataNow
        return nil
      }
      inputStatus.pointee = .haveData
      return next
    }
    return status == .error ? nil : output
  }
}

/// Copies the voice-processed channel out of a tap buffer, which the tap owns.
func copyDirectorMicrophone(_ buffer: AVAudioPCMBuffer, as mono: AVAudioFormat) -> AVAudioPCMBuffer? {
  guard buffer.frameLength > 0, buffer.format.sampleRate == mono.sampleRate,
        !buffer.format.isInterleaved, let samples = buffer.floatChannelData?[0],
        let copy = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
        let output = copy.floatChannelData?[0] else { return nil }
  copy.frameLength = buffer.frameLength
  output.update(from: samples, count: Int(buffer.frameLength))
  return copy
}

/// A session that still suits a call is left alone: setting it again would undo a speaker or
/// headset choice made on the call screen. Its options are not compared, because iOS may
/// report others than were set. A new call therefore sets everything from scratch.
func configureDirectorSession(fromScratch: Bool = false) throws {
  let session = AVAudioSession.sharedInstance()
  if !fromScratch, session.category == .playAndRecord, session.mode == .voiceChat { return }
  // Bluetooth headsets and cars with a microphone. The name of this option changed between
  // SDKs (allowBluetooth, allowBluetoothHFP); its value did not.
  let bluetooth = AVAudioSession.CategoryOptions(rawValue: 0x4)
  try session.setCategory(
    .playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, bluetooth]
  )
}

/// The one engine of a phone call: microphone and Director in the same voice-processing
/// unit, so the Director's own words are removed from what the microphone hears.
/// Everything here runs on `queue`.
final class DirectorCallAudio: @unchecked Sendable {
  enum Playback: String {
    case started, ended, stopped, failed
  }

  private final class Utterance {
    let id: String
    var waiting = 0
    var started = false
    var closed = false
    init(id: String) { self.id = id }
  }

  private struct Piece {
    let utterance: Utterance
    let buffer: AVAudioPCMBuffer
    var scheduled = false
  }

  private let queue: DispatchQueue
  private let onMicrophone: (AVAudioPCMBuffer) -> Void
  private let onPlayback: (String, Playback) -> Void

  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var observer: NSObjectProtocol?
  private var microphoneFormat: AVAudioFormat?
  private var playbackRate = 24_000.0
  private var lastBuffer = DispatchTime.now()

  private var pieces: [Piece] = []
  private var utterances: [String: Utterance] = [:]
  /// Pieces of an answer can still be on their way when it is stopped.
  private var stopped: Set<String> = []
  /// A stopped player also calls its completion handlers. Only the current run counts as heard.
  private var run = 0

  var muted = false {
    didSet { engine?.inputNode.isVoiceProcessingInputMuted = muted }
  }

  var running: Bool { engine?.isRunning == true }

  init(
    queue: DispatchQueue,
    onMicrophone: @escaping (AVAudioPCMBuffer) -> Void,
    onPlayback: @escaping (String, Playback) -> Void
  ) {
    self.queue = queue
    self.onMicrophone = onMicrophone
    self.onPlayback = onPlayback
  }

  deinit { closeEngine() }

  /// Opens the microphone. The audio session must already be active.
  func start() throws {
    closeEngine()
    do {
      try open()
    } catch {
      closeEngine()
      throw error
    }
    // Audio that was cut off by a change of route is played again from the start of its piece.
    for index in pieces.indices { pieces[index].scheduled = false }
    schedule()
  }

  private func open() throws {
    try configureDirectorSession()
    guard AVAudioSession.sharedInstance().isInputAvailable else {
      throw DirectorAudioError.unavailable
    }
    let engine = AVAudioEngine()
    self.engine = engine
    let input = engine.inputNode
    try input.setVoiceProcessingEnabled(true)
    guard input.isVoiceProcessingEnabled else { throw DirectorAudioError.unavailable }
    input.isVoiceProcessingInputMuted = muted

    let format = input.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate >= 8_000,
          format.commonFormat == .pcmFormatFloat32, !format.isInterleaved,
          let mono = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1),
          let converter = DirectorSpeechConverter(sampleRate: format.sampleRate),
          let output = AVAudioFormat(standardFormatWithSampleRate: playbackRate, channels: 1)
    else { throw DirectorAudioError.unsupportedFormat }
    microphoneFormat = format

    let player = AVAudioPlayerNode()
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: output)
    self.player = player

    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak engine] buffer, _ in
      let copy = copyDirectorMicrophone(buffer, as: mono)
      self?.queue.async {
        guard let self, let engine, self.engine === engine else { return }
        self.lastBuffer = .now()
        guard !self.muted, let copy, let speech = converter.convert(copy),
              speech.frameLength > 0 else { return }
        self.onMicrophone(speech)
      }
    }
    observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { [weak self, weak engine] _ in
      // The engine must not be released from inside its own notification.
      self?.queue.asyncAfter(deadline: .now() + 0.2) {
        guard let self, let engine, self.engine === engine else { return }
        self.repair()
      }
    }
    engine.prepare()
    try engine.start()
    lastBuffer = .now()
    player.play()
  }

  /// Reopens the engine if a change of route, or another part of the app, broke it.
  /// Returns false when there is no working audio.
  @discardableResult
  func repair() -> Bool {
    guard let engine else { return false }
    let session = AVAudioSession.sharedInstance()
    let input = engine.inputNode
    if engine.isRunning, input.isVoiceProcessingEnabled,
       session.category == .playAndRecord, session.mode == .voiceChat,
       input.outputFormat(forBus: 0) == microphoneFormat,
       muted || DispatchTime.now() < lastBuffer + 3 {
      return true
    }
    do {
      try start()
      return true
    } catch {
      return false
    }
  }

  /// Closes the microphone at once and reports everything unplayed as not heard.
  func stop() {
    closeEngine()
    stopPlayback()
  }

  private func closeEngine() {
    run += 1
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    if let engine {
      if microphoneFormat != nil { engine.inputNode.removeTap(onBus: 0) }
      player?.stop()
      engine.stop()
    }
    microphoneFormat = nil
    player = nil
    engine = nil
  }

  // MARK: Playback

  /// Adds audio behind everything already waiting. 16-bit mono, bare or in a WAV file.
  func play(_ id: String, audio: Data, sampleRate: Double) -> Bool {
    // During a change of route the engine is stopped for a moment. What arrives then waits.
    guard engine != nil, !stopped.contains(id) else { return false }
    var samples = audio
    var rate = sampleRate
    if audio.starts(with: Data("RIFF".utf8)) {
      guard let wav = Self.readWAV(audio) else { return false }
      samples = wav.samples
      rate = wav.sampleRate
    }
    guard (8_000...48_000).contains(rate),
          let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else {
      return false
    }
    let buffers = Self.buffers(samples, format: format)
    guard !buffers.isEmpty else { return false }
    let utterance = utterances[id] ?? Utterance(id: id)
    guard !utterance.closed else { return false }
    utterances[id] = utterance
    utterance.waiting += buffers.count
    pieces += buffers.map { Piece(utterance: utterance, buffer: $0) }
    schedule()
    return true
  }

  /// Nothing more is coming for this one. It ends when its last sample has been played.
  func finish(_ id: String) {
    guard !stopped.contains(id) else { return }
    guard let utterance = utterances[id] else {
      onPlayback(id, .failed)
      return
    }
    utterance.closed = true
    settle(utterance)
  }

  /// Takes the ones the app has open, because the first piece of one may not have arrived yet.
  func stopPlayback(_ open: [String] = []) {
    run += 1
    stopped.formUnion(open)
    pieces = []
    if let player, running {
      player.stop()
      player.play()
    }
    let unfinished = utterances.values
    utterances = [:]
    for utterance in unfinished {
      stopped.insert(utterance.id)
      onPlayback(utterance.id, utterance.started ? .stopped : .failed)
    }
  }

  /// A new call starts with nothing left over from the one before it.
  func reset() {
    stopPlayback()
    stopped = []
    muted = false
  }

  private func settle(_ utterance: Utterance) {
    guard utterance.closed, utterance.waiting == 0 else { return }
    utterances[utterance.id] = nil
    onPlayback(utterance.id, .ended)
  }

  private func schedule() {
    guard running, let engine, let player, let first = pieces.first else { return }
    let rate = first.buffer.format.sampleRate
    if rate != playbackRate {
      // Another voice, with another rate, waits until the one before it is out.
      playbackRate = rate
      run += 1
      player.stop()
      engine.disconnectNodeOutput(player)
      engine.connect(player, to: engine.mainMixerNode, format: first.buffer.format)
      player.play()
    }
    let thisRun = run
    for index in pieces.indices {
      guard pieces[index].buffer.format.sampleRate == playbackRate else { break }
      guard !pieces[index].scheduled else { continue }
      pieces[index].scheduled = true
      player.scheduleBuffer(pieces[index].buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
        self?.queue.async { self?.played(thisRun) }
      }
    }
    announce()
  }

  /// Buffers finish in the order they were scheduled, so this is always the first one.
  private func played(_ finished: Int) {
    guard finished == run, let piece = pieces.first, piece.scheduled else { return }
    pieces.removeFirst()
    piece.utterance.waiting -= 1
    settle(piece.utterance)
    if pieces.first?.scheduled == false { schedule() } else { announce() }
  }

  private func announce() {
    guard let next = pieces.first, next.scheduled, !next.utterance.started else { return }
    next.utterance.started = true
    onPlayback(next.utterance.id, .started)
  }

  /// Short buffers, so little is repeated when a change of route interrupts one.
  private static func buffers(_ data: Data, format: AVAudioFormat) -> [AVAudioPCMBuffer] {
    let count = data.count / 2
    let size = Int(format.sampleRate / 4)
    var buffers: [AVAudioPCMBuffer] = []
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
      for offset in stride(from: 0, to: count, by: size) {
        let length = min(size, count - offset)
        guard let buffer = AVAudioPCMBuffer(
          pcmFormat: format, frameCapacity: AVAudioFrameCount(length)
        ), let output = buffer.floatChannelData?[0] else { continue }
        buffer.frameLength = AVAudioFrameCount(length)
        for i in 0..<length {
          let sample = raw.loadUnaligned(fromByteOffset: (offset + i) * 2, as: Int16.self)
          output[i] = Float(Int16(littleEndian: sample)) / 32_768
        }
        buffers.append(buffer)
      }
    }
    return buffers
  }

  private static func readWAV(_ file: Data) -> (samples: Data, sampleRate: Double)? {
    let bytes = Data(file)
    func number(_ offset: Int, _ size: Int) -> Int {
      (0..<size).reduce(0) { $0 | Int(bytes[offset + $1]) << (8 * $1) }
    }
    var rate = 0
    var offset = 12
    while offset + 8 <= bytes.count {
      let name = String(bytes: bytes[offset..<offset + 4], encoding: .utf8)
      let start = offset + 8
      // A streamed file may carry a placeholder length.
      let end = min(bytes.count, start + number(offset + 4, 4))
      if name == "fmt " {
        guard end - start >= 16, number(start, 2) == 1, number(start + 2, 2) == 1,
              number(start + 14, 2) == 16 else { return nil }
        rate = number(start + 4, 4)
      } else if name == "data" {
        return rate > 0 ? (Data(bytes[start..<end]), Double(rate)) : nil
      }
      offset = end + (end - start) % 2
    }
    return nil
  }
}
