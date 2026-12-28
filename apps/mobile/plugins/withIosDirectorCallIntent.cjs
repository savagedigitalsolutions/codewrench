"use strict";

// "Call the Director in CodeWrench": Siri, Shortcuts, Spotlight and the Action button.
//
// Xcode reads App Shortcuts out of the app target when it builds, so this file is added there and
// not to the T3NativeControls pod. It is kept in this plugin, not in a .swift file of its own,
// because the native fingerprint covers plugins but not the files they read.
//
// The intent opens the app and leaves a note; T3DirectorPhone.swift picks it up under the same two
// names. iOS asks for the passcode or Face ID first, so a call started here never begins on a
// locked phone.

const { IOSConfig } = require("expo/config-plugins");

const FILE = "DirectorCallIntent.swift";

const SOURCE = `import AppIntents
import Foundation

struct CallDirectorIntent: AppIntent {
  static let title: LocalizedStringResource = "Call Director"
  static let description: IntentDescription? = IntentDescription("Opens the app and starts a call with the Director.")
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @MainActor
  func perform() async throws -> some IntentResult {
    UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "T3DirectorStartCallAt")
    NotificationCenter.default.post(name: Notification.Name("T3DirectorStartCall"), object: nil)
    return .result()
  }
}

struct DirectorShortcuts: AppShortcutsProvider {
  // Apple only accepts phrases that name the app.
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: CallDirectorIntent(),
      phrases: [
        "Call the Director in \\(.applicationName)",
        "Call Director in \\(.applicationName)",
        "Call the Director with \\(.applicationName)",
        "Call my Director in \\(.applicationName)",
      ],
      shortTitle: "Call Director",
      systemImageName: "phone.fill"
    )
  }
}
`;

module.exports = function withIosDirectorCallIntent(config) {
  return IOSConfig.XcodeProjectFile.withBuildSourceFile(config, {
    filePath: FILE,
    contents: SOURCE,
    overwrite: true,
  });
};
module.exports.SOURCE = SOURCE;
