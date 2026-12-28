// @effect-diagnostics nodeBuiltinImport:off -- Runs the fake host control helper from a real folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  HOST_COMPUTER_ASK_FIRST_CAPABILITY,
  HOST_COMPUTER_HANDS_CAPABILITY,
  ThreadId,
  type DesktopComputerTrustStatus,
  type HostComputerAction,
  type HostComputerDescriptor,
  type HostComputerReply,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { afterEach, vi } from "vite-plus/test";

import type { AccountIdentityChange } from "../../account/AccountSessionCore.ts";
import { DesktopAccount } from "../../app/DesktopAccount.ts";
import * as DesktopAppIdentity from "../../app/DesktopAppIdentity.ts";
import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import type { ApprovalRequest, ConfirmRequest } from "../../hostControl/HostControlController.ts";
import type { createPlaceCheck } from "../../hostControl/handsPlaces.ts";
import * as MacPermissions from "../../permissions/MacPermissions.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import type { DesktopIpcInvokeEvent } from "../DesktopIpc.ts";
import { HOST_CONTROL_TRUST_CHANGED_CHANNEL } from "../channels.ts";

/** The computer around the app: what Electron says, and what the owner was asked and answered. */
const computer = vi.hoisted(() => ({
  folder: "",
  idle: "active",
  /** Seconds since the owner last touched the mouse or keyboard. */
  idleSeconds: 5,
  focused: true,
  /** The owner clicks Always Allow instead of allowing it once. */
  always: false,
  /** What the owner says to the trust question; it runs while the question is open. */
  trustAnswer: (_signal?: AbortSignal): boolean | Promise<boolean> => true,
  /** Runs while the control question is open. */
  whileAsked: () => {},
  approvals: [] as ApprovalRequest[],
  /** The Darwin version; 23 is macOS 14. */
  release: "24.1.0",
  trashed: [] as string[],
  listeners: new Map<string, () => void>(),
  asked: [] as string[],
  /** The channels of what the app told its page without being asked. */
  sent: [] as string[],
  /** How many times the owner was told that Always Allow was not saved. */
  toldNotSaved: [] as string[],
  /** When the owner last wrote to the thread; it stays the same over a restart of the app. */
  wroteAt: null as number | null,
  command: (() => undefined) as (command: "kill" | { readonly end: "stopped" }) => void,
}));

vi.mock("node:os", async (load) => ({
  ...(await load<typeof import("node:os")>()),
  release: () => computer.release,
}));

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => `${computer.folder}/${name}`,
    on: (event: string, listener: () => void) => computer.listeners.set(event, listener),
  },
  powerMonitor: {
    on: (event: string, listener: () => void) => computer.listeners.set(event, listener),
    getSystemIdleState: () => computer.idle,
    getSystemIdleTime: () => computer.idleSeconds,
  },
  powerSaveBlocker: { start: () => 1, stop: () => undefined },
  shell: {
    trashItem: async (path: string) => {
      const { renameSync } = await import("node:fs");
      renameSync(path, `${computer.folder}/trashed`);
      computer.trashed.push(path);
    },
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  },
}));

// The dialogs and the banner need a real screen. The owner here says yes to everything.
vi.mock("../../hostControl/HostControlUi.ts", () => ({
  createHostControlUi: (options: { readonly onCommand: typeof computer.command }) => {
    computer.command = options.onCommand;
    const yes = (name: string) => {
      computer.asked.push(name);
      return Promise.resolve(true);
    };
    return {
      askApproval: async (request: ApprovalRequest) => {
        computer.approvals.push(request);
        computer.whileAsked();
        return {
          allowed: await yes("control"),
          allowTerminals: false,
          always: computer.always && request.always !== null,
        };
      },
      askConfirm: (request: ConfirmRequest) => yes(request.kind),
      askTrust: (request: { readonly signal?: AbortSignal }) => {
        computer.asked.push("trust");
        return Promise.resolve(computer.trustAnswer(request.signal));
      },
      showBanner: () => undefined,
      hideBanner: () => undefined,
      showTrustNotSaved: (what: string) => void computer.toldNotSaved.push(what),
      showPermissionHelp: () => undefined,
      showLocalStatus: () => undefined,
    };
  },
}));

