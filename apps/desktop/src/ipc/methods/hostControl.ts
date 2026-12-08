import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  DesktopHostControlDescribeResultSchema,
  DesktopHostControlInvokeInputSchema,
  HOST_COMPUTER_PROTOCOL_VERSION,
  HostComputerReply,
  type HostComputerDescriptor,
  type HostComputerOs,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopAppIdentity from "../../app/DesktopAppIdentity.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  createHostControlController,
  KILL_BLOCK_MS,
  type HostControlController,
} from "../../hostControl/HostControlController.ts";
import { createHostControlUi } from "../../hostControl/HostControlUi.ts";
import { startHostHelper } from "../../hostControl/HostHelperProcess.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../../permissions/MacPermission.ts";
import * as MacPermissions from "../../permissions/MacPermissions.ts";
import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class HostControlError extends Schema.TaggedError<HostControlError>()("HostControlError", {
  message: Schema.String,
}) {}

const HELPER_NAMES = {
  mac: "codewrench-host-control",
  windows: "codewrench-host-control.exe",
} as const;

const hostOs = (platform: string): HostComputerOs | null =>
  platform === "darwin" ? "mac" : platform === "win32" ? "windows" : null;

/** Packaged: next to the other bundled helpers in Resources. Dev: where each helper's build writes it. */
const findHelper = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const os = hostOs(environment.platform);
  if (os === null) return undefined;
  const name = HELPER_NAMES[os];
  const candidate = environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "host-control", name)
    : os === "mac"
      ? environment.path.join(environment.rootDir, "native/host-control-mac/build", name)
      : environment.path.join(environment.rootDir, "native/host-control-win/target/release", name);
  return (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ? candidate
    : undefined;
});

/** Only the main window drives this computer; preview and thread windows never register it. */
const fromMainWindow = Effect.fn(function* (event?: DesktopIpc.DesktopIpcInvokeEvent) {
  const windows = yield* ElectronWindow.ElectronWindow;
  const window = yield* windows.currentMainOrFirst;
  return !(!event || Option.isNone(window) || window.value.webContents.id !== event.sender.id);
});

/** A random id kept in the user data folder, so agents can name this computer across restarts. */
const deviceId = Effect.gen(function* () {
  const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const userData = Option.getOrUndefined(yield* identity.resolveUserDataPath.pipe(Effect.option));
  if (!userData) return NodeCrypto.randomUUID();
  const file = environment.path.join(userData, "host-control-device-id");
  const existing = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isSome(existing) && /^[0-9a-f-]{36}$/u.test(existing.value.trim())) {
    return existing.value.trim();
  }
  const created = NodeCrypto.randomUUID();
  yield* fs.writeFileString(file, created).pipe(Effect.ignore);
  return created;
});

interface HostControl {
  readonly descriptor: HostComputerDescriptor;
  readonly controller: HostControlController;
}
let hostControl: HostControl | undefined;

