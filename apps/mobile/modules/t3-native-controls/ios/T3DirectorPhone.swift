import AVFoundation
import ExpoModulesCore
import Foundation
import PushKit
import UIKit

/// The JavaScript side of the phone. It comes and goes with every reload.
protocol DirectorPhoneListener: AnyObject {
  func phoneEvent(_ event: [String: Any])
  func phoneHeard(_ buffer: AVAudioPCMBuffer)
  func phoneSilenced()
  /// `status()` has something new, or somebody asked for a call.
  func ringsChanged()
}

/// The one phone of this app, from launch until it quits. iOS can start the app only to ring,
/// on a locked phone and long before JavaScript runs, so nothing here waits for JavaScript.
/// Everything here runs on `queue`.
final class DirectorPhone: NSObject, PKPushRegistryDelegate, @unchecked Sendable {
  static let shared = DirectorPhone()

  /// `DirectorCallIntent.swift` in the app itself writes and posts these two. Keep them the same.
  private static let startKey = "T3DirectorStartCallAt"
  private static let startNotification = Notification.Name("T3DirectorStartCall")
  /// JavaScript ran at least once on an unlocked phone. Until the phone is unlocked after a restart, iOS shows the app
  /// empty storage, so without this nothing may read that as "nothing is saved".
  private static let readyKey = "T3DirectorPhoneReady"
  private static let outcomesKey = "T3DirectorRingOutcomes"
  /// A request older than this was meant for another moment.
  private static let startLimit = 60.0
  /// iOS gives an app in the background about 30 seconds, and the phone has to stop ringing by then.
  private static let ringLimit = 25.0
  private static let shortestRing = 10.0
  /// The clocks of the phone and the server never agree exactly.
  private static let clockSlack = 5.0
  private static let backgroundTime = 25.0

  let queue = DispatchQueue(label: "com.codewrench.director.speech", qos: .userInitiated)
  private(set) lazy var calls = DirectorCall(
    queue: queue,
    emit: { [weak self] in self?.listener?.phoneEvent($0) },
    onMicrophone: { [weak self] in self?.listener?.phoneHeard($0) },
    onSilenced: { [weak self] in self?.listener?.phoneSilenced() },
    onRing: { [weak self] ring, outcome in self?.changed(ring, outcome) }
  )
  private weak var listener: DirectorPhoneListener?
  private var registry: PKPushRegistry?
  private var observer: NSObjectProtocol?
  private var token: String?
  /// Rings that ended without a call, until the server knows. Also kept on the phone, because iOS
  /// may stop the app before JavaScript has told the server.
  private var outcomes: [(ring: DirectorRing, outcome: DirectorRingOutcome)] = []
  /// Reported rings that may still be in the phone's storage.
  private var forgotten: Set<String> = []
  private var startedUnlocked = false
  private var seen: [String] = []

  /// Called while the app launches. A ring that started the app is delivered right after this.
  func start(unlocked: Bool) {
    queue.sync {
      guard registry == nil else { return }
      startedUnlocked = unlocked
      _ = calls
      let registry = PKPushRegistry(queue: queue)
      registry.delegate = self
      registry.desiredPushTypes = [.voIP]
      self.registry = registry
      observer = NotificationCenter.default.addObserver(
        forName: Self.startNotification, object: nil, queue: nil
      ) { [weak self] _ in
        self?.queue.async { self?.listener?.ringsChanged() }
      }
    }
  }

  // MARK: From JavaScript

  func attach(_ next: DirectorPhoneListener) {
    // After a reload, the new side can arrive before the old one has said goodbye.
    if let listener, listener !== next { calls.shutDown() }
    if listener !== next { calls.setInAppCall(false) }
    listener = next
    // A launch on a locked phone cannot tell "never set" from "not readable yet".
    if startedUnlocked { UserDefaults.standard.set(true, forKey: Self.readyKey) }
  }

  func detach(_ old: DirectorPhoneListener) {
    guard listener === old else { return }
    calls.shutDown()
    listener = nil
  }

  func status() -> [String: Any] {
    mergeOutcomes()
    var status: [String: Any] = [
      "outcomes": outcomes.map { entry -> [String: Any] in
        describe(entry.ring).merging(["outcome": entry.outcome.rawValue]) { first, _ in first }
      },
    ]
    if let token { status["token"] = token }
    if let ring = calls.answeredRing { status["answered"] = describe(ring) }
    return status
  }

  func forget(_ id: String) {
    outcomes.removeAll { $0.ring.id == id }
    forgotten.insert(id)
    saveOutcomes()
  }

  /// Adds what is on the phone to what this launch knows. False while the storage cannot be read;
  /// writing then would replace what earlier launches saved.
  @discardableResult
  private func mergeOutcomes() -> Bool {
    guard UserDefaults.standard.bool(forKey: Self.readyKey) else { return false }
    let known = forgotten.union(outcomes.map(\.ring.id))
    let saved = UserDefaults.standard.array(forKey: Self.outcomesKey) as? [[String: String]] ?? []
    keep(saved.compactMap { entry in
      guard let id = opaque(entry["ringId"]), let environment = opaque(entry["environmentId"]),
            let outcome = entry["outcome"].flatMap(DirectorRingOutcome.init(rawValue:)),
            !known.contains(id) else { return nil }
      return (ring: DirectorRing(id: id, environment: environment, topic: nil), outcome: outcome)
    } + outcomes)
    return true
  }