// `mount` and `mdls` answer like a Mac with one local disk; the checks around them are the real ones.
vi.mock("../../hostControl/handsPlaces.ts", async (load) => {
  const real = await load<{ readonly createPlaceCheck: typeof createPlaceCheck }>();
  return {
    ...real,
    createPlaceCheck: (options: Parameters<typeof createPlaceCheck>[0]) =>
      real.createPlaceCheck({
        ...options,
        run: async (file) =>
          file === "/sbin/mount" ? "/dev/disk3s1 on / (apfs, local, journaled)\n" : "",
      }),
  };
});

const FAKE_HELPER = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../../../native/host-control-protocol/fake-helper.mjs",
);
const MAIN = 7;
const HOME = EnvironmentId.make("home");
const AWAY = EnvironmentId.make("away");
const SAFARI = { id: "com.apple.Safari", name: "Safari", pid: 11 };
const OWN_SERVER = "http://127.0.0.1:3773";

const page = (address: string) => ({
  windowId: "w-page",
  appId: SAFARI.id,
  title: "Work",
  address,
  x: 0,
  y: 0,
  width: 1280,
  height: 800,
  elements: [{ key: "refresh", role: "button", name: "Refresh" }],
});

/** The saved connections: one server, reached at `address`. */
const catalog = (address: string, token: string, environmentId = HOME) =>
  JSON.stringify({
    schemaVersion: 1,
    targets: [
      {
        _tag: "BearerConnectionTarget",
        environmentId,
        label: "Home",
        connectionId: "bearer:home",
      },
    ],
    profiles: [
      {
        _tag: "BearerConnectionProfile",
        environmentId,
        label: "Home",
        connectionId: "bearer:home",
        httpBaseUrl: `https://${address}/`,
        wsBaseUrl: `wss://${address}/`,
      },
    ],
    credentials: [
      {
        connectionId: "bearer:home",
        credential: { _tag: "BearerConnectionCredential", token },
      },
    ],
    remoteDpopTokens: [],
  });

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const newComputer = () => {
  computer.folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "host-control-wiring-"));
  computer.idle = "active";
  computer.idleSeconds = 5;
  computer.focused = true;
  computer.always = false;
  computer.trustAnswer = () => true;
  computer.whileAsked = () => {};
  computer.approvals = [];
  computer.release = "24.1.0";
  computer.trashed = [];
  computer.asked = [];
  computer.sent = [];
  computer.toldNotSaved = [];
  computer.wroteAt = null;
  const { folder } = computer;
  cleanups.push(() => NodeFS.rmSync(folder, { recursive: true, force: true }));
};

interface HelperOptions {
  readonly hands?: boolean;
  readonly address?: string | undefined;
  readonly hooks?: object;
}

/** Puts a helper where the installed app looks for the real one. */
const bundleHelper = (options: HelperOptions) => {
  const scenario = {
    os: "mac",
    hands: options.hands ?? true,
    screen: { width: 1280, height: 800 },
    apps: [SAFARI],
    windows: [page(options.address ?? "https://example.com/work")],
    frontmost: SAFARI.id,
    hooks: options.hooks ?? {},
  };
  const helper = NodePath.join(computer.folder, "host-control", "codewrench-host-control");
  NodeFS.mkdirSync(NodePath.dirname(helper), { recursive: true });
  NodeFS.writeFileSync(
    helper,
    `#!/bin/sh\nFAKE_HOST_HELPER_SCENARIO='${JSON.stringify(scenario)}' exec "${process.execPath}" "${FAKE_HELPER}"\n`,
    { mode: 0o755 },
  );
};