/** One controller for the whole app: one session on this computer at a time. */
const getHostControl = Effect.gen(function* () {
  if (hostControl) return hostControl;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const os = hostOs(environment.platform);
  const path = yield* findHelper;
  if (os === null || path === undefined) return undefined;
  const windows = yield* ElectronWindow.ElectronWindow;
  const permissions = yield* MacPermissions.MacPermissions;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const sendAudit = (payload: unknown) =>
    void runFork(
      windows.currentMainOrFirst.pipe(
        Effect.flatMap((window) =>
          Option.isSome(window)
            ? Effect.sync(() =>
                window.value.webContents.send(Channels.HOST_CONTROL_AUDIT_CHANNEL, payload),
              )
            : Effect.void,
        ),
      ),
    );
  const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const fs = yield* FileSystem.FileSystem;
  // The owner's one-hour block outlives the app: quitting must not undo it.
  const userData = Option.getOrUndefined(yield* identity.resolveUserDataPath.pipe(Effect.option));
  const blockFile = userData
    ? environment.path.join(userData, "host-control-blocked-until")
    : undefined;
  const savedBlock = blockFile
    ? Number(
        (yield* fs.readFileString(blockFile).pipe(Effect.option)).pipe(Option.getOrElse(() => "")),
      )
    : 0;
  const startedAt = yield* Clock.currentTimeMillis;
  let awake: number | undefined;
  let controller: HostControlController | undefined;
  const ui = createHostControlUi({
    os,
    onCommand: (command) => controller?.command(command),
    showPermissionHelp: (missing) => {
      const first = missing[0];
      if (!first) return;
      void runFork(
        Effect.gen(function* () {
          const owner = yield* windows.currentMainOrFirst;
          yield* Effect.promise(() =>
            Electron.shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[first]).catch(() => undefined),
          );
          yield* permissions.showHelper(first, Option.getOrNull(owner));
        }),
      );
    },
  });
  const created = createHostControlController({
    os,
    ui,
    startHelper: (callbacks) => startHostHelper({ path, ...callbacks }),
    onAudit: (environmentId, entries) => sendAudit({ environmentId, entries }),
    // A hand-edited far-future value cannot lock control out for longer than the hour.
    blockedUntil:
      Number.isFinite(savedBlock) && savedBlock > 0
        ? Math.min(savedBlock, startedAt + KILL_BLOCK_MS)
        : 0,
    onBlockedUntil: (until) => {
      if (blockFile) void runFork(fs.writeFileString(blockFile, String(until)).pipe(Effect.ignore));
    },
    // Display sleep and screen savers would lock the screen under the agent and end the session.
    keepAwake: (on) => {
      if (on && awake === undefined) {
        awake = Electron.powerSaveBlocker.start("prevent-display-sleep");
      } else if (!on && awake !== undefined) {
        Electron.powerSaveBlocker.stop(awake);
        awake = undefined;
      }
    },
    ownPids: [process.pid],
    ownAppIds: ["com.t3tools.t3code", "com.savagedigital.workbench.preview", "codewrench.exe"],
  });
  controller = created;
  // Quitting, locking the screen or sleeping ends any session at once.
  Electron.app.on("before-quit", () => created.close());
  // On a Mac the app keeps running with no window, but the agent's requests only arrive through
  // the main window, so the session would sit unseen with nobody to answer for it.
  Electron.app.on("window-all-closed", () => created.command({ end: "window_closed" }));
  Electron.powerMonitor.on("lock-screen", () => created.command({ end: "screen_locked" }));
  Electron.powerMonitor.on("suspend", () => created.command({ end: "screen_locked" }));
  hostControl = {
    descriptor: {
      deviceId: yield* deviceId,
      deviceName: NodeOS.hostname().replace(/\.local$/u, ""),
      os,
      protocol: HOST_COMPUTER_PROTOCOL_VERSION,
    },
    controller: created,
  };
  return hostControl;
});

export const describeHostControl = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_DESCRIBE_CHANNEL,
  payload: Schema.Undefined,
  result: DesktopHostControlDescribeResultSchema,
  handler: Effect.fn("desktop.ipc.hostControl.describe")(function* (_, event) {
    if (!(yield* fromMainWindow(event))) return null;
    return (yield* getHostControl)?.descriptor ?? null;
  }),
});

export const invokeHostControl = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_INVOKE_CHANNEL,
  payload: DesktopHostControlInvokeInputSchema,
  result: HostComputerReply,
  handler: Effect.fn("desktop.ipc.hostControl.invoke")(function* (
    { environmentId, request },
    event,
  ) {
    if (!(yield* fromMainWindow(event))) {
      return yield* new HostControlError({
        message: "Only the main CodeWrench window can control this computer.",
      });
    }
    const control = yield* getHostControl;
    if (!control) {
      return yield* new HostControlError({ message: "This computer cannot be controlled." });
    }
    return yield* Effect.promise(() => control.controller.handle(environmentId, request));
  }),
});