  private func saveOutcomes() {
    guard mergeOutcomes() else { return }
    UserDefaults.standard.set(outcomes.map { entry in
      ["ringId": entry.ring.id, "environmentId": entry.ring.environment, "outcome": entry.outcome.rawValue]
    }, forKey: Self.outcomesKey)
    forgotten = []
  }

  private func keep(_ all: [(ring: DirectorRing, outcome: DirectorRingOutcome)]) {
    outcomes = Array(all.suffix(20))
  }

  static func requestStart() {
    UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: startKey)
    NotificationCenter.default.post(name: startNotification, object: nil)
  }

  func takeStartRequest() -> Bool {
    let asked = UserDefaults.standard.double(forKey: Self.startKey)
    guard asked > 0 else { return false }
    UserDefaults.standard.removeObject(forKey: Self.startKey)
    return abs(Date().timeIntervalSince1970 - asked) < Self.startLimit
  }

  private func describe(_ ring: DirectorRing) -> [String: Any] {
    var described: [String: Any] = ["ringId": ring.id, "environmentId": ring.environment]
    if let topic = ring.topic { described["topicId"] = topic }
    return described
  }

  // MARK: Rings

  /// iOS can start the app for a ring without a scene, and then nothing else starts JavaScript.
  /// The class is in the app target: see `withIosDirectorColdStart.cjs`.
  @MainActor
  private static func startReactNative() {
    let start = NSSelectorFromString("startReactNative")
    guard let coldStart = NSClassFromString("DirectorColdStart") as? NSObject.Type,
          coldStart.responds(to: start) else { return }
    _ = coldStart.perform(start)
  }

  private func changed(_ ring: DirectorRing, _ outcome: DirectorRingOutcome?) {
    // A repeated ring says nothing about how the first one ends.
    if let outcome, outcome != .duplicate, outcome != .invalid {
      keep(outcomes + [(ring: ring, outcome: outcome)])
      saveOutcomes()
      // Long enough for JavaScript, if it runs, to tell the server.
      DispatchQueue.main.async { DirectorBackgroundTime.shared.hold(Self.backgroundTime) }
    }
    listener?.ringsChanged()
  }

  private func opaque(_ value: Any?) -> String? {
    guard let text = value as? String, (1...100).contains(text.utf8.count),
          text.unicodeScalars.allSatisfy({
            $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "-_.:".unicodeScalars.contains($0))
          }) else { return nil }
    return text
  }

  func pushRegistry(
    _ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType
  ) {
    guard type == .voIP else { return }
    token = credentials.token.map { String(format: "%02x", $0) }.joined()
    listener?.ringsChanged()
  }

  func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
    guard type == .voIP else { return }
    token = nil
    listener?.ringsChanged()
  }

  func pushRegistry(
    _ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload,
    for type: PKPushType, completion: @escaping () -> Void
  ) {
    let sent = payload.dictionaryPayload["ring"] as? [String: Any] ?? [:]
    let now = Date().timeIntervalSince1970
    var refusal: DirectorRingOutcome?
    var remaining = 0.0
    let ring: DirectorRing
    if let id = opaque(sent["id"]), let environment = opaque(sent["environmentId"]),
       let expires = (sent["expiresAt"] as? NSNumber)?.doubleValue {
      // An unusable topic is not worth losing the call for.
      ring = DirectorRing(id: id, environment: environment, topic: opaque(sent["topicId"]))
      remaining = expires - now
      if seen.contains(id) {
        refusal = .duplicate
      } else if remaining < -Self.clockSlack {
        refusal = .expired
      }
      seen = Array((seen + [id]).suffix(50))
    } else {
      ring = DirectorRing(id: UUID().uuidString, environment: "", topic: nil)
      refusal = .invalid
    }
    calls.ring(
      ring, refusal: refusal, lasting: min(Self.ringLimit, max(Self.shortestRing, remaining)),
      reported: completion
    )
    guard refusal == nil else { return }
    let startsJavaScript = listener == nil && UserDefaults.standard.bool(forKey: Self.readyKey)
    DispatchQueue.main.async {
      DirectorBackgroundTime.shared.hold(Self.ringLimit + 2)
      if startsJavaScript { Self.startReactNative() }
    }
  }
}

/// Keeps the app running for a moment in the background. iOS may allow less than is asked for.
@MainActor
private final class DirectorBackgroundTime {
  static let shared = DirectorBackgroundTime()
  private var task = UIBackgroundTaskIdentifier.invalid
  private var round = 0

  func hold(_ seconds: Double) {
    let previous = task
    round += 1
    let current = round
    task = UIApplication.shared.beginBackgroundTask(withName: "Director ring") {
      MainActor.assumeIsolated { DirectorBackgroundTime.shared.release(current) }
    }
    if previous != .invalid { UIApplication.shared.endBackgroundTask(previous) }
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
      MainActor.assumeIsolated { DirectorBackgroundTime.shared.release(current) }
    }
  }

  private func release(_ held: Int) {
    guard held == round, task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}

public final class T3DirectorPhoneAppDelegate: ExpoAppDelegateSubscriber {
  /// The id of the "Call Director" item in `appShortcuts.ts`.
  private static let quickAction = "director-call"

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    DirectorPhone.shared.start(unlocked: application.isProtectedDataAvailable)
    return true
  }

  /// expo-quick-actions tells JavaScript at once and keeps nothing, so a tap that also has to
  /// start the app would be lost.
  public func application(
    _ application: UIApplication, performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void
  ) {
    let ours = shortcutItem.type == Self.quickAction
    if ours { DirectorPhone.requestStart() }
    completionHandler(ours)
  }
}
