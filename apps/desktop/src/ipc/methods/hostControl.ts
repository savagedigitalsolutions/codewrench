import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  DEFAULT_CLIENT_SETTINGS,
  DesktopComputerTrustInputSchema,
  DesktopComputerTrustRequestSchema,
  DesktopComputerTrustRevokeSchema,
  DesktopComputerTrustStatusSchema,
  DesktopHostControlDescribeResultSchema,
  DesktopHostControlInvokeInputSchema,
  DesktopLocalDirectorPermissionKind,
  DesktopLocalDirectorStatusSchema,
  HOST_COMPUTER_ASK_FIRST_CAPABILITY,
  HOST_COMPUTER_HANDS_CAPABILITY,
  HOST_COMPUTER_PROTOCOL_VERSION,
  HostComputerReply,
  type ClientSettings,
  type DesktopComputerTrustStatus,
  type DesktopLocalDirectorPermissionKind as LocalDirectorPermissionKind,
  type HostComputerDescriptor,
  type HostComputerOs,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import { DesktopAccount } from "../../app/DesktopAccount.ts";
import * as DesktopAppIdentity from "../../app/DesktopAppIdentity.ts";
import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  createComputerTrust,
  createTrustConsent,
  type ComputerTrust,
} from "../../hostControl/computerTrust.ts";
import { siteCommandHints } from "../../hostControl/editorResearch.ts";
import { HandsFiles } from "../../hostControl/handsFiles.ts";
import { createPlaceCheck } from "../../hostControl/handsPlaces.ts";
import { ownerFolders, savedOrigins } from "../../hostControl/ownPlaces.ts";
import {
  createHostControlController,
  KILL_BLOCK_MS,
  systemClock,
  type HostControlController,
  type LocalHostIdentity,
} from "../../hostControl/HostControlController.ts";
import {
  createHostControlUi,
  type LocalDirectorPermission,
} from "../../hostControl/HostControlUi.ts";
import { startHostHelper } from "../../hostControl/HostHelperProcess.ts";
import { createStopStore } from "../../hostControl/ownerStops.ts";
import { findServerBinding, type ServerBinding } from "../../hostControl/serverBinding.ts";
import { createTrustAsked } from "../../hostControl/trustAsked.ts";
import { createTrustedServers } from "../../hostControl/trustedServers.ts";
import {
  formatAcceleratorForDisplay,
  installEditorShortcut,
} from "../../hostControl/localEditorShortcut.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../../permissions/MacPermission.ts";
import * as MacPermissions from "../../permissions/MacPermissions.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import { toElectronAccelerator } from "../../snapShot/snapShot.ts";
import { transcribeEditorSamples } from "../../voice/localDictation.ts";
import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class HostControlError extends Schema.TaggedError<HostControlError>()("HostControlError", {
  message: Schema.String,
}) {}

const HELPER_NAMES = {
  mac: "codewrench-host-control",
  windows: "codewrench-host-control.exe",
} as const;

const MAC_MICROPHONE_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";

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

/**
 * Only the app's own page in the main window drives this computer: not a frame inside it, not a
 * page it was sent to, and not a preview or thread window.
 */
