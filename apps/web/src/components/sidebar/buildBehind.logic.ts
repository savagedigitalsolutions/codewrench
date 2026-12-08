import type { BuildStamp, DesktopUpdateState, EnvironmentId } from "@t3tools/contracts";

export interface BuildBehind {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly app: BuildStamp;
  readonly server: BuildStamp;
}

/**
 * The connected server whose build is newest among those newer than this app's screens, or null
 * when the app is current (or ahead, or either side is unstamped). Ordered by commit time, which
 * needs no git history on the device.
 */
export function findNewerServerBuild(
  app: BuildStamp | null,
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverBuild: BuildStamp | undefined;
  }>,
): BuildBehind | null {
  if (app === null) return null;
  const appTime = Date.parse(app.committedAt);
  if (Number.isNaN(appTime)) return null;
  let newest: BuildBehind | null = null;
  for (const environment of environments) {
    const server = environment.serverBuild;
    if (server === undefined || server.commit === app.commit) continue;
    const serverTime = Date.parse(server.committedAt);
    if (Number.isNaN(serverTime) || serverTime <= appTime) continue;
    if (newest !== null && serverTime <= Date.parse(newest.server.committedAt)) continue;
    newest = { environmentId: environment.environmentId, label: environment.label, app, server };
  }
  return newest;
}

export type BuildBehindPlatform = "mac" | "windows" | "other";

export function buildBehindPlatform(electronPlatform: string | undefined): BuildBehindPlatform {
  return electronPlatform === "darwin" ? "mac" : electronPlatform === "win32" ? "windows" : "other";
}

const shortCommit = (commit: string) => commit.slice(0, 9);
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/**
 * Where this device's own updater stands, as far as the behind notice cares:
 * - `none`: no update feed (a browser, or a Mac app installed without one), so the notice names
 *   the manual step;
 * - `pending`: the feed is on but offers nothing newer yet (the apps build starts after the
 *   server switches, so this is normal for a while);
 * - `downloading`: a newer build is on its way;
 * - `ready`: a newer build is downloaded and installs on restart or quit.
 */
export type AppUpdateStage = "none" | "pending" | "downloading" | "ready";

export function appUpdateStage(
  state: Pick<
    DesktopUpdateState,
    "enabled" | "status" | "downloadedVersion" | "errorContext"
  > | null,
): AppUpdateStage {
  if (state === null || !state.enabled || state.status === "disabled") return "none";
  if (state.downloadedVersion !== null) {
    // A failed install keeps its download; restarting tries it again.
    if (state.status === "downloaded") return "ready";
    if (
      state.status === "error" &&
      (state.errorContext === null || state.errorContext === "install")
    )
      return "ready";
  }
  if (state.status === "available" || state.status === "downloading") return "downloading";
  return "pending";
}

/**
 * How long the notice stays quiet while the newer build is still being published or downloaded.
 * Every server release leaves the apps behind for the few minutes their builds take, and nothing
 * the owner does speeds that up (Owner, 2026-11-24: "Why am I still seeing messages like this!?").
 * Past this, publishing is stuck and worth saying.
 */
export const BUILD_BEHIND_QUIET_MS = 2 * 60 * 60 * 1000;

/**
 * Whether to show the notice now. A build that is ready to install, or a device with no updater
 * (which needs a manual step), shows at once. While the updater is waiting or downloading it
 * shows only after the gap has lasted `BUILD_BEHIND_QUIET_MS` since this device first saw it.
 */
export function shouldShowBuildBehind(
  stage: AppUpdateStage,
  firstSeenAt: number | null,
  now: number,
): boolean {
  if (stage === "none" || stage === "ready") return true;
  return firstSeenAt !== null && now - firstSeenAt >= BUILD_BEHIND_QUIET_MS;
}

export interface BuildBehindText {
  readonly title: string;
  readonly description: string;
  /** Show the "Restart to update" button, which installs the downloaded build. */
  readonly canRestart: boolean;
}

/** What the owner reads: how far behind, and the one thing to do about it on this device. */
export function buildBehindText(
  behind: BuildBehind,
  platform: BuildBehindPlatform,
  stage: AppUpdateStage = "none",
): BuildBehindText {
  const gap = `This app was built from ${shortCommit(behind.app.commit)} (${day(
    behind.app.committedAt,
  )}); ${behind.label} runs ${shortCommit(behind.server.commit)} (${day(
    behind.server.committedAt,
  )}), so screens and fixes added since are missing here.`;
  const action =
    stage === "ready"
      ? "A newer build is ready. Restart to update now, or it installs the next time you quit CodeWrench."
      : stage === "downloading"
        ? "A newer build is downloading. It installs when you quit CodeWrench, or restart to update once it is ready."
        : stage === "pending"
          ? "The newer build is still being published. This app looks for it every few minutes, downloads it by itself and installs it when you quit."
          : platform === "mac"
            ? "Check for updates in the app. If none is offered, run scripts/codewrench-mac-update.sh on this Mac."
            : platform === "windows"
              ? "Check for updates in the app to install the newest Windows build."
              : "Reload, or update CodeWrench on this device.";
  return {
    title: stage === "ready" ? "Update Ready" : "This App Is Behind the Server",
    description: `${gap} ${action}`,
    canRestart: stage === "ready",
  };
}
