import AVFoundation
import CallKit
import Foundation

/// What a ring carries. Opaque ids only: nothing in it may be shown or said.
struct DirectorRing {
  let id: String
  let environment: String
  let topic: String?
}

/// How a ring ended without becoming a call.
enum DirectorRingOutcome: String {
  case declined, missed, busy, silenced, cancelled, failed, expired, duplicate, invalid
}

/// Shows a Director call to iOS as an ordinary phone call and owns its audio.
/// Everything here, CallKit's callbacks included, runs on `queue`.
final class DirectorCall: NSObject, CXProviderDelegate, CXCallObserverDelegate, @unchecked Sendable {
  /// iOS shows this name on the lock screen. It never says what the call is about.
  private static let displayName = "Director"
  private static let activationWait = 2.5
  private static let startLimit = 10.0
  private static let tickSeconds = 5.0
  private static let silentAppLimit = 30.0
  private static let deadAudioLimit = 120.0
  private static let deactivationWait = 2.0
  private static let interruptionWait = 20.0
  private static let interruptionRetry = 15.0
  /// How long an answered ring waits for JavaScript, which may have to start first.
  private static let answerLimit = 25.0

  private final class Call: @unchecked Sendable {
    let id: String
    let uuid = UUID()
    let ring: DirectorRing?
    var starting: (([String: Any]) -> Void)?
    /// False while the phone rings.
    var accepted: Bool
    /// False until JavaScript has taken the call over. The microphone stays shut until then.
    var joined: Bool
    /// iOS shows the call as connecting until this is fulfilled.
    var answer: CXAnswerCallAction?
    var connected = false
    var held = false
    var heldForOther = false
    var muted = false
    /// Siri or an alarm has the audio. Taking it back then would cut them off, so nothing tries
    /// before this moment. iOS does not promise to say that they are done.
    var reopenAfter: DispatchTime?
    var lastAnswer = DispatchTime.now()
    var lastTick = DispatchTime.now()
    var downSince: DispatchTime?
    init(id: String, starting: @escaping ([String: Any]) -> Void) {
      self.id = id
      self.starting = starting
      ring = nil
      accepted = true
      joined = true
    }
    init(ring: DirectorRing) {
      id = ring.id
      self.ring = ring
      accepted = false
      joined = false
    }
  }

  private let queue: DispatchQueue
  private let emit: ([String: Any]) -> Void
  /// The open turn is worthless: the microphone was muted or closed under it.
  private let onSilenced: () -> Void
  /// A ring was answered, or with an outcome: it is over and never became a call.
  private let onRing: (DirectorRing, DirectorRingOutcome?) -> Void
  private let controller: CXCallController
  private let provider: CXProvider
  private let audio: DirectorCallAudio
  private var call: Call?
  /// JavaScript has a call open that CallKit knows nothing of.
  private var inAppCall = false
  /// iOS may still list a call of ours for a moment after it was hung up.
  private var ours: Set<UUID> = []
  /// CallKit opened the audio session, so CallKit closes it.
  private var activatedByCallKit = false
  private var timer: DispatchSourceTimer?
  private var observers: [NSObjectProtocol] = []

  init(
    queue: DispatchQueue,
    emit: @escaping ([String: Any]) -> Void,
    onMicrophone: @escaping (AVAudioPCMBuffer) -> Void,
    onSilenced: @escaping () -> Void,
    onRing: @escaping (DirectorRing, DirectorRingOutcome?) -> Void
  ) {
    self.queue = queue
    self.emit = emit
    self.onSilenced = onSilenced
    self.onRing = onRing
    controller = CXCallController(queue: queue)
    let configuration = CXProviderConfiguration()
    configuration.supportsVideo = false
    configuration.maximumCallGroups = 1
    configuration.maximumCallsPerCallGroup = 1
    configuration.supportedHandleTypes = [.generic]
    configuration.includesCallsInRecents = false
    provider = CXProvider(configuration: configuration)
    audio = DirectorCallAudio(queue: queue, onMicrophone: onMicrophone) { utterance, state in
      emit(["type": "playback", "utterance": utterance, "state": state.rawValue])
    }
    super.init()
    provider.setDelegate(self, queue: queue)
    controller.callObserver.setDelegate(self, queue: queue)
    observe()
  }

  deinit {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    timer?.cancel()
    provider.invalidate()
  }

  var active: Bool { call?.accepted == true }
  /// Answered on the phone, and waiting for JavaScript to take it over.
  var answeredRing: DirectorRing? {
    guard let call, call.accepted, !call.joined else { return nil }
    return call.ring
  }
  var listening: Bool { call.map { $0.connected && !$0.muted } == true && audio.running }