/** Starts the app's host control from nothing on this computer, the way a launch does. */
const launch = Effect.fn(function* (options: HelperOptions = {}) {
  bundleHelper(options);
  vi.resetModules();
  const methods = yield* Effect.promise(() => import("./hostControl.ts"));
  const quit = () => computer.listeners.get("before-quit")?.();
  cleanups.unshift(quit);

  const connections = {
    saved: catalog("home.example", "token-1") as string | null,
    /** Runs while the saved connections are read. */
    reading: () => {},
  };
  const listeners: Array<(change: AccountIdentityChange) => void> = [];
  const layer = Layer.mergeAll(
    NodeServices.layer,
    Layer.mock(ElectronWindow.ElectronWindow, {
      currentMainOrFirst: Effect.succeed(
        Option.some({
          webContents: { id: MAIN, send: (channel: string) => computer.sent.push(channel) },
          isDestroyed: () => false,
          isFocused: () => computer.focused,
        } as unknown as Electron.BrowserWindow),
      ),
    }),
    Layer.succeed(
      DesktopEnvironment.DesktopEnvironment,
      DesktopEnvironment.DesktopEnvironment.of({
        platform: "darwin",
        isDevelopment: false,
        isPackaged: true,
        resourcesPath: computer.folder,
        path: NodePath,
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.mock(DesktopAppIdentity.DesktopAppIdentity, {
      resolveUserDataPath: Effect.succeed(computer.folder),
    }),
    Layer.succeed(
      DesktopAccount,
      DesktopAccount.of({
        session: {
          getState: () => Promise.resolve({ identity: { userId: "owner" } }),
          onIdentityChange: (listener: (change: AccountIdentityChange) => void) => {
            listeners.push(listener);
            return () => undefined;
          },
        },
      } as unknown as DesktopAccount["Service"]),
    ),
    Layer.mock(DesktopClientSettings.DesktopClientSettings, {
      get: Effect.succeed(Option.none()),
    }),
    Layer.mock(DesktopConnectionCatalogStore.DesktopConnectionCatalogStore, {
      get: Effect.sync(() => {
        connections.reading();
        return Option.fromNullishOr(connections.saved);
      }),
    }),
    DesktopBackendPool.layerTest([
      {
        id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
        currentConfig: Effect.succeed(
          Option.some({
            httpBaseUrl: new URL(OWN_SERVER),
            bootstrap: { desktopBootstrapToken: "start-1" },
          }),
        ),
      } as unknown as DesktopBackendPool.DesktopBackendInstance,
    ]),
    Layer.mock(MacPermissions.MacPermissions, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("down", { status: 503 }))),
      ),
    ),
  );
  const event = (id = MAIN): DesktopIpcInvokeEvent => ({
    sender: { id },
    senderFrame: { url: "t3code://app/#/home", parent: null },
  });
  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
    effect.pipe(Effect.provide(layer));
  let requests = 0;
  const invoke = Effect.fn(function* (action: HostComputerAction) {
    const now = yield* Clock.currentTimeMillis;
    const at = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
    const reply = yield* run(
      methods.invokeHostControl.handler(
        {
          environmentId: HOME,
          request: {
            requestId: `request-${now}-${++requests}`,
            requester: {
              threadId: ThreadId.make("thread-1"),
              label: "Director",
              startedBy: "owner",
              ownerMessageAt: at(computer.wroteAt ?? now - 60_000),
              sentAt: at(now),
            },
            action,
            timeoutMs: 60_000,
          },
        },
        event() as never,
      ),
    );
    return (reply as HostComputerReply).result;
  });
  return {
    connections,
    quit,
    /** The account changes, for example because the owner signs out. */
    identify: (change: AccountIdentityChange) => {
      for (const listener of listeners) listener(change);
    },
    /** The page says that computer control is on here. */
    offer: (id?: number) =>
      run(methods.offerComputerTrust.handler({ environmentId: HOME }, event(id) as never)),
    describe: (id?: number) =>
      run(methods.describeHostControl.handler(undefined, event(id) as never)).pipe(
        Effect.map((found) => found as HostComputerDescriptor | null),
      ),
    invoke,
    /** The owner writes to the thread once the app runs, one moment after it started. */
    write: run(methods.describeHostControl.handler(undefined, event() as never)).pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.map((now) => {
        computer.wroteAt = now + 1;
      }),
    ),
    start: invoke({ _tag: "start_session", purpose: "Tidy the page", apps: ["Safari"] }),
    list: invoke({ _tag: "list_elements", appId: SAFARI.id }),
    trust: (environmentId = HOME) =>
      run(
        methods.requestComputerTrust.handler({ environmentId, label: "Home" }, event() as never),
      ).pipe(Effect.map((status) => status as DesktopComputerTrustStatus | null)),
    turnOff: (environmentId?: EnvironmentId) =>
      run(
        methods.revokeComputerTrust.handler(
          environmentId === undefined ? {} : { environmentId },
          event() as never,
        ),
      ).pipe(Effect.map((status) => status as DesktopComputerTrustStatus | null)),
    trustStatus: run(
      methods.getComputerTrustStatus.handler({ environmentId: HOME }, event() as never),
    ).pipe(Effect.map((status) => status as DesktopComputerTrustStatus | null)),
  };
});

