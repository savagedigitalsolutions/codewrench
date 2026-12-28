"use strict";

// A ring can start the app on a locked phone without a scene. Expo starts React Native when the
// scene connects (ExpoAppSceneDelegate), so JavaScript would never run, and the answered call would
// end after 25 seconds. T3DirectorPhone.swift calls `startReactNative` below in that case.
//
// React Native keeps one host, but every `startReactNative(withModuleName:in:)` makes a new root
// view. So the scene that connects later takes over the window that is already running, instead of
// starting a second one. The override goes into the app's own SceneDelegate: iOS remembers the
// delegate's class name across updates, so a delegate with another name would be skipped on a phone
// that had an earlier build.
//
// Both need the factory of the app delegate, which no pod can see, so this code is in the app
// target. It is kept in this plugin for the reason given in withIosDirectorCallIntent.cjs.

const fs = require("node:fs");
const path = require("node:path");
const { IOSConfig, withDangerousMod } = require("expo/config-plugins");

const FILE = "DirectorColdStart.swift";
const ANCHOR = "  // Extension point for config plugins.\n";
const CLASS = "@objc(SceneDelegate)\nclass SceneDelegate: ExpoAppSceneDelegate {\n";

const SOURCE = `internal import Expo
import UIKit

@objc(DirectorColdStart)
@MainActor
final class DirectorColdStart: NSObject {
  /// Runs JavaScript, and waits for a scene to show it.
  private static var waiting: UIWindow?

  /// Does nothing once a scene has connected: Expo has started React Native then.
  @objc static func startReactNative() {
    #if !DEBUG
    guard let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider,
          provider.window == nil, let factory = provider.reactNativeFactory else { return }
    let window = UIWindow(frame: UIScreen.main.bounds)
    // expo-updates looks for the window here, and stops the app when there is none.
    provider.window = window
    waiting = window
    factory.startReactNative(
      withModuleName: provider.reactNativeFactoryModuleName, in: window, launchOptions: nil
    )
    #endif
  }

  static func takeWindow() -> UIWindow? {
    defer { waiting = nil }
    return waiting
  }
}
`;

const SCENE = `  // Director cold start: see withIosDirectorColdStart.cjs
  override func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene,
          let running = DirectorColdStart.takeWindow() else {
      super.scene(scene, willConnectTo: session, options: connectionOptions)
      return
    }
    running.windowScene = windowScene
    running.frame = windowScene.coordinateSpace.bounds
    window = running
    running.makeKeyAndVisible()

    // JavaScript runs already, so these arrive as they do in an app that is open.
    if !connectionOptions.urlContexts.isEmpty {
      self.scene(scene, openURLContexts: connectionOptions.urlContexts)
    }
    connectionOptions.userActivities.forEach { self.scene(scene, continue: $0) }
    if let shortcutItem = connectionOptions.shortcutItem {
      self.windowScene(windowScene, performActionFor: shortcutItem) { _ in }
    }
  }
  // End of Director cold start
`;

const BLOCK = new RegExp(
  `${SCENE.split("\n", 1)[0].replaceAll(".", "\\.")}\n[\\s\\S]*?  // End of Director cold start\n`,
);

/** Throws when Expo's template is no longer the one this was written for. */
function patchSceneDelegate(source) {
  const template = source.replace(BLOCK, "").replace(/^import UIKit\n/, "");
  const missing = [CLASS, ANCHOR].find((text) => template.split(text).length !== 2);
  if (missing !== undefined || template.includes("willConnectTo")) {
    throw new Error(
      "withIosDirectorColdStart: SceneDelegate.swift is not Expo 58's template " +
        `(${missing === undefined ? "it already handles willConnectTo" : `expected once: ${missing.trim()}`}). ` +
        "Without this patch the app can start twice after a ring; see the plugin.",
    );
  }
  return `import UIKit\n${template.replace(ANCHOR, () => ANCHOR + SCENE)}`;
}

module.exports = function withIosDirectorColdStart(config) {
  const withSource = IOSConfig.XcodeProjectFile.withBuildSourceFile(config, {
    filePath: FILE,
    contents: SOURCE,
    overwrite: true,
  });
  return withDangerousMod(withSource, [
    "ios",
    (next) => {
      const { platformProjectRoot, projectName } = next.modRequest;
      const file = path.join(platformProjectRoot, projectName, "SceneDelegate.swift");
      fs.writeFileSync(file, patchSceneDelegate(fs.readFileSync(file, "utf8")), "utf8");
      return next;
    },
  ]);
};
module.exports.SOURCE = SOURCE;
module.exports.patchSceneDelegate = patchSceneDelegate;