  private var otherCalls: Bool {
    controller.callObserver.calls.contains { !$0.hasEnded && !ours.contains($0.uuid) }
  }

  // MARK: Rings

  /// iOS terminates an app that gets a ring and reports no call, and then stops delivering rings.
  /// So every path through here reports one, also when it is over at once.
  func ring(
    _ ring: DirectorRing, refusal given: DirectorRingOutcome?, lasting seconds: Double,
    reported: @escaping () -> Void
  ) {
    let refusal = given ?? (call != nil || inAppCall || otherCalls ? .busy : nil)
    let call = Call(ring: ring)
    ours.insert(call.uuid)
    if refusal == nil { self.call = call }
    let update = Self.callUpdate()
    update.remoteHandle = CXHandle(type: .generic, value: Self.displayName)
    provider.reportNewIncomingCall(with: call.uuid, update: update) { [weak self] error in
      guard let self else {
        reported()
        return
      }
      self.queue.async {
        self.rang(call, refusal: refusal, error: error, lasting: seconds)
        reported()
      }
    }
  }

  private func rang(
    _ call: Call, refusal: DirectorRingOutcome?, error: Error?, lasting seconds: Double
  ) {
    if let refusal, let ring = call.ring {
      if error == nil { provider.reportCall(with: call.uuid, endedAt: nil, reason: .remoteEnded) }
      onRing(ring, refusal)
      return
    }
    if let error {
      // A Focus or a block list kept the phone quiet. The call counts as reported all the same.
      close(call, by: Self.filtered(error as NSError) ? "silenced" : "callkit")
      return
    }
    queue.asyncAfter(deadline: .now() + seconds) { [weak self] in
      guard let self, self.call === call, !call.accepted else { return }
      self.close(call, by: "missed")
      self.provider.reportCall(with: call.uuid, endedAt: nil, reason: .unanswered)
    }
  }

  private static func filtered(_ error: NSError) -> Bool {
    guard error.domain == CXErrorDomainIncomingCall else { return false }
    // Numbers from CXErrorCodeIncomingCallError in Apple's CXError.h. The iOS 18 SDK has no name for 7.
    switch error.code {
    case 3, // filteredByDoNotDisturb
      4, // filteredByBlockList
      5, // filteredDuringRestrictedSharingMode
      7: // filteredBySensitiveParticipants
      return true
    default:
      return false
    }
  }

  /// A ring that nobody has answered yet gives way: answering it would end the open call.
  func setInAppCall(_ active: Bool) {
    inAppCall = active
    guard active, let call, !call.accepted else { return }
    close(call, by: "busy")
    provider.reportCall(with: call.uuid, endedAt: nil, reason: .remoteEnded)
  }

  /// JavaScript has taken an answered ring over. From here it is a call like any other.
  private func join(_ call: Call, done: @escaping ([String: Any]) -> Void) {
    call.starting = done
    call.joined = true
    limitStart(call)
    // Muting on the call screen came before anybody was listening for it.
    if call.muted { emit(["type": "muted", "id": call.id, "muted": true]) }
    fulfillAnswer(call)
    if activatedByCallKit { openAudio(call, activate: false) } else { openAudioUnlessActivated(call) }
  }

  private func fulfillAnswer(_ call: Call) {
    guard self.call === call, let action = call.answer else { return }
    do {
      try configureDirectorSession(fromScratch: true)
    } catch {
      fail(call, reason: "audio")
      return
    }
    call.answer = nil
    action.fulfill()
  }

  // MARK: From the app

  func begin(id: String, done: @escaping ([String: Any]) -> Void) {
    if let call, call.id == id, call.accepted, !call.joined {
      join(call, done: done)
      return
    }
    guard self.call == nil, !otherCalls else {
      done(["started": false, "reason": "busy"])
      return
    }
    guard AVAudioApplication.shared.recordPermission == .granted else {
      done(["started": false, "reason": "permission"])
      return
    }
    let call = Call(id: id, starting: done)
    self.call = call
    ours.insert(call.uuid)
    audio.reset()
    try? AVAudioApplication.shared.setInputMuted(false)
    activatedByCallKit = false
    // CallKit may never activate a session that is already active.
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    let action = CXStartCallAction(
      call: call.uuid, handle: CXHandle(type: .generic, value: Self.displayName)
    )
    controller.request(CXTransaction(action: action)) { [weak self] error in
      self?.queue.async {
        guard let self, self.call === call, let error else { return }
        self.fail(call, reason: "callkit-\((error as NSError).code)")
      }
    }
    limitStart(call)
  }