const fromMainWindow = Effect.fn(function* (event?: DesktopIpc.DesktopIpcInvokeEvent) {
  const windows = yield* ElectronWindow.ElectronWindow;
  const window = yield* windows.currentMainOrFirst;
  if (Option.isNone(window) || window.value.webContents.id !== event?.sender.id) return false;
  const frame = event.senderFrame;
  if (!frame || frame.parent !== null) return false;
  const { isDevelopment } = yield* DesktopEnvironment.DesktopEnvironment;
  return frame.url.startsWith(getDesktopUrl(isDevelopment));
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

/**
 * Registers CodeWrench with macOS TCC where needed, opens the matching System Settings pane,
 * and shows the side-by-side permission helper for Accessibility and Screen Recording.
 */
const openMacPermissionGuide = Effect.fn("desktop.hostControl.openMacPermissionGuide")(function* (
  kind: LocalDirectorPermissionKind,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "darwin") return;
  const windows = yield* ElectronWindow.ElectronWindow;
  const permissions = yield* MacPermissions.MacPermissions;

  if (kind === "microphone") {
    const status = Electron.systemPreferences.getMediaAccessStatus("microphone");
    if (status === "not-determined") {
      yield* Effect.promise(() =>
        Electron.systemPreferences.askForMediaAccess("microphone").catch(() => false),
      );
      return;
    }
    yield* Effect.promise(() =>
      Electron.shell.openExternal(MAC_MICROPHONE_SETTINGS_URL).catch(() => undefined),
    );
    return;
  }

  if (kind === "accessibility") {
    // Calling with `true` registers CodeWrench in macOS Accessibility settings if not listed yet.
    yield* Effect.sync(() => {
      try {
        Electron.systemPreferences.isTrustedAccessibilityClient(true);
      } catch {
        // Ignore non-mac or restricted environment errors.
      }
    });
  } else if (kind === "screen-recording") {
    if (Electron.systemPreferences.getMediaAccessStatus("screen") === "not-determined") {
      // Touching desktopCapturer once adds CodeWrench to the Screen Recording list in System Settings.
      yield* Effect.promise(() =>
        Electron.desktopCapturer
          .getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } })
          .catch(() => undefined),
      );
    }
  }

  const owner = yield* windows.currentMainOrFirst;
  yield* Effect.promise(() =>
    Electron.shell.openExternal(MAC_PERMISSION_SETTINGS_URLS[kind]).catch(() => undefined),
  );
  yield* permissions.showHelper(kind, Option.getOrNull(owner));
});

const readLivePermissions = (os: HostComputerOs | null) => {
  if (os !== "mac") {
    return { accessibility: true, screenRecording: true, microphone: true };
  }
  let accessibility = false;
  let screenRecording = false;
  let microphone = false;
  try {
    accessibility = Electron.systemPreferences.isTrustedAccessibilityClient(false);
  } catch {
    accessibility = false;
  }
  try {
    screenRecording = Electron.systemPreferences.getMediaAccessStatus("screen") === "granted";
  } catch {
    screenRecording = false;
  }
  try {
    microphone = Electron.systemPreferences.getMediaAccessStatus("microphone") === "granted";
  } catch {
    microphone = false;
  }
  return { accessibility, screenRecording, microphone };
};

interface HostControl {
  readonly descriptor: HostComputerDescriptor;
  readonly controller: HostControlController;
  readonly consent: ReturnType<typeof createTrustConsent>;
  /** Tells the page to read the trust status again. */
  readonly trustChanged: () => void;
  readonly ui: ReturnType<typeof createHostControlUi>;
  readonly setLocalIdentity: (value: LocalHostIdentity | null) => void;
  readonly openGuide: (kind: LocalDirectorPermissionKind) => void;
  readonly refreshOwnOrigins: Effect.Effect<void, never, Effect.Services<typeof readOwnOrigins>>;
}
let hostControl: HostControl | undefined;
let localDirectorShortcut: ReturnType<typeof installEditorShortcut> | undefined;
let localDirectorAccelerator: string | null = null;
let localDirectorEnvPinned = false;
let identityListenerRegistered = false;

let computerTrust:
  | {
      readonly trust: ComputerTrust;
      readonly asked: ReturnType<typeof createTrustAsked>;
      readonly servers: ReturnType<typeof createTrustedServers>;
      readonly deviceId: string;
    }
  | undefined;
const trustLock = Semaphore.makeUnsafe(1);

/**
 * Saved trust for this computer. Created at startup, before anything can be controlled, so an
 * explicit sign-out always reaches it.
 */
