// @effect-diagnostics nodeBuiltinImport:off -- Runs the fake host control helper as a real child process.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EnvironmentId,
  ThreadId,
  type HostComputerAction,
  type HostComputerReply,
  type HostComputerRequest,
  type HostComputerRequester,
  type HostControlAuditEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { beginEditorSession } from "./localEditor.ts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createHostControlController,
  HELPER_REST_MS,
  KILL_BLOCK_MS,
  MAX_PAUSE_MS,
  OWNER_QUIET_MS,
  YIELD_WAIT_MS,
  type ApprovalRequest,
  type BannerState,
  type HandsState,
  type HostControlClock,
  type HostControlControllerOptions,
  type LocalHostAction,
  type TrustNotSaved,
} from "./HostControlController.ts";
import {
  HostHelperError,
  startHostHelper,
  type HelperChild,
  type HostHelper,
} from "./HostHelperProcess.ts";

const FAKE_HELPER = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../../native/host-control-protocol/fake-helper.mjs",
);

const SAFARI = { id: "com.apple.Safari", name: "Safari", pid: 11 };
const MAIL = { id: "com.apple.mail", name: "Mail", pid: 12 };
const TERMINAL = { id: "com.apple.Terminal", name: "Terminal", pid: 13 };
const BASE_SCENARIO = {
  os: "mac",
  screen: { width: 2560, height: 1600 },
  apps: [SAFARI, MAIL, TERMINAL],
  // Front to back: Mail's window sits over the right half of Safari's.
  windows: [
    { appId: MAIL.id, title: "Inbox", x: 1280, y: 0, width: 1280, height: 1600 },
    { appId: SAFARI.id, title: "Docs", x: 0, y: 0, width: 2560, height: 1600 },
  ],
  frontmost: SAFARI.id,
};
const HANDS_SCENARIO = { ...BASE_SCENARIO, hands: true };

interface Spawned {
  readonly kill: () => void;
  /** Settles after the controller has seen the helper exit: its listener was added later. */
  readonly closed: Promise<void>;
}

const spawnFake =
  (scenario: object, spawned: Spawned[], env: Record<string, string> = {}) =>
  (path: string): HelperChild => {
    const child = NodeChildProcess.spawn(process.execPath, [path], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, FAKE_HOST_HELPER_SCENARIO: JSON.stringify(scenario), ...env },
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    spawned.push({ kill: () => child.kill(), closed });
    child.stdin.on("error", () => undefined);
    child.stdout.setEncoding("utf8");
    return {
      onStdout: (listener) => child.stdout.on("data", listener),
      onExit: (listener) => child.on("close", listener),
      onError: (listener) => child.on("error", listener),
      writeLine: (line) => child.stdin.write(`${line}\n`),
      kill: () => child.kill(),
    };
  };

function fakeClock() {
  let now = Date.parse("2026-10-30T12:00:00Z");
  const timers = new Map<number, { at: number; callback: () => void }>();
  let next = 1;
  const clock: HostControlClock = {
    now: () => now,
    monotonic: () => now,
    setTimeout: (callback, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    sleep: async () => undefined,
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at <= now) {
        timers.delete(id);
        timer.callback();
      }
    }
  };
  /** The computer slept: time went by, and no timer has run yet. */
  const sleepThrough = (ms: number) => {
    now += ms;
  };
  return { clock, advance, sleepThrough };
}