  private func limitStart(_ call: Call) {
    queue.asyncAfter(deadline: .now() + Self.startLimit) { [weak self] in
      guard let self, self.call === call, !call.connected else { return }
      self.fail(call, reason: "timeout")
    }
  }

  /// Closes the microphone first and tells iOS afterwards.
  func end(id: String) {
    guard let call, call.id == id else { return }
    guard call.accepted else {
      close(call, by: "cancelled")
      provider.reportCall(with: call.uuid, endedAt: nil, reason: .remoteEnded)
      return
    }
    close(call, by: "app")
    controller.request(CXTransaction(action: CXEndCallAction(call: call.uuid))) { [weak self] error in
      guard error != nil else { return }
      self?.provider.reportCall(with: call.uuid, endedAt: nil, reason: .failed)
    }
  }

  func setMuted(id: String, _ muted: Bool) {
    guard let call, call.id == id, call.connected, call.muted != muted else { return }
    // Muting never waits for iOS. Unmuting does, so both always agree when the microphone is live.
    if muted { apply(muted: true, to: call) }
    requestMute(muted, for: call)
  }

  /// The app answered a ping, so there is still something to hang the call up.
  func answered(id: String) {
    if let call, call.id == id { call.lastAnswer = .now() }
  }

  func play(id: String, utterance: String, audio data: Data, sampleRate: Double) -> Bool {
    guard let call, call.id == id, call.connected else { return false }
    return audio.play(utterance, audio: data, sampleRate: sampleRate)
  }

  func finishPlaying(id: String, utterance: String) {
    guard let call, call.id == id else { return }
    audio.finish(utterance)
  }

  func stopPlaying(id: String, utterances: [String]) {
    guard let call, call.id == id else { return }
    audio.stopPlayback(utterances)
  }

  /// iOS does not promise to say that an interruption is over. With the app on screen, it is.
  func appBecameActive() {
    guard let call, call.connected else { return }
    call.lastAnswer = .now()
    guard call.reopenAfter != nil else { return }
    call.reopenAfter = nil
    openAudio(call, activate: true)
  }

  /// The JavaScript side is gone. Nothing may keep listening. A ring it has not taken over yet
  /// stays: the next one, after a reload, can still answer it.
  func shutDown() {
    inAppCall = false
    if let call {
      guard call.joined else { return }
      fail(call, reason: "closed")
    }
    // Nobody is left to wait for CallKit.
    if activatedByCallKit { deactivate() }
  }

  // MARK: State

  private func fail(_ call: Call, reason: String) {
    close(call, by: reason)
    provider.reportCall(with: call.uuid, endedAt: nil, reason: .failed)
  }

  private func close(_ call: Call, by reason: String) {
    guard self.call === call else { return }
    self.call = nil
    timer?.cancel()
    timer = nil
    // The microphone is shut here, whatever happens to the audio session afterwards.
    audio.stop()
    audio.muted = false
    let listed = Set(controller.callObserver.calls.map { $0.uuid })
    ours = ours.filter { $0 == call.uuid || listed.contains($0) }
    call.answer?.fail()
    call.answer = nil
    // A ring that nobody answered never touched the audio, which may be playing something else.
    if call.accepted {
      onSilenced()
      try? AVAudioApplication.shared.setInputMuted(false)
      if activatedByCallKit { deactivateUnlessDeactivated() } else { deactivate() }
    }
    if let starting = call.starting {
      call.starting = nil
      starting(["started": false, "reason": reason])
    } else if call.joined {
      emit(["type": "ended", "id": call.id, "by": reason])
    }
    if let ring = call.ring, !call.connected {
      onRing(ring, Self.outcome(of: reason, answered: call.accepted))
    }
  }

  private static func outcome(of reason: String, answered: Bool) -> DirectorRingOutcome {
    // Hanging up while it was still connecting is not a decline: nothing was heard.
    if answered { return .failed }
    return reason == "phone" ? .declined : DirectorRingOutcome(rawValue: reason) ?? .failed
  }