const getComputerTrust = trustLock.withPermits(1)(
  Effect.gen(function* () {
    if (computerTrust) return computerTrust;
    const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const { session } = yield* DesktopAccount;
    const directory = Option.getOrUndefined(
      yield* identity.resolveUserDataPath.pipe(Effect.option),
    );
    const device = yield* deviceId;
    const run = Effect.runPromiseWith(
      yield* Effect.context<Effect.Services<ReturnType<typeof findServerBinding>>>(),
    );
    const trust = createComputerTrust({
      directory,
      deviceId: device,
      encryption: Electron.safeStorage,
      onReduced: () => hostControl?.controller.trustReduced(),
    });
    // Listen first: a change that lands while the saved account loads is the newer truth.
    let changed = false;
    session.onIdentityChange((change) => {
      changed = true;
      trust.identityChanged(change);
      hostControl?.trustChanged();
    });
    const saved = yield* Effect.tryPromise(() => session.getState()).pipe(Effect.option);
    if (!changed && Option.isSome(saved)) trust.start(saved.value.identity?.userId ?? null);
    computerTrust = {
      trust,
      asked: createTrustAsked(
        directory && environment.path.join(directory, "computer-trust.asked"),
      ),
      deviceId: device,
      servers: createTrustedServers({
        trust,
        onChanged: () => hostControl?.controller.trustReduced(),
        lookUp: (environmentId) => run(findServerBinding(environmentId)),
        clock: systemClock,
      }),
    };
    return computerTrust;
  }),
);

/** Where CodeWrench itself is served, so an agent cannot work it through a browser. */
const readOwnOrigins = Effect.gen(function* () {
  const origins = new Set<string>();
  for (const instance of yield* (yield* DesktopBackendPool.DesktopBackendPool).list) {
    const config = yield* instance.currentConfig;
    if (Option.isSome(config)) origins.add(config.value.httpBaseUrl.origin);
  }
  const catalog = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
  const saved = yield* catalog.get.pipe(Effect.orElseSucceed(() => Option.none<string>()));
  if (Option.isSome(saved)) {
    for (const origin of savedOrigins(saved.value)) origins.add(origin);
  }
  return [...origins];
});

/**
 * Looks up which server `environmentId` stands for right now. The id comes from the page, so this
 * runs before anything that saved trust could decide; a session that rested on trust ends when
 * another server has taken the id.
 */
const identifyServer = Effect.fn("desktop.ipc.hostControl.identifyServer")(function* (
  environmentId: string,
) {
  const { servers } = yield* getComputerTrust;
  const server = yield* findServerBinding(environmentId);
  servers.lookedUp(environmentId, server);
  return server;
});

