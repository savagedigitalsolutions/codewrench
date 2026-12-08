import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appUpdateStage,
  buildBehindPlatform,
  BUILD_BEHIND_QUIET_MS,
  buildBehindText,
  findNewerServerBuild,
  shouldShowBuildBehind,
} from "./buildBehind.logic";

const MAC_BUILD = { commit: "b1a53204c".padEnd(40, "0"), committedAt: "2026-11-01T10:00:00.000Z" };
const SERVER_BUILD = {
  commit: "a043c8b53".padEnd(40, "0"),
  committedAt: "2026-11-03T19:05:00.000Z",
};
const env = (id: string, serverBuild: typeof SERVER_BUILD | undefined) => ({
  environmentId: id as EnvironmentId,
  label: id === "server" ? "remote-server" : id,
  serverBuild,
});

describe("findNewerServerBuild", () => {
  it("finds a server built after this app", () => {
    expect(findNewerServerBuild(MAC_BUILD, [env("server", SERVER_BUILD)])).toMatchObject({
      label: "remote-server",
      app: MAC_BUILD,
      server: SERVER_BUILD,
    });
  });

  it("stays quiet when current, ahead or unstamped", () => {
    expect(findNewerServerBuild(SERVER_BUILD, [env("server", SERVER_BUILD)])).toBeNull();
    expect(findNewerServerBuild(SERVER_BUILD, [env("server", MAC_BUILD)])).toBeNull();
    expect(findNewerServerBuild(null, [env("server", SERVER_BUILD)])).toBeNull();
    expect(findNewerServerBuild(MAC_BUILD, [env("server", undefined)])).toBeNull();
  });

  it("names the newest of several servers", () => {
    const middle = { commit: "c".repeat(40), committedAt: "2026-11-02T00:00:00.000Z" };
    expect(
      findNewerServerBuild(MAC_BUILD, [
        env("local", middle),
        env("server", SERVER_BUILD),
        env("other", middle),
      ])?.environmentId,
    ).toBe("server");
  });
});

describe("buildBehindText", () => {
  const behind = findNewerServerBuild(MAC_BUILD, [env("server", SERVER_BUILD)])!;

  it("says how far behind, with short commits", () => {
    const { title, description } = buildBehindText(behind, "mac");
    expect(title).toBe("This App Is Behind the Server");
    expect(description).toContain("b1a53204c");
    expect(description).toContain("remote-server runs a043c8b53");
    expect(description).not.toContain(MAC_BUILD.commit);
  });

  it("gives each device its own next step", () => {
    expect(buildBehindText(behind, "mac").description).toContain("codewrench-mac-update.sh");
    expect(buildBehindText(behind, "windows").description).toContain("newest Windows build");
    expect(buildBehindText(behind, "other").description).toContain("Reload");
    expect(buildBehindPlatform("darwin")).toBe("mac");
    expect(buildBehindPlatform("win32")).toBe("windows");
    expect(buildBehindPlatform(undefined)).toBe("other");
  });
});

describe("appUpdateStage", () => {
  const state = (
    overrides: Partial<Parameters<typeof appUpdateStage>[0] & object>,
  ): Parameters<typeof appUpdateStage>[0] => ({
    enabled: true,
    status: "idle",
    downloadedVersion: null,
    errorContext: null,
    ...overrides,
  });

  it("is none without a bridge or a feed", () => {
    expect(appUpdateStage(null)).toBe("none");
    expect(appUpdateStage(state({ enabled: false }))).toBe("none");
    expect(appUpdateStage(state({ status: "disabled" }))).toBe("none");
  });

  it("follows the updater from pending to ready", () => {
    expect(appUpdateStage(state({ status: "up-to-date" }))).toBe("pending");
    expect(appUpdateStage(state({ status: "checking" }))).toBe("pending");
    expect(appUpdateStage(state({ status: "available" }))).toBe("downloading");
    expect(appUpdateStage(state({ status: "downloading" }))).toBe("downloading");
    expect(appUpdateStage(state({ status: "downloaded", downloadedVersion: "0.0.85" }))).toBe(
      "ready",
    );
  });

  it("keeps a downloaded build ready after a failed install, not after a failed check", () => {
    expect(
      appUpdateStage(
        state({ status: "error", errorContext: "install", downloadedVersion: "0.0.85" }),
      ),
    ).toBe("ready");
    expect(appUpdateStage(state({ status: "error", errorContext: "check" }))).toBe("pending");
    expect(
      appUpdateStage(
        state({ status: "error", errorContext: "check", downloadedVersion: "0.0.85" }),
      ),
    ).toBe("pending");
  });
});

describe("buildBehindText with the app's own updater", () => {
  const behind = findNewerServerBuild(MAC_BUILD, [env("server", SERVER_BUILD)])!;

  it("offers Restart to update only once the build is downloaded", () => {
    const ready = buildBehindText(behind, "windows", "ready");
    expect(ready.canRestart).toBe(true);
    expect(ready.description).toContain("Restart to update");
    expect(buildBehindText(behind, "windows", "downloading").canRestart).toBe(false);
    expect(buildBehindText(behind, "windows", "pending").canRestart).toBe(false);
    expect(buildBehindText(behind, "windows").canRestart).toBe(false);
  });

  it("says the build is downloading on Windows and on a Mac with a feed", () => {
    for (const platform of ["windows", "mac"] as const) {
      const { description } = buildBehindText(behind, platform, "downloading");
      expect(description).toContain("A newer build is downloading");
      expect(description).not.toContain("codewrench-mac-update.sh");
    }
  });

  it("keeps the Mac script hint only when the app has no feed", () => {
    expect(buildBehindText(behind, "mac", "none").description).toContain(
      "codewrench-mac-update.sh",
    );
    expect(buildBehindText(behind, "mac", "pending").description).not.toContain(
      "codewrench-mac-update.sh",
    );
    expect(buildBehindText(behind, "mac", "ready").description).not.toContain(
      "codewrench-mac-update.sh",
    );
  });
});

// Owner, 2026-11-24: "Why am I still seeing messages like this!?" after each server release.
describe("shouldShowBuildBehind", () => {
  const seen = Date.parse("2026-11-24T01:42:00.000Z");

  it("stays quiet while the newer build is being published or downloaded", () => {
    for (const stage of ["pending", "downloading"] as const) {
      expect(shouldShowBuildBehind(stage, null, seen)).toBe(false);
      expect(shouldShowBuildBehind(stage, seen, seen + 20 * 60 * 1000)).toBe(false);
    }
  });

  it("speaks up once the gap has lasted past the quiet period", () => {
    expect(shouldShowBuildBehind("pending", seen, seen + BUILD_BEHIND_QUIET_MS)).toBe(true);
    expect(shouldShowBuildBehind("downloading", seen, seen + BUILD_BEHIND_QUIET_MS + 1)).toBe(true);
  });

  it("shows at once when there is something to do", () => {
    expect(shouldShowBuildBehind("ready", null, seen)).toBe(true);
    expect(shouldShowBuildBehind("none", null, seen)).toBe(true);
  });

  it("titles a downloaded build as ready, not as a warning about being behind", () => {
    const behind = findNewerServerBuild(MAC_BUILD, [env("server", SERVER_BUILD)])!;
    expect(buildBehindText(behind, "windows", "ready").title).toBe("Update Ready");
  });
});