  private func deactivate() {
    activatedByCallKit = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func deactivateUnlessDeactivated() {
    queue.asyncAfter(deadline: .now() + Self.deactivationWait) { [weak self] in
      guard let self, self.call == nil, self.activatedByCallKit else { return }
      self.deactivate()
    }
  }

  private func openAudio(_ call: Call, activate: Bool) {
    guard self.call === call, call.joined, !call.held, !audio.running else { return }
    if let earliest = call.reopenAfter, .now() < earliest { return }
    do {
      try configureDirectorSession()
      if activate { try AVAudioSession.sharedInstance().setActive(true) }
      try audio.start()
    } catch {
      if !call.connected {
        fail(call, reason: "audio")
      } else if call.downSince == nil {
        call.downSince = .now()
      }
      if call.reopenAfter != nil { call.reopenAfter = .now() + Self.interruptionRetry }
      return
    }
    call.reopenAfter = nil
    call.downSince = nil
    if call.connected {
      emit(["type": "audio", "id": call.id, "on": true])
      return
    }
    call.connected = true
    if call.ring == nil { provider.reportOutgoingCall(with: call.uuid, connectedAt: nil) }
    startTicking(call)
    call.starting?(["started": true])
    call.starting = nil
  }

  private func closeAudio(_ call: Call) {
    guard self.call === call, call.connected, call.downSince == nil else { return }
    call.downSince = .now()
    audio.stop()
    onSilenced()
    emit(["type": "audio", "id": call.id, "on": false])
  }

  /// iOS sometimes never reports an activation, most often after another call ended.
  private func openAudioUnlessActivated(_ call: Call) {
    queue.asyncAfter(deadline: .now() + Self.activationWait) { [weak self] in
      self?.openAudio(call, activate: true)
    }
  }

  private func startTicking(_ call: Call) {
    call.lastAnswer = .now()
    call.lastTick = .now()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + Self.tickSeconds, repeating: Self.tickSeconds)
    timer.setEventHandler { [weak self] in
      guard let self, self.call === call else { return }
      self.tick(call)
    }
    self.timer = timer
    timer.resume()
  }

  private func tick(_ call: Call) {
    let now = DispatchTime.now()
    // iOS can stop the whole app while the call is on hold. Then nothing had a chance to answer
    // or to open the audio again, so a late tick starts both waits again.
    if call.held || now >= call.lastTick + 2 * Self.tickSeconds {
      call.lastAnswer = now
      if let down = call.downSince { call.downSince = max(down, now) }
    }
    call.lastTick = now
    guard now < call.lastAnswer + Self.silentAppLimit else {
      fail(call, reason: "app-stopped")
      return
    }
    emit(["type": "ping", "id": call.id])
    if call.held {
      if call.heldForOther, !otherCalls { resume(call) }
      return
    }
    if call.downSince == nil, !audio.repair() { closeAudio(call) }
    guard let down = call.downSince else { return }
    if otherCalls {
      call.downSince = max(down, now)
      return
    }
    openAudio(call, activate: true)
    if call.downSince != nil, now >= down + Self.deadAudioLimit { fail(call, reason: "audio") }
  }

  private func resume(_ call: Call) {
    let action = CXSetHeldCallAction(call: call.uuid, onHold: false)
    controller.request(CXTransaction(action: action)) { _ in }
  }

  private func requestMute(_ muted: Bool, for call: Call) {
    let action = CXSetMutedCallAction(call: call.uuid, muted: muted)
    controller.request(CXTransaction(action: action)) { [weak self] error in
      self?.queue.async {
        guard let self, self.call === call, error != nil else { return }
        self.emit(["type": "muted", "id": call.id, "muted": call.muted])
      }
    }
  }

  private func apply(muted: Bool, to call: Call) {
    guard call.muted != muted else { return }
    call.muted = muted
    audio.muted = muted
    if muted { onSilenced() }
    if AVAudioApplication.shared.isInputMuted != muted {
      try? AVAudioApplication.shared.setInputMuted(muted)
    }
    emit(["type": "muted", "id": call.id, "muted": muted])
  }