/** One controller for the whole app: one session on this computer at a time. */
const getHostControl = Effect.gen(function* () {
  if (hostControl) return hostControl;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const os = hostOs(environment.platform);
  const path = yield* findHelper;
  if (os === null || path === undefined) return undefined;
  const windows = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(
    yield* Effect.context<
      | DesktopEnvironment.DesktopEnvironment
      | ElectronWindow.ElectronWindow
      | MacPermissions.MacPermissions
    >(),
  );
  const send = (channel: string, payload?: unknown) =>
    void runFork(
      windows.currentMainOrFirst.pipe(
        Effect.flatMap((window) =>
          Option.isSome(window)
            ? Effect.sync(() => window.value.webContents.send(channel, payload))
            : Effect.void,
        ),
      ),
    );
  const openGuide = (kind: LocalDirectorPermissionKind) => {
    void runFork(openMacPermissionGuide(kind).pipe(Effect.ignore));
  };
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
      openGuide(first);
    },
    onLocalStatusAction: (action, state) => {
      if (action === "open-settings") {
        const first = state?.missing?.[0];
        if (first) openGuide(first);
      } else if (action === "retry") {
        void localDirectorShortcut?.activate();
      }
    },
  });
  const { trust, asked, servers, deviceId: localDevice } = yield* getComputerTrust;
  const trustChanged = () => send(Channels.HOST_CONTROL_TRUST_CHANGED_CHANNEL);
  let current: LocalHostIdentity | null = null;
  let ownOrigins: ReadonlyArray<string> = [];
  const refreshOwnOrigins = yield* Effect.cachedWithTTL(
    readOwnOrigins.pipe(
      Effect.tap((origins) =>
        Effect.sync(() => {
          ownOrigins = origins;
        }),
      ),
    ),
    "1 minute",
  );
  let quitting = false;
  const showTrustNotSaved: typeof ui.showTrustNotSaved = (what) => {
    // A window opened now would hold up the quit.
    if (!quitting) ui.showTrustNotSaved(what);
  };
  const folders = ownerFolders(os, (name) => Electron.app.getPath(name));
  const scope = () => folders;
  const created = createHostControlController({
    localIdentity: () => current,
    onLocalStop: () => localDirectorShortcut?.stop(),
    // Nobody can see the banner or press Esc behind a locked screen.
    trusted: (environmentId, use) =>
      servers.covers(environmentId, use) &&
      Electron.powerMonitor.getSystemIdleState(1) !== "locked",
    questionOpen: () => consent.asking(),
    offerTrust: (environmentId) => {
      if (!created.hasHands()) return trustObstacle().needs ?? "no_answer";
      const offer = consent.offer(servers.latest(environmentId));
      if (offer === null || typeof offer === "string") return offer;
      return {
        label: offer.label,
        environmentId: offer.environmentId,
        accept: async (stillAsked) => {
          // Whoever has the id now: it may have changed hands while the question was open.
          const found = await servers.identify(environmentId);
          if (!stillAsked() || !offer.accept(found)) return false;
          trustChanged();
          return true;
        },
      };
    },
    executablePath: async (pid) => {
      const window = await (await controller!.localHelper()).request({ op: "frontmost" });
      return window.app?.pid === pid ? (window.app.executable ?? null) : null;
    },
    os,
    ui: { ...ui, showTrustNotSaved },
    startHelper: (callbacks) => startHostHelper({ path, ...callbacks }),
    onAudit: (environmentId, entries) =>
      send(Channels.HOST_CONTROL_AUDIT_CHANNEL, { environmentId, entries }),
    onHandsChanged: trustChanged,
    // A hand-edited far-future value cannot lock control out for longer than the hour.
    blockedUntil:
      Number.isFinite(savedBlock) && savedBlock > 0
        ? Math.min(savedBlock, startedAt + KILL_BLOCK_MS)
        : 0,
    ...(userData
      ? { stopStore: createStopStore(environment.path.join(userData, "host-control-stops")) }
      : {}),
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
    files: new HandsFiles({
      scope,
      trash: (item) => Electron.shell.trashItem(item),
      checkPlace: createPlaceCheck({ scope }),
    }),
    ownHosts: () => ownOrigins,
    ownPids: [process.pid],
    ownAppIds: ["com.t3tools.t3code", "com.savagedigital.workbench.preview", "codewrench.exe"],
  });
  controller = created;
  const consent = createTrustConsent({
    trust,
    asked,
    identify: servers.identify,
    inUse: () => created.snapshot().state !== "none",
    counts: created.hasHands,
    ask: ui.askTrust,
    notSaved: () => showTrustNotSaved("trust_question"),
  });
  // Quitting, locking the screen or sleeping ends any session at once.
  Electron.app.on("before-quit", () => {
    quitting = true;
    created.close();
    trustOffer?.abort();
  });
  // On a Mac the app keeps running with no window, but the agent's requests only arrive through
  // the main window, so the session would sit unseen with nobody to answer for it.
  Electron.app.on("window-all-closed", () => {
    created.command({ end: "window_closed" });
    trustOffer?.abort();
  });
  const away = () => {
    created.command({ end: "screen_locked" });
    trustOffer?.abort();
  };
  Electron.powerMonitor.on("lock-screen", away);
  Electron.powerMonitor.on("suspend", away);
  hostControl = {
    descriptor: {
      deviceId: localDevice,
      deviceName: NodeOS.hostname().replace(/\.local$/u, ""),
      os,
      protocol: HOST_COMPUTER_PROTOCOL_VERSION,
    },
    controller: created,
    consent,
    trustChanged,
    refreshOwnOrigins: refreshOwnOrigins.pipe(Effect.asVoid),
    ui,
    setLocalIdentity: (value) => {
      current = value;
    },
    openGuide,
  };
  return hostControl;
});