const environmentId = EnvironmentId.make("environment-test");
const director: HostComputerRequester = {
  threadId: ThreadId.make("thread-director"),
  label: "Director",
};
/** The same thread, in a run the owner started. */
const ownerRun: HostComputerRequester = {
  ...director,
  startedBy: "owner",
  ownerMessageAt: "2026-10-30T11:59:00.000Z",
};
/** The owner's own spoken command, sent for the Director's thread. */
const spoken: HostComputerRequester = { ...ownerRun, byVoice: true };
/** The owner's run after they wrote to it again, `seconds` after the test clock's start. */
const wroteAgain = (seconds: number): HostComputerRequester => ({
  ...ownerRun,
  ownerMessageAt: DateTime.formatIso(
    DateTime.add(DateTime.makeUnsafe("2026-10-30T12:00:00Z"), { seconds }),
  ),
});
const other = { threadId: ThreadId.make("thread-other"), label: "Skill Scraper" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(
  options: {
    readonly host?: Pick<HostControlControllerOptions, "os" | "localIdentity" | "executablePath">;
    readonly beforeWatch?: () => Promise<void>;
    readonly trusted?: HostControlControllerOptions["trusted"];
    readonly questionOpen?: HostControlControllerOptions["questionOpen"];
    readonly offerTrust?: HostControlControllerOptions["offerTrust"];
    readonly beforeRequest?: (op: string) => void | Promise<void>;
    /** The helper has done it, but its answer is not here yet. */
    readonly afterRequest?: (op: string) => void | Promise<void>;
    readonly sleep?: HostControlClock["sleep"];
    /** What the helper is like; a function is asked again each time one starts. */
    readonly scenario?: object | (() => object);
    readonly approve?: (
      request: ApprovalRequest,
    ) =>
      | { allowed: boolean; allowTerminals: boolean }
      | Promise<{ allowed: boolean; allowTerminals: boolean }>;
    /** The owner's answer to every single action that needs one. */
    readonly confirm?: boolean;
    readonly env?: Record<string, string>;
    readonly blockedUntil?: number;
    readonly stopStore?: HostControlControllerOptions["stopStore"];
  } = {},
) {
  const spawned: Spawned[] = [];
  // Saved trust only counts on a helper that can work by name.
  const base = options.trusted ? HANDS_SCENARIO : BASE_SCENARIO;
  const scenario = () =>
    typeof options.scenario === "function" ? options.scenario() : (options.scenario ?? base);
  const { clock, advance, sleepThrough } = fakeClock();
  const approvals: ApprovalRequest[] = [];
  const banners: Array<BannerState | "hidden"> = [];
  const unsolicited: HostControlAuditEntry[] = [];
  const permissionHelp: string[][] = [];
  /** How many times the owner was told that Always Allow was not saved. */
  const told = { notSaved: [] as TrustNotSaved[] };
  const awake: boolean[] = [];
  const bannerListeners: Array<() => void> = [];
  const blocks: number[] = [];
  const handsListeners = new Set<() => void>();
  let helper: HostHelper | undefined;
  let counter = 0;
  const controller = createHostControlController({
    os: "mac",
    ...options.host,
    clock: options.sleep ? { ...clock, sleep: options.sleep } : clock,
    keepAwake: (on) => awake.push(on),
    onBlockedUntil: (until) => blocks.push(until),
    onHandsChanged: () => handsListeners.forEach((listener) => listener()),
    ...(options.trusted ? { trusted: options.trusted } : {}),
    ...(options.questionOpen ? { questionOpen: options.questionOpen } : {}),
    ...(options.offerTrust ? { offerTrust: options.offerTrust } : {}),
    ...(options.blockedUntil === undefined ? {} : { blockedUntil: options.blockedUntil }),
    ...(options.stopStore ? { stopStore: options.stopStore } : {}),
    randomId: () => `id-${++counter}`,
    ownPids: [process.pid],
    ui: {
      askApproval: async (request) => {
        approvals.push(request);
        return options.approve?.(request) ?? { allowed: true, allowTerminals: false };
      },
      askConfirm: async () => options.confirm ?? false,
      showBanner: (state) => {
        banners.push(state);
        for (const listener of bannerListeners.splice(0)) listener();
      },
      hideBanner: () => banners.push("hidden"),
      showTrustNotSaved: (what) => void told.notSaved.push(what),
      showPermissionHelp: (missing) => permissionHelp.push([...missing]),
    },
    onAudit: (_environment, entries) => unsolicited.push(...entries),
    startHelper: async (callbacks) => {
      helper = await startHostHelper({
        path: FAKE_HELPER,
        spawn: spawnFake(scenario(), spawned, options.env),
        ...callbacks,
      });
      const started = helper;
      return {
        ...started,
        request: async (request, timeoutMs) => {
          await options.beforeRequest?.(request.op);
          if (request.op === "watch" && "on" in request && request.on && options.beforeWatch)
            await options.beforeWatch();
          const result = await started.request(request, timeoutMs);
          await options.afterRequest?.(request.op);
          return result;
        },
      };
    },
  });
  cleanups.push(() => controller.close());
  let request = 0;
  const send = (
    action: HostComputerAction,
    requester = director,
    environment = environmentId,
    extra: Partial<HostComputerRequest> = {},
  ): Promise<HostComputerReply> =>
    controller.handle(environment, {
      requestId: `host-${++request}`,
      requester,
      action,
      timeoutMs: 120_000,
      ...extra,
    });
  const owner = (input: object) =>
    // The fake helper's test-only op stands in for the owner touching the mouse or keyboard.
    (helper!.request as (message: object) => Promise<unknown>)({ op: "__owner", input });
  const log = async () =>
    (
      (await (helper!.request as (message: object) => Promise<unknown>)({ op: "__log" })) as {
        log: Array<{ input?: unknown; capture?: unknown; watch?: boolean }>;
      }
    ).log;
  const inputs = async () => (await log()).flatMap((line) => (line.input ? [line.input] : []));
  const captures = async () =>
    (await log()).flatMap((line) => (line.capture ? [line.capture] : []));
  const start = (requester = director, environment = environmentId) =>
    send(
      { _tag: "start_session", purpose: "Fill in the shared doc", apps: ["Safari"] },
      // A server that keeps the same time as this computer, unless the test says otherwise.
      { sentAt: DateTime.formatIso(DateTime.makeUnsafe(clock.now())), ...requester },
      environment,
    );
  /** The owner stops, and control has come back once this settles. */
  const quiet = async () => {
    const shown = new Promise<void>((resolve) => bannerListeners.push(resolve));
    advance(OWNER_QUIET_MS);
    await shown;
  };
  /** The owner switches to another app without the controller being told. */
  const bring = (appId: string) => helper!.request({ op: "activateApp", pid: 1, appId });
  return {
    controller,
    clock,
    send,
    start,
    quiet,
    bring,
    owner,
    log,
    inputs,
    captures,
    approvals,
    banners,
    unsolicited,
    permissionHelp,
    told,
    awake,
    blocks,
    advance,
    sleepThrough,
    spawned,
    /** Resolves once the controller reports `wanted`, without asking it anything. */
    handsBecome: (wanted: HandsState) =>
      new Promise<void>((resolve) => {
        const listener = () => {
          if (controller.handsState() !== wanted) return;
          handsListeners.delete(listener);
          resolve();
        };
        handsListeners.add(listener);
        listener();
      }),
  };
}

describe("host control sessions", () => {
  it("refuses screen actions until the owner approves a session", async () => {
    const t = setup();
    const reply = await t.send({ _tag: "screenshot" });
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "session_required" });
    expect(t.approvals).toHaveLength(0);
  });

  it("records a declined session and drives nothing", async () => {
    const t = setup({ approve: () => ({ allowed: false, allowTerminals: false }) });
    const reply = await t.start();
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(reply.audit.map((line) => line.kind)).toEqual(["session_requested", "session_denied"]);
    expect(t.approvals[0]).toMatchObject({
      requesterLabel: "Director",
      apps: ["Safari"],
      minutes: 15,
    });
    expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({
      reason: "session_required",
    });
    expect(await t.inputs()).toEqual([]);
  });

  it("shows only the approved apps and clicks where the agent pointed, in screen units", async () => {
    const t = setup();
    const started = await t.start();
    expect(started.result).toMatchObject({
      _tag: "session",
      state: "active",
      yours: true,
      apps: ["Safari"],
    });
    expect(started.audit.map((line) => line.kind)).toEqual([
      "session_requested",
      "session_approved",
    ]);
    expect(t.banners.at(-1)).toMatchObject({ phase: "active", requesterLabel: "Director" });

    const shot = await t.send({ _tag: "screenshot" });
    expect(shot.result).toMatchObject({ _tag: "done", screenshot: { width: 1280, height: 800 } });
    expect(shot.audit[0]?.screenshotSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(await t.captures()).toEqual([[SAFARI.id]]);

    const click = await t.send({ _tag: "left_click", at: { x: 100, y: 50 } });
    expect(click.result).toMatchObject({ _tag: "done", frontmostApp: "Safari" });
    expect(click.audit[0]).toMatchObject({
      kind: "action",
      action: "left_click",
      x: 200,
      y: 100,
      app: "Safari",
    });
    expect(await t.inputs()).toEqual([
      { type: "move", x: 200, y: 100 },
      { type: "button", button: "left", action: "click", x: 200, y: 100 },
    ]);

    const typed = await t.send({ _tag: "type", text: "secret words" });
    expect(typed.result).toMatchObject({ _tag: "done" });
    // The audit keeps the length of typed text, never the text.
    expect(JSON.stringify(typed.audit)).not.toContain("secret");
    expect(typed.audit[0]?.detail).toBe("sent 12 characters");
  });

  it("refuses a click that would land on a blocked app, and sends nothing", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    const reply = await t.send({ _tag: "left_click", at: { x: 1000, y: 100 } });
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "blocked_app" });
    expect(reply.audit[0]).toMatchObject({ kind: "action_refused", app: "Mail" });
    expect(await t.inputs()).toEqual([]);
  });

  it("refuses typing while a blocked app is in front", async () => {
    const t = setup({ scenario: { ...BASE_SCENARIO, frontmost: MAIL.id } });
    await t.start();
    const reply = await t.send({ _tag: "type", text: "hello" });
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "blocked_app" });
    expect(await t.inputs()).toEqual([]);
  });

  it("never asks the owner about an app that is always blocked", async () => {
    const t = setup();
    const reply = await t.send({ _tag: "start_session", purpose: "Answer emails", apps: ["Mail"] });
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "blocked_app" });
    expect(t.approvals).toHaveLength(0);
  });

  it("leaves blocked apps out of list_apps", async () => {
    const t = setup();
    const reply = await t.send({ _tag: "list_apps" });
    expect(reply.result).toMatchObject({
      _tag: "apps",
      apps: [{ id: SAFARI.id, name: "Safari" }],
    });
  });

  it("tells spoken commands which app is in front, unless that one is blocked", async () => {
    const open = setup({ scenario: { ...BASE_SCENARIO, frontmost: SAFARI.id } });
    expect((await open.send({ _tag: "list_apps" }, spoken)).result).toMatchObject({
      front: SAFARI.id,
    });
    const blocked = setup({ scenario: { ...BASE_SCENARIO, frontmost: MAIL.id } });
    expect((await blocked.send({ _tag: "list_apps" }, spoken)).result).not.toHaveProperty("front");
  });

  it("tells spoken commands which window is in front when they ask for it", async () => {
    const asked: string[] = [];
    const world = (frontmost: string) =>
      setup({
        beforeRequest: (op) => void asked.push(op),
        scenario: {
          ...HANDS_SCENARIO,
          frontmost,
          windows: [
            { windowId: "behind", appId: MAIL.id, x: 0, y: 0, width: 400, height: 300 },
            {
              windowId: "small",
              appId: SAFARI.id,
              x: 0,
              y: 0,
              width: 400,
              height: 300,
              minimized: true,
            },
            { windowId: "seen", appId: SAFARI.id, x: 0, y: 0, width: 400, height: 300 },
          ],
        },
      });
    const look = async (
      frontmost: string,
      requester: HostComputerRequester,
      extra: Partial<HostComputerRequest>,
    ) => (await world(frontmost).send({ _tag: "list_apps" }, requester, undefined, extra)).result;
    const wanted = { frontWindow: true } as const;
    expect(await look(SAFARI.id, spoken, wanted)).toMatchObject({ frontWindow: "seen" });
    asked.length = 0;
    expect(await look(MAIL.id, spoken, wanted)).not.toHaveProperty("frontWindow");
    expect(await look(SAFARI.id, spoken, {})).not.toHaveProperty("frontWindow");
    expect(await look(SAFARI.id, ownerRun, wanted)).not.toHaveProperty("frontWindow");
    expect(asked).toContain("apps");
    expect(asked).not.toContain("windows");
  });

  it("neither tells an agent which app is in front nor looks for it", async () => {
    const asked: string[] = [];
    const t = setup({
      beforeRequest: (op) => void asked.push(op),
      scenario: { ...BASE_SCENARIO, frontmost: SAFARI.id },
    });
    expect((await t.send({ _tag: "list_apps" }, ownerRun)).result).not.toHaveProperty("front");
    expect(asked).toContain("apps");
    expect(asked).not.toContain("frontmost");
  });

  it("tells spoken commands when the agent of their own thread has the computer", async () => {
    const t = setup({});
    await t.start(ownerRun);
    const status = async (requester: HostComputerRequester) =>
      (await t.send({ _tag: "session_status" }, requester)).result;
    expect(await status(spoken)).toMatchObject({ yours: false, sameThread: true, apps: [] });
    expect(await status(ownerRun)).not.toHaveProperty("sameThread");
    expect(await status(other)).not.toHaveProperty("sameThread");
    // The owner's Stop ends it, and then the computer is free for the next spoken command.
    await t.send({ _tag: "end_session" }, spoken, environmentId, { ownerStop: true });
    expect(await status(spoken)).toMatchObject({ state: "none" });
    expect((await t.start(spoken)).result).toMatchObject({ state: "active", yours: true });
    expect(await status(ownerRun)).toMatchObject({ yours: false });
    expect(await status(ownerRun)).not.toHaveProperty("sameThread");
  });

  it("keeps the session of spoken commands and that of an agent in the same thread apart", async () => {
    const t = setup({ trusted: () => true });
    expect((await t.start(spoken)).result).toMatchObject({ state: "active", yours: true });
    expect((await t.send({ _tag: "session_status" }, ownerRun)).result).toMatchObject({
      yours: false,
    });
    expect((await t.send({ _tag: "screenshot" }, ownerRun)).result).toMatchObject({
      _tag: "refused",
    });
    await t.send({ _tag: "end_session" }, ownerRun);
    expect(t.controller.snapshot().state).toBe("active");
    await t.send({ _tag: "end_session" }, spoken);
    expect(t.controller.snapshot().state).toBe("none");

    await t.start(ownerRun);
    expect((await t.send({ _tag: "screenshot" }, spoken)).result).toMatchObject({
      _tag: "refused",
    });
    // The owner's own Stop does not ask whose it is.
    await t.send({ _tag: "end_session" }, spoken, environmentId, { ownerStop: true });
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("offers a terminal only behind the owner's checkbox", async () => {
    const t = setup({ approve: () => ({ allowed: true, allowTerminals: false }) });
    const reply = await t.send({
      _tag: "start_session",
      purpose: "Run tests",
      apps: ["Safari", "Terminal"],
    });
    expect(t.approvals[0]?.offerTerminals).toBe(true);
    expect(reply.result).toMatchObject({ _tag: "session", apps: ["Safari"] });
  });

  it.each([
    [{ id: "com.microsoft.VSCode", name: "Code", pid: 71 }, true],
    [{ id: "com.termius-dmg.mac", name: "Termius", pid: 72 }, true],
    [{ id: "dev.warp.Warp-Preview", name: "WarpPreview", pid: 73 }, true],
    [{ id: "com.keepersecurity.passwordmanager", name: "Keeper", pid: 74 }, false],
  ])("hides %j, and offers it only when the owner may tick it", async (app, offered) => {
    const t = setup({
      scenario: { ...BASE_SCENARIO, apps: [SAFARI, app] },
      approve: () => ({ allowed: true, allowTerminals: false }),
    });
    expect((await t.send({ _tag: "list_apps" })).result).toMatchObject({
      _tag: "apps",
      apps: [{ id: SAFARI.id, name: "Safari" }],
    });
    const reply = await t.send({
      _tag: "start_session",
      purpose: "Run tests",
      apps: ["Safari", app.name],
    });
    expect(t.approvals[0]?.offerTerminals ?? false).toBe(offered);
    expect(reply.result).toMatchObject({ _tag: "session", apps: ["Safari"] });
  });

  it("lets one agent at a time hold the computer", async () => {
    const t = setup();
    await t.start();
    expect((await t.send({ _tag: "screenshot" }, other)).result).toMatchObject({ reason: "busy" });
    expect(
      (await t.send({ _tag: "start_session", purpose: "x", apps: ["Safari"] }, other)).result,
    ).toMatchObject({
      reason: "busy",
    });
    expect((await t.send({ _tag: "end_session" }, other)).result).toMatchObject({
      yours: false,
      state: "active",
    });
  });

  it("reserves one approval before checking permissions, even for simultaneous starts", async () => {
    const t = setup();
    const [first, second] = await Promise.all([t.start(), t.start()]);
    expect(t.approvals).toHaveLength(1);
    expect(first.result).toMatchObject({ state: "active", yours: true });
    expect(second.result).toMatchObject({ reason: "busy" });
    expect((await t.start()).result).toMatchObject({ state: "active", yours: true });
    expect(t.approvals).toHaveLength(1);
  });

  it("cancels a pending start on screen lock before it can prompt or drive", async () => {
    const t = setup();
    const pending = t.start();
    t.controller.command({ end: "screen_locked" });
    expect((await pending).result).toMatchObject({ reason: "denied" });
    expect(t.approvals).toHaveLength(0);
    expect(t.banners).toHaveLength(0);
    expect(t.controller.snapshot().state).toBe("none");
    expect((await t.start()).result).toMatchObject({ state: "active" });
  });

  it("keeps a cancelled start from clearing the next approval", async () => {
    const t = setup();
    const stale = t.start();
    t.controller.command("stop");
    const next = t.send({ _tag: "start_session", purpose: "Edit", apps: ["Safari"] }, other);
    expect((await stale).result).toMatchObject({ reason: "denied" });
    expect((await next).result).toMatchObject({ state: "active", yours: true });
    expect(t.approvals.map((request) => request.requesterLabel)).toEqual([other.label]);
  });

  it("scopes approval, actions and ending a session to the original environment and thread", async () => {
    const t = setup();
    const elsewhere = (action: HostComputerAction) =>
      t.send(action, director, EnvironmentId.make("another-environment"));
    const pending = t.start();
    expect((await elsewhere({ _tag: "session_status" })).result).toMatchObject({
      state: "asking",
      yours: false,
    });
    await pending;
    expect((await elsewhere({ _tag: "session_status" })).result).toMatchObject({
      state: "active",
      yours: false,
      apps: [],
    });
    expect(
      (await elsewhere({ _tag: "start_session", purpose: "Edit", apps: ["Safari"] })).result,
    ).toMatchObject({ reason: "busy" });
    expect((await elsewhere({ _tag: "screenshot" })).result).toMatchObject({ reason: "busy" });
    expect((await elsewhere({ _tag: "type", text: "test" })).result).toMatchObject({
      reason: "busy",
    });
    expect((await elsewhere({ _tag: "end_session" })).result).toMatchObject({
      yours: false,
      state: "active",
    });
    expect(await t.inputs()).toEqual([]);
    expect(await t.captures()).toEqual([]);
    expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({ _tag: "done" });
    expect(t.approvals).toHaveLength(1);
  });

  it("waits for the input watch and ignores a late failure after Stop and a fresh start", async () => {
    const watching = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    let first = true;
    const t = setup({
      beforeWatch: async () => {
        if (!first) return;
        first = false;
        watching.resolve();
        await blocked.promise;
      },
    });
    const pending = t.start();
    await watching.promise;
    const early = await t.send({ _tag: "type", text: "too soon" });
    t.controller.command("stop");
    const next = await t.start();
    blocked.reject(new Error("Watch failed"));
    expect((await pending).result).toMatchObject({ reason: "not_available" });
    expect(next.result).toMatchObject({ state: "active" });
    expect(t.controller.snapshot().state).toBe("active");
    expect(early.result).toMatchObject({ reason: "busy" });
    expect(await t.inputs()).toEqual([]);
  });

  it.each([154, 453])(
    "lets small pointer motion settle %i ms after Allow before permitting remote work",
    async (delay) => {
      const t = setup({
        sleep: async (ms) => {
          t.advance(delay);
          await t.owner({ kind: "mouse", dx: 12, dy: 0 });
          expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({ reason: "busy" });
          expect((await t.send({ _tag: "type", text: "early" })).result).toMatchObject({
            reason: "busy",
          });
          t.advance(ms - delay);
        },
      });
      expect((await t.start()).result).toMatchObject({ state: "active" });
      expect(t.clock.now()).toBe(Date.parse("2026-10-30T12:00:00Z") + 650);
      expect(await t.inputs()).toEqual([]);
      expect(await t.captures()).toEqual([]);
      expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({ _tag: "done" });
      await t.owner({ kind: "mouse", dx: 9, dy: 0 });
      expect(t.controller.snapshot().state).toBe("yielding");
    },
  );

  it.each([
    { kind: "key", key: "other", modifiers: [] },
    { kind: "button" },
    { kind: "mouse", dx: 40, dy: 0 },
  ])("yields immediately to fresh $kind input during approval handoff", async (input) => {
    const t = setup({
      sleep: async () => {
        await t.owner(input);
        expect(t.banners.at(-1)).toMatchObject({ phase: "yielding" });
      },
    });
    expect((await t.start()).result).toMatchObject({ state: "paused" });
    expect(t.unsolicited.at(-1)).toMatchObject({
      kind: "session_paused",
      detail: "owner_input:" + input.kind,
    });
    const early = t.send({ _tag: "type", text: "early" });
    t.advance(YIELD_WAIT_MS);
    expect((await early).result).toMatchObject({ reason: "human_in_control" });
    expect(await t.inputs()).toEqual([]);
  });

  it("counts cumulative motion and does not release control into continued movement", async () => {
    const t = setup({
      sleep: async () => {
        t.advance(440);
        await t.owner({ kind: "mouse", dx: 10, dy: 0 });
        t.advance(110);
        await t.owner({ kind: "mouse", dx: -3, dy: 0 });
        t.advance(100);
      },
    });
    expect((await t.start()).result).toMatchObject({ state: "paused" });
    expect(await t.inputs()).toEqual([]);
  });

  it.each([
    { modifiers: [], reason: "escape" },
    { modifiers: ["shift", "meta"], reason: "kill_switch" },
  ])("keeps $reason live during handoff", async ({ modifiers, reason }) => {
    const t = setup({
      sleep: async () => {
        await t.owner({ kind: "key", key: "escape", modifiers });
      },
    });
    expect((await t.start()).result).toMatchObject({ reason: "denied" });
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail: reason });
    expect(t.controller.snapshot().state).toBe("none");
    expect(await t.inputs()).toEqual([]);
  });

  it("does not arm a stopped session or disturb its replacement after handoff", async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    const t = setup({
      sleep: async () => {
        if (!first) return;
        first = false;
        waiting.resolve();
        await release.promise;
      },
    });
    const old = t.start();
    await waiting.promise;
    t.controller.command("stop");
    const next = await t.send(
      { _tag: "start_session", purpose: "New request", apps: ["Safari"] },
      other,
    );
    release.resolve();
    expect((await old).result).toMatchObject({ reason: "denied" });
    expect(next.result).toMatchObject({ state: "active", yours: true });
    expect((await t.send({ _tag: "session_status" }, other)).result).toMatchObject({
      state: "active",
      yours: true,
    });
    expect(await t.inputs()).toEqual([]);
  });

  it("pauses on cumulative movement even before the approval button has settled", async () => {
    const t = setup({
      sleep: async () => {
        await t.owner({ kind: "mouse", dx: 17, dy: 0 });
        await t.owner({ kind: "mouse", dx: -17, dy: 0 });
      },
    });
    expect((await t.start()).result).toMatchObject({ state: "paused" });
    expect(await t.inputs()).toEqual([]);
  });

  it("yields when the owner moves the mouse more than a few pixels", async () => {
    const t = setup();
    await t.start();
    await t.owner({ kind: "mouse", dx: 3, dy: 3 });
    expect(t.controller.snapshot().state).toBe("active");
    await t.owner({ kind: "mouse", dx: 6, dy: 4 });
    expect(t.controller.snapshot().state).toBe("yielding");
    expect(t.unsolicited).toMatchObject([{ kind: "session_paused", detail: "owner_input:mouse" }]);
  });

  it("asks for a new screenshot after an explicit pause and resume", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    t.controller.command("pause");
    expect((await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result).toMatchObject({
      reason: "session_paused",
    });
    t.controller.command("resume");
    expect((await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result).toMatchObject({
      reason: "invalid_action",
    });
    await t.send({ _tag: "screenshot" });
    expect((await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result).toMatchObject({
      _tag: "done",
    });
  });

  it("does not count the time the owner kept it paused", async () => {
    const t = setup();
    await t.send({ _tag: "start_session", purpose: "x", apps: ["Safari"], minutes: 2 });
    t.controller.command("pause");
    t.advance(10 * 60_000);
    expect(t.controller.snapshot().state).toBe("paused");
    t.controller.command("resume");
    t.advance(60_000);
    expect(t.controller.snapshot().state).toBe("active");
    t.advance(60_000);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ detail: "expired" });
  });

  it("keeps the remaining active time after the old pause deadline passes", async () => {
    const t = setup();
    await t.start();
    t.controller.command("pause");
    t.advance(10_000);
    t.controller.command("resume");
    t.advance(MAX_PAUSE_MS - 10_000);
    expect(t.controller.snapshot().state).toBe("active");
    t.advance(10_000);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ detail: "expired" });
  });

  it("does not expire a later session at an earlier session's pause deadline", async () => {
    const t = setup();
    await t.start();
    t.controller.command("pause");
    t.advance(3_000);
    t.controller.command("resume");
    await t.send({ _tag: "end_session" });
    t.advance(MAX_PAUSE_MS - 23_000);
    await t.send({
      _tag: "start_session",
      purpose: "Check the page",
      apps: ["Safari"],
      minutes: 5,
    });
    t.advance(20_000);
    expect(t.controller.snapshot().state).toBe("active");
    t.advance(5 * 60_000 - 20_000);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ detail: "expired" });
  });

  it("lets the owner's hand leave the mouse after Resume without pausing again", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    t.controller.command("pause");
    t.controller.command("resume");
    await t.owner({ kind: "mouse", dx: 30, dy: 0 });
    expect(t.controller.snapshot().state).toBe("active");
    t.advance(2_001);
    await t.owner({ kind: "mouse", dx: 30, dy: 0 });
    expect(t.controller.snapshot().state).toBe("yielding");
  });

  it.each([{ kind: "key", key: "other", modifiers: [] }, { kind: "button" }])(
    "yields to a fresh $kind immediately after Resume",
    async (input) => {
      const t = setup();
      await t.start();
      t.controller.command("pause");
      t.controller.command("resume");
      await t.owner(input);
      expect(t.banners.at(-1)).toMatchObject({ phase: "yielding", pausedBecause: "owner_input" });
      const typed = t.send({ _tag: "type", text: "no" });
      t.advance(YIELD_WAIT_MS);
      expect((await typed).result).toMatchObject({ reason: "human_in_control" });
      expect(await t.inputs()).toEqual([]);
    },
  );

  it("does not revive queued typing when the owner pauses and resumes", async () => {
    const t = setup();
    await t.start();
    const queued = t.send({ _tag: "type", text: "stale" });
    t.controller.command("pause");
    t.controller.command("resume");
    expect((await queued).result).toMatchObject({ reason: "human_in_control" });
    expect(await t.inputs()).toEqual([]);
    expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({
      note: expect.stringContaining("new screenshot"),
    });
    expect((await t.send({ _tag: "type", text: "fresh" })).result).toMatchObject({ _tag: "done" });
    expect(await t.inputs()).toEqual([{ type: "text", text: "fresh" }]);
  });

  it("stops long Mac typing when the owner takes over after one native text event", async () => {
    const t = setup({ scenario: { ...BASE_SCENARIO, ownerAfterInput: { kind: "button" } } });
    await t.start();
    const prefix = "12345678901234567890";
    const result = await t.send({ _tag: "type", text: prefix + "do not send" });
    expect(result.result).toMatchObject({ reason: "human_in_control" });
    expect(await t.inputs()).toEqual([{ type: "text", text: prefix }]);
    expect(JSON.stringify(result.audit)).not.toContain(prefix);
  });

  it("stops typing when a different approved app comes forward between chunks", async () => {
    const notes = { id: "com.apple.Notes", name: "Notes", pid: 14 };
    const t = setup({
      scenario: {
        ...BASE_SCENARIO,
        apps: [SAFARI, notes],
        frontmostAfterInput: notes.id,
      },
    });
    await t.send({ _tag: "start_session", purpose: "x", apps: ["Safari", "Notes"] });
    const prefix = "12345678901234567890";
    const result = await t.send({ _tag: "type", text: prefix + "private" });
    // Part of it is there, so the server has to keep this and not let it be typed again.
    expect(result.result).toMatchObject({ reason: "not_available" });
    expect(result.result).not.toHaveProperty("nothingDone");
    expect(await t.inputs()).toEqual([{ type: "text", text: prefix }]);
  });

  it("keeps graphemes intact across Mac input events and records one outcome", async () => {
    const t = setup();
    await t.start();
    const prefix = "1234567890123456789";
    const suffix = "👩‍💻café";
    const result = await t.send({ _tag: "type", text: prefix + suffix });
    expect(result.result).toMatchObject({ _tag: "done" });
    expect(result.audit).toHaveLength(1);
    expect(await t.inputs()).toEqual([
      { type: "text", text: prefix },
      { type: "text", text: suffix },
    ]);
  });

  it("releases a held key before the hold timer finishes and does not release twice", async () => {
    const sleeping = Promise.withResolvers<void>();
    const wake = Promise.withResolvers<void>();
    let holding = false;
    const t = setup({
      sleep: async () => {
        if (!holding) return;
        sleeping.resolve();
        return wake.promise;
      },
    });
    await t.start();
    holding = true;
    const action = t.send({ _tag: "hold_key", combo: "shift+a", seconds: 1 });
    await sleeping.promise;
    await t.owner({ kind: "button" });
    const inputs = await t.inputs();
    t.controller.command("stop");
    wake.resolve();
    expect((await action).result).toMatchObject({ reason: "human_in_control" });
    expect(inputs).toEqual([
      { type: "key", key: "a", modifiers: ["shift"], action: "down" },
      { type: "key", key: "a", modifiers: ["shift"], action: "up" },
    ]);
    expect(await t.inputs()).toEqual(inputs);
  });

  it("releases a drag in place on Escape without finishing the move", async () => {
    let dragging = false;
    const t = setup({
      sleep: async () => {
        if (!dragging) return;
        await t.owner({ kind: "key", key: "escape", modifiers: [] });
      },
    });
    await t.start();
    await t.send({ _tag: "screenshot" });
    dragging = true;
    const action = await t.send({
      _tag: "left_click_drag",
      from: { x: 20, y: 20 },
      to: { x: 80, y: 80 },
    });
    expect(action.result).toMatchObject({ reason: "human_in_control" });
    expect(await t.inputs()).toEqual([
      { type: "move", x: 40, y: 40 },
      { type: "button", button: "left", action: "down", x: 40, y: 40 },
      { type: "button", button: "left", action: "up" },
    ]);
  });

  it("releases even when takeover arrives before the helper acknowledges key down", async () => {
    const t = setup({ scenario: { ...BASE_SCENARIO, ownerAfterInput: { kind: "button" } } });
    await t.start();
    await t.send({ _tag: "hold_key", combo: "a", seconds: 1 });
    expect(await t.inputs()).toEqual([
      { type: "key", key: "a", modifiers: [], action: "down" },
      { type: "key", key: "a", modifiers: [], action: "up" },
    ]);
  });

  it("releases a separate mouse down on session end, never on a later session", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "left_mouse_down" });
    t.controller.command("stop");
    await t.start();
    t.controller.command("pause");
    expect(await t.inputs()).toEqual([
      { type: "button", button: "left", action: "down" },
      { type: "button", button: "left", action: "up" },
    ]);
  });

  describe("a click half done when the owner stops", () => {
    // The helpers drop what came before "watch off", so the release after it completes no click.
    const down = { input: { type: "button", button: "left", action: "down" } };
    const up = { input: { type: "button", button: "left", action: "up" } };
    const off = { watch: false };
    const on = { watch: true };
    type Held = ReturnType<typeof setup>;
    const escape = { kind: "key", key: "escape", modifiers: [] };

    /** Everything sent to the helper from the press on. */
    const held = async (
      options: Parameters<typeof setup>[0],
      stop: (t: Held) => unknown,
      requester = director,
    ) => {
      const t = setup(options);
      await t.start(requester);
      await t.send({ _tag: "screenshot" }, requester);
      const press = await t.send({ _tag: "left_mouse_down" }, requester);
      expect(press.result).toMatchObject({ _tag: "done" });
      await stop(t);
      const sent = await t.log();
      return { t, sent: sent.slice(sent.findIndex((line) => "input" in line)) };
    };

    it.each<[string, (t: Held) => unknown]>([
      ["Esc", (t) => t.owner(escape)],
      ["Stop", (t) => t.controller.command("stop")],
      ["the stop shortcut", (t) => t.controller.command("kill")],
      ["a locked screen", (t) => t.controller.command({ end: "screen_locked" })],
      ["the end of its time", (t) => t.advance(60 * 60_000)],
      ["the agent", (t) => t.send({ _tag: "end_session" })],
    ])("is dropped, not completed, by %s", async (_name, stop) => {
      const { t, sent } = await held({}, stop);
      expect(t.controller.snapshot().state).toBe("none");
      expect(sent).toEqual([down, off, up]);
    });

    it("is dropped, not completed, when trust is switched off", async () => {
      let trust = true;
      const reduce = (world: Held) => {
        trust = false;
        world.controller.trustReduced();
      };
      const windows = BASE_SCENARIO.windows.map((window, index) => ({
        ...window,
        windowId: `w${index}`,
        ...(window.title === "Docs" ? { address: "https://docs.example.org/" } : {}),
      }));
      const scenario = { ...HANDS_SCENARIO, windows };
      const { t, sent } = await held(
        { trusted: () => trust, confirm: true, scenario },
        reduce,
        ownerRun,
      );
      expect(t.controller.snapshot().state).toBe("none");
      expect(sent).toEqual([down, off, up]);
    });

    it.each<[string, string, (t: Held) => unknown]>([
      ["Pause", "paused", (t) => t.controller.command("pause")],
      ["the owner's mouse", "yielding", (t) => t.owner({ kind: "mouse", dx: 400, dy: 0 })],
    ])("is dropped by %s, and the owner is heard again after it", async (_name, phase, stop) => {
      const { t, sent } = await held({}, async (world) => {
        // The start leaves a moment for the owner's hand to leave the mouse.
        world.advance(10_000);
        await stop(world);
      });
      expect(t.controller.snapshot().state).toBe(phase);
      expect(sent).toEqual([down, off, up, on]);
      await t.owner(escape);
      expect(t.controller.snapshot().state).toBe("none");
    });

    it("ends a paused session when the owner can no longer be heard", async () => {
      let watches = 0;
      const beforeWatch = async () => {
        if (++watches === 2) throw new Error("no watch");
      };
      const { t } = await held({ beforeWatch }, (world) => world.controller.command("pause"));
      expect(t.controller.snapshot().state).toBe("none");
      expect(t.unsolicited.at(-1)).toMatchObject({ detail: "helper_stopped" });
    });

    const move = { _tag: "mouse_move", at: { x: 20, y: 20 } } as const;
    const fails = { error: "input_failed" };

    it.each<[string, HostComputerAction[], object]>([
      ["a later move fails", [{ _tag: "left_mouse_down" }, move], { ...fails, skip: 1 }],
      [
        "a drag fails on its way",
        [{ _tag: "left_click_drag", from: { x: 20, y: 20 }, to: { x: 80, y: 80 } }],
        { ...fails, skip: 2 },
      ],
      ["the press itself is unclear", [{ _tag: "left_mouse_down" }], { failed: "input_failed" }],
    ])("is dropped when %s, and the session goes on", async (_name, actions, input) => {
      const t = setup({ scenario: { ...BASE_SCENARIO, hooks: { input } } });
      await t.start();
      await t.send({ _tag: "screenshot" });
      const replies = [];
      for (const action of actions) replies.push(await t.send(action));
      expect(replies.at(-1)?.result).toMatchObject({ _tag: "refused" });
      // A drag presses at a point; the release goes without one.
      expect((await t.log()).slice(-4)).toMatchObject([down, off, up, on]);
      expect(t.controller.snapshot().state).toBe("active");
      await t.owner(escape);
      expect(t.controller.snapshot().state).toBe("none");
    });

    /** A session of the owner's own shortcut, whose app must stay in front. */
    const ownSession = async (options: Parameters<typeof setup>[0] = {}) => {
      const identity = { deviceId: "mac-1", ownerId: "owner-1", environmentId };
      const t = setup({ host: { os: "mac", localIdentity: () => identity }, ...options });
      t.controller.grantLocalTrust({ ...identity, appId: SAFARI.id });
      const send = (action: HostComputerAction) =>
        t.controller.handleLocal(
          {
            ...identity,
            source: "local-owner",
            focus: { appId: SAFARI.id, pid: SAFARI.pid, verifiedAt: t.clock.now() },
          },
          { requestId: "local", requester: director, action, timeoutMs: 120_000 },
        );
      await send({ _tag: "start_session", purpose: "Edit", apps: [SAFARI.id], minutes: 60 });
      await send({ _tag: "screenshot" });
      const fromPress = async () => {
        const sent = await t.log();
        return sent.slice(sent.findIndex((line) => "input" in line));
      };
      return { ...t, send, fromPress };
    };

    it("is dropped when the approved app loses the front", async () => {
      const t = await ownSession();
      expect((await t.send({ _tag: "left_mouse_down" })).result).toMatchObject({ _tag: "done" });
      await t.bring(MAIL.id);
      expect((await t.send(move)).result).toMatchObject({ reason: "blocked_app" });
      expect(await t.fromPress()).toEqual([down, off, up, on]);
      expect(t.controller.snapshot().state).toBe("active");
    });

    it("is dropped when the press is answered too late to trust the front", async () => {
      const t = await ownSession({
        beforeRequest: (op) => {
          if (op === "input") t.advance(6_000);
        },
      });
      expect((await t.send({ _tag: "left_mouse_down" })).result).toMatchObject({ _tag: "refused" });
      expect(await t.fromPress()).toEqual([down, off, up, on]);
    });

    it.each<[string, object, object[]]>([
      ["a failed press after Esc", { owner: escape, failed: "input_failed" }, [down, off, up]],
      ["a press answered after Esc", { owner: escape }, [down, off, up]],
      [
        "a failed press after the owner's click",
        { owner: { kind: "button" }, failed: "input_failed" },
        [down, off, on, up],
      ],
      [
        "a press answered after the owner's click",
        { owner: { kind: "button" } },
        [down, off, on, up],
      ],
    ])("stops listening only once for %s", async (_name, input, expected) => {
      const t = setup({ scenario: { ...BASE_SCENARIO, hooks: { input } } });
      await t.start();
      await t.send({ _tag: "screenshot" });
      await t.send({ _tag: "left_mouse_down" });
      const sent = await t.log();
      expect(sent.slice(sent.findIndex((line) => "input" in line))).toEqual(expected);
    });

    it("never lets go of what a newer request holds when an older answer comes late", async () => {
      const pressed = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      let presses = 0;
      const t = setup({
        afterRequest: (op) => {
          if (op !== "input" || ++presses > 1) return;
          pressed.resolve();
          return answer.promise;
        },
      });
      await t.start();
      await t.send({ _tag: "screenshot" });
      const older = t.send({ _tag: "left_mouse_down" });
      await pressed.promise;
      t.advance(10_000);
      await t.owner({ kind: "mouse", dx: 400, dy: 0 });
      await t.quiet();
      expect(t.controller.snapshot().state).toBe("active");
      const newer = t.send({ _tag: "screenshot" }).then(() => t.send({ _tag: "left_mouse_down" }));
      // The helper answers in order: time enough for the newer press, were it not held back.
      for (let turn = 0; turn < 20; turn += 1) await t.log();
      answer.resolve();
      expect((await older).result).toMatchObject({ reason: "human_in_control" });
      expect((await newer).result).toMatchObject({ _tag: "done" });
      const sent = (await t.log()).filter((line) => "input" in line || "watch" in line);
      expect(sent).toEqual([on, down, off, on, up, down]);
    });

    /** A step failed over a held button, and the helper has not said yet that it listens again. */
    const deaf = async () => {
      const heard = Promise.withResolvers<void>();
      const asked: string[] = [];
      let watches = 0;
      const t = setup({
        scenario: { ...BASE_SCENARIO, hooks: { input: { ...fails, skip: 1 } } },
        beforeRequest: (op) => void asked.push(op),
        beforeWatch: async () => {
          if (++watches === 2) await heard.promise;
        },
      });
      await t.start();
      await t.send({ _tag: "screenshot" });
      await t.send({ _tag: "left_mouse_down" });
      expect((await t.send(move)).result).toMatchObject({ _tag: "refused" });
      asked.length = 0;
      const next = t.send(move);
      await t.log();
      expect(asked).toEqual([]);
      return { t, next, heard };
    };

    it("starts nothing new until the owner is heard again", async () => {
      const { t, next, heard } = await deaf();
      heard.resolve();
      expect((await next).result).toMatchObject({ _tag: "done" });
      expect((await t.log()).filter((line) => "input" in line || "watch" in line)).toMatchObject([
        on,
        down,
        off,
        up,
        on,
        { input: { type: "move" } },
      ]);
    });

    it("does not hold up Stop while it waits to hear the owner", async () => {
      const { t, next } = await deaf();
      t.controller.command("stop");
      expect((await next).result).toMatchObject({ reason: "session_required" });
      expect(t.controller.snapshot().state).toBe("none");
      expect((await t.log()).slice(-2)).toEqual([up, off]);
    });

    it("keeps listening without a break when nothing is held", async () => {
      const t = setup({ scenario: { ...BASE_SCENARIO, hooks: { input: fails } } });
      await t.start();
      await t.send({ _tag: "screenshot" });
      expect((await t.send(move)).result).toMatchObject({ _tag: "refused" });
      const own = await ownSession();
      await own.bring(MAIL.id);
      expect((await own.send({ _tag: "cursor_position" })).result).toMatchObject({
        reason: "blocked_app",
      });
      for (const log of [await t.log(), await own.log()]) {
        expect(log.filter((line) => "watch" in line)).toEqual([on]);
      }
    });
  });

  it("leaves no release pending after a normal hold", async () => {
    const t = setup();
    await t.start();
    expect((await t.send({ _tag: "hold_key", combo: "a", seconds: 1 })).result).toMatchObject({
      _tag: "done",
    });
    t.controller.command("pause");
    expect(await t.inputs()).toHaveLength(2);
  });

  it("ends a session left paused too long", async () => {
    const t = setup();
    await t.start();
    t.controller.command("pause");
    t.advance(MAX_PAUSE_MS + 1);
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("tells the agent once that the owner handed control back", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    t.controller.command("pause");
    t.controller.command("resume");
    const status = (await t.send({ _tag: "session_status" })).result;
    expect(status).toMatchObject({
      _tag: "session",
      message: expect.stringContaining("handed it back"),
    });
    const first = (await t.send({ _tag: "screenshot" })).result;
    expect(first).toMatchObject({ _tag: "done", note: expect.stringContaining("new screenshot") });
    const second = (await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result;
    expect(second).not.toHaveProperty("note");
  });

  it("keeps the computer awake for the session only", async () => {
    const t = setup();
    await t.start();
    expect(t.awake).toEqual([true]);
    await t.owner({ kind: "key", key: "escape", modifiers: [] });
    expect(t.awake).toEqual([true, false]);
  });

  it("remembers the hour's block for the app to keep across a relaunch", async () => {
    const t = setup();
    await t.start();
    await t.owner({ kind: "key", key: "escape", modifiers: ["shift", "meta"] });
    expect(t.blocks).toEqual([Date.parse("2026-10-30T12:00:00Z") + KILL_BLOCK_MS]);
    const relaunched = setup({ blockedUntil: t.blocks[0]! });
    expect((await relaunched.start()).result).toMatchObject({ _tag: "refused" });
  });

  it("ends when the last window closes", async () => {
    const t = setup();
    await t.start();
    t.controller.command({ end: "window_closed" });
    expect(t.unsolicited.at(-1)).toMatchObject({ detail: "window_closed" });
  });

  it("yields to any key or click of the owner's", async () => {
    const t = setup();
    await t.start();
    await t.owner({ kind: "key", key: "other", modifiers: [] });
    expect(t.controller.snapshot().state).toBe("yielding");
  });

  it("ends on Esc and reports it without being asked", async () => {
    const t = setup();
    await t.start();
    await t.owner({ kind: "key", key: "escape", modifiers: [] });
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.banners.at(-1)).toBe("hidden");
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail: "escape" });
    expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({
      reason: "session_required",
    });
  });

  it("blocks new sessions for an hour after the stop shortcut", async () => {
    const t = setup();
    await t.start();
    await t.owner({ kind: "key", key: "escape", modifiers: ["shift", "meta"] });
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail: "kill_switch" });
    expect((await t.start()).result).toMatchObject({ reason: "not_available", nothingDone: true });
    t.advance(KILL_BLOCK_MS + 1);
    expect((await t.start()).result).toMatchObject({ _tag: "session", state: "active" });
  });

  it("ends when the session's time runs out", async () => {
    const t = setup();
    await t.send({ _tag: "start_session", purpose: "x", apps: ["Safari"], minutes: 2 });
    t.advance(2 * 60_000);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail: "expired" });
  });

  it("ends when the helper stops", async () => {
    const t = setup();
    await t.start();
    for (const child of t.spawned) child.kill();
    await Promise.all(t.spawned.map((child) => child.closed));
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail: "helper_stopped" });
  });

  it("walks the owner to System Settings when a Mac permission is missing", async () => {
    const t = setup({
      scenario: { ...BASE_SCENARIO, permissions: { accessibility: true, screenRecording: false } },
    });
    const reply = await t.start();
    expect(reply.result).toMatchObject({ reason: "not_available", nothingDone: true });
    expect(t.permissionHelp).toEqual([["screen-recording"]]);
    expect(t.approvals).toHaveLength(0);
  });

  it("says plainly that an administrator window cannot be driven", async () => {
    const t = setup({
      scenario: {
        ...BASE_SCENARIO,
        windows: [
          {
            appId: SAFARI.id,
            title: "Installer",
            x: 0,
            y: 0,
            width: 2560,
            height: 1600,
            elevated: true,
          },
        ],
      },
    });
    await t.start();
    await t.send({ _tag: "screenshot" });
    const reply = await t.send({ _tag: "left_click", at: { x: 10, y: 10 } });
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "blocked_app" });
    if (reply.result._tag === "refused") expect(reply.result.message).toContain("administrator");
  });
});

