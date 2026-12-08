// @effect-diagnostics nodeBuiltinImport:off -- Runs the fake host control helper as a real child process.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EnvironmentId,
  ThreadId,
  type HostComputerAction,
  type HostComputerReply,
  type HostControlAuditEntry,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createHostControlController,
  KILL_BLOCK_MS,
  MAX_PAUSE_MS,
  type ApprovalRequest,
  type BannerState,
  type HostControlClock,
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
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) {
        timers.delete(id);
        timer.callback();
      }
    }
  };
  return { clock, advance };
}

const environmentId = EnvironmentId.make("environment-test");
const director = { threadId: ThreadId.make("thread-director"), label: "Director" };
const other = { threadId: ThreadId.make("thread-other"), label: "Skill Scraper" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(
  options: {
    readonly scenario?: object;
    readonly approve?: (request: ApprovalRequest) => { allowed: boolean; allowTerminals: boolean };
    readonly env?: Record<string, string>;
    readonly blockedUntil?: number;
  } = {},
) {
  const spawned: Spawned[] = [];
  const { clock, advance } = fakeClock();
  const approvals: ApprovalRequest[] = [];
  const banners: Array<BannerState | "hidden"> = [];
  const unsolicited: HostControlAuditEntry[] = [];
  const permissionHelp: string[][] = [];
  const awake: boolean[] = [];
  const blocks: number[] = [];
  let helper: HostHelper | undefined;
  let counter = 0;
  const controller = createHostControlController({
    os: "mac",
    clock,
    keepAwake: (on) => awake.push(on),
    onBlockedUntil: (until) => blocks.push(until),
    ...(options.blockedUntil === undefined ? {} : { blockedUntil: options.blockedUntil }),
    randomId: () => `id-${++counter}`,
    ownPids: [process.pid],
    ui: {
      askApproval: async (request) => {
        approvals.push(request);
        return options.approve?.(request) ?? { allowed: true, allowTerminals: false };
      },
      showBanner: (state) => banners.push(state),
      hideBanner: () => banners.push("hidden"),
      showPermissionHelp: (missing) => permissionHelp.push([...missing]),
    },
    onAudit: (_environment, entries) => unsolicited.push(...entries),
    startHelper: async (callbacks) => {
      helper = await startHostHelper({
        path: FAKE_HELPER,
        spawn: spawnFake(options.scenario ?? BASE_SCENARIO, spawned, options.env),
        ...callbacks,
      });
      return helper;
    },
  });
  cleanups.push(() => controller.close());
  let request = 0;
  const send = (action: HostComputerAction, requester = director): Promise<HostComputerReply> =>
    controller.handle(environmentId, {
      requestId: `host-${++request}`,
      requester,
      action,
      timeoutMs: 120_000,
    });
  const owner = (input: object) =>
    // The fake helper's test-only op stands in for the owner touching the mouse or keyboard.
    (helper!.request as (message: object) => Promise<unknown>)({ op: "__owner", input });
  const log = async () =>
    (
      (await (helper!.request as (message: object) => Promise<unknown>)({ op: "__log" })) as {
        log: Array<{ input?: unknown; capture?: unknown }>;
      }
    ).log;
  const inputs = async () => (await log()).flatMap((line) => (line.input ? [line.input] : []));
  const captures = async () =>
    (await log()).flatMap((line) => (line.capture ? [line.capture] : []));
  const start = () =>
    send({ _tag: "start_session", purpose: "Fill in the shared doc", apps: ["Safari"] });
  return {
    controller,
    send,
    start,
    owner,
    inputs,
    captures,
    approvals,
    banners,
    unsolicited,
    permissionHelp,
    awake,
    blocks,
    advance,
    spawned,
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
    expect(typed.audit[0]?.detail).toBe("typed 12 characters");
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
    expect(reply.result).toEqual({ _tag: "apps", apps: [{ id: SAFARI.id, name: "Safari" }] });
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

  it("pauses when the owner moves the mouse more than a few pixels, until they resume", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    await t.owner({ kind: "mouse", dx: 3, dy: 3 });
    expect(t.controller.snapshot().state).toBe("active");
    await t.owner({ kind: "mouse", dx: 6, dy: 4 });
    expect(t.controller.snapshot().state).toBe("paused");
    expect(t.unsolicited.map((line) => line.kind)).toEqual(["session_paused"]);
    expect((await t.send({ _tag: "left_click", at: { x: 1, y: 1 } })).result).toMatchObject({
      reason: "human_in_control",
    });
    t.controller.command("resume");
    expect(t.controller.snapshot().state).toBe("active");
    // The screen may have changed: a new screenshot comes first.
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

  it("lets the owner's hand leave the mouse after Resume without pausing again", async () => {
    const t = setup();
    await t.start();
    await t.send({ _tag: "screenshot" });
    await t.owner({ kind: "mouse", dx: 20, dy: 0 });
    t.controller.command("resume");
    await t.owner({ kind: "mouse", dx: 30, dy: 0 });
    await t.owner({ kind: "key", key: "other", modifiers: [] });
    expect(t.controller.snapshot().state).toBe("active");
    t.advance(2_001);
    await t.owner({ kind: "mouse", dx: 30, dy: 0 });
    expect(t.controller.snapshot().state).toBe("paused");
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

  it("pauses on any key or click of the owner's", async () => {
    const t = setup();
    await t.start();
    await t.owner({ kind: "key", key: "other", modifiers: [] });
    expect(t.controller.snapshot().state).toBe("paused");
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
    expect((await t.start()).result).toMatchObject({ _tag: "refused", reason: "not_available" });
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
    expect(reply.result).toMatchObject({ _tag: "refused", reason: "not_available" });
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