const disposeLocalDirectorShortcut = () => {
  localDirectorShortcut?.dispose();
  localDirectorShortcut = undefined;
  localDirectorAccelerator = null;
  localDirectorEnvPinned = false;
  hostControl?.ui.showLocalStatus(null);
};

const applyLocalDirectorSettings = Effect.fn("desktop.hostControl.applyLocalDirectorSettings")(
  function* (settings: ClientSettings) {
    const envEnabled = process.env.CODEWRENCH_LOCAL_EDITOR_TRIAL === "1";
    const enabled = settings.localDirectorEnabled || envEnabled;
    if (!enabled) {
      disposeLocalDirectorShortcut();
      return;
    }

    const accelerator = toElectronAccelerator(settings.localDirectorShortcut);
    if (
      localDirectorShortcut &&
      localDirectorAccelerator === accelerator &&
      localDirectorEnvPinned === envEnabled
    ) {
      return;
    }

    const control = yield* getHostControl;
    if (!control) {
      disposeLocalDirectorShortcut();
      return;
    }

    disposeLocalDirectorShortcut();

    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
    const account = yield* DesktopAccount;
    const userData = Option.getOrUndefined(yield* identity.resolveUserDataPath.pipe(Effect.option));
    const run = Effect.runPromiseWith(
      yield* Effect.context<Effect.Services<ReturnType<typeof transcribeEditorSamples>>>(),
    );
    const os = control.descriptor.os;
    const bundled =
      environment.isPackaged && os === "windows"
        ? environment.path.join(environment.resourcesPath, "dictation")
        : undefined;

    localDirectorShortcut = installEditorShortcut({
      controller: control.controller,
      deviceId: control.descriptor.deviceId,
      ...(userData ? { userDataDirectory: userData } : {}),
      owner: account.session.activeLocalOwner,
      identify: control.setLocalIdentity,
      shortcut: accelerator,
      shortcutLabel: formatAcceleratorForDisplay(accelerator, os === "mac"),
      extraShortcuts: envEnabled ? ["CommandOrControl+Alt+Shift+F9"] : [],
      checkPermissions: async () => {
        if (os !== "mac") return [];
        const missing: LocalDirectorPermission[] = [];
        try {
          const helper = await control.controller.localHelper();
          const helperPerms = await helper.request({ op: "permissions" });
          if (helperPerms.accessibility === false) missing.push("accessibility");
          if (helperPerms.screenRecording === false) missing.push("screen-recording");
        } catch {
          const live = readLivePermissions(os);
          if (!live.accessibility) missing.push("accessibility");
          if (!live.screenRecording) missing.push("screen-recording");
        }
        const micStatus = Electron.systemPreferences.getMediaAccessStatus("microphone");
        if (micStatus !== "granted") missing.push("microphone");
        return missing;
      },
      openPermissionHelp: (missing) => {
        const first = missing[0];
        if (first) control.openGuide(first);
      },
      onStatus: (status) => control.ui.showLocalStatus(status),
      onPhase: (phase) => control.ui.setLocalPhase(phase),
      transcribe: (samples, signal, kind) =>
        run(
          transcribeEditorSamples(samples, {
            hints: siteCommandHints,
            ...(kind ? { kind } : {}),
            ...(userData ? { userDataDirectory: userData } : {}),
            ...(bundled ? { bundledToolsDirectory: bundled } : {}),
          }),
          { signal },
        ),
      read: control.ui.readLocalTurn,
      readStream: control.ui.readLocalStream,
      onPreview: (preview) => control.ui.setLocalPreview(preview.text),
      onPreviewClear: () => control.ui.setLocalPreview(null),
    });

    if (localDirectorShortcut) {
      localDirectorAccelerator = accelerator;
      localDirectorEnvPinned = envEnabled;
      if (!identityListenerRegistered) {
        identityListenerRegistered = true;
        const unsubscribe = account.session.onIdentityChange(() => {
          localDirectorShortcut?.revoke();
        });
        Electron.app.once("before-quit", () => {
          unsubscribe();
          identityListenerRegistered = false;
        });
      }
    }
  },
);