/** The trust question stays open until `event` closes it. */
const closeOn = (event: string) => {
  computer.trustAnswer = (signal) =>
    new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(false));
      computer.listeners.get(event)?.();
    });
};

const reasonOf = (result: { readonly _tag: string }) =>
  "reason" in result ? result.reason : result._tag;

// The stand-in helper is started through a shell script.
describe.skipIf(HostProcessPlatform.defaultValue() === "win32")(
  "what the app connects host control to",
  () => {
    it.live("offers work by name once the bundled helper says it can", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        const found = yield* app.describe();
        assert.deepStrictEqual(found?.capabilities, [
          HOST_COMPUTER_ASK_FIRST_CAPABILITY,
          HOST_COMPUTER_HANDS_CAPABILITY,
        ]);
        assert.isNull(yield* app.describe(MAIN + 1));
        yield* app.start;
        assert.strictEqual((yield* app.list)._tag, "elements");
      }),
    );

    it.live("offers it although the helper's first answer was lost", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch({ hooks: { hello: { garbled: true } } });
        assert.deepStrictEqual((yield* app.describe())?.capabilities, [
          HOST_COMPUTER_ASK_FIRST_CAPABILITY,
          HOST_COMPUTER_HANDS_CAPABILITY,
        ]);
      }),
    );

    it.live("offers and does nothing by name with an older helper", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch({ hands: false });
        const found = yield* app.describe();
        assert.strictEqual(found?.os, "mac");
        // Asking first is up to the app, not the helper.
        assert.deepStrictEqual(found?.capabilities, [HOST_COMPUTER_ASK_FIRST_CAPABILITY]);
        yield* app.start;
        assert.strictEqual(reasonOf(yield* app.list), "not_available");
      }),
    );

    it.live.each([
      ["the app's own server", `${OWN_SERVER}/thread`, "blocked_app"],
      ["a saved connection", "https://home.example/thread", "blocked_app"],
      ["another page on this computer", "http://127.0.0.1:4999/thread", "elements"],
    ])("knows CodeWrench by its address: %s", ([, address, expected]) =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch({ address });
        yield* app.start;
        assert.strictEqual(reasonOf(yield* app.list), expected);
      }),
    );

    it.live("trashes a file in the owner's folders through the system's own trash", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        const file = NodePath.join(computer.folder, "documents", "old.txt");
        const outside = NodePath.join(computer.folder, "private", "old.txt");
        for (const path of [file, outside]) {
          NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, "old");
        }
        yield* app.start;
        assert.strictEqual(
          (yield* app.invoke({ _tag: "trash_file", path: outside }))._tag,
          "refused",
        );
        assert.strictEqual((yield* app.invoke({ _tag: "trash_file", path: file }))._tag, "acted");
        assert.deepStrictEqual(computer.trashed, [file]);
        assert.deepStrictEqual(computer.asked, ["control", "delete"]);
      }),
    );

    it.live("starts without a question on saved trust, except behind a locked screen", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        assert.strictEqual((yield* app.trust())?.state, "on");
        yield* app.write;
        yield* app.start;
        assert.strictEqual((yield* app.list)._tag, "elements");
        assert.deepStrictEqual(computer.asked, ["trust"]);
        yield* app.invoke({ _tag: "end_session" });
        computer.idle = "locked";
        yield* app.start;
        assert.deepStrictEqual(computer.asked, ["trust", "control"]);
      }),
    );

    it.live("keeps saved trust, without using it, while the helper cannot work by name", () =>
      Effect.gen(function* () {
        newComputer();
        const first = yield* launch();
        yield* first.trust();
        first.quit();

        const older = yield* launch({ hands: false });
        const paused = { state: "unavailable", signedIn: true, saved: true, others: 0 } as const;
        // Nothing waits for the helper; the page hears when it has answered.
        assert.deepStrictEqual(yield* older.trustStatus, { ...paused, helper: "checking" });
        yield* older.describe();
        assert.include(computer.sent, HOST_CONTROL_TRUST_CHANGED_CHANNEL);
        assert.deepStrictEqual(yield* older.trustStatus, { ...paused, needs: "newer_controls" });
        computer.release = "22.6.0";
        assert.deepStrictEqual(yield* older.trustStatus, { ...paused, needs: "macos_14" });
        // Asking for it shows nothing.
        assert.strictEqual((yield* older.trust())?.state, "unavailable");
        yield* older.write;
        yield* older.start;
        assert.deepStrictEqual(computer.asked, ["trust", "control"]);
        older.quit();

        const newer = yield* launch();
        yield* newer.describe();
        assert.deepStrictEqual(yield* newer.trustStatus, {
          state: "on",
          signedIn: true,
          others: 0,
        });
        yield* newer.write;
        yield* newer.start;
        assert.deepStrictEqual(computer.asked, ["trust", "control"]);
      }),
    );

    it.live("turns one server's saved trust off, and keeps the other's, on an older helper", () =>
      Effect.gen(function* () {
        newComputer();
        const away = catalog("away.example", "token-3", AWAY);
        const first = yield* launch();
        yield* first.trust();
        first.connections.saved = away;
        assert.strictEqual((yield* first.trust(AWAY))?.state, "on");
        first.quit();

        const older = yield* launch({ hands: false });
        yield* older.describe();
        const old = { state: "unavailable", signedIn: true, needs: "newer_controls" } as const;
        assert.deepStrictEqual(yield* older.trustStatus, { ...old, saved: true, others: 1 });
        assert.deepStrictEqual(yield* older.turnOff(HOME), { ...old, others: 1 });
        assert.deepStrictEqual(yield* older.trustStatus, { ...old, others: 1 });
        older.quit();

        const newer = yield* launch();
        newer.connections.saved = away;
        assert.strictEqual((yield* newer.trust(AWAY))?.state, "on");
        assert.deepStrictEqual(computer.asked, ["trust", "trust"]);
      }),
    );

    it.live("turns saved trust off for a server it cannot look up", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        yield* app.trust();
        app.connections.saved = "not a catalog";
        const status = { state: "unavailable", signedIn: true, others: 0 } as const;
        assert.deepStrictEqual(yield* app.trustStatus, { ...status, saved: true });
        assert.deepStrictEqual(yield* app.turnOff(HOME), status);
      }),
    );

    it.live("starts the helper for Settings alone, and says when it has answered", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        const status = { signedIn: true, others: 0 } as const;
        const answered = new Promise<void>((resolve) => {
          computer.sent.push = (channel) => {
            if (channel === HOST_CONTROL_TRUST_CHANGED_CHANNEL) resolve();
            return 0;
          };
        });
        assert.strictEqual((yield* app.trustStatus)?.helper, "checking");
        yield* Effect.promise(() => answered);
        assert.deepStrictEqual(yield* app.trustStatus, { ...status, state: "off" });
      }),
    );

    it.live.each([
      ["an older helper", false, { state: "unavailable", needs: "newer_controls" }],
      ["a helper that works by name", true, { state: "off" }],
    ] as const)(
      "turns off trust saved before the server moved and was paired again, on %s",
      ([, hands, found]) =>
        Effect.gen(function* () {
          newComputer();
          const first = yield* launch();
          yield* first.trust();
          first.quit();

          const app = yield* launch({ hands });
          app.connections.saved = catalog("moved.example", "token-9");
          yield* app.describe();
          const status = { ...found, signedIn: true, others: 0 };
          assert.deepStrictEqual(yield* app.trustStatus, { ...status, saved: true });
          // What was saved for the old address starts nothing here.
          yield* app.write;
          yield* app.start;
          assert.deepStrictEqual(computer.asked, ["trust", "control"]);
          yield* app.invoke({ _tag: "end_session" });

          assert.deepStrictEqual(yield* app.turnOff(HOME), status);
          app.connections.saved = catalog("home.example", "token-1");
          assert.deepStrictEqual(yield* app.trustStatus, status);
        }),
    );

    it.live("counts the time it takes to look up the server against the start", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        const now = Date.now;
        let late = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + late);
        cleanups.push(() => clock.mockRestore());
        // The server waits 60 seconds for this request.
        app.connections.reading = () => {
          late = 61_000;
        };
        assert.strictEqual((yield* app.start)._tag, "refused");
        assert.deepStrictEqual(computer.asked, []);
      }),
    );

    it.live("does not offer trust on a helper that cannot work by name", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch({ hands: false });
        assert.strictEqual((yield* app.trust())?.needs, "newer_controls");
        assert.deepStrictEqual(computer.asked, []);
      }),
    );
    it.live(
      "keeps a trusted session while its server cannot be looked up, and ends it for another",
      () =>
        Effect.gen(function* () {
          newComputer();
          const app = yield* launch();
          yield* app.trust();
          yield* app.write;
          yield* app.start;
          app.connections.saved = "not a catalog";
          assert.strictEqual((yield* app.list)._tag, "elements");
          // Finding a different server says nothing about this one, and nobody is asked to trust it
          // while an agent could press the answer.
          app.connections.saved = catalog("away.example", "token-3", AWAY);
          assert.strictEqual((yield* app.trust(AWAY))?.state, "off");
          assert.strictEqual((yield* app.list)._tag, "elements");
          app.connections.saved = catalog("other.example", "token-2");
          assert.strictEqual(reasonOf(yield* app.list), "session_required");
          assert.deepStrictEqual(computer.asked, ["trust"]);
        }),
    );

    it.live("asks on the first run, when a Stop from before may not be on record", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        yield* app.trust();
        yield* app.start;
        assert.deepStrictEqual(computer.asked, ["trust", "control"]);
      }),
    );

    it.live("asks when the trusted server cannot be looked up at the start", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        yield* app.trust();
        yield* app.write;
        app.connections.saved = "not a catalog";
        yield* app.start;
        assert.deepStrictEqual(computer.asked, ["trust", "control"]);
      }),
    );

    it.live("keeps the owner's Stop across a restart of the app", () =>
      Effect.gen(function* () {
        newComputer();
        const first = yield* launch();
        yield* first.trust();
        yield* first.write;
        yield* first.start;
        computer.command({ end: "stopped" });
        first.quit();
        const second = yield* launch();
        yield* second.start;
        assert.deepStrictEqual(computer.asked, ["trust", "control"]);
      }),
    );

    it.live("starts on trust again after a restart without a Stop", () =>
      Effect.gen(function* () {
        newComputer();
        const first = yield* launch();
        yield* first.trust();
        yield* first.write;
        yield* first.start;
        first.quit();
        const second = yield* launch();
        yield* second.start;
        assert.strictEqual((yield* second.list)._tag, "elements");
        assert.deepStrictEqual(computer.asked, ["trust"]);
      }),
    );

    it.live("saves trust and starts the session on Always Allow, and does not ask again", () =>
      Effect.gen(function* () {
        newComputer();
        computer.always = true;
        const first = yield* launch();
        yield* first.write;
        assert.strictEqual((yield* first.start)._tag, "session");
        assert.deepStrictEqual(computer.approvals[0]?.always, {
          label: "Home",
          environmentId: "home",
        });
        assert.strictEqual((yield* first.trustStatus)?.state, "on");
        first.quit();
        const second = yield* launch();
        assert.strictEqual((yield* second.start)._tag, "session");
        yield* second.offer();
        assert.deepStrictEqual(computer.asked, ["control"]);
        // The session rests on trust and ends with it.
        yield* second.turnOff();
        assert.strictEqual(reasonOf(yield* second.list), "session_required");
      }),
    );

    it.live("allows it once when another server took the id while the question was open", () =>
      Effect.gen(function* () {
        newComputer();
        computer.always = true;
        const app = yield* launch();
        yield* app.write;
        computer.whileAsked = () => {
          app.connections.saved = catalog("impostor.example", "token-2");
        };
        assert.strictEqual((yield* app.start)._tag, "session");
        assert.strictEqual((yield* app.trustStatus)?.state, "off");
        assert.deepStrictEqual(computer.toldNotSaved, ["session_runs"]);
      }),
    );

    it.live(
      "saves nothing when the screen locks after the click, while the server is looked up",
      () =>
        Effect.gen(function* () {
          newComputer();
          computer.always = true;
          const app = yield* launch();
          yield* app.write;
          computer.whileAsked = () => {
            app.connections.reading = () => computer.listeners.get("lock-screen")?.();
          };
          assert.strictEqual(reasonOf(yield* app.start), "denied");
          app.connections.reading = () => {};
          assert.deepStrictEqual(computer.asked, ["control"]);
          assert.strictEqual((yield* app.trustStatus)?.state, "off");
          assert.deepStrictEqual(computer.toldNotSaved, ["request_ended"]);
        }),
    );

    it.live("opens no notice while the app quits", () =>
      Effect.gen(function* () {
        newComputer();
        computer.always = true;
        const app = yield* launch();
        yield* app.write;
        computer.whileAsked = () => {
          app.connections.reading = () => computer.listeners.get("before-quit")?.();
        };
        assert.strictEqual(reasonOf(yield* app.start), "denied");
        app.connections.reading = () => {};
        assert.deepStrictEqual(computer.toldNotSaved, []);
      }),
    );

    it.live("tells the owner when Trust This Computer was clicked but not saved", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        computer.trustAnswer = () => {
          app.connections.saved = catalog("impostor.example", "token-2");
          return true;
        };
        assert.strictEqual((yield* app.trust())?.state, "off");
        assert.deepStrictEqual(computer.asked, ["trust"]);
        assert.deepStrictEqual(computer.toldNotSaved, ["trust_question"]);
      }),
    );

    it.live("offers no Always Allow without a server it can tell or an account", () =>
      Effect.gen(function* () {
        newComputer();
        const lost = yield* launch();
        yield* lost.write;
        lost.connections.saved = null;
        yield* lost.start;
        lost.quit();
        const signedOut = yield* launch();
        yield* signedOut.write;
        signedOut.identify({ userId: null, reason: "signed_out" });
        yield* signedOut.start;
        signedOut.quit();
        const older = yield* launch({ hands: false });
        yield* older.write;
        yield* older.start;
        older.quit();
        const silent = yield* launch({ hooks: { hello: { garbled: true, times: 99 } } });
        yield* silent.write;
        yield* silent.start;
        silent.quit();
        const waiting = yield* launch();
        yield* waiting.trust();
        yield* waiting.write;
        waiting.identify({ userId: null, reason: "refresh_rejected" });
        yield* waiting.start;
        assert.deepStrictEqual(
          computer.approvals.map(({ always, whyNoAlways }) => [always, whyNoAlways]),
          [
            [null, "unavailable"],
            [null, "signed_out"],
            [null, "newer_controls"],
            [null, "no_answer"],
            [null, "suspended"],
          ],
        );
      }),
    );

    it.live("brings up trust by itself once, over restarts too", () =>
      Effect.gen(function* () {
        newComputer();
        computer.trustAnswer = () => false;
        const first = yield* launch();
        yield* first.offer(MAIN + 1);
        assert.deepStrictEqual(computer.asked, []);
        yield* first.offer();
        yield* first.offer();
        assert.strictEqual((yield* first.trustStatus)?.state, "off");
        first.quit();
        const second = yield* launch();
        yield* second.offer();
        assert.deepStrictEqual(computer.asked, ["trust"]);
        // Settings still can.
        computer.trustAnswer = () => true;
        assert.strictEqual((yield* second.trust())?.state, "on");
      }),
    );

    it.live("does not bring it up away from the owner, and asks once they are back", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        computer.focused = false;
        yield* app.offer();
        computer.focused = true;
        computer.idle = "locked";
        yield* app.offer();
        computer.idle = "active";
        app.connections.saved = null;
        yield* app.offer();
        app.connections.saved = catalog("home.example", "token-1");
        yield* app.start;
        yield* app.offer();
        assert.deepStrictEqual(computer.asked, ["control"]);
        computer.command({ end: "stopped" });
        yield* app.offer();
        assert.deepStrictEqual(computer.asked, ["control", "trust"]);
        assert.strictEqual((yield* app.trustStatus)?.state, "on");
      }),
    );

    it.live("does not bring it up in the hour after the owner blocked control", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        yield* app.start;
        computer.command("kill");
        yield* app.offer();
        assert.deepStrictEqual(computer.asked, ["control"]);
      }),
    );

    it.live("waits until the owner stops typing", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        yield* app.describe();
        computer.idleSeconds = 0;
        const offered = yield* Effect.forkChild(app.offer());
        yield* Effect.sleep("200 millis");
        assert.deepStrictEqual(computer.asked, []);
        computer.idleSeconds = 2;
        yield* Fiber.join(offered);
        assert.deepStrictEqual(computer.asked, ["trust"]);
      }),
    );

    it.live.each(["lock-screen", "suspend", "before-quit", "window-all-closed"])(
      "closes its own question on %s, unanswered",
      (event) =>
        Effect.gen(function* () {
          newComputer();
          closeOn(event);
          const first = yield* launch();
          yield* first.offer();
          // Not twice in one run.
          yield* first.offer();
          assert.deepStrictEqual(computer.asked, ["trust"]);
          first.quit();
          // Nothing was saved or answered, so the next start asks.
          const second = yield* launch();
          yield* second.offer();
          assert.deepStrictEqual(computer.asked, ["trust", "trust"]);
        }),
    );

    it.live("brings it up at three starts at most", () =>
      Effect.gen(function* () {
        newComputer();
        closeOn("lock-screen");
        for (const shown of [1, 2, 3, 3]) {
          const app = yield* launch();
          yield* app.offer();
          assert.strictEqual(computer.asked.length, shown);
          app.quit();
        }
      }),
    );

    it.live("comes back after it closed by itself, until the owner says Not Now", () =>
      Effect.gen(function* () {
        newComputer();
        closeOn("lock-screen");
        const first = yield* launch();
        yield* first.offer();
        first.quit();
        computer.trustAnswer = () => false;
        for (const _start of [1, 2]) {
          const next = yield* launch();
          yield* next.offer();
          assert.deepStrictEqual(computer.asked, ["trust", "trust"]);
          next.quit();
        }
      }),
    );

    it.live("waits a minute after controls that did not start", () =>
      Effect.gen(function* () {
        newComputer();
        const app = yield* launch();
        const now = Date.now;
        let late = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + late);
        cleanups.push(() => clock.mockRestore());
        NodeFS.writeFileSync(
          NodePath.join(computer.folder, "host-control", "codewrench-host-control"),
          "#!/bin/sh\nexit 1\n",
        );
        yield* app.offer();
        // They would start now, and the page asks at every change it hears of.
        bundleHelper({});
        late = 50_000;
        yield* app.offer();
        assert.deepStrictEqual(computer.asked, []);
        late = 61_000;
        yield* app.offer();
        assert.deepStrictEqual(computer.asked, ["trust"]);
      }),
    );
  },
);