describe("startHostHelper", () => {
  it("refuses a helper that speaks another protocol", async () => {
    await expect(
      startHostHelper({
        path: FAKE_HELPER,
        spawn: spawnFake(BASE_SCENARIO, [], { FAKE_HOST_HELPER_PROTOCOL: "2" }),
        onInput: () => undefined,
        onExit: () => undefined,
      }),
    ).rejects.toThrow(/protocol 2/u);
  });

  const sentThen = async (hook: object, act: (helper: HostHelper) => void) => {
    const helper = await startHostHelper({
      path: FAKE_HELPER,
      spawn: spawnFake({ ...BASE_SCENARIO, hooks: { cursor: hook } } as never, []),
      onInput: () => undefined,
      onExit: () => undefined,
    });
    cleanups.push(() => helper.close());
    const answer = helper.request({ op: "cursor" }).catch((error: unknown) => error);
    act(helper);
    return { helper, answer: await answer };
  };

  it("does not know what became of a request when the helper stops", async () => {
    const exited = await sentThen({ die: true }, () => undefined);
    expect(exited.answer).toMatchObject({ code: "outcome_unknown" });
    const closed = await sentThen({ silent: true }, (helper) => helper.close());
    expect(closed.answer).toMatchObject({ code: "outcome_unknown" });
    // This one was never sent.
    await expect(closed.helper.request({ op: "cursor" })).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("does not take an answer it cannot read for a refusal", async () => {
    const { answer } = await sentThen({ garbled: true }, () => undefined);
    expect(answer).toMatchObject({ code: "outcome_unknown" });
  });

  it("passes a helper's own error code through", async () => {
    const helper = await startHostHelper({
      path: FAKE_HELPER,
      spawn: spawnFake(BASE_SCENARIO, []),
      onInput: () => undefined,
      onExit: () => undefined,
    });
    cleanups.push(() => helper.close());
    const failure = await (helper.request as (message: object) => Promise<unknown>)({
      op: "teleport",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostHelperError);
    expect((failure as HostHelperError).code).toBe("invalid_request");
  });
});

describe("local owner trust", () => {
  const identity = { deviceId: "mac-1", ownerId: "owner-1", environmentId };
  const grant = { ...identity, appId: SAFARI.id };
  const start = {
    _tag: "start_session",
    purpose: "Edit a document",
    apps: [SAFARI.id],
    minutes: 60,
  } as const;
  const type = { _tag: "type", text: "private" } as const;

  function localSetup(options: Parameters<typeof setup>[0] = {}, app = SAFARI) {
    const t = setup({ host: { os: "mac", localIdentity: () => identity }, ...options });
    const context = (): LocalHostAction => ({
      ...identity,
      source: "local-owner",
      focus: { appId: app.id, pid: app.pid, verifiedAt: t.clock.now() },
    });
    const sendLocal = (action: HostComputerAction, local = context(), requester = director) =>
      t.controller.handleLocal(local, {
        requestId: "local",
        requester,
        action,
        timeoutMs: 120_000,
      });
    return { ...t, context, sendLocal };
  }

  it("does not apply the remote approval delay to a trusted local shortcut", async () => {
    let waited = false;
    const t = localSetup({
      sleep: async () => {
        waited = true;
      },
    });
    t.controller.grantLocalTrust(grant);
    expect((await t.sendLocal(start)).result).toMatchObject({ state: "active" });
    expect(t.approvals).toHaveLength(0);
    expect(waited).toBe(false);
    await t.owner({ kind: "mouse", dx: 9, dy: 0 });
    expect(t.controller.snapshot().state).toBe("paused");
  });

  it("never infers trust from a normal approval, a label, or a thread", async () => {
    const t = localSetup();
    await t.start();
    await t.send({ _tag: "end_session" });
    expect((await t.sendLocal(start)).result).toMatchObject({ reason: "denied" });
    expect(t.controller.grantLocalTrust(grant)).toBe(true);
    await t.send(start);
    expect(t.approvals).toHaveLength(2);
    expect((await t.sendLocal(type)).result).toMatchObject({ reason: "busy" });
    expect(await t.inputs()).toEqual([]);
  });

  it("binds local control to a distinct owner and stops immediately on revocation", async () => {
    const t = localSetup();
    expect(t.controller.grantLocalTrust(grant)).toBe(true);
    const reply = await t.sendLocal(start);
    expect(reply.result).toMatchObject({
      state: "active",
      endsAt: "2026-10-30T12:01:00.000Z",
    });
    expect(reply.audit.map((line) => line.kind)).toEqual(["session_requested", "session_approved"]);
    expect(t.approvals).toHaveLength(0);
    expect((await t.send(start)).result).toMatchObject({ reason: "busy" });
    expect((await t.send(type)).result).toMatchObject({ reason: "busy" });
    expect((await t.send({ _tag: "end_session" })).result).toMatchObject({
      yours: false,
      apps: [],
    });
    expect((await t.sendLocal(type, t.context(), other)).result).toMatchObject({ reason: "busy" });
    expect((await t.sendLocal(type)).result).toMatchObject({ _tag: "done" });
    t.controller.revokeLocalTrust();
    expect(t.controller.snapshot().state).toBe("none");
    expect((await t.sendLocal(start)).result).toMatchObject({ reason: "denied" });
    expect(await t.inputs()).toEqual([{ type: "text", text: "private" }]);
  });

  it("rejects remote and delegated sources, other identities, and stale or future focus", async () => {
    const t = localSetup();
    expect(setup().controller.grantLocalTrust(grant)).toBe(false);
    expect(t.controller.grantLocalTrust(grant)).toBe(true);
    const context = t.context();
    for (const change of [
      { ownerId: "other" },
      { deviceId: "other" },
      { environmentId: EnvironmentId.make("other") },
    ]) {
      expect(t.controller.grantLocalTrust({ ...grant, ...change })).toBe(false);
      expect((await t.sendLocal(start, { ...context, ...change })).result).toMatchObject({
        reason: "denied",
      });
    }
    for (const source of ["remote", "delegate"]) {
      expect(
        (await t.sendLocal(start, { ...context, source } as LocalHostAction)).result,
      ).toMatchObject({ reason: "denied" });
    }
    for (const verifiedAt of [t.clock.now() - 5001, t.clock.now() + 1, NaN]) {
      expect(
        (await t.sendLocal(start, { ...context, focus: { ...context.focus, verifiedAt } })).result,
      ).toMatchObject({ reason: "denied" });
    }
    expect(t.spawned).toHaveLength(0);
  });

  it("requires an exact bundle, pid and single allowed application", async () => {
    const t = localSetup();
    for (const appId of ["Safari", TERMINAL.id, MAIL.id, "com.apple.*"]) {
      expect(t.controller.grantLocalTrust({ ...grant, appId })).toBe(false);
    }
    t.controller.grantLocalTrust(grant);
    for (const apps of [["Safari"], [SAFARI.id.toLowerCase()], [SAFARI.id, TERMINAL.id]]) {
      expect((await t.sendLocal({ ...start, apps })).result).toMatchObject({
        reason: "blocked_app",
      });
    }
    const context = t.context();
    expect(
      (await t.sendLocal(start, { ...context, focus: { ...context.focus, pid: 99 } })).result,
    ).toMatchObject({ reason: "blocked_app" });
    expect(t.approvals).toHaveLength(0);
  });

  it("checks the actual foreground process between chunks, even with identical names", async () => {
    const clone = { ...SAFARI, id: "org.other.Safari", pid: 99 };
    const t = localSetup({
      scenario: { ...BASE_SCENARIO, apps: [SAFARI, clone], frontmostAfterInput: clone.id },
    });
    t.controller.grantLocalTrust(grant);
    await t.sendLocal(start);
    const prefix = "12345678901234567890";
    const { result } = await t.sendLocal({ ...type, text: prefix + "private" });
    expect(result).toMatchObject({ reason: "not_available" });
    expect(result).not.toHaveProperty("nothingDone");
    expect(await t.inputs()).toEqual([{ type: "text", text: prefix }]);
  });

  it("limits capture and pointer input to the approved app", async () => {
    const clone = { ...SAFARI, id: "org.other.Safari", pid: 99 };
    const t = localSetup({
      scenario: {
        ...BASE_SCENARIO,
        apps: [SAFARI, clone],
        windows: [
          { appId: clone.id, x: 0, y: 0, width: 200, height: 200 },
          ...BASE_SCENARIO.windows,
        ],
      },
    });
    t.controller.grantLocalTrust(grant);
    await t.sendLocal(start);
    await t.sendLocal({ _tag: "screenshot" });
    expect(await t.captures()).toEqual([[SAFARI.id]]);
    expect((await t.sendLocal({ _tag: "left_click", at: { x: 10, y: 10 } })).result).toMatchObject({
      reason: "blocked_app",
    });
    expect(await t.inputs()).toEqual([]);
  });

  it("rejects ambiguous captures", async () => {
    const t = localSetup({
      scenario: { ...BASE_SCENARIO, apps: [SAFARI, { ...SAFARI, pid: 99 }] },
    });
    t.controller.grantLocalTrust(grant);
    await t.sendLocal(start);
    expect((await t.sendLocal({ _tag: "screenshot" })).result).toMatchObject({
      reason: "blocked_app",
    });
    expect(await t.captures()).toEqual([]);
  });

  it("invalidates trust when the authenticated owner changes", async () => {
    let current = identity;
    const t = localSetup({ host: { os: "mac", localIdentity: () => current } });
    t.controller.grantLocalTrust(grant);
    await t.sendLocal(start);
    current = { ...identity, ownerId: "other" };
    expect((await t.sendLocal(type)).result).toMatchObject({ reason: "denied" });
    current = identity;
    expect((await t.sendLocal(start)).result).toMatchObject({ reason: "denied" });
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("checks focus freshness again when queued input reaches the helper", async () => {
    const sleeping = Promise.withResolvers<void>();
    const wake = Promise.withResolvers<void>();
    const t = localSetup({
      sleep: () => {
        sleeping.resolve();
        return wake.promise;
      },
    });
    t.controller.grantLocalTrust(grant);
    await t.sendLocal(start);
    const waiting = t.sendLocal({ _tag: "wait", seconds: 1 });
    await sleeping.promise;
    const queued = t.sendLocal(type);
    t.advance(5_001);
    wake.resolve();
    await waiting;
    expect((await queued).result).toMatchObject({ _tag: "refused" });
    expect(await t.inputs()).toEqual([]);
    expect((await t.sendLocal(type)).result).toMatchObject({ _tag: "done" });
  });

  it("honors revocation while starting the watch", async () => {
    const t = localSetup({ beforeWatch: async () => t.controller.revokeLocalTrust() });
    t.controller.grantLocalTrust(grant);
    expect((await t.sendLocal(start)).result).toMatchObject({ reason: "denied" });
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("cannot extend the one-minute deadline by pausing", async () => {
    const t = localSetup();
    t.controller.grantLocalTrust(grant);
    await t.sendLocal(start);
    t.controller.command("pause");
    t.advance(59000);
    t.controller.command("resume");
    t.advance(1000);
    expect(t.controller.snapshot().state).toBe("none");
    expect((await t.sendLocal(type)).result).toMatchObject({ reason: "session_required" });
  });

  it("checks the exact Windows executable path again before input", async () => {
    const app = { id: "editor.exe", pid: 11, name: "Editor" };
    const path = "C:\\Program Files\\Editor\\editor.exe";
    let currentPath = path;
    const t = localSetup(
      {
        host: {
          os: "windows",
          localIdentity: () => identity,
          executablePath: async (pid) => (pid === app.pid ? currentPath : null),
        },
        scenario: { os: "windows", apps: [app], frontmost: app.id },
      },
      app,
    );
    expect(t.controller.grantLocalTrust({ ...identity, appId: app.id })).toBe(false);
    expect(t.controller.grantLocalTrust({ ...identity, appId: app.id, path })).toBe(true);
    expect((await t.sendLocal({ ...start, apps: [app.id] })).result).toMatchObject({
      state: "active",
    });
    currentPath = "C:\\Temp\\editor.exe";
    expect((await t.sendLocal(type)).result).toMatchObject({ reason: "blocked_app" });
    expect(await t.inputs()).toEqual([]);
  });
});

it.each([
  ["This editor is disabled.", "disabled"],
  ["Read-only field. Try new plain text.", "read-only"],
  ["Click in the TextEdit page to set the caret.", "caret"],
  ["Focus tracking failed. Restart the editor.", "track focus"],
  ["Mac could not check AXSelectedTextRange. Retry.", "AXSelectedTextRange"],
  ["Mac could not check AXPrivate. Retry.", "could not verify the focused field"],
  ["Private text", "could not verify the focused field"],
])("reports only a known Mac editor check before writing (%s)", async (detail, expected) => {
  const appId = "com.apple.TextEdit";
  const { send, inputs } = setup({
    beforeRequest(op) {
      if (op === "focusedText") throw new HostHelperError("editor_unavailable", detail);
    },
    scenario: {
      ...BASE_SCENARIO,
      apps: [{ id: appId, pid: 55, name: "Editor" }],
      windows: [{ appId, title: "Private title" }],
      frontmost: appId,
      text: "",
    },
  });
  await send({ _tag: "start_session", purpose: "edit", apps: [appId] });
  const reply = await send({
    _tag: "replace_focused_text",
    appId,
    expected: "",
    text: "Private text",
  });
  expect(reply.result).toMatchObject({
    _tag: "refused",
    message: expect.stringContaining(expected),
  });
  expect(reply.audit[0]?.detail).toContain("No edit was sent");
  expect(JSON.stringify(reply)).not.toMatch(/private/i);
  expect(await inputs()).toEqual([]);
});

it.each(["focusedText", "replaceText", "afterWrite"] as const)(
  "distinguishes an unreadable field from an uncertain write at %s without exposing content",
  async (failure) => {
    const appId = "com.apple.TextEdit";
    let writes = 0;
    const { send, controller } = setup({
      beforeRequest(op) {
        if (op === "replaceText") writes++;
        if (op === failure || (failure === "afterWrite" && writes && op === "frontmost"))
          throw new HostHelperError("unsupported", "private helper error");
      },
      scenario: {
        ...BASE_SCENARIO,
        apps: [{ id: appId, pid: 55, name: "Editor" }],
        windows: [{ appId, title: "Private title" }],
        frontmost: appId,
        text: "",
      },
    });
    await send({ _tag: "start_session", purpose: "edit", apps: [appId] });
    const reply = await send({
      _tag: "replace_focused_text",
      appId,
      expected: "",
      text: "Private text",
    });
    const message =
      failure === "focusedText" ? "could not verify the focused field" : "may have changed";
    expect(reply.result).toMatchObject({
      _tag: "refused",
      message: expect.stringContaining(message),
    });
    expect(reply.audit[0]?.detail).toContain(message);
    expect(JSON.stringify(reply)).not.toMatch(/private/i);
    expect(writes).toBe(failure === "focusedText" ? 0 : 1);
    if (failure === "afterWrite") {
      const helper = await controller.localHelper();
      expect((await helper.request({ op: "focusedText", appId, pid: 55 })).text).toBe(
        "Private text",
      );
    }
  },
);

it.each(["mac", "windows"] as const)(
  "verifies and reverses edits without leaking text on %s",
  async (os) => {
    const appId = os === "mac" ? "com.apple.TextEdit" : "notepad.exe";
    const app = { id: appId, pid: 55, name: "Editor" };
    const { send } = setup({
      host: { os },
      scenario: {
        ...BASE_SCENARIO,
        os,
        apps: [app, SAFARI],
        windows: [...BASE_SCENARIO.windows, { appId, title: "Draft" }],
      },
    });
    const edit = { _tag: "replace_focused_text", appId, expected: "Blue", text: "Navy" } as const;
    expect((await send(edit)).result._tag).toBe("refused");
    await send({ _tag: "start_session", purpose: "edit", apps: [appId] });
    expect((await send(edit)).result._tag).toBe("refused");
    expect((await send({ _tag: "activate_app", appId: SAFARI.id })).result._tag).toBe("refused");
    expect((await send({ _tag: "activate_app", appId })).result._tag).toBe("done");
    expect((await send({ ...edit, expected: "stale" })).result._tag).toBe("refused");
    const result = await send(edit);
    expect(result.result._tag).toBe("done");
    expect(JSON.stringify(result)).not.toMatch(/Blue|Navy/);
    expect((await send({ _tag: "undo_focused_edit", appId })).result._tag).toBe("done");
    expect((await send({ _tag: "undo_focused_edit", appId })).result._tag).toBe("refused");
    expect((await send(edit)).result._tag).toBe("done");
  },
);

it.each(["mac", "windows"] as const)(
  "pins the blank document across local voice turns on %s",
  async (os) => {
    const appId = os === "mac" ? "com.apple.TextEdit" : "notepad.exe";
    const path = os === "mac" ? undefined : "C:\\Windows\\System32\\notepad.exe";
    const app = { id: appId, pid: 55, name: "Editor" };
    const identity = { environmentId, deviceId: "device", ownerId: "owner" };
    const { controller, clock, approvals } = setup({
      host: { os, localIdentity: () => identity, executablePath: async () => path ?? null },
      scenario: {
        ...BASE_SCENARIO,
        os,
        apps: [app],
        windows: [{ appId, title: "Draft" }],
        frontmost: appId,
        text: "",
      },
    });
    expect(controller.grantLocalTrust({ ...identity, appId, ...(path ? { path } : {}) })).toBe(
      true,
    );
    const helper = await controller.localHelper();
    let serial = 0;
    const edit = await beginEditorSession({
      identity,
      controller,
      helper,
      appId,
      pid: 55,
      current: () => true,
      id: () => String(++serial),
      now: clock.now,
    });
    const read = async () => (await helper.request({ op: "focusedText", appId, pid: 55 })).text;
    expect(await edit("Director, type Red, Blue, Green on separate lines")).toBe(true);
    expect(await edit("Director, move Green to the top")).toBe(true);
    expect(await edit("Director, change Blue to Navy")).toBe(true);
    expect(await read()).toBe("Green\nRed\nNavy");
    expect(await edit("Director, undo")).toBe(true);
    expect(await read()).toBe("Green\nRed\nBlue");
    controller.revokeLocalTrust();
    expect(await edit("Director, change Blue to Black")).toBe(false);
    expect(await read()).toBe("Green\nRed\nBlue");
    expect(approvals).toHaveLength(0);
  },
);

describe("always allow", () => {
  /** Trust that is off until the owner's click on Always Allow saves it. */
  function offering(
    options: Parameters<typeof setup>[0] & {
      accept?: (stillAsked: () => boolean) => Promise<boolean>;
    } = {},
  ) {
    const { accept, ...rest } = options;
    const saved = { on: false };
    const t = setup({
      scenario: HANDS_SCENARIO,
      trusted: () => saved.on,
      offerTrust: () => ({
        label: "Home",
        environmentId: "home",
        accept:
          accept ??
          (async (stillAsked) => {
            saved.on = stillAsked();
            return saved.on;
          }),
      }),
      approve: () => ({ allowed: true, allowTerminals: false, always: true }),
      ...rest,
    });
    return { ...t, saved };
  }

  it("saves trust and starts the session in one click, and does not ask again", async () => {
    const t = offering();
    const reply = await t.start(ownerRun);
    expect(t.approvals).toMatchObject([
      { always: { label: "Home", environmentId: "home" }, whyNoAlways: null },
    ]);
    expect(reply.result).toMatchObject({ _tag: "session", state: "active", yours: true });
    expect(reply.audit.at(-1)?.detail).toContain("always allow, trust turned on");
    expect(t.told.notSaved).toEqual([]);
    await t.send({ _tag: "end_session" }, ownerRun);
    await t.start(ownerRun);
    expect(t.approvals).toHaveLength(1);
  });

  it("ends the session it started when trust is turned off", async () => {
    const t = offering();
    await t.start(ownerRun);
    t.saved.on = false;
    t.controller.trustReduced();
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("leaves trust alone when the owner allows it once or not at all", async () => {
    const accept = vi.fn(async () => true);
    for (const allowed of [true, false]) {
      const t = offering({ accept, approve: () => ({ allowed, allowTerminals: false }) });
      await t.start(ownerRun);
      expect(t.controller.snapshot().state).toBe(allowed ? "active" : "none");
      // An ordinary session does not rest on trust.
      t.controller.trustReduced();
      expect(t.controller.snapshot().state).toBe(allowed ? "active" : "none");
      expect(t.told.notSaved).toEqual([]);
    }
    expect(accept).not.toHaveBeenCalled();
  });

  it("allows only this session when trust cannot be saved, and tells agent and owner", async () => {
    for (const accept of [async () => false, () => Promise.reject(new Error("disk full"))]) {
      const t = offering({ accept });
      const reply = await t.start(ownerRun);
      expect(reply.result).toMatchObject({ _tag: "session", state: "active" });
      expect(JSON.stringify(reply.result)).toContain("could not be saved");
      expect(reply.audit.at(-1)?.detail).toContain("trust not saved");
      expect(t.told.notSaved).toEqual(["session_runs"]);
      t.controller.trustReduced();
      expect(t.controller.snapshot().state).toBe("active");
    }
  });

  it("starts nothing when control is stopped while trust is being saved", async () => {
    let asked = true;
    const t: ReturnType<typeof offering> = offering({
      accept: async (stillAsked) => {
        t.controller.command({ end: "screen_locked" });
        asked = stillAsked();
        return asked;
      },
    });
    expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(asked).toBe(false);
    expect(t.controller.snapshot().state).toBe("none");
    // The owner clicked Always Allow, so they hear that it did not happen.
    expect(t.told.notSaved).toEqual(["request_ended"]);
  });

  it("does not save trust for a click that came after the screen locked", async () => {
    const accept = vi.fn(async () => true);
    const t: ReturnType<typeof offering> = offering({
      accept,
      approve: () => {
        t.controller.command({ end: "screen_locked" });
        return { allowed: true, allowTerminals: false, always: true };
      },
    });
    expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused" });
    expect(accept).not.toHaveBeenCalled();
    expect(t.told.notSaved).toEqual(["request_ended"]);
  });

  it("does not say trust was not saved when it was, or when the owner did not click it", async () => {
    for (const always of [true, false]) {
      const lock = () => t.controller.command({ end: "screen_locked" });
      const t: ReturnType<typeof offering> = offering({
        accept: async () => {
          lock();
          return true;
        },
        approve: () => {
          if (!always) lock();
          return { allowed: true, allowTerminals: false, always };
        },
      });
      expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused" });
      expect(t.told.notSaved).toEqual([]);
    }
  });

  it("starts nothing when trust is already gone again after the click", async () => {
    const t = offering({ accept: async () => true });
    expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(t.controller.snapshot().state).toBe("none");
  });

  it.each([
    ["background_agent", { ...director, startedBy: "automation" }, "Safari"],
    ["background_agent", director, "Safari"],
    ["terminal", ownerRun, "Terminal"],
    ["old_server", { ...ownerRun, sentAt: "" }, "Safari"],
    ["old_server", { ...ownerRun, ownerMessageAt: "" }, "Safari"],
  ])("never offers it for %s, whatever the dialog answers", async (reason, requester, app) => {
    const accept = vi.fn(async () => true);
    const t = offering({ accept });
    await t.send({ _tag: "start_session", purpose: "Look", apps: ["Safari", app] }, requester);
    expect(t.approvals).toMatchObject([
      { always: null, whyNoAlways: reason, whyDespiteTrust: null },
    ]);
    expect(accept).not.toHaveBeenCalled();
  });

  it("never offers it in a thread that was stopped", async () => {
    const t = offering({ approve: () => ({ allowed: true, allowTerminals: false }) });
    await t.start(ownerRun);
    t.advance(10_000);
    t.controller.command("stop");
    await t.start(ownerRun);
    expect(t.approvals.at(-1)).toMatchObject({ always: null, whyNoAlways: "stopped" });
  });

  it.each(["signed_out", "suspended", "no_answer", "macos_14"] as const)(
    "passes on why it cannot be given: %s",
    async (reason) => {
      const t = offering({ offerTrust: () => reason });
      await t.start(ownerRun);
      expect(t.approvals).toMatchObject([{ always: null, whyNoAlways: reason }]);
    },
  );

  it("offers nothing while the controls have not said they can work by name", async () => {
    const t = offering({ scenario: BASE_SCENARIO });
    await t.start(ownerRun);
    expect(t.approvals).toMatchObject([{ always: null, whyNoAlways: "no_answer" }]);
    expect(t.saved.on).toBe(false);
  });

  describe("after Don't Allow", () => {
    const refuse = () => ({ allowed: false, allowTerminals: false });

    it("is left out in that thread until the owner writes there again", async () => {
      const t = offering({ approve: refuse });
      await t.start(ownerRun);
      t.advance(10_000);
      await t.start(ownerRun);
      expect(t.approvals.at(-1)).toMatchObject({ always: null, whyNoAlways: "declined" });
      // Another thread has had no answer yet.
      await t.start({ ...ownerRun, ...other });
      expect(t.approvals.at(-1)).toMatchObject({ always: { label: "Home" }, whyNoAlways: null });
      // Written before the last answer, so already used up.
      await t.start(wroteAgain(5));
      expect(t.approvals.at(-1)).toMatchObject({ whyNoAlways: "declined" });
      t.advance(10_000);
      await t.start(wroteAgain(15));
      expect(t.approvals.at(-1)).toMatchObject({ always: { label: "Home" }, whyNoAlways: null });
    });

    it("is left out after a restart too", async () => {
      let saved = JSON.stringify({ before: 0, threads: [] });
      const stopStore = { load: () => saved, save: (text: string) => void (saved = text) };
      await offering({ approve: refuse, stopStore }).start(ownerRun);
      const after = offering({ stopStore });
      await after.start(ownerRun);
      expect(after.approvals).toMatchObject([{ always: null, whyNoAlways: "declined" }]);
      expect(after.saved.on).toBe(false);
    });

    it("counts a refusal of a request that never offered it", async () => {
      const t = offering({ approve: refuse });
      await t.start({ ...director, startedBy: "automation" });
      await t.start(ownerRun);
      expect(t.approvals.at(-1)).toMatchObject({ always: null, whyNoAlways: "declined" });
    });

    it("does not take a question that closed by itself, or could not be shown, for a refusal", async () => {
      let first = true;
      const t: ReturnType<typeof offering> = offering({
        approve: () => {
          if (first) t.controller.command({ end: "screen_locked" });
          first = false;
          return refuse();
        },
      });
      await t.start(ownerRun);
      await t.start(ownerRun);
      expect(t.approvals[1]?.whyNoAlways).not.toBe("declined");

      const broken = offering({ approve: () => Promise.reject(new Error("no dialog")) });
      await broken.start(ownerRun);
      await broken.start(ownerRun);
      expect(broken.approvals[1]).toMatchObject({ always: { label: "Home" }, whyNoAlways: null });
    });

    it("does not take away trust the owner gave elsewhere", async () => {
      const t = offering({ approve: refuse });
      await t.start(ownerRun);
      t.saved.on = true;
      expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "session", state: "active" });
      expect(t.approvals).toHaveLength(1);
    });
  });
});

describe("trusted computer", () => {
  const trusted = (environment: EnvironmentId) => environment === environmentId;

  it("starts the owner's own request without a dialog", async () => {
    const t = setup({
      trusted,
      sleep: () => Promise.reject(new Error("there is no dialog to settle after")),
    });
    const reply = await t.start(ownerRun);
    expect(reply.result).toMatchObject({ _tag: "session", state: "active", yours: true });
    expect(t.approvals).toHaveLength(0);
    expect(reply.audit.at(-1)).toMatchObject({ kind: "session_approved" });
    expect(reply.audit.at(-1)?.detail).toContain("trusted computer");
    // The indicator is on for a trusted session like for any other.
    expect(t.banners.at(-1)).toMatchObject({ phase: "active" });
    expect((await t.send({ _tag: "screenshot" }, ownerRun)).result).toMatchObject({ _tag: "done" });
  });

  it.each([
    ["automation", { ...director, startedBy: "automation" }],
    ["a missing origin", director],
    ["an unknown origin", { ...director, startedBy: "Owner" }],
  ])("still asks for %s", async (_name, requester: HostComputerRequester) => {
    const t = setup({ trusted });
    await t.start(requester);
    expect(t.approvals).toMatchObject([{ always: null, whyDespiteTrust: "background_agent" }]);
  });

  it("still asks for a request from another environment", async () => {
    const t = setup({ trusted });
    await t.start(ownerRun, EnvironmentId.make("environment-other"));
    expect(t.approvals).toMatchObject([{ always: null, whyDespiteTrust: null }]);
  });

  it("puts no second question next to an open one", async () => {
    let questionOpen = true;
    const t = setup({ questionOpen: () => questionOpen });
    expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused", reason: "busy" });
    expect(t.approvals).toHaveLength(0);
    questionOpen = false;
    await t.start(ownerRun);
    expect(t.approvals).toHaveLength(1);
  });

  it("asks every time when nothing is trusted", async () => {
    const t = setup();
    await t.start(ownerRun);
    await t.send({ _tag: "end_session" }, ownerRun);
    await t.start(ownerRun);
    expect(t.approvals).toHaveLength(2);
  });

  it("still asks before a terminal", async () => {
    const t = setup({ trusted });
    await t.send(
      { _tag: "start_session", purpose: "Run it", apps: ["Safari", "Terminal"] },
      ownerRun,
    );
    expect(t.approvals).toMatchObject([{ offerTerminals: true, always: null }]);
  });

  it.each([
    ["background_agent", { ...director, startedBy: "automation" }, "Safari"],
    ["terminal", ownerRun, "Terminal"],
    ["old_server", { ...ownerRun, sentAt: "" }, "Safari"],
    ["old_server", { ...ownerRun, ownerMessageAt: "" }, "Safari"],
  ])("says why it asks although trust is on: %s", async (askingFor, requester, app) => {
    const t = setup({ trusted });
    await t.send({ _tag: "start_session", purpose: "Look", apps: ["Safari", app] }, requester);
    expect(t.approvals).toMatchObject([{ whyDespiteTrust: askingFor }]);
  });

  it("gives no reason where trust is off", async () => {
    const t = setup();
    await t.start({ ...director, startedBy: "automation" });
    expect(t.approvals).toMatchObject([{ whyDespiteTrust: null }]);
  });

  it("holds a Stop by the quickest request it saw, not the late one that started it", async () => {
    const t = setup({ trusted });
    await t.send({ _tag: "session_status" }, { ...ownerRun, sentAt: "2026-10-30T12:00:00.000Z" });
    // Five seconds on the way.
    await t.start({ ...ownerRun, sentAt: "2026-10-30T11:59:55.000Z" });
    t.controller.command("stop");
    await t.start({
      ...ownerRun,
      ownerMessageAt: "2026-10-30T11:59:58.000Z",
      sentAt: "2026-10-30T12:00:00.000Z",
    });
    expect(t.approvals).toHaveLength(1);
  });

  it("keeps blocked apps blocked", async () => {
    const t = setup({ trusted });
    expect(
      (await t.send({ _tag: "start_session", purpose: "Read mail", apps: ["Mail"] }, ownerRun))
        .result,
    ).toMatchObject({ reason: "blocked_app" });
    await t.start(ownerRun);
    await t.send({ _tag: "screenshot" }, ownerRun);
    // Mail's window covers the right half of the screen.
    expect(
      (await t.send({ _tag: "left_click", at: { x: 1100, y: 300 } }, ownerRun)).result,
    ).toMatchObject({ reason: "blocked_app" });
    await t.bring(MAIL.id);
    expect((await t.send({ _tag: "type", text: "hello" }, ownerRun)).result).toMatchObject({
      reason: "blocked_app",
    });
    expect(await t.inputs()).toEqual([]);
  });

  it("does not lend the session to automation in the same thread", async () => {
    const t = setup({ trusted });
    await t.start(ownerRun);
    expect((await t.send({ _tag: "screenshot" })).result).toMatchObject({
      reason: "session_required",
    });
    expect((await t.start()).result).toMatchObject({ reason: "busy" });
    expect((await t.send({ _tag: "session_status" })).result).toMatchObject({ yours: false });
    expect(t.approvals).toHaveLength(0);
    expect((await t.send({ _tag: "screenshot" }, ownerRun)).result).toMatchObject({ _tag: "done" });
  });

  it("ends a session with the trust it rests on, and no other", async () => {
    let on = true;
    const t = setup({ trusted: () => on });
    await t.start(ownerRun);
    t.controller.trustReduced();
    expect(t.controller.snapshot().state).toBe("active");
    on = false;
    t.controller.trustReduced();
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail: "trust_off" });
    await t.start(ownerRun);
    expect(t.approvals).toHaveLength(1);
    t.controller.trustReduced();
    expect(t.controller.snapshot().state).toBe("active");
  });

  it("does not get past the stop shortcut", async () => {
    const t = setup({ trusted });
    await t.start(ownerRun);
    await t.owner({ kind: "key", key: "escape", modifiers: ["meta", "shift"] });
    expect(t.controller.snapshot().state).toBe("none");
    expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused" });
    t.advance(KILL_BLOCK_MS);
    expect((await t.start(wroteAgain(KILL_BLOCK_MS / 1_000 + 1))).result).toMatchObject({
      state: "active",
    });
    expect(t.approvals).toHaveLength(0);
  });

  it.each([
    [
      "Esc",
      (t: ReturnType<typeof setup>) => t.owner({ kind: "key", key: "escape", modifiers: [] }),
    ],
    ["Stop", async (t: ReturnType<typeof setup>) => t.controller.command("stop")],
  ])("asks again after %s until the owner writes to that thread", async (_name, stop) => {
    const t = setup({ trusted });
    await t.start(ownerRun);
    t.advance(10_000);
    await stop(t);
    expect(t.controller.snapshot().state).toBe("none");

    await t.start(ownerRun);
    expect(t.approvals).toMatchObject([{ always: null, whyDespiteTrust: "stopped" }]);
    await t.send({ _tag: "end_session" }, ownerRun);
    // A message from before the Stop, such as one that was queued, is not a new one.
    await t.start(wroteAgain(9));
    expect(t.approvals).toHaveLength(2);
    await t.send({ _tag: "end_session" }, wroteAgain(9));

    // Another thread was not stopped.
    await t.start({ ...ownerRun, threadId: ThreadId.make("thread-other") });
    expect(t.approvals).toHaveLength(2);
    await t.send({ _tag: "end_session" }, { ...ownerRun, threadId: ThreadId.make("thread-other") });

    expect((await t.start(wroteAgain(11))).result).toMatchObject({ state: "active" });
    expect(t.approvals).toHaveLength(2);
  });

  it("says a session is already open instead of asking for another", async () => {
    const t = setup({ trusted });
    await t.start(ownerRun);
    // What the server sends while this thread's own session is open.
    const reply = await t.start({ ...director, startedBy: "owner" });
    expect(reply.result).toMatchObject({
      state: "active",
      message: "You already have a session on this computer.",
    });
    expect(t.approvals).toHaveLength(0);
  });

  it.each([
    [
      "Esc",
      async (t: ReturnType<typeof setup>) => t.owner({ kind: "key", key: "escape", modifiers: [] }),
    ],
    ["Stop", async (t: ReturnType<typeof setup>) => t.controller.command("stop")],
  ])("still holds %s after the app restarts", async (_name, stop) => {
    let saved = JSON.stringify({ before: 0, threads: [] });
    const stopStore = { load: () => saved, save: (text: string) => void (saved = text) };
    const before = setup({ trusted, stopStore });
    await before.start(ownerRun);
    await stop(before);
    // Its server never heard of the Stop, so it still calls this the owner's request.
    const after = setup({ trusted, stopStore });
    await after.start(ownerRun);
    expect(after.approvals).toHaveLength(1);
    await after.send({ _tag: "end_session" }, ownerRun);
    after.advance(2_000);
    await after.start(wroteAgain(1));
    expect(after.approvals).toHaveLength(1);
  });

  it("counts an owner's spoken stop as their Stop", async () => {
    const t = setup({ trusted });
    await t.start(ownerRun);
    t.advance(10_000);
    const ended = await t.send({ _tag: "end_session" }, ownerRun, environmentId, {
      ownerStop: true,
    });
    expect(ended.audit).toMatchObject([{ kind: "session_ended", detail: "stopped" }]);
    expect(t.controller.snapshot().state).toBe("none");
    await t.start(ownerRun);
    expect(t.approvals).toMatchObject([{ whyDespiteTrust: "stopped" }]);
    await t.send({ _tag: "end_session" }, ownerRun);
    expect((await t.start(wroteAgain(11))).result).toMatchObject({ state: "active" });
    expect(t.approvals).toHaveLength(1);
  });

  it("takes back a request that is still on screen when its owner says stop", async () => {
    let asked: () => void = () => undefined;
    const shown = new Promise<void>((resolve) => (asked = resolve));
    const t = setup({
      approve: (request) => {
        asked();
        return new Promise((resolve) =>
          request.signal.addEventListener("abort", () =>
            resolve({ allowed: true, allowTerminals: false }),
          ),
        );
      },
    });
    const starting = t.start(ownerRun);
    await shown;
    // Neither another thread's stop nor an agent that is finished answers the owner's question.
    await t.send({ _tag: "end_session" }, other, environmentId, { ownerStop: true });
    await t.send({ _tag: "end_session" }, ownerRun);
    expect(t.controller.snapshot().state).toBe("asking");
    await t.send({ _tag: "end_session" }, ownerRun, environmentId, { ownerStop: true });
    expect((await starting).result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("holds a Stop on the question itself", async () => {
    let saved: string | null = null;
    const stopStore = { load: () => saved, save: (text: string) => void (saved = text) };
    const t = setup({
      stopStore,
      approve: () => {
        t.controller.command("stop");
        return { allowed: true, allowTerminals: false };
      },
    });
    await t.start(ownerRun);
    expect(t.controller.snapshot().state).toBe("none");
    expect(saved).toContain("thread-director");
  });

  it("keeps a trusted session going while its server cannot be looked up", async () => {
    let start = true;
    const t = setup({ trusted: (_environment, use) => use === "running" || start });
    await t.start(ownerRun);
    start = false;
    t.controller.trustReduced();
    expect(t.controller.snapshot().state).toBe("active");
    await t.send({ _tag: "end_session" }, ownerRun);
    await t.start(ownerRun);
    expect(t.approvals).toHaveLength(1);
  });

  it.each([
    ["from before hands", BASE_SCENARIO],
    [
      "that never says what it can do",
      { ...HANDS_SCENARIO, hooks: { hello: { error: "input_failed", times: 99 } } },
    ],
  ])("asks each time on a helper %s", async (_name, scenario) => {
    const t = setup({ trusted, scenario });
    await t.start(ownerRun);
    await t.send({ _tag: "end_session" }, ownerRun);
    await t.start(ownerRun);
    // The usual dialog: it neither offers trust nor blames it.
    const usual = { always: null, whyDespiteTrust: null };
    expect(t.approvals).toMatchObject([usual, usual]);
  });

  it("waits for a late hello instead of asking the owner", async () => {
    // Starting the helper asks three times; the request itself asks once more.
    for (const times of [2, 3]) {
      const hooks = { hello: { error: "input_failed", times } };
      const t = setup({ trusted, scenario: { ...HANDS_SCENARIO, hooks } });
      expect((await t.start(ownerRun)).result).toMatchObject({ state: "active" });
      expect(t.approvals).toHaveLength(0);
    }
  });

  it.each([
    ["without hands", BASE_SCENARIO, false, 1],
    ["without hands, while paused", BASE_SCENARIO, true, 1],
    ["with hands", HANDS_SCENARIO, false, 0],
  ])("ends with its helper, which comes back %s", async (_name, next, paused, questions) => {
    let scenario: object = HANDS_SCENARIO;
    const t = setup({ trusted, scenario: () => scenario });
    await t.start(ownerRun);
    if (paused) t.controller.command("pause");
    scenario = next;
    t.spawned[0]!.kill();
    await t.spawned[0]!.closed;
    // Neither the owner's Resume nor a renewed token brings the trusted session back.
    t.controller.command("resume");
    t.controller.trustReduced();
    expect((await t.send({ _tag: "screenshot" }, ownerRun)).result).toMatchObject({
      reason: "session_required",
    });
    expect((await t.start(ownerRun)).result).toMatchObject({ state: "active" });
    expect(t.approvals).toHaveLength(questions);
    expect(t.spawned).toHaveLength(2);
  });

  it("does not start after the server stopped waiting for the helper", async () => {
    const t = setup({
      trusted,
      beforeRequest: (op) => {
        if (op === "configure") t.advance(120_000);
      },
    });
    expect((await t.start(ownerRun)).result).toMatchObject({ _tag: "refused" });
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("asks when the server does not say what time it is there", async () => {
    const t = setup({ trusted });
    await t.start({ ...ownerRun, sentAt: "now" });
    expect(t.approvals).toHaveLength(1);
  });

  it("asks when the server does not say when the owner last wrote", async () => {
    for (const ownerMessageAt of [undefined, "yesterday"]) {
      const t = setup({ trusted });
      await t.start({
        ...director,
        startedBy: "owner",
        ...(ownerMessageAt === undefined ? {} : { ownerMessageAt }),
      });
      expect(t.approvals).toHaveLength(1);
    }
  });
});

describe("the server's time limit for a start", () => {
  const LIMIT_MS = 120_000;

  it("closes the dialog in time although the helper was slow to start", async () => {
    const closed: boolean[] = [];
    const t = setup({
      beforeRequest: (op) => {
        if (op === "configure") t.advance(20_000);
      },
      approve: (request) => {
        t.advance(LIMIT_MS - 25_000 - 1);
        closed.push(request.signal.aborted);
        t.advance(1);
        closed.push(request.signal.aborted);
        // The owner's click arrives when the server has given up.
        t.advance(6_000);
        return { allowed: true, allowTerminals: false };
      },
    });
    expect((await t.start()).result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(closed).toEqual([false, true]);
    expect(t.approvals).toHaveLength(1);
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("refuses an answer from after the limit although the dialog was never closed", async () => {
    const closed: boolean[] = [];
    const watched: string[] = [];
    const t = setup({
      beforeWatch: async () => void watched.push("watch"),
      approve: (request) => {
        t.sleepThrough(LIMIT_MS);
        closed.push(request.signal.aborted);
        return { allowed: true, allowTerminals: false };
      },
    });
    const reply = await t.start();
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(closed).toEqual([false]);
    // Refused at the answer itself, before anything of a session was set up.
    expect(watched).toEqual([]);
    expect(reply.audit.map((entry) => entry.kind)).not.toContain("session_approved");
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("does not open the dialog when there is no time left to answer it", async () => {
    const t = setup({
      beforeRequest: (op) => {
        if (op === "configure") t.advance(LIMIT_MS - 5_000);
      },
    });
    expect((await t.start()).result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(t.approvals).toHaveLength(0);
    expect(t.controller.snapshot().state).toBe("none");
  });

  it("ends a start that the input watch held up past it", async () => {
    const t = setup({ beforeWatch: async () => t.advance(LIMIT_MS) });
    expect((await t.start()).result).toMatchObject({ _tag: "refused", reason: "denied" });
    expect(t.controller.snapshot().state).toBe("none");
  });
});

describe("what Settings reads about the helper", () => {
  it("answers at once and starts the helper in the background", async () => {
    for (const [scenario, state] of [
      [HANDS_SCENARIO, "ready"],
      [BASE_SCENARIO, "none"],
    ] as const) {
      const t = setup({ scenario });
      expect(t.controller.readHands()).toBe("checking");
      expect(t.controller.hasHands()).toBe(false);
      await t.handsBecome(state);
      expect(t.controller.readHands()).toBe(state);
      expect(t.controller.hasHands()).toBe(state === "ready");
      expect(t.spawned).toHaveLength(1);
    }
  });

  it("does not use up the questions a session start needs", async () => {
    const hooks = { hello: { error: "input_failed", times: 3 } };
    const t = setup({ trusted: () => true, scenario: { ...HANDS_SCENARIO, hooks } });
    t.controller.readHands();
    await t.handsBecome("no_answer");
    for (let i = 0; i < 10; i += 1) expect(t.controller.readHands()).toBe("no_answer");
    expect((await t.start(ownerRun)).result).toMatchObject({ state: "active" });
    expect(t.approvals).toHaveLength(0);
    expect(t.controller.readHands()).toBe("ready");
  });

  it("leaves a helper that fails alone for a minute", async () => {
    const t = setup({
      beforeRequest: (op) => {
        if (op === "configure") throw new Error("broken");
      },
    });
    t.controller.readHands();
    await t.handsBecome("not_running");
    // Its process must not stay behind, or every later try would leave one more.
    await t.spawned[0]!.closed;
    for (let i = 0; i < 5; i += 1) expect(t.controller.readHands()).toBe("not_running");
    expect(t.spawned).toHaveLength(1);
    t.advance(HELPER_REST_MS);
    expect(t.controller.readHands()).toBe("checking");
    expect(t.spawned).toHaveLength(2);
    await t.handsBecome("not_running");
  });

  it("says so when a working helper stops", async () => {
    const t = setup({ scenario: HANDS_SCENARIO });
    t.controller.readHands();
    await t.handsBecome("ready");
    t.spawned[0]!.kill();
    await t.handsBecome("not_running");
    expect(t.controller.hasHands()).toBe(false);
    expect(t.controller.readHands()).toBe("not_running");
    expect(t.spawned).toHaveLength(1);
  });

  it("starts no helper once the app is quitting", async () => {
    const unused = setup();
    unused.controller.close();
    expect(unused.controller.readHands()).toBe("not_running");
    expect(unused.spawned).toHaveLength(0);

    const t = setup({ scenario: HANDS_SCENARIO });
    t.controller.readHands();
    await t.handsBecome("ready");
    t.controller.close();
    await t.spawned[0]!.closed;
    t.advance(HELPER_REST_MS);
    expect(t.controller.readHands()).toBe("not_running");
    expect(t.controller.hasHands()).toBe(false);
    expect(t.spawned).toHaveLength(1);
  });
});

describe("yielding to the owner", () => {
  const nudge = { kind: "mouse", dx: 40, dy: 0 };
  const click = { kind: "button" };
  const escape = { kind: "key", key: "escape", modifiers: [] };

  it("carries on by itself after the mouse has been still, with the same window in front", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    await t.owner(nudge);
    const typed = t.send({ _tag: "type", text: "hello" });
    t.advance(OWNER_QUIET_MS - 1);
    // More movement starts the quiet time again.
    await t.owner(nudge);
    t.advance(OWNER_QUIET_MS - 1);
    expect(t.controller.snapshot().state).toBe("yielding");
    expect(await t.inputs()).toEqual([]);
    await t.quiet();
    expect((await typed).result).toMatchObject({ _tag: "done" });
    expect(await t.inputs()).toHaveLength(1);
    expect(t.unsolicited.map((line) => line.kind)).toEqual(["session_paused", "session_resumed"]);
    // Scrolling is not reported, so an old coordinate is never clicked after a takeover.
    expect((await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result).toMatchObject({
      _tag: "refused",
    });
    expect((await t.send({ _tag: "left_mouse_down" })).result).toMatchObject({
      reason: "human_in_control",
    });
    expect(await t.inputs()).toHaveLength(1);
    await t.send({ _tag: "screenshot" });
    expect((await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result).toMatchObject({
      _tag: "done",
    });
  });

  it.each([
    ["a click", async (t: ReturnType<typeof setup>) => t.owner(click)],
    [
      "typing",
      async (t: ReturnType<typeof setup>) => t.owner({ kind: "key", key: "other", modifiers: [] }),
    ],
    [
      "another window in front",
      async (t: ReturnType<typeof setup>) => {
        await t.owner(nudge);
        await t.bring(MAIL.id);
      },
    ],
  ])("makes the agent look again after %s", async (_name, takeOver) => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    await takeOver(t);
    const waiting = t.send({ _tag: "type", text: "stale" });
    await t.quiet();
    expect((await waiting).result).toMatchObject({ reason: "human_in_control" });
    expect((await t.send({ _tag: "type", text: "stale" })).result).toMatchObject({
      reason: "human_in_control",
    });
    expect(await t.inputs()).toEqual([]);
    const look = await t.send({ _tag: "screenshot" });
    expect(look.result).toMatchObject({ _tag: "done", note: expect.stringContaining("changed") });
    await t.bring(SAFARI.id);
    expect((await t.send({ _tag: "type", text: "fresh" })).result).toMatchObject({ _tag: "done" });
  });

  it("does not run an action queued behind the screenshot that shows the change", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    await t.owner(click);
    const look = t.send({ _tag: "screenshot" });
    const blind = t.send({ _tag: "type", text: "blind" });
    await t.quiet();
    expect((await look).result).toMatchObject({ _tag: "done" });
    expect((await blind).result).toMatchObject({ reason: "human_in_control" });
    expect((await blind).result).not.toHaveProperty("uncertain");
    expect(await t.inputs()).toEqual([]);
  });

  it("reports an action cut off halfway as uncertain and never repeats it", async () => {
    let sends = 0;
    const t = setup({
      beforeRequest: async (op) => {
        if (op === "input" && ++sends === 2) await t.owner(nudge);
      },
    });
    await t.start();
    await t.send({ _tag: "screenshot" });
    const reply = await t.send({ _tag: "type", text: "word ".repeat(400) });
    expect(reply.result).toMatchObject({
      reason: "human_in_control",
      uncertain: true,
      message: expect.stringContaining("Uncertain"),
    });
    const before = (await t.inputs()).length;
    await t.quiet();
    expect(t.controller.snapshot().state).toBe("active");
    // Only the mouse moved, but the half-done text means the agent has to look.
    expect((await t.send({ _tag: "type", text: "more" })).result).toMatchObject({
      reason: "human_in_control",
    });
    expect(await t.inputs()).toHaveLength(before);
  });

  it("stops waiting after a while and sends nothing", async () => {
    const t = setup();
    await t.start();
    await t.owner(nudge);
    const typed = t.send({ _tag: "type", text: "late" });
    for (let waited = 0; waited < YIELD_WAIT_MS; waited += 1_000) {
      await t.owner(nudge);
      t.advance(1_000);
    }
    expect((await typed).result).toMatchObject({
      reason: "human_in_control",
      message: expect.stringContaining("Nothing was sent"),
    });
    expect(t.controller.snapshot().state).toBe("yielding");
    expect(await t.inputs()).toEqual([]);
  });

  it("tells the agent a yielded session comes back by itself", async () => {
    const t = setup();
    await t.start();
    await t.owner(nudge);
    expect((await t.send({ _tag: "session_status" })).result).toMatchObject({
      state: "paused",
      yours: true,
      message: expect.stringContaining("by itself"),
    });
  });

  it.each([
    ["Esc", (t: ReturnType<typeof setup>) => t.owner(escape), "escape"],
    [
      "the stop shortcut",
      (t: ReturnType<typeof setup>) => t.owner({ ...escape, modifiers: ["meta", "shift"] }),
      "kill_switch",
    ],
    [
      "the Stop button",
      async (t: ReturnType<typeof setup>) => t.controller.command("stop"),
      "stopped",
    ],
  ])("ends on %s while yielding, with everything that was queued", async (_name, stop, detail) => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    await t.owner(nudge);
    const queued = [
      t.send({ _tag: "type", text: "one" }),
      t.send({ _tag: "screenshot" }),
      t.send({ _tag: "type", text: "two" }),
    ];
    await stop(t);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ kind: "session_ended", detail });
    for (const reply of await Promise.all(queued))
      expect(reply.result).toMatchObject({ reason: "session_required" });
    t.advance(OWNER_QUIET_MS * 2);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.banners.at(-1)).toBe("hidden");
    expect(await t.inputs()).toEqual([]);
  });

  /** Holds the look that comes before control returns, so a test can act in the middle of it. */
  const holdRecheck = () => {
    let armed = false;
    let release = () => {};
    let reached = () => {};
    const atRecheck = new Promise<void>((resolve) => (reached = resolve));
    const beforeRequest = (op: string) => {
      if (!armed || op !== "frontmost") return;
      armed = false;
      reached();
      return new Promise<void>((resolve) => (release = resolve));
    };
    return { beforeRequest, arm: () => (armed = true), atRecheck, release: () => release() };
  };

  it("ends on Esc in the middle of taking control back", async () => {
    const hold = holdRecheck();
    const t = setup({ beforeRequest: hold.beforeRequest });
    await t.start();
    await t.send({ _tag: "screenshot" });
    await t.owner(nudge);
    const typed = t.send({ _tag: "type", text: "no" });
    hold.arm();
    t.advance(OWNER_QUIET_MS);
    await hold.atRecheck;
    await t.owner(escape);
    hold.release();
    expect((await typed).result).toMatchObject({ reason: "session_required" });
    expect(await t.inputs()).toEqual([]);
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.banners.at(-1)).toBe("hidden");
  });

  it("keeps yielding when the owner moves in the middle of taking control back", async () => {
    const hold = holdRecheck();
    const t = setup({ beforeRequest: hold.beforeRequest });
    await t.start();
    await t.owner(nudge);
    hold.arm();
    t.advance(OWNER_QUIET_MS);
    await hold.atRecheck;
    await t.owner(nudge);
    hold.release();
    await t.inputs();
    expect(t.controller.snapshot().state).toBe("yielding");
    await t.quiet();
    expect(t.controller.snapshot().state).toBe("active");
  });

  it("stays paused when the owner presses Pause while it yields", async () => {
    const t = setup();
    await t.start();
    await t.owner(nudge);
    const typed = t.send({ _tag: "type", text: "no" });
    t.controller.command("pause");
    expect((await typed).result).toMatchObject({ reason: "session_paused" });
    t.advance(OWNER_QUIET_MS * 4);
    expect(t.controller.snapshot().state).toBe("paused");
    t.controller.command("resume");
    expect(t.controller.snapshot().state).toBe("active");
  });

  it("does not charge the agent for the owner's time, and ends if the owner never stops", async () => {
    const t = setup();
    await t.send({ _tag: "start_session", purpose: "x", apps: ["Safari"], minutes: 2 });
    await t.owner(nudge);
    for (let minute = 0; minute < 3; minute++) {
      await t.owner(nudge);
      t.advance(1_000);
      await t.owner(nudge);
    }
    await t.quiet();
    t.advance(2 * 60_000 - 1);
    expect(t.controller.snapshot().state).toBe("active");
    t.advance(1);
    expect(t.controller.snapshot().state).toBe("none");

    await t.start();
    await t.owner(nudge);
    for (let waited = 0; waited < MAX_PAUSE_MS; waited += 1_000) {
      t.advance(1_000);
      if (t.controller.snapshot().state === "yielding") await t.owner(nudge);
    }
    expect(t.controller.snapshot().state).toBe("none");
    expect(t.unsolicited.at(-1)).toMatchObject({ detail: "expired" });
  });
});