export const configureLocalDirector = (settings: ClientSettings) =>
  applyLocalDirectorSettings(settings).pipe(Effect.ignore);

export const registerLocalDirector = Effect.gen(function* () {
  yield* getComputerTrust.pipe(Effect.ignore);
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const saved = Option.getOrElse(yield* clientSettings.get, () => DEFAULT_CLIENT_SETTINGS);
  yield* applyLocalDirectorSettings(saved);
}).pipe(Effect.ignore);

export const describeHostControl = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_DESCRIBE_CHANNEL,
  payload: Schema.Undefined,
  result: DesktopHostControlDescribeResultSchema,
  handler: Effect.fn("desktop.ipc.hostControl.describe")(function* (_, event) {
    if (!(yield* fromMainWindow(event))) return null;
    const control = yield* getHostControl;
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    const saved = Option.getOrElse(yield* clientSettings.get, () => DEFAULT_CLIENT_SETTINGS);
    yield* applyLocalDirectorSettings(saved).pipe(Effect.ignore);
    if (!control) return null;
    yield* control.refreshOwnOrigins;
    // Only the running helper knows whether it can work named elements.
    const hands = yield* Effect.promise(() => control.controller.canUseHands());
    return {
      ...control.descriptor,
      capabilities: [
        HOST_COMPUTER_ASK_FIRST_CAPABILITY,
        ...(hands ? [HOST_COMPUTER_HANDS_CAPABILITY] : []),
      ],
    };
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
    const arrivedAt = yield* Clock.currentTimeMillis;
    const control = yield* getHostControl;
    if (!control) {
      return yield* new HostControlError({ message: "This computer cannot be controlled." });
    }
    yield* control.refreshOwnOrigins;
    const { trust } = yield* getComputerTrust;
    // Trust, or the offer of it in the question, needs to know which server this is.
    if (trust.has(environmentId) || request.action._tag === "start_session")
      yield* identifyServer(environmentId);
    // The server's time limit runs during these look-ups too.
    const timeoutMs = Math.max(
      0,
      request.timeoutMs - ((yield* Clock.currentTimeMillis) - arrivedAt),
    );
    return yield* Effect.promise(() =>
      control.controller.handle(environmentId, { ...request, timeoutMs }),
    );
  }),
});

export const getLocalDirectorStatus = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_LOCAL_STATUS_CHANNEL,
  payload: Schema.Undefined,
  result: DesktopLocalDirectorStatusSchema,
  handler: Effect.fn("desktop.ipc.hostControl.getLocalDirectorStatus")(function* (_, event) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const os = hostOs(environment.platform);
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    const saved = Option.getOrElse(yield* clientSettings.get, () => DEFAULT_CLIENT_SETTINGS);
    const envEnabled = process.env.CODEWRENCH_LOCAL_EDITOR_TRIAL === "1";
    const enabled = saved.localDirectorEnabled || envEnabled;
    const accelerator = toElectronAccelerator(saved.localDirectorShortcut);
    const shortcutLabel = formatAcceleratorForDisplay(accelerator, os === "mac");
    const helperPath = yield* findHelper;
    const supported = os !== null && helperPath !== undefined;

    if (!(yield* fromMainWindow(event))) {
      return {
        supported: false,
        enabled: false,
        active: false,
        shortcutRegistered: false,
        shortcutLabel,
        os,
        permissions: { accessibility: false, screenRecording: false, microphone: false },
      };
    }

    const permissions = readLivePermissions(os);
    return {
      supported,
      enabled,
      active: localDirectorShortcut?.isActive() ?? false,
      shortcutRegistered: Boolean(localDirectorShortcut),
      shortcutLabel,
      os,
      permissions,
    };
  }),
});