  private func observe() {
    let session = AVAudioSession.sharedInstance()
    let center = NotificationCenter.default
    func on(_ name: Notification.Name, _ object: Any?, _ handle: @escaping (DirectorCall, Call, [AnyHashable: Any]) -> Void) {
      observers.append(center.addObserver(forName: name, object: object, queue: nil) { [weak self] note in
        let info = note.userInfo ?? [:]
        self?.queue.async {
          guard let self, let call = self.call, call.connected else { return }
          handle(self, call, info)
        }
      })
    }
    on(AVAudioSession.interruptionNotification, session) { phone, call, info in
      guard let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
      guard type == .began else {
        call.reopenAfter = nil
        phone.openAudio(call, activate: true)
        return
      }
      phone.closeAudio(call)
      let earliest = DispatchTime.now() + Self.interruptionWait
      call.reopenAfter = earliest
      // Until then the silence is not a fault, and does not count towards ending the call.
      call.downSince = earliest
    }
    on(AVAudioSession.routeChangeNotification, session) { phone, call, _ in
      // Let the new route settle. Several notices can arrive for one change.
      phone.queue.asyncAfter(deadline: .now() + 0.4) {
        guard phone.call === call, !call.held, call.downSince == nil else { return }
        if !phone.audio.repair() { phone.closeAudio(call) }
      }
    }
    on(AVAudioSession.mediaServicesWereResetNotification, session) { phone, call, _ in
      call.reopenAfter = nil
      phone.closeAudio(call)
      phone.openAudio(call, activate: true)
    }
    // Pressing an AirPods stem mutes the app without going through the call screen.
    on(AVAudioApplication.inputMuteStateChangeNotification, nil) { phone, call, info in
      guard let muted = info[AVAudioApplication.muteStateKey] as? Bool else { return }
      phone.setMuted(id: call.id, muted)
    }
  }

  // MARK: From iOS

  func providerDidReset(_ provider: CXProvider) {
    if let call { close(call, by: "reset") }
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    guard let call, call.uuid == action.callUUID else {
      action.fail()
      return
    }
    do {
      try configureDirectorSession(fromScratch: true)
    } catch {
      action.fail()
      fail(call, reason: "audio")
      return
    }
    action.fulfill()
    provider.reportCall(with: call.uuid, updated: Self.callUpdate())
    provider.reportOutgoingCall(with: call.uuid, startedConnectingAt: nil)
    openAudioUnlessActivated(call)
  }

  private static func callUpdate() -> CXCallUpdate {
    let update = CXCallUpdate()
    update.localizedCallerName = displayName
    update.hasVideo = false
    update.supportsHolding = true
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsDTMF = false
    return update
  }

  /// Answering only opens the line. It is never an answer to anything the Director asks.
  func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
    guard let call, call.uuid == action.callUUID, let ring = call.ring, !call.accepted else {
      action.fail()
      return
    }
    call.accepted = true
    call.answer = action
    guard AVAudioApplication.shared.recordPermission == .granted else {
      // Nobody can be asked for it on a locked phone.
      fail(call, reason: "permission")
      return
    }
    audio.reset()
    try? AVAudioApplication.shared.setInputMuted(false)
    activatedByCallKit = false
    // CallKit may never activate a session that is already active.
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    onRing(ring, nil)
    // iOS drops an answer that takes too long. The line then counts as open, and stays silent.
    let patience = min(Self.answerLimit, max(0.5, action.timeoutDate.timeIntervalSinceNow - 1))
    queue.asyncAfter(deadline: .now() + patience) { [weak self] in self?.fulfillAnswer(call) }
    queue.asyncAfter(deadline: .now() + Self.answerLimit) { [weak self] in
      guard let self, self.call === call, !call.joined else { return }
      self.fail(call, reason: "app-late")
    }
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    if let call, call.uuid == action.callUUID { close(call, by: "phone") }
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    guard let call, call.uuid == action.callUUID else {
      action.fail()
      return
    }
    apply(muted: action.isMuted, to: call)
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    guard let call, call.uuid == action.callUUID else {
      action.fail()
      return
    }
    call.held = action.isOnHold
    if action.isOnHold {
      call.heldForOther = otherCalls
      closeAudio(call)
      action.fulfill()
    } else {
      call.reopenAfter = nil
      call.lastAnswer = .now()
      action.fulfill()
      openAudioUnlessActivated(call)
    }
  }

  func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
    guard let call, action is CXStartCallAction || action === call.answer else { return }
    fail(call, reason: "timeout")
  }

  func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    activatedByCallKit = true
    guard let call else {
      // Too late: the call is already over.
      deactivateUnlessDeactivated()
      return
    }
    call.reopenAfter = nil
    openAudio(call, activate: false)
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    activatedByCallKit = false
    if let call { closeAudio(call) }
  }

  func callObserver(_ callObserver: CXCallObserver, callChanged changed: CXCall) {
    guard changed.hasEnded, let call else { return }
    guard changed.uuid != call.uuid else {
      // iOS says our own call is over, whichever way that came about.
      close(call, by: "phone")
      return
    }
    guard call.held, call.heldForOther else { return }
    queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      guard let self, self.call === call, call.held, !self.otherCalls else { return }
      self.resume(call)
    }
  }
}
