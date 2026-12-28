import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { patchSceneDelegate } = require("../plugins/withIosDirectorColdStart.cjs") as {
  patchSceneDelegate: (source: string) => string;
};
/** The file `expo prebuild` copies into the app, from the installed Expo. */
const template = NodeChildProcess.execFileSync(
  "tar",
  [
    "-xzOf",
    NodePath.join(NodePath.dirname(require.resolve("expo/package.json")), "template.tgz"),
    "package/ios/HelloWorld/SceneDelegate.swift",
  ],
  { encoding: "utf8" },
);

describe("withIosDirectorColdStart", () => {
  it("overrides the scene connection inside Expo's own SceneDelegate", () => {
    const patched = patchSceneDelegate(template);
    expect(patched.match(/class \w+/g)).toEqual(["class SceneDelegate"]);
    expect(patched).toContain("@objc(SceneDelegate)");
    expect(patched.match(/override func scene\(/g)).toHaveLength(1);
    expect(patched.indexOf("override func scene(")).toBeGreaterThan(
      patched.indexOf("class SceneDelegate"),
    );
    expect(patched.trimEnd().endsWith("}")).toBe(true);
  });

  it("gives the same file when prebuild runs again", () => {
    const patched = patchSceneDelegate(template);
    expect(patchSceneDelegate(patched)).toBe(patched);
  });

  it("stops the build when Expo's template has changed", () => {
    expect(() =>
      patchSceneDelegate(template.replace("// Extension point for config plugins.", "")),
    ).toThrow("expected once: // Extension point");
    expect(() =>
      patchSceneDelegate(template.replace("class SceneDelegate", "class Other")),
    ).toThrow("class SceneDelegate");
    expect(() =>
      patchSceneDelegate(template.replace(/\}\s*$/, "  func scene(willConnectTo: Int) {}\n}\n")),
    ).toThrow("already handles");
  });
});