export const openLocalDirectorPermission = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_LOCAL_OPEN_PERMISSION_CHANNEL,
  payload: DesktopLocalDirectorPermissionKind,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hostControl.openLocalDirectorPermission")(
    function* (kind, event) {
      if (!(yield* fromMainWindow(event))) return;
      yield* openMacPermissionGuide(kind);
    },
  ),
});

export const startLocalDirector = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_LOCAL_START_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hostControl.startLocalDirector")(function* (_, event) {
    if (!(yield* fromMainWindow(event))) return;
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    const saved = Option.getOrElse(yield* clientSettings.get, () => DEFAULT_CLIENT_SETTINGS);
    if (!saved.localDirectorEnabled && process.env.CODEWRENCH_LOCAL_EDITOR_TRIAL !== "1") return;
    yield* applyLocalDirectorSettings(saved);
    if (localDirectorShortcut) {
      void localDirectorShortcut.activate();
    }
  }),
});

export const revokeLocalDirectorTrust = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_LOCAL_REVOKE_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hostControl.revokeLocalDirectorTrust")(function* (_, event) {
    if (!(yield* fromMainWindow(event))) return;
    localDirectorShortcut?.revoke();
  }),
});

/** Why the helper cannot use trust, or why that is not known yet. */
const trustObstacle = (): Pick<DesktopComputerTrustStatus, "needs" | "helper"> => {
  // The helper works by name from macOS 14, which is Darwin 23.
  if (hostControl?.descriptor.os === "mac" && Number.parseInt(NodeOS.release(), 10) < 23) {
    return { needs: "macos_14" };
  }
  const hands = hostControl?.controller.handsState() ?? "not_running";
  return hands === "none" || hands === "ready" ? { needs: "newer_controls" } : { helper: hands };
};

/** Answers from what is known now: until the helper said what it can do, trust does not count. */
const trustStatus = (
  trust: ComputerTrust,
  environmentId: string | undefined,
  server: ServerBinding | null,
): DesktopComputerTrustStatus => {
  const signedIn = trust.account() !== null;
  const state = trust.state(server);
  const usable = state === "on" || state === "suspended";
  // A server that cannot be looked up, or that moved and was paired again, is still known by the id
  // its trust was saved under. That lets the owner remove it and nothing else.
  const saved = usable || (environmentId !== undefined && trust.has(environmentId));
  const others = Math.max(0, trust.count() - (saved ? 1 : 0));
  const unused = saved ? { saved } : {};
  if (!hostControl?.controller.hasHands()) {
    return { state: "unavailable", signedIn, ...unused, others, ...trustObstacle() };
  }
  return {
    state,
    signedIn,
    ...(usable ? {} : unused),
    others,
    ...(state === "off" && hostControl.consent.coolingDown() ? { coolingDown: true } : {}),
  };
};

export const getComputerTrustStatus = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_TRUST_STATUS_CHANNEL,
  payload: DesktopComputerTrustInputSchema,
  result: Schema.NullOr(DesktopComputerTrustStatusSchema),
  handler: Effect.fn("desktop.ipc.hostControl.getComputerTrust")(function* (input, event) {
    if (!(yield* fromMainWindow(event))) return null;
    const control = yield* getHostControl;
    if (!control) return null;
    const { trust } = yield* getComputerTrust;
    // Never waits for the helper: the page hears about it when its answer changes this one.
    control.controller.readHands();
    const server = yield* identifyServer(input.environmentId);
    return trustStatus(trust, input.environmentId, server);
  }),
});

/** Puts the consent question on this computer's screen. The page's call grants nothing itself. */
export const requestComputerTrust = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_TRUST_REQUEST_CHANNEL,
  payload: DesktopComputerTrustRequestSchema,
  result: Schema.NullOr(DesktopComputerTrustStatusSchema),
  handler: Effect.fn("desktop.ipc.hostControl.requestComputerTrust")(function* (input, event) {
    if (!(yield* fromMainWindow(event))) return null;
    const control = yield* getHostControl;
    if (!control) return null;
    const { trust } = yield* getComputerTrust;
    yield* Effect.promise(() => control.controller.canUseHands());
    const server = yield* identifyServer(input.environmentId);
    yield* Effect.promise(() =>
      control.consent.request({ label: input.label, server }).catch(() => undefined),
    );
    // Whoever has the id now: it may have changed hands while the question was open.
    const now = yield* identifyServer(input.environmentId);
    return trustStatus(trust, input.environmentId, now);
  }),
});

/** How long the app's own question stays before it closes unanswered. */
const TRUST_OFFER_MS = 120_000;
/** After controls that did not start: the page may ask again at every change it hears of. */
const TRUST_OFFER_PAUSE_MS = 60_000;
/** Set while the app looks for a moment to bring up trust by itself, or is asking. */
let trustOffer: AbortController | undefined;
let trustOfferPausedUntil = 0;

/**
 * Brings up the trust question by itself, until the owner answered it for this account and server or
 * saw it three times. The page tells only that computer control is on here; whether to ask, and the
 * answer, are decided in this process.
 */
export const offerComputerTrust = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_TRUST_OFFER_CHANNEL,
  payload: DesktopComputerTrustInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hostControl.offerComputerTrust")(function* (input, event) {
    if (!(yield* fromMainWindow(event))) return;
    const window = yield* (yield* ElectronWindow.ElectronWindow).currentMainOrFirst;
    const control = yield* getHostControl;
    if (!control || Option.isNone(window)) return;
    const { controller, consent } = control;
    const ready = () =>
      !window.value.isDestroyed() &&
      window.value.isFocused() &&
      Electron.powerMonitor.getSystemIdleState(1) !== "locked" &&
      controller.snapshot().blockedUntil <= systemClock.now() &&
      !(localDirectorShortcut?.isActive() ?? false);
    if (trustOffer || systemClock.now() < trustOfferPausedUntil) return;
    if (!ready() || !consent.due(input.environmentId)) return;
    const offer = new AbortController();
    trustOffer = offer;
    yield* Effect.gen(function* () {
      if (!(yield* Effect.promise(() => controller.canUseHands()))) {
        trustOfferPausedUntil = systemClock.now() + TRUST_OFFER_PAUSE_MS;
        return;
      }
      // Someone is here but not typing: a key meant for the page must not answer the question.
      const calm = () => {
        const idle = Electron.powerMonitor.getSystemIdleTime();
        return idle >= 2 && idle < 60;
      };
      for (let tries = 0; !calm(); tries += 1) {
        if (tries >= 60 || offer.signal.aborted || !ready()) return;
        yield* Effect.sleep("500 millis");
      }
      const server = yield* identifyServer(input.environmentId);
      const shown = yield* Effect.promise(() =>
        consent
          .offerOnce({
            server,
            ready: () => !offer.signal.aborted && ready() && calm(),
            signal: AbortSignal.any([offer.signal, AbortSignal.timeout(TRUST_OFFER_MS)]),
          })
          .catch(() => false),
      );
      if (shown) control.trustChanged();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          trustOffer = undefined;
        }),
      ),
    );
  }),
});

export const revokeComputerTrust = DesktopIpc.makeIpcMethod({
  channel: Channels.HOST_CONTROL_TRUST_REVOKE_CHANNEL,
  payload: DesktopComputerTrustRevokeSchema,
  result: Schema.NullOr(DesktopComputerTrustStatusSchema),
  handler: Effect.fn("desktop.ipc.hostControl.revokeComputerTrust")(function* (input, event) {
    if (!(yield* fromMainWindow(event))) return null;
    const { trust } = yield* getComputerTrust;
    if (!trust.revoke(input.environmentId)) {
      return yield* new HostControlError({
        message: "Trust is off now, but the saved copy could not be removed. Try again.",
      });
    }
    return trustStatus(
      trust,
      input.environmentId,
      input.environmentId === undefined ? null : yield* identifyServer(input.environmentId),
    );
  }),
});
