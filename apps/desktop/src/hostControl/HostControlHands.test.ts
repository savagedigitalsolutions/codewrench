// @effect-diagnostics nodeBuiltinImport:off -- Runs the fake host control helper as a real child process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  EnvironmentId,
  HostComputerResult,
  ThreadId,
  type HostComputerAction,
  type HostComputerOs,
  type HostComputerReply,
  type HostComputerRequest,
  type HostComputerRequester,
  type HostControlAuditEntry,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { HandsFiles } from "./handsFiles.ts";
import { ADDRESS_TIMEOUT_MS } from "./handsPages.ts";
import {
  CONFIRM_REPLY_MARGIN_MS,
  createHostControlController,
  HELLO_TIMEOUT_MS,
  type ConfirmRequest,
  type HostControlClock,
} from "./HostControlController.ts";
import { startHostHelper, type HelperChild, type HostHelper } from "./HostHelperProcess.ts";
import { LOOK_TIMEOUT_MS } from "./pressCheck.ts";

const FAKE_HELPER = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../../native/host-control-protocol/fake-helper.mjs",
);
const TIMEOUT_MS = 180_000;
const asServerReads = Schema.decodeUnknownSync(HostComputerResult);
const environmentId = EnvironmentId.make("environment-hands");
const director: HostComputerRequester = {
  threadId: ThreadId.make("thread-director"),
  label: "Director",
  startedBy: "owner",
  ownerMessageAt: "2026-12-21T11:59:00.000Z",
  sentAt: "2026-12-21T12:00:00.000Z",
};

const SAFARI = { id: "com.apple.Safari", name: "Safari", pid: 11 };
const NOTES = { id: "com.example.notes", name: "Jotter", pid: 14 };
const MAIL = { id: "com.apple.mail", name: "Mail", pid: 12 };

const PAGE = "https://example.com/work";
const BANK = "https://www.chase.com/accounts";
const PORTAL = "https://mail.google.com/mail/u/0/";

/** Where an element sits: one of a column of small ones down the left side. */
const at = (y: number, more: object = {}) => ({ x: 10, y, width: 80, height: 20, ...more });
const page = (address: string | null, title: string, elements: ReadonlyArray<object> = []) => ({
  windowId: "w-page",
  appId: SAFARI.id,
  title,
  ...(address === null ? {} : { address }),
  x: 0,
  y: 0,
  width: 1280,
  height: 800,
  elements,
});
const notes = (elements: ReadonlyArray<object>, more: object = {}) => ({
  windowId: "w-notes",
  appId: NOTES.id,
  title: "Draft",
  x: 0,
  y: 0,
  width: 1280,
  height: 800,
  elements,
  ...more,
});
const button = (name: string, more: object = {}) => ({
  key: `b-${name}`,
  role: "button",
  name,
  ...more,
});
const field = (more: object = {}) => ({
  key: "field",
  role: "text_field",
  name: "Body",
  value: "",
  actions: ["focus", "set_text"],
  ...more,
});

const scenario = (more: object = {}) => ({
  os: "mac",
  hands: true,
  screen: { width: 1280, height: 800 },
  apps: [SAFARI, NOTES, MAIL],
  windows: [
    page(PAGE, "Work", [
      button("Refresh"),
      button("Tick", { checked: false, bounds: at(40) }),
      button("Send", { bounds: at(70) }),
    ]),
    notes([field(), button("Delete")]),
  ],
  frontmost: SAFARI.id,
  ...more,
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Answers the owner's dialog. Without one the dialog stays open until it is closed for them. */
type Answer = (request: ConfirmRequest) => boolean | Promise<boolean>;

function setup(
  options: {
    readonly scenario?: object;
    readonly answer?: Answer;
    readonly trusted?: boolean;
    readonly files?: HandsFiles;
    readonly ownHosts?: ReadonlyArray<string>;
    readonly os?: HostComputerOs;
    readonly allowTerminals?: boolean;
    /** What the session is asked for. */
    readonly apps?: ReadonlyArray<string>;
  } = {},
) {
  let now = Date.parse("2026-12-21T12:00:00Z");
  const timers = new Map<number, { at: number; callback: () => void }>();
  let next = 1;
  const clock: HostControlClock = {
    now: () => now,
    monotonic: () => now,
    setTimeout: (callback, ms) => {
      timers.set(next, { at: now + ms, callback });
      return next++;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    sleep: async () => undefined,
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at <= now && timers.delete(id)) timer.callback();
    }
  };
  let helper: HostHelper | undefined;
  let child: NodeChildProcess.ChildProcess | undefined;
  const confirms: ConfirmRequest[] = [];
  const closed: ConfirmRequest[] = [];
  const unsolicited: HostControlAuditEntry[] = [];
  const asked: string[] = [];
  let approvals = 0;
  let ids = 0;
  const os = options.os ?? "mac";
  const controller = createHostControlController({
    os,
    clock,
    randomId: () => `id-${++ids}`,
    ownPids: [process.pid],
    ...(options.trusted ? { trusted: () => true } : {}),
    files:
      options.files ??
      new HandsFiles({
        scope: () => ({ platform: os === "mac" ? "darwin" : "win32", roots: [] }),
        trash: () => Promise.reject(new Error("Nothing may be trashed here.")),
      }),
    ...(options.ownHosts ? { ownHosts: () => options.ownHosts! } : {}),
    ui: {
      askApproval: async () => {
        approvals += 1;
        return { allowed: true, allowTerminals: options.allowTerminals === true };
      },
      askConfirm: (request) => {
        confirms.push(request);
        if (options.answer) return Promise.resolve(options.answer(request));
        return new Promise<boolean>((resolve) => {
          request.signal.addEventListener("abort", () => {
            closed.push(request);
            resolve(false);
          });
        });
      },
      showBanner: () => undefined,
      hideBanner: () => undefined,
      showTrustNotSaved: () => undefined,
      showPermissionHelp: () => undefined,
    },
    onAudit: (_environment, entries) => unsolicited.push(...entries),
    startHelper: async (callbacks) => {
      helper = await startHostHelper({
        path: FAKE_HELPER,
        spawn: (path): HelperChild => {
          const started = NodeChildProcess.spawn(process.execPath, [path], {
            stdio: ["pipe", "pipe", "ignore"],
            env: {
              ...process.env,
              FAKE_HOST_HELPER_SCENARIO: JSON.stringify(options.scenario ?? scenario()),
            },
          });
          child = started;
          started.stdin.on("error", () => undefined);
          started.stdout.setEncoding("utf8");
          return {
            onStdout: (listener) => started.stdout.on("data", listener),
            onExit: (listener) => started.on("close", listener),
            onError: (listener) => started.on("error", listener),
            writeLine: (line) => {
              asked.push((JSON.parse(line) as { op: string }).op);
              started.stdin.write(`${line}\n`);
            },
            kill: () => started.kill(),
          };
        },
        ...callbacks,
      });
      return helper;
    },
  });
  cleanups.push(() => {
    controller.close();
    child?.kill();
  });
  let request = 0;
  const reply = (
    action: HostComputerAction,
    more: Partial<HostComputerRequest> = {},
  ): Promise<HostComputerReply> =>
    controller.handle(environmentId, {
      requestId: `hands-${++request}`,
      requester: director,
      action,
      timeoutMs: TIMEOUT_MS,
      ...more,
    });
  const send = async (action: HostComputerAction): Promise<HostComputerResult> =>
    (await reply(action)).result;
  /** The fake helper's test-only ops. */
  const raw = (message: object) =>
    (helper!.request as (message: object) => Promise<unknown>)(message);
  const log = async () =>
    ((await raw({ op: "__log" })) as { log: Array<Record<string, unknown>> }).log;
  return {
    controller,
    advance,
    confirms,
    closed,
    unsolicited,
    /** Every op the helper was sent. */
    asked,
    approvals: () => approvals,
    reply,
    send,
    /** The same action, sent with `askFirst`. */
    ask: async (action: HostComputerAction) => (await reply(action, { askFirst: true })).result,
    log,
    /** What was done to the apps, leaving out screenshots and window reads. */
    done: async () => (await log()).filter((line) => !("capture" in line || "watch" in line)),
    change: (change: object) => raw({ op: "__set", change }),
    hook: (hooks: object) => raw({ op: "__hook", hooks }),
    owner: (input: object) => raw({ op: "__owner", input }),
    start: () =>
      send({
        _tag: "start_session",
        purpose: "Tidy the shared doc",
        apps: options.apps ?? ["Safari", "Jotter"],
      }),
    /** Lists an app and gives the handle of one element. */
    find: async (appId: string, name: string) => {
      const result = await send({ _tag: "list_elements", appId });
      if (result._tag !== "elements") throw new Error(`Not a listing: ${JSON.stringify(result)}`);
      const element = result.elements.find((one) => one.name === name);
      if (!element) throw new Error(`No element ${name}`);
      return { snapshot: result.snapshot, ref: element.ref };
    },
  };
}
type World = ReturnType<typeof setup>;

const refusedFor = (result: HostComputerResult) =>
  result._tag === "refused" ? result.reason : result._tag;
const until = async (ready: () => boolean | Promise<boolean>) => {
  while (!(await ready())) await new Promise((resolve) => setImmediate(resolve));
};
const ready = async (options: Parameters<typeof setup>[0] = {}): Promise<World> => {
  const world = setup(options);
  expect((await world.start())._tag).not.toBe("refused");
  return world;
};

describe("which helpers get hands", () => {
  it("offers them only when the running helper says so", async () => {
    expect(await setup().controller.canUseHands()).toBe(true);
    expect(await setup({ scenario: scenario({ hands: false }) }).controller.canUseHands()).toBe(
      false,
    );
  });

  it("refuses them on an older helper and leaves the mouse as it was", async () => {
    const world = await ready({ scenario: scenario({ hands: false }) });
    expect(refusedFor(await world.send({ _tag: "list_elements", appId: SAFARI.id }))).toBe(
      "not_available",
    );
    await world.send({ _tag: "screenshot" });
    expect((await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
  });

  const hellos = (world: World) => world.asked.filter((op) => op === "hello").length;

  it.each([
    ["refused", { error: "input_failed" }],
    ["unreadable", { garbled: true }],
  ])("asks again when the first answer was %s", async (_, hook) => {
    const world = setup({ scenario: scenario({ hooks: { hello: { ...hook, times: 2 } } }) });
    expect(await world.controller.canUseHands()).toBe(true);
    expect(hellos(world)).toBe(3);
  });

  it("asks again when the first answer never came", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const world = setup({ scenario: scenario({ hooks: { hello: { silent: true } } }) });
    const offered = world.controller.canUseHands();
    await until(() => hellos(world) === 1);
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS);
    expect(await offered).toBe(true);
    expect(hellos(world)).toBe(2);
  });

  it("stops asking after a while, and works by mouse meanwhile", async () => {
    const world = await ready({
      scenario: scenario({ hooks: { hello: { error: "input_failed", times: 99 } } }),
    });
    expect(hellos(world)).toBe(3);
    await world.send({ _tag: "screenshot" });
    expect((await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }))._tag).toBe("done");
    for (let i = 0; i < 9; i += 1) expect(await world.controller.canUseHands()).toBe(false);
    expect(hellos(world)).toBe(6);
  });

  it("offers them later without a new helper", async () => {
    const world = setup({
      scenario: scenario({ hooks: { hello: { error: "input_failed", times: 4 } } }),
    });
    expect(await world.controller.canUseHands()).toBe(false);
    expect(await world.controller.canUseHands()).toBe(true);
    expect(world.asked.filter((op) => op === "configure")).toHaveLength(1);
  });

  it.each([
    ["has no hands", { hands: false }],
    ["does not know the question", { hooks: { hello: { error: "invalid_request", times: 99 } } }],
  ])("asks once when the helper %s", async (_, more) => {
    const world = setup({ scenario: scenario(more) });
    expect(await world.controller.canUseHands()).toBe(false);
    expect(await world.controller.canUseHands()).toBe(false);
    expect(hellos(world)).toBe(1);
  });

  it("needs a session first", async () => {
    expect(refusedFor(await setup().send({ _tag: "list_elements", appId: SAFARI.id }))).toBe(
      "session_required",
    );
  });
});

describe("elements", () => {
  it("lists, reads and presses, and says when the press showed", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    expect(await world.send({ _tag: "read_element", ...tick })).toMatchObject({
      _tag: "element",
      element: { name: "Tick", checked: false },
    });
    expect(await world.send({ _tag: "press_element", ...tick })).toMatchObject({
      _tag: "acted",
      verified: true,
      element: { checked: true },
    });
    expect(world.confirms).toHaveLength(0);
    expect(await world.done()).toEqual([{ act: "press", key: "b-Tick" }]);
  });

  it("does not call a press that changed nothing a success", async () => {
    const world = await ready();
    const refresh = await world.find(SAFARI.id, "Refresh");
    expect(await world.send({ _tag: "press_element", ...refresh })).toMatchObject({
      _tag: "acted",
      verified: false,
      note: expect.stringContaining("do not repeat it blindly"),
    });
  });

  it("refuses a page that became a bank between the list and the press", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    await world.change({ windows: [page(BANK, "Work", [button("Tick", { checked: false })])] });
    expect(refusedFor(await world.send({ _tag: "press_element", ...tick }))).toBe("blocked_app");
    expect(refusedFor(await world.send({ _tag: "list_elements", appId: SAFARI.id }))).toBe(
      "blocked_app",
    );
    expect(await world.done()).toEqual([]);
  });

  it("goes by the title too when a list does not tell the page's address", async () => {
    // Left out means that nobody could tell, not that there is no page.
    const titled = (title: string, more: object = {}) =>
      scenario({ windows: [{ ...page(PAGE, title, [button("Refresh")]), ...more }] });
    const list = { _tag: "list_elements", appId: SAFARI.id } as const;
    const untold = { unlistedAddress: true };
    const unknown = await ready({ scenario: titled("Chase Online Banking", untold) });
    expect(refusedFor(await unknown.send(list))).toBe("blocked_app");
    const plain = await ready({ scenario: titled("Work", untold) });
    expect(await plain.send(list)).toMatchObject({ _tag: "elements", title: "Work" });
    const told = await ready({ scenario: titled("Chase Online Banking") });
    expect(await told.send(list)).toMatchObject({ _tag: "elements", address: PAGE });
  });

  it("passes on what a helper says about menus, access keys and links, and works without it", async () => {
    const about = async (elements: ReadonlyArray<object>, more: object = {}) => {
      const window = { ...page(PAGE, "Work", elements), ...more };
      const world = await ready({ scenario: scenario({ windows: [window] }) });
      const listed = await world.send({ _tag: "list_elements", appId: SAFARI.id });
      return asServerReads(listed);
    };
    const mail = { role: "link", linkScheme: "mailto" };
    const told = await about(
      [button("Save", { accessKey: "Alt+S" }), button("Write to us", mail)],
      { menuMode: true, keyTips: false },
    );
    expect(told).toMatchObject({
      menuMode: true,
      keyTips: false,
      elements: [{ accessKey: "Alt+S" }, { linkScheme: "mailto" }],
    });
    const older = await about([button("Save"), button("Write to us", { role: "link" })]);
    expect(older).toMatchObject({ _tag: "elements", elements: [{ name: "Save" }, {}] });
    for (const field of ["menuMode", "keyTips", "accessKey", "linkScheme"]) {
      expect(JSON.stringify(older)).not.toContain(field);
    }
  });

  it("gives nothing from a blocked page a press led to", async () => {
    const world = await ready({
      scenario: scenario({
        windows: [
          page(PAGE, "Work", [
            button("Open", { onPress: { windows: [page(BANK, "Balance 4,200", [])] } }),
          ]),
        ],
      }),
    });
    const open = await world.find(SAFARI.id, "Open");
    const result = await world.send({ _tag: "press_element", ...open });
    expect(result).toMatchObject({ _tag: "acted" });
    expect(JSON.stringify(result)).not.toMatch(/Balance|chase/u);
    expect(refusedFor(await world.send({ _tag: "list_elements", appId: SAFARI.id }))).toBe(
      "blocked_app",
    );
  });

  it("refuses an id from an old list, another session or nowhere", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    for (let count = 0; count < 5; count += 1) await world.find(SAFARI.id, "Tick");
    expect(refusedFor(await world.send({ _tag: "press_element", ...tick }))).toBe("stale_element");
    const fresh = await world.find(SAFARI.id, "Tick");
    expect(
      refusedFor(await world.send({ _tag: "press_element", snapshot: fresh.snapshot, ref: "e99" })),
    ).toBe("stale_element");
    await world.send({ _tag: "end_session" });
    await world.start();
    expect(refusedFor(await world.send({ _tag: "press_element", ...fresh }))).toBe("stale_element");
    expect(await world.done()).toEqual([]);
  });

  it("refuses an element whose name turned into Send", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    await world.change({
      windows: [page(PAGE, "Work", [{ key: "b-Tick", role: "button", name: "Send" }])],
    });
    expect(refusedFor(await world.send({ _tag: "press_element", ...tick }))).toBe("stale_element");
    expect(world.confirms).toHaveLength(0);
    expect(await world.done()).toEqual([]);
  });

  it("refuses when the name changes between the last look and the press", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    await world.hook({
      act: {
        before: { windows: [page(PAGE, "Work", [{ key: "b-Tick", role: "button", name: "Pay" }])] },
      },
    });
    expect(refusedFor(await world.send({ _tag: "press_element", ...tick }))).toBe("stale_element");
    expect(await world.done()).toEqual([]);
  });

  it("refuses when another window takes the place of the listed one", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    await world.change({
      windows: [
        { ...page(PAGE, "Work", [button("Tick", { checked: false })]), windowId: "w-other" },
      ],
    });
    expect(refusedFor(await world.send({ _tag: "press_element", ...tick }))).toBe("stale_element");
    expect(await world.done()).toEqual([]);
  });

  it("never reads, presses or fills a password field", async () => {
    const world = await ready({
      scenario: scenario({
        windows: [
          page(PAGE, "Sign up", [
            { key: "pw", role: "text_field", name: "Password", value: "hunter2", secure: true },
          ]),
        ],
      }),
    });
    const secret = await world.find(SAFARI.id, "Password");
    const read = await world.send({ _tag: "read_element", ...secret });
    expect(JSON.stringify(read)).not.toContain("hunter2");
    for (const action of [
      { _tag: "press_element", ...secret },
      { _tag: "press_element", ...secret, how: "focus" },
      { _tag: "set_element_text", ...secret, text: "x" },
    ] as const) {
      expect(refusedFor(await world.send(action))).toBe("secure_field");
    }
    expect(await world.done()).toEqual([]);
  });

  it("stays out of apps the session does not cover", async () => {
    const world = await ready();
    expect(refusedFor(await world.send({ _tag: "list_elements", appId: MAIL.id }))).toBe(
      "blocked_app",
    );
  });

  it("keeps out of CodeWrench's own page, wherever it is served", async () => {
    const world = await ready({
      ownHosts: ["http://192.168.1.9:3773"],
      scenario: scenario({ windows: [page("http://192.168.1.9:3773/", "Threads", [])] }),
    });
    expect(refusedFor(await world.send({ _tag: "list_elements", appId: SAFARI.id }))).toBe(
      "blocked_app",
    );
  });

  it("puts no name, value, title or address in the owner's timeline", async () => {
    const world = await ready({ answer: () => true });
    const listing = await world.reply({ _tag: "list_elements", appId: SAFARI.id });
    const tick = await world.find(SAFARI.id, "Tick");
    const pressed = await world.reply({ _tag: "press_element", ...tick });
    const body = await world.find(NOTES.id, "Body");
    const typed = await world.reply({ _tag: "set_element_text", ...body, text: "private words" });
    const audit = JSON.stringify([listing.audit, pressed.audit, typed.audit, world.unsolicited]);
    expect(audit).not.toMatch(/Tick|Body|Work|Draft|example\.com|private words/u);
  });
});

describe("the owner's yes", () => {
  it.each(["Send", "Pay now", "Delete", "Publish", "\u0405end"])("asks before %s", async (name) => {
    const world = await ready({
      answer: () => true,
      scenario: scenario({ windows: [page(PAGE, "Work", [button(name, { gone: true })])] }),
    });
    const target = await world.find(SAFARI.id, name);
    expect((await world.send({ _tag: "press_element", ...target }))._tag).toBe("acted");
    expect(world.confirms).toHaveLength(1);
    expect(await world.done()).toEqual([{ act: "press", key: `b-${name}` }]);
  });

  it("sends nothing after a no", async () => {
    const world = await ready({ answer: () => false });
    const target = await world.find(SAFARI.id, "Send");
    expect(refusedFor(await world.send({ _tag: "press_element", ...target }))).toBe("denied");
    expect(await world.done()).toEqual([]);
  });

  it("is still needed on a trusted computer", async () => {
    const world = await ready({ trusted: true, answer: () => false });
    expect(world.approvals()).toBe(0);
    const target = await world.find(SAFARI.id, "Send");
    expect(refusedFor(await world.send({ _tag: "press_element", ...target }))).toBe("denied");
    expect(world.confirms).toHaveLength(1);
    expect(await world.done()).toEqual([]);
  });

  it("closes as a no before the server stops waiting", async () => {
    const world = await ready();
    const target = await world.find(SAFARI.id, "Send");
    const pending = world.send({ _tag: "press_element", ...target });
    await until(() => world.confirms.length === 1);
    world.advance(TIMEOUT_MS - CONFIRM_REPLY_MARGIN_MS);
    expect(refusedFor(await pending)).toBe("denied");
    expect(world.closed).toHaveLength(1);
    expect(await world.done()).toEqual([]);
  });

  it.each([
    ["Stop", (world: World) => world.controller.command("stop")],
    ["Esc", (world: World) => world.owner({ kind: "key", key: "escape", modifiers: [] })],
  ])("closes when the owner uses %s", async (_name, stop) => {
    const world = await ready();
    const target = await world.find(SAFARI.id, "Send");
    const pending = world.send({ _tag: "press_element", ...target });
    await until(() => world.confirms.length === 1);
    await stop(world);
    expect((await pending)._tag).toBe("refused");
    expect(world.closed).toHaveLength(1);
    expect((await world.log()).filter((line) => "act" in line)).toEqual([]);
  });

  it("looks again after the yes", async () => {
    let world: World;
    world = await ready({
      answer: async () => {
        await world.change({ windows: [page(BANK, "Work", [button("Send")])] });
        return true;
      },
    });
    const target = await world.find(SAFARI.id, "Send");
    expect(refusedFor(await world.send({ _tag: "press_element", ...target }))).toBe("blocked_app");
    expect(await world.done()).toEqual([]);
  });

  it("covers menus as well as buttons", async () => {
    const world = await ready({ answer: () => false });
    expect(
      refusedFor(
        await world.send({ _tag: "choose_menu", appId: NOTES.id, path: ["File", "Delete"] }),
      ),
    ).toBe("denied");
    expect(await world.done()).toEqual([]);
  });
});

describe("what leads to a blocked app", () => {
  const LEADS = "That leads to something agents never control";
  const FINDER = { id: "com.apple.finder", name: "Finder", pid: 15 };
  const onNotes = (elements: ReadonlyArray<object>, more: object = {}) =>
    scenario({ windows: [notes(elements, more)], frontmost: NOTES.id });
  const onPage = (elements: ReadonlyArray<object>) =>
    scenario({ windows: [page(PAGE, "Work", elements)] });
  const looking = async (options: Parameters<typeof setup>[0]) => {
    const world = await ready(options);
    await world.send({ _tag: "screenshot" });
    return world;
  };
  const refusal = { _tag: "refused", reason: "blocked_app" };
  const web = { key: "page", role: "web_area", name: "Work", actions: [] };
  const link = (linkScheme?: string) =>
    button("Get in touch", {
      role: "link",
      parent: "page",
      bounds: at(10),
      ...(linkScheme === undefined ? {} : { linkScheme }),
    });

  it("refuses a link that starts one, pressed or clicked, and does not name it", async () => {
    const world = await looking({ scenario: onPage([web, link("mailto")]) });
    const target = await world.find(SAFARI.id, "Get in touch");
    for (const action of [
      { _tag: "press_element", ...target },
      { _tag: "left_click", at: { x: 20, y: 20 } },
    ] as const) {
      const result = await world.send(action);
      expect(result).toMatchObject({ ...refusal, message: expect.stringContaining(LEADS) });
      expect(JSON.stringify(result)).not.toContain("Get in touch");
    }
    expect(world.confirms).toHaveLength(0);
    expect((await world.log()).filter((line) => "act" in line || "input" in line)).toEqual([]);
  });

  it("refuses Enter on such a link", async () => {
    const focused = { ...link("sms"), focused: true };
    const world = await looking({ scenario: onPage([web, focused]) });
    expect(await world.send({ _tag: "key", combo: "Return" })).toMatchObject(refusal);
    expect(world.confirms).toHaveLength(0);
  });

  it("asks about a link nobody knows, and leaves web links alone", async () => {
    for (const [scheme, asked] of [
      ["figma", 1],
      ["https", 0],
      [undefined, 0],
    ] as const) {
      const world = await ready({ scenario: onPage([web, link(scheme)]), answer: () => true });
      const target = await world.find(SAFARI.id, "Get in touch");
      const result = await world.send({ _tag: "press_element", ...target });
      expect(result._tag, scheme).toBe("acted");
      expect(world.confirms, scheme).toHaveLength(asked);
    }
  });

  it("refuses a button in a page that opens one, and not one that only names it", async () => {
    const buttons = ["Open in Slack", "Slack integration"].map((name) =>
      button(name, { parent: "page" }),
    );
    const world = await ready({ scenario: onPage([web, ...buttons]) });
    const opens = await world.find(SAFARI.id, "Open in Slack");
    expect(await world.send({ _tag: "press_element", ...opens })).toMatchObject(refusal);
    const own = await world.find(SAFARI.id, "Slack integration");
    expect((await world.send({ _tag: "press_element", ...own }))._tag).toBe("acted");
  });

  it("refuses a menu item that leads to one", async () => {
    const world = await ready();
    for (const path of [
      ["File", "Share", "Mail"],
      ["Edit", "Open in Terminal"],
    ]) {
      expect(await world.send({ _tag: "choose_menu", appId: NOTES.id, path })).toMatchObject(
        refusal,
      );
    }
    expect(await world.done()).toEqual([]);
  });

  it("asks before Y on a message box presses Yes to a risky question", async () => {
    const box = (question: string) => [
      { key: "question", role: "text", name: question, bounds: at(100), actions: [] },
      button("Yes", { accessKey: "Alt+Y", bounds: at(10) }),
      button("No", { accessKey: "Alt+N", bounds: at(40), focused: true }),
    ];
    const asked = async (question: string, combo: string) => {
      const world = await looking({
        os: "windows",
        scenario: { ...onNotes(box(question)), os: "windows" },
        answer: () => false,
      });
      const result = await world.send({ _tag: "key", combo });
      return [refusedFor(result), world.confirms.length];
    };
    expect(await asked("Delete this file?", "y")).toEqual(["denied", 1]);
    expect(await asked("Delete this file?", "n")).toEqual(["done", 0]);
    expect(await asked("Keep this file?", "y")).toEqual(["done", 0]);
  });

  it("asks about a letter that fits no key tip, and not about one that does", async () => {
    const tips = [
      button("Bold", { accessKey: "Alt, H, 1", bounds: at(10) }),
      button("Send", { accessKey: "Alt, H, S", bounds: at(40) }),
    ];
    const asked = async (combo: string) => {
      const world = await looking({
        os: "windows",
        scenario: { ...onNotes(tips, { keyTips: true }), os: "windows" },
        answer: () => false,
      });
      const result = await world.send({ _tag: "key", combo });
      return [refusedFor(result), world.confirms.length];
    };
    expect(await asked("1")).toEqual(["done", 0]);
    expect(await asked("s")).toEqual(["denied", 1]);
    expect(await asked("q")).toEqual(["denied", 1]);
  });

  it("types a word past buttons that have its letters, and names the button a letter presses", async () => {
    const send = async (action: HostComputerAction, open: string) => {
      const buttons = [
        { ...button("Document"), role: "group", focused: true, actions: [] },
        button("Open in Slack", { accessKey: "Alt+O", bounds: at(10) }),
        button(open, { accessKey: "Alt+M", bounds: at(40) }),
      ];
      const world = await looking({
        os: "windows",
        scenario: { ...onNotes(buttons), os: "windows" },
        answer: () => false,
      });
      const result = await world.send(action);
      return [refusedFor(result), world.confirms.map(({ subject }) => subject)];
    };
    expect(await send({ _tag: "type", text: "room" }, "More")).toEqual(["done", []]);
    expect(await send({ _tag: "key", combo: "o" }, "More")).toEqual(["blocked_app", []]);
    expect(await send({ _tag: "key", combo: "m" }, "Open in Messages")).toEqual([
      "denied",
      ["Open in Messages"],
    ]);
  });

  it("refuses to open a selected one in Finder", async () => {
    const press = async (name: string, combo: string) => {
      const row = { key: "row", role: "row", name, selected: true, focused: true, actions: [] };
      const world = await ready({
        scenario: scenario({
          apps: [FINDER, NOTES],
          windows: [{ ...notes([row]), appId: FINDER.id }],
          frontmost: FINDER.id,
        }),
        apps: ["Finder"],
      });
      await world.send({ _tag: "screenshot" });
      return refusedFor(await world.send({ _tag: "key", combo }));
    };
    for (const combo of ["cmd+o", "cmd+Down"]) {
      expect(await press("Terminal.app", combo), combo).toBe("blocked_app");
      expect(await press("Budget.xlsx", combo), combo).toBe("done");
    }
  });

  it("asks before a double click on a file that may be an app, and not before a click", async () => {
    const file = (name: string, kind?: string) => [
      { key: "row", role: "row", name: "", bounds: at(40), actions: ["select"] },
      { key: "name", parent: "row", role: "text", name, bounds: at(40), actions: [] },
      ...(kind === undefined
        ? []
        : [{ key: "kind", parent: "row", role: "text", name: kind, actions: [] }]),
    ];
    const press = async (tag: "left_click" | "double_click", name: string, kind?: string) => {
      const world = await ready({
        scenario: scenario({
          apps: [FINDER, NOTES],
          windows: [{ ...notes(file(name, kind)), appId: FINDER.id }],
          frontmost: FINDER.id,
        }),
        apps: ["Finder"],
        answer: () => false,
      });
      await world.send({ _tag: "screenshot" });
      const answer = refusedFor(await world.send({ _tag: tag, at: { x: 20, y: 45 } }));
      return [answer, world.confirms.map(({ subject }) => subject)];
    };
    expect(await press("left_click", "Bank")).toEqual(["done", []]);
    expect(await press("double_click", "Bank")).toEqual(["denied", ["Bank"]]);
    expect(await press("double_click", "Bank", "Folder")).toEqual(["done", []]);
    expect(await press("double_click", "Budget.xlsx")).toEqual(["done", []]);
    expect(await press("left_click", "Slack")).toEqual(["blocked_app", []]);
    expect(await press("double_click", "Slack")).toEqual(["blocked_app", []]);
    expect(await press("double_click", "Slack", "Folder")).toEqual(["done", []]);
  });

  it("lets a terminal be opened where the owner allowed terminals", async () => {
    const press = async (allowTerminals: boolean, name: string) => {
      const world = await ready({ scenario: onNotes([button(name)]), allowTerminals });
      const target = await world.find(NOTES.id, name);
      return refusedFor(await world.send({ _tag: "press_element", ...target }));
    };
    expect(await press(false, "Toggle Terminal")).toBe("blocked_app");
    expect(await press(true, "Toggle Terminal")).toBe("acted");
    expect(await press(true, "Send via Slack")).toBe("blocked_app");
  });
});

describe("text", () => {
  const withField = (more: object, others: object = {}) =>
    scenario({ windows: [notes([field(more)])], frontmost: NOTES.id, ...others });

  it("sets it directly and reads it back", async () => {
    const world = await ready({ scenario: withField({}) });
    const body = await world.find(NOTES.id, "Body");
    expect(await world.send({ _tag: "set_element_text", ...body, text: "Hello" })).toMatchObject({
      _tag: "acted",
      verified: true,
      method: "direct",
    });
    expect(await world.done()).toEqual([{ setText: "Hello", key: "field" }]);
  });

  it("types where a field cannot be set", async () => {
    const world = await ready({ scenario: withField({ typedOnly: true }) });
    const body = await world.find(NOTES.id, "Body");
    expect(await world.send({ _tag: "set_element_text", ...body, text: "Hello" })).toMatchObject({
      _tag: "acted",
      verified: true,
      method: "typed",
      element: { value: "Hello" },
    });
  });

  it("reports text that did not arrive, and types it once", async () => {
    const world = await ready({ scenario: withField({ typedOnly: true, drops: true }) });
    const body = await world.find(NOTES.id, "Body");
    expect(await world.send({ _tag: "set_element_text", ...body, text: "Hello" })).toMatchObject({
      _tag: "acted",
      verified: false,
      method: "typed",
    });
    const typed = (await world.log()).filter(
      (line) => (line.input as { type?: string } | undefined)?.type === "text",
    );
    expect(typed.map((line) => (line.input as { text: string }).text).join("")).toBe("Hello");
  });

  it("reports a field that keeps something else", async () => {
    const world = await ready({ scenario: withField({ keeps: "Hel" }) });
    const body = await world.find(NOTES.id, "Body");
    expect(await world.send({ _tag: "set_element_text", ...body, text: "Hello" })).toMatchObject({
      _tag: "acted",
      verified: false,
    });
  });

  it("types only into text fields, so nothing else is replaced or cleared", async () => {
    for (const role of ["cell", "list", "image", "other", "combo_box", "group", "web_area"]) {
      for (const text of ["Hello", ""]) {
        const world = await ready({
          scenario: withField({ role, typedOnly: true, value: "Old" }),
          answer: () => true,
        });
        const body = await world.find(NOTES.id, "Body");
        const set = { _tag: "set_element_text", ...body, text, expected: "Old" } as const;
        expect(refusedFor(await world.send(set)), `${role} "${text}"`).toBe("not_available");
        expect(world.asked, `${role} "${text}"`).not.toContain("input");
        expect(await world.done()).toEqual([]);
      }
    }
  });

  it("stops at a password field the helper finds, and tries nothing else", async () => {
    const paste = { _tag: "key", combo: "cmd+v" } as const;
    for (const action of [
      { _tag: "type", text: "hunter2, then some more words than fit in one part. ".repeat(20) },
      { _tag: "key", combo: "a" },
      paste,
    ] as const) {
      const world = await ready({ scenario: withField({}), answer: () => true });
      await world.send({ _tag: "screenshot" });
      await world.hook({ input: { error: "secure_field", times: 99 } });
      const { result, audit } = await world.reply(action);
      expect(refusedFor(result), action._tag).toBe("secure_field");
      expect(
        world.asked.filter((op) => op === "input"),
        action._tag,
      ).toHaveLength(1);
      expect(world.asked.filter((op) => op === "setText" || op === "act")).toEqual([]);
      expect(JSON.stringify([result, audit])).not.toContain("hunter2");
    }
    const world = await ready({ scenario: withField({ typedOnly: true }) });
    const body = await world.find(NOTES.id, "Body");
    await world.hook({ input: { error: "secure_field", times: 99 } });
    const set = { _tag: "set_element_text", ...body, text: "Hello" } as const;
    expect(refusedFor(await world.send(set))).toBe("secure_field");
    expect(world.asked.filter((op) => op === "input")).toHaveLength(1);
    expect(world.asked.filter((op) => op === "setText")).toHaveLength(1);
  });

  it("does not write over text the agent did not expect", async () => {
    const world = await ready({ scenario: withField({ value: "The owner's words" }) });
    const body = await world.find(NOTES.id, "Body");
    expect(refusedFor(await world.send({ _tag: "set_element_text", ...body, text: "Hello" }))).toBe(
      "text_changed",
    );
    expect(await world.done()).toEqual([]);
  });
});

describe("things that go wrong half way", () => {
  it("says the outcome is unknown when the helper dies in the middle", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    await world.hook({ act: { die: true } });
    const result = await world.send({ _tag: "press_element", ...tick });
    // The server files this reason as an unknown outcome.
    expect(result).toMatchObject({
      _tag: "refused",
      reason: "not_available",
      message: expect.stringContaining("Uncertain"),
    });
  });

  const INSTALLED = [{ launchId: "launch-notes", name: "Jotter", appId: NOTES.id }];
  /** Everything that works by name, and the op of the helper that does it. */
  const byName = [
    [
      "act",
      async (world: World) => ({
        _tag: "press_element" as const,
        ...(await world.find(SAFARI.id, "Tick")),
      }),
    ],
    [
      "setText",
      async (world: World) => ({
        _tag: "set_element_text" as const,
        ...(await world.find(NOTES.id, "Body")),
        text: "Hello",
      }),
    ],
    [
      "menu",
      async () => ({
        _tag: "choose_menu" as const,
        appId: SAFARI.id,
        path: ["View", "Zoom In"],
      }),
    ],
    ["launchApp", async () => ({ _tag: "launch_app" as const, launchId: "launch-notes" })],
    [
      "openTarget",
      async () => ({
        _tag: "open_target" as const,
        target: "https://example.com/next",
        appId: SAFARI.id,
      }),
    ],
  ] as const;

  for (const failed of ["outcome_unknown", "input_failed", "failed"]) {
    it.each(byName)(`does %s once when the helper answers ${failed}`, async (op, action) => {
      const world = await ready({ scenario: scenario({ installed: INSTALLED }) });
      const wanted = await action(world);
      await world.hook({ [op]: { failed } });
      expect(await world.send(wanted)).toMatchObject({
        _tag: "acted",
        verified: false,
        note: expect.stringMatching(/^Uncertain.*will not be repeated.*screenshot/u),
      });
      expect(await world.done()).toHaveLength(1);
    });
  }

  const TOO_SLOW =
    "The app did not answer in time. Nothing was pressed or written, but the keyboard may have moved. List the elements again, and click the field again before typing.";
  /** What the helper refuses before it presses or writes anything when an app is too slow. */
  const refusedInTime = [
    ["press", "act", async (world: World) => pressed(world, "press")],
    ["set_element_text", "setText", byName[1][1]],
    ["focus", "act", async (world: World) => pressed(world, "focus")],
    ["scroll_into_view", "act", async (world: World) => pressed(world, "scroll_into_view")],
    ["choose_menu", "menu", byName[2][1]],
  ] as const;
  const pressed = async (world: World, how: "focus" | "scroll_into_view" | "press") => ({
    _tag: "press_element" as const,
    ...(await world.find(SAFARI.id, "Tick")),
    how,
  });
  const reachable = () =>
    scenario({
      windows: [
        page(PAGE, "Work", [button("Tick", { actions: ["press", "focus", "scroll_into_view"] })]),
        notes([field()]),
      ],
    });

  it.each(refusedInTime)(
    "goes on after %s was refused by a slow app",
    async (_name, op, action) => {
      const world = await ready({ scenario: reachable() });
      const wanted = await action(world);
      await world.hook({ [op]: { error: "capture_failed" } });
      expect(await world.send(wanted)).toMatchObject({
        _tag: "refused",
        reason: "not_available",
        nothingDone: true,
        message: TOO_SLOW,
      });
      expect(await world.done()).toEqual([]);
      // Listing again is all it takes.
      expect((await world.send(await action(world)))._tag).toBe("acted");
      expect(await world.done()).toHaveLength(1);
    },
  );

  it.each(refusedInTime)("does not call an unknown %s undone", async (_name, op, action) => {
    const world = await ready({ scenario: reachable() });
    const wanted = await action(world);
    await world.hook({ [op]: { failed: "outcome_unknown" } });
    expect(await world.send(wanted)).toMatchObject({
      _tag: "acted",
      verified: false,
      note: expect.stringContaining("will not be repeated"),
    });
    expect(await world.done()).toHaveLength(1);
  });

  it("types nothing when a slow app did not give the field the keyboard", async () => {
    const world = await ready({
      scenario: scenario({ windows: [notes([field({ typedOnly: true })])], frontmost: NOTES.id }),
    });
    const wanted = await byName[1][1](world);
    await world.hook({ act: { error: "capture_failed" } });
    expect(await world.send(wanted)).toMatchObject({
      _tag: "refused",
      nothingDone: true,
      message: TOO_SLOW,
    });
    expect(world.asked).not.toContain("input");
  });

  it("says a slow app could not be listed", async () => {
    const world = await ready();
    await world.hook({ elements: { error: "capture_failed" } });
    expect(await world.send({ _tag: "list_elements", appId: SAFARI.id })).toMatchObject({
      _tag: "refused",
      reason: "not_available",
      nothingDone: true,
      message: TOO_SLOW,
    });
  });

  /** Lets the wait for an answer run out once the helper has done what it was asked. */
  const runOut = async (world: World, sent: Promise<unknown>, count = 1) => {
    await until(async () => (await world.done()).length >= count);
    vi.advanceTimersByTime(60_000);
    return sent;
  };

  it.each(byName)("does %s once when its answer never comes", async (op, action) => {
    const world = await ready({ scenario: scenario({ installed: INSTALLED }) });
    const wanted = await action(world);
    await world.hook({ [op]: { lost: true } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(await runOut(world, world.send(wanted))).toMatchObject({
      _tag: "acted",
      verified: false,
      note: expect.stringContaining("Uncertain"),
    });
    expect(await world.done()).toHaveLength(1);
  });

  it("presses a Send button that opens a dialog once, and not again by itself", async () => {
    const world = await ready({ answer: () => true });
    const send = await world.find(SAFARI.id, "Send");
    await world.hook({
      act: {
        after: {
          windows: [
            { ...page(PAGE, "Really Send?", [button("OK")]), windowId: "w-dialog" },
            page(PAGE, "Work", [button("Send", { bounds: at(70) })]),
          ],
        },
        failed: "outcome_unknown",
      },
    });
    expect(await world.send({ _tag: "press_element", ...send })).toMatchObject({
      _tag: "acted",
      verified: false,
      note: expect.stringContaining("Uncertain"),
    });
    expect(world.confirms).toHaveLength(1);
    expect(await world.done()).toEqual([{ act: "press", key: "b-Send" }]);
  });

  it("types nothing after a field may already have been written", async () => {
    const world = await ready();
    const body = await world.find(NOTES.id, "Body");
    await world.hook({ setText: { failed: "input_failed" } });
    await world.send({ _tag: "set_element_text", ...body, text: "Hello" });
    expect((await world.log()).filter((line) => "input" in line)).toEqual([]);
  });

  it.each(["outcome_unknown", "input_failed"])(
    "stops typing where the helper answers %s",
    async (failed) => {
      const world = await ready({
        scenario: scenario({
          windows: [notes([field({ typedOnly: true, value: "Old" })])],
          frontmost: NOTES.id,
        }),
      });
      const body = await world.find(NOTES.id, "Body");
      await world.hook({ input: { failed } });
      expect(
        await world.send({ _tag: "set_element_text", ...body, expected: "Old", text: "New" }),
      ).toMatchObject({
        _tag: "acted",
        verified: false,
        note: expect.stringContaining("Uncertain"),
      });
      expect((await world.log()).filter((line) => "input" in line)).toHaveLength(1);
    },
  );

  const onScreen = async () => {
    const world = await ready();
    await world.send({ _tag: "screenshot" });
    return world;
  };
  const pointer = async (world: World) =>
    (await world.log()).flatMap((line) =>
      "input" in line && (line.input as { type: string }).type !== "move" ? [line.input] : [],
    );

  it.each(["outcome_unknown", "input_failed"])(
    "says a click may have happened when the helper answers %s",
    async (failed) => {
      const world = await onScreen();
      await world.hook({ input: { failed, skip: 1 } });
      expect(await world.send({ _tag: "left_click", at: { x: 20, y: 20 } })).toMatchObject({
        _tag: "refused",
        reason: "not_available",
        message: expect.stringContaining("Uncertain"),
      });
      expect(await pointer(world)).toHaveLength(1);
    },
  );

  it("says a click may have happened when its answer never comes", async () => {
    const world = await onScreen();
    await world.hook({ input: { lost: true, skip: 1 } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sent = world.send({ _tag: "left_click", at: { x: 20, y: 20 } });
    await until(async () => (await pointer(world)).length > 0);
    vi.advanceTimersByTime(60_000);
    expect(await sent).toMatchObject({
      reason: "not_available",
      message: expect.stringContaining("Uncertain"),
    });
    expect(await pointer(world)).toHaveLength(1);
  });

  it("says nothing was sent when a click was refused before it was made", async () => {
    const world = await onScreen();
    await world.hook({ input: { error: "elevated_target", skip: 1 } });
    const result = await world.send({ _tag: "left_click", at: { x: 20, y: 20 } });
    expect(JSON.stringify(result)).not.toContain("Uncertain");
    expect(await pointer(world)).toEqual([]);
  });

  it("says that nothing was done only where that is certain", async () => {
    const world = await ready();
    const press = async (hook: Record<string, unknown>) => {
      const tick = await world.find(SAFARI.id, "Tick");
      await world.hook({ act: hook });
      return world.send({ _tag: "press_element", ...tick });
    };
    const refusal = { _tag: "refused", reason: "not_available" };
    expect(await press({ error: "permission_denied" })).toMatchObject({
      ...refusal,
      nothingDone: true,
    });
    await world.send({ _tag: "screenshot" });
    await world.hook({ input: { error: "permission_denied", skip: 1 } });
    const click = { _tag: "left_click", at: { x: 20, y: 20 } } as const;
    expect(await world.send(click)).toMatchObject({ ...refusal, nothingDone: true });
    await world.send({ _tag: "screenshot" });
    await world.hook({ input: { failed: "outcome_unknown", skip: 1 } });
    const unsure = await world.send(click);
    expect(unsure).toMatchObject(refusal);
    expect(unsure).not.toHaveProperty("nothingDone");
    const stopped = await press({ die: true });
    expect(stopped).toMatchObject(refusal);
    expect(stopped).not.toHaveProperty("nothingDone");
  });

  it("lets go of a button when nobody knows whether it went down", async () => {
    const world = await onScreen();
    await world.send({ _tag: "mouse_move", at: { x: 20, y: 20 } });
    await world.hook({ input: { failed: "outcome_unknown" } });
    expect(await world.send({ _tag: "left_mouse_down" })).toMatchObject({
      reason: "not_available",
      message: expect.stringContaining("Uncertain"),
    });
    expect(await pointer(world)).toMatchObject([{ action: "down" }, { action: "up" }]);
  });

  it("gives an uncertain answer when the owner touches the mouse in the middle", async () => {
    const world = await ready();
    const tick = await world.find(SAFARI.id, "Tick");
    await world.hook({ act: { owner: { kind: "button" } } });
    const result = await world.send({ _tag: "press_element", ...tick });
    expect(result).toMatchObject({
      _tag: "refused",
      reason: "human_in_control",
      message: expect.stringContaining("Uncertain"),
    });
    expect((await world.log()).filter((line) => "act" in line)).toHaveLength(1);
  });

  it("does not trust a window that was swapped while it acted", async () => {
    const world = await ready();
    const refresh = await world.find(SAFARI.id, "Refresh");
    await world.hook({
      act: { after: { windows: [{ ...page(BANK, "Balance", []), windowId: "w-new" }] } },
    });
    const result = await world.send({ _tag: "press_element", ...refresh });
    expect(JSON.stringify(result)).not.toMatch(/Balance|chase/u);
    expect(refusedFor(await world.send({ _tag: "list_elements", appId: SAFARI.id }))).toBe(
      "blocked_app",
    );
  });
});

describe("the mouse and keyboard on pages", () => {
  const onPage = (address: string | null, title: string) =>
    scenario({ windows: [page(address, title, [])] });

  it("goes by the address, not the words in the title", async () => {
    const blocked = await ready({ scenario: onPage(BANK, "Untitled") });
    await blocked.send({ _tag: "screenshot" });
    expect(refusedFor(await blocked.send({ _tag: "left_click", at: { x: 20, y: 20 } }))).toBe(
      "blocked_app",
    );
    const fine = await ready({ scenario: onPage(PAGE, "Conversations") });
    await fine.send({ _tag: "screenshot" });
    expect(await fine.send({ _tag: "left_click", at: { x: 20, y: 20 } })).toMatchObject({
      _tag: "done",
    });
  });

  it("asks before a click or Return on a page that sends, and not elsewhere", async () => {
    const inbox = onPage("https://portal.example.com/inbox/42", "Client");
    const no = await ready({ scenario: inbox, answer: () => false, trusted: true });
    await no.send({ _tag: "screenshot" });
    for (const action of [
      { _tag: "left_click", at: { x: 20, y: 20 } },
      { _tag: "key", combo: "Return" },
      { _tag: "type", text: "hello\n" },
    ] as const) {
      expect(refusedFor(await no.send(action))).toBe("denied");
    }
    expect(no.confirms).toHaveLength(3);
    expect((await no.log()).filter((line) => JSON.stringify(line).includes("button"))).toEqual([]);

    const yes = await ready({ scenario: inbox, answer: () => true });
    await yes.send({ _tag: "screenshot" });
    expect((await yes.send({ _tag: "left_click", at: { x: 20, y: 20 } }))._tag).toBe("done");
    expect(yes.confirms).toHaveLength(1);

    const elsewhere = await ready({ scenario: onPage(PAGE, "Client"), answer: () => false });
    await elsewhere.send({ _tag: "screenshot" });
    expect((await elsewhere.send({ _tag: "left_click", at: { x: 20, y: 20 } }))._tag).toBe("done");
    expect((await elsewhere.send({ _tag: "key", combo: "Return" }))._tag).toBe("done");
    expect(elsewhere.confirms).toHaveLength(0);
  });

  it("falls back on the title when there is no address", async () => {
    const world = await ready({ scenario: onPage(null, "Chase Online Banking") });
    await world.send({ _tag: "screenshot" });
    expect(refusedFor(await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }))).toBe(
      "blocked_app",
    );
  });

  it.each(["ctrl+Tab", "ctrl+t", "ctrl+w", "alt+Left", "alt+Right", "Tab", "press"])(
    "reads the address again after %s before anything else",
    async (moved) => {
      const next = async (world: World): Promise<HostComputerResult[]> => [
        await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }),
        await world.send({ _tag: "type", text: "hello" }),
        await world.send({ _tag: "key", combo: "a" }),
        await world.send({ _tag: "list_elements", appId: SAFARI.id }),
      ];
      const world = await ready({ os: "windows", scenario: scenario({ os: "windows" }) });
      const refresh = await world.find(SAFARI.id, "Refresh");
      await world.send({ _tag: "screenshot" });
      const turned = { after: { windows: [page(BANK, "Work", [button("Refresh")])] } };
      await world.hook(moved === "press" ? { act: turned } : { input: turned });
      const first = await world.send(
        moved === "press"
          ? { _tag: "press_element", ...refresh }
          : { _tag: "key", combo: moved as never },
      );
      expect(first._tag).not.toBe("refused");
      const sent = (await world.done()).length;
      expect(
        [...(await next(world)), await world.send({ _tag: "press_element", ...refresh })].map(
          refusedFor,
        ),
      ).toEqual(Array(5).fill("blocked_app"));
      expect((await world.done()).length).toBe(sent);
    },
  );

  it("looks at the page again before each action", async () => {
    const world = await ready();
    await world.send({ _tag: "screenshot" });
    expect((await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }))._tag).toBe("done");
    await world.change({ windows: [page(BANK, "Work", [])] });
    expect(refusedFor(await world.send({ _tag: "type", text: "hello" }))).toBe("blocked_app");
  });
});

describe("what a click or a key would press", () => {
  const INBOX = "https://portal.example.com/inbox/42";
  const wide = (y: number) => ({ x: 10, y, width: 400, height: 40 });
  /** An ordinary page with a harmless button, a Send button, a field and room around them. */
  const form = (more: ReadonlyArray<object> = [], address: string | null = PAGE) =>
    scenario({
      windows: [
        page(address, "Work", [
          button("Refresh"),
          button("Send", { bounds: at(70) }),
          field({ bounds: wide(100), typedOnly: true }),
          ...more,
        ]),
      ],
    });
  const looked = async (options: Parameters<typeof setup>[0]) => {
    const world = await ready(options);
    await world.send({ _tag: "screenshot" });
    return world;
  };
  const inputs = async (world: World) =>
    (await world.log()).flatMap((line) =>
      "input" in line ? [line.input as { type: string }] : [],
    );
  const pressed = async (world: World) =>
    (await inputs(world)).filter((event) => event.type !== "move");

  const SEND = { x: 20, y: 80 };
  const REFRESH = { x: 20, y: 20 };
  const EMPTY = { x: 900, y: 600 };

  it.each([
    { _tag: "left_click", at: SEND },
    { _tag: "double_click", at: SEND },
    { _tag: "left_click_drag", from: EMPTY, to: SEND },
    { _tag: "left_click_drag", from: SEND, to: EMPTY },
  ] as const)("asks before $_tag on a Send button on an ordinary page", async (action) => {
    const world = await looked({ scenario: form(), answer: () => false, trusted: true });
    expect(refusedFor(await world.send(action))).toBe("denied");
    expect(world.confirms).toMatchObject([{ kind: "send", subject: "Send", app: "Safari" }]);
    expect(await inputs(world)).toEqual([]);
  });

  it("asks before a letter that may press an item of an open menu, on Windows only", async () => {
    const open = (os: "mac" | "windows", ...items: ReadonlyArray<string>) =>
      looked({
        os,
        answer: () => false,
        scenario: scenario({
          os,
          frontmost: NOTES.id,
          windows: [
            notes([
              { key: "top", role: "window", name: "Draft", actions: [] },
              field({ parent: "top" }),
              { key: "menu", role: "menu", name: "Context", actions: [] },
              ...items.map((name) => ({ key: name, role: "menu_item", name, parent: "menu" })),
            ]),
          ],
        }),
      });
    const letters = [
      { _tag: "key", combo: "d" },
      { _tag: "key", combo: "alt+d" },
      { _tag: "type", text: "d" },
    ] as const;
    for (const action of letters) {
      const world = await open("windows", "Copy", "Delete");
      expect(refusedFor(await world.send(action)), JSON.stringify(action)).toBe("denied");
      expect(world.confirms).toMatchObject([{ kind: "delete" }]);
      expect(await pressed(world)).toEqual([]);
    }
    const plain = await open("windows", "Copy", "Paste");
    expect((await plain.send({ _tag: "key", combo: "c" }))._tag).toBe("done");
    expect(plain.confirms).toEqual([]);
    const mac = await open("mac", "Copy", "Delete");
    expect((await mac.send({ _tag: "key", combo: "d" }))._tag).toBe("done");
    expect(mac.confirms).toEqual([]);
  });

  it.each([false, true])(
    "does not ask about words typed in a field below a menu bar (cut short: %s)",
    async (truncated) => {
      const names = ["Delete", "Share", "Update"];
      const world = await looked({
        os: "windows",
        answer: () => false,
        scenario: scenario({
          os: "windows",
          frontmost: NOTES.id,
          windows: [
            notes(
              [
                { key: "top", role: "window", name: "Draft", actions: [] },
                { key: "bar", role: "menu", name: "Menu Bar", parent: "top", actions: [] },
                ...names.map((name, index) => ({
                  key: name,
                  role: "menu_item",
                  name,
                  parent: "bar",
                  bounds: at(0, { x: index * 80 }),
                })),
                field({ parent: "top", focused: true, bounds: at(100) }),
              ],
              { truncated },
            ),
          ],
        }),
      });
      expect((await world.send({ _tag: "type", text: "Dear all" }))._tag).toBe("done");
      expect(world.confirms).toEqual([]);
      // One letter may choose an item of an open menu that a list cut short leaves out.
      for (const action of [
        { _tag: "key", combo: "d" },
        { _tag: "type", text: "d" },
      ] as const) {
        const outcome = await world.send(action);
        expect(outcome._tag, JSON.stringify(action)).toBe(truncated ? "refused" : "done");
      }
      expect(world.confirms).toHaveLength(truncated ? 2 : 0);
    },
  );

  it("says where a click goes that nobody could judge, without looking again", async () => {
    const world = await looked({ scenario: form([], INBOX), answer: () => false });
    const before = world.asked.filter((op) => op === "elements").length;
    expect(refusedFor(await world.send({ _tag: "left_click", at: EMPTY }))).toBe("denied");
    expect(world.confirms).toMatchObject([
      { kind: "send", subject: `Click at position ${EMPTY.x}, ${EMPTY.y}` },
    ]);
    expect(world.asked.filter((op) => op === "elements")).toHaveLength(before + 1);
  });

  it("takes a title with a Wise section for the bank in a browser only", async () => {
    const world = await ready({
      scenario: scenario({
        windows: [
          page(null, "Home | Wise", [button("Tick")]),
          notes([button("Tick")], { title: "Home | Wise" }),
        ],
      }),
    });
    const look = (appId: string) => world.send({ _tag: "list_elements", appId });
    expect(refusedFor(await look(SAFARI.id))).toBe("blocked_app");
    expect((await look(NOTES.id))._tag).toBe("elements");
    expect(await world.send({ _tag: "list_windows" })).toMatchObject({
      windows: [{ title: null }, { title: "Home | Wise" }],
    });
  });

  it("clicks once after a yes, and never asks about a harmless one", async () => {
    const world = await looked({ scenario: form(), answer: () => true });
    expect((await world.send({ _tag: "left_click", at: SEND }))._tag).toBe("done");
    expect((await world.send({ _tag: "left_click", at: REFRESH }))._tag).toBe("done");
    expect((await world.send({ _tag: "left_click", at: { x: 20, y: 110 } }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(1);
    expect(await pressed(world)).toHaveLength(3);
  });

  it("knows the button behind its label, its icon or a full-page group", async () => {
    for (const inside of [
      [{ key: "t", role: "text", name: "Now", bounds: { x: 210, y: 210, width: 20, height: 10 } }],
      [{ key: "i", role: "image", name: "", bounds: { x: 210, y: 210, width: 20, height: 10 } }],
      [{ key: "g", role: "group", name: "", bounds: { x: 0, y: 0, width: 1280, height: 800 } }],
    ]) {
      const pay = button("Pay invoice", { bounds: { x: 200, y: 200, width: 90, height: 30 } });
      const world = await looked({ scenario: form([pay, ...inside]), answer: () => false });
      expect(refusedFor(await world.send({ _tag: "left_click", at: { x: 215, y: 215 } }))).toBe(
        "denied",
      );
      expect(world.confirms).toMatchObject([{ kind: "pay", subject: "Pay invoice" }]);
    }
  });

  it("sends nothing when the button changed while the owner was asked", async () => {
    let world: World | undefined;
    world = await looked({
      scenario: form(),
      answer: async () => {
        await world!.change({ windows: [page(PAGE, "Work", [button("Pay", { bounds: at(70) })])] });
        return true;
      },
    });
    expect((await world.send({ _tag: "left_click", at: SEND }))._tag).toBe("refused");
    expect(await pressed(world)).toEqual([]);
  });

  it("does not let a held button go on a Send button nobody agreed to", async () => {
    const world = await looked({ scenario: form(), answer: () => true });
    await world.send({ _tag: "mouse_move", at: REFRESH });
    expect((await world.send({ _tag: "left_mouse_down" }))._tag).toBe("done");
    await world.send({ _tag: "mouse_move", at: SEND });
    expect(refusedFor(await world.send({ _tag: "left_mouse_up" }))).toBe("invalid_action");
    await world.send({ _tag: "mouse_move", at: REFRESH });
    expect((await world.send({ _tag: "left_mouse_up" }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
    // The yes to pressing it covers letting go of it.
    await world.send({ _tag: "mouse_move", at: SEND });
    expect((await world.send({ _tag: "left_mouse_down" }))._tag).toBe("done");
    expect((await world.send({ _tag: "left_mouse_up" }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(1);
  });

  it("with nothing at the point asks where people are written to, or where nobody can tell", async () => {
    for (const [address, asks] of [
      [INBOX, true],
      [null, true],
      ["example.com", true],
      [PAGE, false],
    ] as const) {
      const world = await looked({ scenario: form([], address), answer: () => false });
      const result = await world.send({ _tag: "left_click", at: EMPTY });
      expect(refusedFor(result), String(address)).toBe(asks ? "denied" : "done");
      expect(world.confirms, String(address)).toHaveLength(asks ? 1 : 0);
    }
  });

  /** A list that fails, is unreadable or leaves some out, for as long as anyone asks. */
  const UNSEEN = [
    ["the list fails", {}, { error: "timeout", times: 99 }],
    ["the list is unreadable", {}, { garbled: true, times: 99 }],
    ["the list leaves some out", { truncated: true }, undefined],
  ] as const;
  const unseen = async (
    part: object,
    elements: object | undefined,
    focused: object,
    answer = false,
  ) => {
    const { windows, ...rest } = form([
      button("Next", { focused: true, bounds: at(200), ...focused }),
    ]);
    const world = await looked({
      scenario: { ...rest, windows: windows.map((one: object) => ({ ...one, ...part })) },
      answer: () => answer,
    });
    if (elements) await world.hook({ elements });
    return world;
  };

  it.each(UNSEEN)("asks before a click, Return or Space when %s", async (_name, part, elements) => {
    const world = await unseen(part, elements, { role: "group" });
    // A button the list does show is known, whatever else it leaves out.
    if (!elements) {
      expect((await world.send({ _tag: "left_click", at: REFRESH }))._tag).toBe("done");
      await world.send({ _tag: "screenshot" });
    }
    for (const action of [
      { _tag: "left_click", at: elements ? REFRESH : EMPTY },
      { _tag: "key", combo: "Return" },
      { _tag: "type", text: "\n" },
    ] as const) {
      expect(refusedFor(await world.send(action)), JSON.stringify(action)).toBe("denied");
    }
    expect(refusedFor(await world.send({ _tag: "key", combo: "space" }))).toBe("denied");
    // Letters press nothing on an ordinary page.
    expect((await world.send({ _tag: "key", combo: "e" }))._tag).toBe("done");
    expect(new Set(world.confirms.map(({ kind }) => kind))).toEqual(new Set(["unclear"]));
    const other = (await pressed(world)).filter(({ type }) => type !== "key");
    expect(other).toHaveLength(elements ? 0 : 1);
  });

  it.each(UNSEEN)("clicks once after a yes when %s", async (_name, part, elements) => {
    const world = await unseen(part, elements, {}, true);
    const at = elements ? REFRESH : EMPTY;
    expect((await world.send({ _tag: "left_click", at }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(1);
    expect(await pressed(world)).toHaveLength(1);
  });

  it("looks once more before it asks", async () => {
    for (const action of [
      { _tag: "left_click", at: REFRESH },
      { _tag: "key", combo: "space" },
    ] as const) {
      const world = await unseen({}, { error: "timeout" }, {});
      expect((await world.send(action))._tag).toBe("done");
      expect(world.confirms).toHaveLength(0);
      const sends = await unseen({}, { error: "timeout" }, { key: "s", name: "Send" });
      await sends.send(action._tag === "key" ? action : { ...action, at: SEND });
      expect(sends.confirms).toMatchObject([{ kind: "send", subject: "Send" }]);
    }
  });

  it("does not wait long for a list that never comes", async () => {
    const world = await looked({ scenario: form(), answer: () => false });
    await world.hook({ elements: { silent: true, times: 99 } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const looks = () => world.asked.filter((op) => op === "elements").length;
    const click = world.send({ _tag: "left_click", at: REFRESH });
    for (const count of [1, 2]) {
      await until(() => looks() === count);
      vi.advanceTimersByTime(LOOK_TIMEOUT_MS);
    }
    expect(refusedFor(await click)).toBe("denied");
    expect(looks()).toBe(2);
    expect(2 * LOOK_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it("asks about a menu hanging out of the window, which no list may show", async () => {
    const world = await looked({ scenario: form(), answer: () => false });
    await world.hook({ windowAt: { after: { windows: [page(PAGE, "Elsewhere")] }, times: 9 } });
    expect(refusedFor(await world.send({ _tag: "left_click", at: REFRESH }))).toBe("denied");
  });

  it.each(["mac", "windows"] as const)(
    "asks when a Tab may land on a button without a name (%s)",
    async (os) => {
      const icon = button("", { key: "icon", bounds: at(300), actions: ["press"] });
      const here = field({ key: "here", bounds: wide(200), focused: true });
      const windows = [page(PAGE, "Work", [here, icon])];
      const world = await looked({ os, scenario: scenario({ os, windows }), answer: () => false });
      for (const text of ["hello\t ", "hello\t\n"]) {
        expect(refusedFor(await world.send({ _tag: "type", text })), text).toBe("denied");
      }
      expect(world.confirms).toMatchObject([{ kind: "unclear" }, { kind: "unclear" }]);
      expect(await inputs(world)).toEqual([]);
      const plain = await looked({
        os,
        scenario: scenario({ os, windows: [page(PAGE, "Work", [here, button("Refresh")])] }),
        answer: () => false,
      });
      expect((await plain.send({ _tag: "type", text: "hello\t " }))._tag).toBe("done");
    },
  );

  it("asks before Return or Space when nothing says what has the keyboard", async () => {
    const world = await looked({
      scenario: scenario({
        windows: [page(PAGE, "Work", [button("Refresh"), button("Delete client")])],
      }),
      answer: () => false,
    });
    for (const combo of ["Return", "space"]) {
      expect(refusedFor(await world.send({ _tag: "key", combo })), combo).toBe("denied");
    }
    const plain = await looked({
      scenario: scenario({ windows: [page(PAGE, "Work", [button("Refresh")])] }),
      answer: () => false,
    });
    for (const combo of ["Return", "space"]) {
      expect((await plain.send({ _tag: "key", combo }))._tag, combo).toBe("done");
    }
  });

  it("asks when a Tab may land on anything that can be pressed", async () => {
    const card = { key: "card", role: "group", bounds: at(300), actions: ["press"] };
    const here = field({ key: "here", bounds: wide(200), focused: true });
    for (const [name, kind] of [
      ["", "unclear"],
      ["Delete client", "delete"],
    ]) {
      const world = await looked({
        scenario: scenario({ windows: [page(PAGE, "Work", [here, { ...card, name }])] }),
        answer: () => false,
      });
      expect(refusedFor(await world.send({ _tag: "type", text: "hello\t\n" }))).toBe("denied");
      expect(world.confirms).toMatchObject([{ kind }]);
    }
  });

  it("asks before Return, Enter or Space on a focused Send button", async () => {
    const send = button("Send", { bounds: at(200), key: "focused-send", focused: true });
    const world = await looked({ scenario: form([send]), answer: () => false, trusted: true });
    for (const action of [
      { _tag: "key", combo: "Return" },
      { _tag: "key", combo: "KP_Enter" },
      { _tag: "key", combo: "cmd+Return" },
      { _tag: "key", combo: "space" },
      { _tag: "hold_key", combo: "space", seconds: 0.1 },
      { _tag: "type", text: " " },
      { _tag: "type", text: "so it goes" },
    ] as const) {
      expect(refusedFor(await world.send(action)), JSON.stringify(action)).toBe("denied");
    }
    expect(world.confirms.every(({ kind }) => kind === "send")).toBe(true);
    expect(await inputs(world)).toEqual([]);
  });

  it("asks before Return in a field whose form can send, and not before words in it", async () => {
    const here = field({
      key: "here",
      bounds: wide(200),
      focused: true,
      name: "Your message",
      parent: "form",
    });
    const send = button("Send", { key: "send-it", bounds: at(250), parent: "form" });
    const around = { key: "form", role: "group", name: "", bounds: wide(200), actions: [] };
    const world = await looked({ scenario: form([around, send, here]), answer: () => false });
    for (const action of [
      { _tag: "key", combo: "Return" },
      { _tag: "type", text: "hello there\nbye" },
      { _tag: "type", text: "hello\t " },
    ] as const) {
      expect(refusedFor(await world.send(action)), JSON.stringify(action)).toBe("denied");
    }
    expect(world.confirms).toHaveLength(3);
    expect((await world.send({ _tag: "type", text: "hello there, all is well" }))._tag).toBe(
      "done",
    );
    expect((await world.send({ _tag: "key", combo: "space" }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(3);
  });

  it("goes by the title for Return only where a page has no address", async () => {
    const titled = (address: string | null) =>
      scenario({
        windows: [
          page(address, "Delete this client?", [
            button("Refresh"),
            field({ focused: true, name: "City" }),
          ]),
        ],
      });
    const plain = await looked({ scenario: titled(PAGE), answer: () => false });
    expect((await plain.send({ _tag: "key", combo: "Return" }))._tag).toBe("done");
    const asked = await looked({ scenario: titled(null), answer: () => false });
    expect(refusedFor(await asked.send({ _tag: "key", combo: "Return" }))).toBe("denied");
    expect(asked.confirms).toMatchObject([{ kind: "delete" }]);
  });

  it("asks before one-letter shortcuts on a page that sends, outside its text fields", async () => {
    const actions = [
      { _tag: "key", combo: "e" },
      { _tag: "key", combo: "shift+3" },
      { _tag: "key", combo: "Delete" },
      { _tag: "type", text: "e" },
      { _tag: "type", text: "archive" },
    ] as const;
    const world = await looked({ scenario: form([], INBOX), answer: () => false });
    for (const action of actions)
      expect(refusedFor(await world.send(action)), JSON.stringify(action)).toBe("denied");
    expect(await inputs(world)).toEqual([]);

    const here = field({ key: "here", bounds: wide(200), focused: true });
    const typing = await looked({ scenario: form([here], INBOX), answer: () => false });
    for (const action of actions) expect((await typing.send(action))._tag).toBe("done");
    expect((await typing.send({ _tag: "type", text: "a few words" }))._tag).toBe("done");
    expect(typing.confirms).toHaveLength(0);
    const elsewhere = await looked({ scenario: form(), answer: () => false });
    expect((await elsewhere.send({ _tag: "key", combo: "e" }))._tag).toBe("done");
  });

  it("asks before a space or line break inside longer text on a page that sends", async () => {
    const world = await looked({ scenario: form([], INBOX), answer: () => false });
    for (const text of ["one two", "one\ntwo", "a much longer text that has its\nbreak later on"])
      expect(refusedFor(await world.send({ _tag: "type", text })), text).toBe("denied");
    expect(await inputs(world)).toEqual([]);
  });

  it("stops typing when the keyboard moves to a Send button half way", async () => {
    const here = field({ key: "here", bounds: wide(200), focused: true });
    const world = await looked({ scenario: form([here], INBOX), answer: () => true });
    const send = button("Send", { bounds: at(70), focused: true });
    await world.hook({ input: { after: { windows: [page(INBOX, "Work", [send])] } } });
    const result = await world.send({
      _tag: "type",
      text: "A first part that is long enough, and then some more words",
    });
    expect(result).toMatchObject({
      _tag: "refused",
      message: expect.stringContaining("Check the partial text"),
    });
    expect(await inputs(world)).toHaveLength(1);
  });

  it("asks before a line break typed into a named field whose form can send", async () => {
    const area = field({ key: "area", name: "Note", role: "text_area", typedOnly: true });
    const world = await ready({
      scenario: scenario({
        windows: [notes([area, button("Send", { bounds: at(70) })])],
        frontmost: NOTES.id,
      }),
      answer: () => false,
    });
    const note = await world.find(NOTES.id, "Note");
    expect(refusedFor(await world.send({ _tag: "set_element_text", ...note, text: "a\nb" }))).toBe(
      "denied",
    );
    expect(await world.done()).toEqual([]);
    expect((await world.send({ _tag: "set_element_text", ...note, text: "a b" }))._tag).toBe(
      "acted",
    );
  });

  it("leaves an older helper as it was", async () => {
    const world = await looked({ scenario: { ...form([], INBOX), hands: false } });
    expect((await world.send({ _tag: "left_click", at: SEND }))._tag).toBe("done");
    expect((await world.send({ _tag: "key", combo: "Return" }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
    expect((await world.log()).filter((line) => "elements" in line)).toEqual([]);
  });
});

describe("leaving a page with input that may not be saved", () => {
  const edited = async (os: HostComputerOs, answer: boolean, how: "named" | "typed" = "named") => {
    const world = await ready({
      os,
      trusted: true,
      answer: () => answer,
      scenario: scenario({
        os,
        windows: [
          page(PAGE, "Work", [field(), button("Refresh", { bounds: at(400) })]),
          notes([field({ typedOnly: true })]),
        ],
      }),
    });
    const target = await world.find(SAFARI.id, "Body");
    if (how === "named") {
      await world.send({ _tag: "set_element_text", ...target, text: "A long answer" });
    } else {
      await world.send({ _tag: "press_element", ...target, how: "focus" });
      await world.send({ _tag: "type", text: "A long answer" });
    }
    await world.send({ _tag: "screenshot" });
    return world;
  };
  const keys = async (world: World) =>
    (await world.log()).filter((line) => (line.input as { type?: string })?.type === "key");
  const key = (combo: string) => ({ _tag: "key" as const, combo });

  it.each([
    ["windows", "ctrl+w"],
    ["windows", "ctrl+shift+w"],
    ["windows", "ctrl+r"],
    ["windows", "F5"],
    ["windows", "ctrl+F5"],
    ["windows", "alt+Left"],
    ["windows", "alt+Right"],
    ["windows", "alt+F4"],
    ["mac", "cmd+w"],
    ["mac", "cmd+r"],
    ["mac", "cmd+["],
    ["mac", "cmd+q"],
  ] as const)("on %s asks before %s once a field was changed", async (os, combo) => {
    const no = await edited(os, false);
    expect(refusedFor(await no.send(key(combo)))).toBe("denied");
    expect(no.confirms).toMatchObject([{ kind: "discard", subject: combo, app: "Safari" }]);
    expect(await keys(no)).toEqual([]);
    const yes = await edited(os, true, "typed");
    expect((await yes.send(key(combo)))._tag).toBe("done");
    expect(yes.confirms).toHaveLength(1);
    expect(await keys(yes)).toHaveLength(1);
  });

  it("asks when a write was lost on the way", async () => {
    const world = await ready({
      os: "windows",
      answer: () => false,
      scenario: scenario({ os: "windows", windows: [page(PAGE, "Work", [field()])] }),
    });
    const target = await world.find(SAFARI.id, "Body");
    await world.hook({ setText: { failed: "outcome_unknown" } });
    await world.send({ _tag: "set_element_text", ...target, text: "A long answer" });
    await world.send({ _tag: "screenshot" });
    expect(refusedFor(await world.send(key("F5")))).toBe("denied");
  });

  it("does not ask when a slow app refused the text", async () => {
    const world = await ready({
      os: "windows",
      answer: () => false,
      scenario: scenario({ os: "windows", windows: [page(PAGE, "Work", [field()])] }),
    });
    const target = await world.find(SAFARI.id, "Body");
    await world.hook({ setText: { error: "capture_failed" } });
    await world.send({ _tag: "set_element_text", ...target, text: "A long answer" });
    await world.send({ _tag: "screenshot" });
    expect((await world.send(key("F5")))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
  });

  it("does not ask on a page nothing was changed on, or for other keys", async () => {
    const fresh = await ready({ os: "windows", scenario: scenario({ os: "windows" }) });
    await fresh.send({ _tag: "screenshot" });
    for (const combo of ["ctrl+w", "ctrl+r", "F5", "alt+Left", "alt+Right"]) {
      expect((await fresh.send(key(combo)))._tag).toBe("done");
    }
    expect(fresh.confirms).toHaveLength(0);
    const world = await edited("windows", false);
    for (const combo of ["ctrl+t", "ctrl+Tab", "ctrl+c", "Left", "Tab"]) {
      expect((await world.send(key(combo)))._tag).toBe("done");
    }
    await world.change({ windows: [page("https://example.com/other", "Other", [])] });
    expect((await world.send(key("ctrl+w")))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
  });

  it("on a Mac lets Cmd+Left move within the text and asks elsewhere", async () => {
    const world = await edited("mac", false, "typed");
    expect((await world.send(key("cmd+Left")))._tag).toBe("done");
    const refresh = await world.find(SAFARI.id, "Refresh");
    await world.send({ _tag: "press_element", ...refresh, how: "focus" });
    expect(refusedFor(await world.send(key("cmd+Left")))).toBe("denied");
  });

  it("sends nothing when the page changed while the owner was asked", async () => {
    let world: World | undefined;
    world = await ready({
      os: "windows",
      scenario: scenario({ os: "windows", windows: [page(PAGE, "Work", [field()])] }),
      answer: async () => {
        await world!.change({ windows: [page("https://example.com/other", "Other", [])] });
        return true;
      },
    });
    const target = await world.find(SAFARI.id, "Body");
    await world.send({ _tag: "set_element_text", ...target, text: "A long answer" });
    await world.send({ _tag: "screenshot" });
    expect((await world.send(key("ctrl+w")))._tag).toBe("refused");
    expect(await keys(world)).toEqual([]);
  });
});

describe("windows behind one another", () => {
  /** An ordinary page in front on the left, another window of the same browser on the right. */
  const beside = (address: string | null, title: string) => ({
    ...page(address, title, [button("Tick", { checked: false, bounds: at(20, { x: 700 }) })]),
    windowId: "w-behind",
    x: 640,
    width: 640,
  });
  const two = (address: string | null, title: string, answer?: Answer) =>
    ready({
      scenario: scenario({
        windows: [
          { ...page(PAGE, "Work", [button("Refresh")]), width: 640 },
          beside(address, title),
        ],
      }),
      ...(answer ? { answer } : {}),
    });

  it("works in a window behind another when its own page is fine", async () => {
    const world = await two("https://example.com/notes", "Payments");
    await world.send({ _tag: "screenshot" });
    expect((await world.send({ _tag: "left_click", at: { x: 710, y: 30 } }))._tag).toBe("done");
    const list = { _tag: "list_elements", appId: SAFARI.id, windowId: "w-behind" } as const;
    expect(await world.send(list)).toMatchObject({
      _tag: "elements",
      address: "https://example.com/notes",
    });
    expect(JSON.stringify(await world.send({ _tag: "list_windows" }))).toContain("Payments");
    expect((await world.send({ _tag: "focus_window", windowId: "w-behind" }))._tag).toBe("acted");
  });

  it.each([
    ["its own address", BANK, "Work"],
    ["its title when it has no address", null, "Online Banking"],
  ])("refuses a window behind another by %s", async (_name, address, title) => {
    const world = await two(address, title);
    await world.send({ _tag: "screenshot" });
    for (const action of [
      { _tag: "left_click", at: { x: 710, y: 30 } },
      { _tag: "left_click_drag", from: { x: 200, y: 300 }, to: { x: 710, y: 30 } },
      { _tag: "list_elements", appId: SAFARI.id, windowId: "w-behind" },
      { _tag: "focus_window", windowId: "w-behind" },
    ] as const) {
      expect(refusedFor(await world.send(action)), action._tag).toBe("blocked_app");
    }
    const listed = await world.send({ _tag: "list_windows" });
    expect(listed).toMatchObject({
      windows: [
        { windowId: "w-page", title: "Work" },
        { windowId: "w-behind", title: null },
      ],
    });
    expect(await world.done()).toEqual([]);
  });
});

describe("a click in a window that is not in front", () => {
  /** Safari on the left, Jotter on the right, and Safari's second window below its first. */
  const spread = (more: object = {}) =>
    scenario({
      windows: [
        { ...notes([button("Bold", { bounds: at(20, { x: 700 }) })]), x: 640, width: 640 },
        { ...page(PAGE, "Work", [button("Refresh", { bounds: at(20) })]), width: 640, height: 400 },
        {
          ...page("https://example.com/notes", "Notes", [button("Tick", { bounds: at(420) })]),
          windowId: "w-below",
          y: 400,
          width: 640,
          height: 400,
        },
      ],
      frontmost: NOTES.id,
      ...more,
    });
  const shown = async (options: Parameters<typeof setup>[0] = {}) => {
    const world = await ready({ scenario: spread(), ...options });
    await world.send({ _tag: "screenshot" });
    return world;
  };
  const SENT = new Set(["focusWindow", "activateApp", "input"]);
  const sentTo = (world: World) => world.asked.filter((op) => SENT.has(op));
  const click = { _tag: "left_click", at: { x: 20, y: 30 } } as const;

  it.each([
    ["another app's", NOTES.id, click, "w-page"],
    ["another app's second", NOTES.id, { ...click, at: { x: 20, y: 430 } }, "w-below"],
    ["the same app's second", SAFARI.id, { ...click, at: { x: 20, y: 430 } }, "w-below"],
    [
      "a drag's first",
      NOTES.id,
      { _tag: "left_click_drag", from: { x: 200, y: 300 }, to: { x: 300, y: 300 } },
      "w-page",
    ],
  ] as const)("brings %s window forward first", async (_name, frontmost, action, windowId) => {
    const world = await shown({ scenario: spread({ frontmost }) });
    expect((await world.send(action))._tag).toBe("done");
    const [first, ...rest] = await world.done();
    expect(first).toEqual({ focusWindow: windowId });
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.every((line) => "input" in line)).toBe(true);
  });

  it("does so before the button goes down where the pointer is", async () => {
    const world = await shown();
    await world.send({ _tag: "mouse_move", at: { x: 200, y: 300 } });
    expect(sentTo(world)).toEqual(["input"]);
    expect((await world.send({ _tag: "left_mouse_down" }))._tag).toBe("done");
    expect((await world.send({ _tag: "left_mouse_up" }))._tag).toBe("done");
    expect(sentTo(world)).toEqual(["input", "focusWindow", "input", "input"]);
  });

  it.each([
    ["leads to a blocked page", page(BANK, "Work", [button("Refresh")]), "never control"],
    ["leads to another page", page("https://example.com/b", "Work"), "The page changed"],
    ["puts another window there", notes([]), "The page changed"],
  ])("sends nothing when coming forward %s", async (_name, window, message) => {
    const world = await shown({ answer: () => true });
    await world.hook({ focusWindow: { after: { windows: [window] } } });
    expect(await world.send(click)).toMatchObject({
      _tag: "refused",
      reason: "blocked_app",
      message: expect.stringContaining(message),
    });
    expect(world.confirms).toHaveLength(0);
    expect(sentTo(world)).toEqual(["focusWindow"]);
  });

  it("asks about what is there once it is in front", async () => {
    const world = await shown({ answer: () => false });
    const pays = page(PAGE, "Work", [button("Pay now", { bounds: at(20) })]);
    await world.hook({ focusWindow: { after: { windows: [pays] } } });
    expect(refusedFor(await world.send(click))).toBe("denied");
    expect(world.confirms).toHaveLength(1);
    expect(sentTo(world)).toEqual(["focusWindow"]);
  });

  it("sends nothing when the owner stops while it comes forward", async () => {
    const world = await shown();
    await world.hook({
      focusWindow: { owner: { kind: "key", key: "escape", modifiers: [] } },
    });
    expect((await world.send(click))._tag).toBe("refused");
    expect(world.asked.filter((op) => op === "input")).toEqual([]);
  });

  it("still clicks when the window does not come forward", async () => {
    const world = await shown();
    await world.hook({ focusWindow: { error: "outcome_unknown" } });
    expect((await world.send(click))._tag).toBe("done");
  });

  it("brings only the app forward when two windows there look the same", async () => {
    const twin = { ...page(PAGE, "Work", [button("Refresh")]), windowId: "w-twin" };
    const world = await shown({
      scenario: spread({ windows: [notes([], { x: 1000 }), page(PAGE, "Work"), twin] }),
    });
    expect((await world.send(click))._tag).toBe("done");
    expect(sentTo(world).slice(0, 2)).toEqual(["activateApp", "input"]);
  });

  it.each([
    ["the window in front", { scenario: spread({ frontmost: SAFARI.id }) }, click],
    ["scrolling", {}, { _tag: "scroll", at: click.at, direction: "down", amount: 1 }],
    [
      "a menu, which could close",
      {
        scenario: spread({
          windows: [
            { ...page(null, "", []), title: null, popup: true, windowId: "w-menu", width: 100 },
            { ...page(PAGE, "Work", [button("Refresh")]), x: 100, width: 540 },
          ],
        }),
      },
      click,
    ],
    ["Windows, where the first click counts", { os: "windows" }, click],
    ["an older helper", { scenario: spread({ hands: false }) }, click],
  ] as const)("brings nothing forward for %s", async (name, options, action) => {
    const world = await shown({ answer: () => false, ...options });
    const result = await world.send(action);
    // Nobody can tell what is in a menu, so the owner is asked first.
    expect(result._tag === "refused" ? result.reason : result._tag).toBe(
      name.includes("menu") ? "denied" : "done",
    );
    expect(sentTo(world).filter((op) => op !== "input")).toEqual([]);
  });
});

describe("an address that cannot be read just now", () => {
  const read = (world: World) => world.asked.filter((op) => op === "pageAddress").length;
  const inputs = async (world: World) => (await world.log()).filter((line) => "input" in line);

  it.each(["timeout", "not_found", "failed", "unsupported"])(
    "is asked for once more after %s",
    async (error) => {
      const world = await ready();
      await world.send({ _tag: "screenshot" });
      await world.hook({ pageAddress: { error } });
      const before = read(world);
      expect((await world.send({ _tag: "type", text: "hello" }))._tag).toBe("done");
      expect(read(world) - before).toBe(2);
      expect(world.confirms).toHaveLength(0);
    },
  );

  // The list hangs out of the front window, so its title is no help in telling which one it is.
  const list = { ...page(null, "", []), title: null, popup: true, windowId: "w-list", width: 100 };
  const behind = (title: string) => ({
    ...page(null, title),
    windowId: "w-behind",
    unclearAddress: true,
  });
  const press = { _tag: "left_click", at: { x: 20, y: 30 } } as const;

  it.each([
    ["a list over two windows", [list, page(PAGE, "Work"), behind("Recipes")], "done"],
    ["two windows with one title", [page(PAGE, "Work"), behind("Work")], "done"],
    [
      "a bank by its title behind",
      [list, page(PAGE, "Work"), behind("Chase Online Banking")],
      "blocked_app",
    ],
    ["a bank in front", [list, page(BANK, "Work"), behind("Recipes")], "blocked_app"],
    ["the front one not told", [list, { ...page(PAGE, "Work"), unclearAddress: true }], "busy"],
    [
      "the front one not told, and one behind that is",
      [
        list,
        { ...page(PAGE, "Work"), unclearAddress: true },
        { ...page(PAGE, "Recipes"), windowId: "w-behind" },
      ],
      "busy",
    ],
    [
      "a point beside the front one",
      [
        list,
        { ...page(PAGE, "Work"), x: 200, width: 400 },
        behind("Recipes"),
        { ...behind("Notes"), windowId: "w-third" },
      ],
      "busy",
    ],
  ] as const)(
    "judges a covered window behind the front one by title: %s",
    async (_, windows, end) => {
      const world = await ready({
        os: "windows",
        answer: () => true,
        scenario: scenario({ os: "windows", windows }),
      });
      await world.send({ _tag: "screenshot" });
      const result = await world.send(press);
      expect(result._tag === "refused" ? result.reason : result._tag).toBe(end);
      expect((await inputs(world)).length > 0).toBe(end === "done");
    },
  );

  it.each([
    ["on a Mac, which hides no page", { os: "mac" }, {}],
    ["behind a window without the keyboard", { os: "windows" }, { frontmost: NOTES.id }],
  ] as const)("does not judge by title %s", async (_, options, more) => {
    const windows = [list, page(PAGE, "Work"), behind("Recipes")];
    const world = await ready({
      ...options,
      answer: () => true,
      scenario: scenario({ ...options, windows, ...more }),
    });
    await world.send({ _tag: "screenshot" });
    expect(await world.send(press)).toMatchObject({ reason: "busy" });
    expect(await inputs(world)).toHaveLength(0);
  });

  it("still refuses when a covered window is only busy", async () => {
    const world = await ready({
      os: "windows",
      answer: () => true,
      scenario: scenario({
        os: "windows",
        windows: [list, page(PAGE, "Work"), page(PAGE, "Recipes")],
      }),
    });
    await world.send({ _tag: "screenshot" });
    await world.hook({ pageAddress: { error: "timeout", skip: 1, times: 99 } });
    expect(await world.send(press)).toMatchObject({ reason: "busy" });
    expect(await inputs(world)).toHaveLength(0);
  });

  it("says what to do when the browser cannot tell which page it is", async () => {
    const world = await ready({
      answer: () => true,
      scenario: scenario({ windows: [{ ...page(null, "Chase.com"), unclearAddress: true }] }),
    });
    await world.send({ _tag: "screenshot" });
    const before = read(world);
    expect(await world.send({ _tag: "left_click", at: { x: 20, y: 20 } })).toMatchObject({
      reason: "busy",
      message: expect.stringMatching(/side panel or the developer tools.*look again/u),
    });
    expect(read(world) - before).toBe(2);
    expect(await inputs(world)).toEqual([]);
  });

  it("refuses when a browser lists none of the windows it has", async () => {
    const world = await ready({ answer: () => true });
    await world.send({ _tag: "screenshot" });
    await world.change({ windows: [{ ...page(null, "Holiday Ideas"), unlisted: true }] });
    for (const action of [
      { _tag: "left_click", at: { x: 20, y: 20 } },
      { _tag: "type", text: "hello" },
      { _tag: "key", combo: "Return" },
    ] as const) {
      expect(refusedFor(await world.send(action)), action._tag).toBe("busy");
    }
    expect(await inputs(world)).toEqual([]);
  });

  it.each([
    ["the address", { pageAddress: { error: "timeout", times: 99 } }],
    ["an address with no answer that can be read", { pageAddress: { garbled: true, times: 99 } }],
  ])("refuses everything in a browser without %s", async (_name, hooks) => {
    const world = await ready({ answer: () => true });
    const refresh = await world.find(SAFARI.id, "Refresh");
    await world.send({ _tag: "screenshot" });
    await world.hook(hooks);
    for (const action of [
      { _tag: "left_click", at: { x: 20, y: 20 } },
      { _tag: "type", text: "hello" },
      { _tag: "key", combo: "Return" },
      { _tag: "press_element", ...refresh },
      { _tag: "list_elements", appId: SAFARI.id },
    ] as const) {
      const before = read(world);
      expect(await world.send(action), action._tag).toMatchObject({
        _tag: "refused",
        reason: "busy",
        message: expect.stringMatching(/address of that page could not be read/u),
      });
      expect(read(world) - before, action._tag).toBe(2);
    }
    expect(world.confirms).toHaveLength(0);
    expect(await world.done()).toEqual([]);
  });

  it("refuses when a browser's windows cannot be listed, and tries that twice too", async () => {
    const world = await ready({ answer: () => true });
    await world.send({ _tag: "screenshot" });
    await world.hook({ windows: { error: "timeout" } });
    expect((await world.send({ _tag: "type", text: "hello" }))._tag).toBe("done");
    await world.hook({ windows: { error: "timeout", times: 99 } });
    for (const action of [
      { _tag: "left_click", at: { x: 20, y: 20 } },
      { _tag: "type", text: "hello" },
    ] as const) {
      expect(refusedFor(await world.send(action))).toBe("busy");
    }
  });

  it("does not wait long, and does not guess", async () => {
    const world = await ready();
    await world.send({ _tag: "screenshot" });
    await world.hook({ pageAddress: { silent: true, times: 99 } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const before = read(world);
    const typed = world.send({ _tag: "type", text: "hello" });
    for (const count of [1, 2]) {
      await until(() => read(world) === before + count);
      vi.advanceTimersByTime(ADDRESS_TIMEOUT_MS);
    }
    expect(refusedFor(await typed)).toBe("busy");
    expect(await inputs(world)).toEqual([]);
  });

  it("says that part of a text was typed when it fails half way", async () => {
    const world = await ready({ answer: () => true });
    await world.send({ _tag: "screenshot" });
    await world.hook({
      input: { after: {} },
      pageAddress: { error: "timeout", skip: 2, times: 99 },
    });
    const result = await world.send({
      _tag: "type",
      text: "A first part that is long enough, and then some more words",
    });
    expect(result).toMatchObject({
      _tag: "refused",
      message: expect.stringContaining("Check the partial text"),
    });
    expect(refusedFor(result)).not.toBe("busy");
    expect((await inputs(world)).length).toBeGreaterThan(0);
  });

  it.each([
    ["another approved app comes to the front", { frontmost: NOTES.id }],
    ["an app that is not allowed comes to the front", { frontmost: MAIL.id }],
    [
      "the page becomes one nobody could read",
      { windows: [{ ...page(PAGE, "Work", []), unclearAddress: true }] },
    ],
    ["the page becomes one that is refused", { windows: [page(BANK, "Work", [])] }],
    [
      "the keyboard lands on Send",
      { windows: [page(PAGE, "Work", [button("Send", { bounds: at(70), focused: true })])] },
    ],
  ])("answers a text that stopped half way as uncertain when %s", async (_what, after) => {
    const here = field({ key: "here", bounds: at(20), focused: true });
    const world = await ready({
      answer: () => true,
      scenario: scenario({
        windows: [page(PAGE, "Work", [here]), notes([])],
        frontmost: SAFARI.id,
      }),
    });
    await world.send({ _tag: "screenshot" });
    await world.hook({ input: { after } });
    const result = await world.send({
      _tag: "type",
      text: "A first part that is long enough, and then some more words",
    });
    expect(result).toMatchObject({
      _tag: "refused",
      reason: "not_available",
      message: expect.stringContaining("Check the partial text"),
    });
    // The server keeps an answer without this for as long as the session, so none is typed twice.
    expect(result).not.toHaveProperty("nothingDone");
    expect(await inputs(world)).toHaveLength(1);
  });

  it("leaves apps that are no browser alone", async () => {
    const world = await ready({
      answer: () => false,
      scenario: scenario({ windows: [notes([field({ bounds: at(20) })])], frontmost: NOTES.id }),
    });
    await world.send({ _tag: "screenshot" });
    await world.hook({ pageAddress: { error: "timeout", times: 99 } });
    expect((await world.send({ _tag: "left_click", at: { x: 20, y: 30 } }))._tag).toBe("done");
    expect((await world.send({ _tag: "type", text: "hello" }))._tag).toBe("done");
    expect((await world.send({ _tag: "list_elements", appId: NOTES.id }))._tag).toBe("elements");
  });

  it("keeps the title rule when the browser says there is no address", async () => {
    for (const [title, wanted] of [
      ["Online Banking", "blocked_app"],
      // Not refused, but nobody can tell what a click there does, so the owner is asked.
      ["Holiday Ideas", "denied"],
    ] as const) {
      const world = await ready({
        answer: () => false,
        scenario: scenario({ windows: [page(null, title)] }),
      });
      await world.send({ _tag: "screenshot" });
      const click = await world.send({ _tag: "left_click", at: { x: 300, y: 300 } });
      expect(refusedFor(click), title).toBe(wanted);
    }
  });

  it("does not show the title of a window whose address failed", async () => {
    const world = await ready();
    await world.hook({ pageAddress: { error: "timeout", times: 99 } });
    expect(await world.send({ _tag: "list_windows" })).toMatchObject({
      windows: [
        { windowId: "w-page", title: null },
        { windowId: "w-notes", title: "Draft" },
      ],
    });
  });
});

describe("a front window the list names differently", () => {
  const swapped = (address: string | null, title: string) => ({
    windows: [page(address, title, [button("Refresh")])],
  });
  const front = async (hook: object, answer = false) => {
    const world = await ready({ answer: () => answer });
    await world.send({ _tag: "screenshot" });
    await world.hook({ frontmost: hook });
    return world;
  };

  it("looks once more, and goes on when it was only changing", async () => {
    const world = await front({ after: swapped(PAGE, "Work (2)") });
    expect((await world.send({ _tag: "key", combo: "space" }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
  });

  /** The system keeps calling the window something the list does not. */
  const never = (address: string | null, title: string) =>
    ready({
      answer: () => false,
      scenario: scenario({ windows: [{ ...page(address, "Listed"), frontTitle: title }] }),
    });

  it("uses no address then, so the title decides and a press asks", async () => {
    const plain = await never(PAGE, "Work");
    expect(refusedFor(await plain.send({ _tag: "key", combo: "Return" }))).toBe("denied");
    expect((await plain.send({ _tag: "type", text: "hello" }))._tag).toBe("done");
    const bank = await never(PAGE, "Chase Online Banking");
    expect(refusedFor(await bank.send({ _tag: "type", text: "hello" }))).toBe("blocked_app");
    const behind = await never(BANK, "Work");
    expect(refusedFor(await behind.send({ _tag: "type", text: "hello" }))).toBe("blocked_app");
  });

  it("knows a window by its page when only one of them names the browser", async () => {
    const world = await ready({
      answer: () => false,
      scenario: scenario({
        windows: [
          {
            ...page(PAGE, "Conversations - Google Chrome \u2013 Work", [button("Refresh")]),
            frontTitle: "Conversations",
          },
        ],
      }),
    });
    await world.send({ _tag: "screenshot" });
    expect((await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }))._tag).toBe("done");
    expect((await world.send({ _tag: "key", combo: "Return" }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(0);
  });
});

describe("CodeWrench itself, wherever it is served from", () => {
  const LAN = "http://192.168.1.20:3773/thread/1";
  const wrench = { windows: [page(LAN, "CodeWrench - Google Chrome", [button("Approve")])] };

  it("ends an open_target that lands on it, and touches nothing there", async () => {
    const world = await ready({ answer: () => true });
    await world.send({ _tag: "screenshot" });
    await world.hook({ openTarget: { after: wrench } });
    const opened = await world.send({ _tag: "open_target", target: PAGE, appId: SAFARI.id });
    expect(opened).toMatchObject({ _tag: "acted", verified: false });
    expect(JSON.stringify(opened)).toContain("never control");
    await world.send({ _tag: "screenshot" });
    for (const action of [
      { _tag: "left_click", at: { x: 20, y: 20 } },
      { _tag: "key", combo: "Return" },
      { _tag: "list_elements", appId: SAFARI.id },
    ] as const) {
      expect(refusedFor(await world.send(action)), action._tag).toBe("blocked_app");
    }
    expect(await world.done()).toHaveLength(1);
  });

  it("is refused right after a key or a press went there", async () => {
    for (const go of ["key", "press"]) {
      const world = await ready({ answer: () => true });
      const refresh = await world.find(SAFARI.id, "Refresh");
      await world.send({ _tag: "screenshot" });
      await world.hook({ [go === "key" ? "input" : "act"]: { after: wrench } });
      await world.send(
        go === "key" ? { _tag: "key", combo: "cmd+r" } : { _tag: "press_element", ...refresh },
      );
      expect(refusedFor(await world.send({ _tag: "type", text: "yes" }))).toBe("blocked_app");
      expect(refusedFor(await world.send({ _tag: "left_click", at: { x: 20, y: 20 } }))).toBe(
        "blocked_app",
      );
      expect(await world.done()).toHaveLength(1);
    }
  });
});

describe("apps, windows and displays", () => {
  const world = (more: object = {}) =>
    ready({
      answer: () => false,
      scenario: scenario({
        installed: [
          { launchId: "launch-notes", name: "Jotter", appId: NOTES.id },
          { launchId: "launch-term", name: "Terminal", appId: "com.apple.Terminal" },
        ],
        displays: [
          {
            displayId: "d-left",
            main: false,
            bounds: { x: -1000, y: 0, width: 1000, height: 800 },
            scale: 1,
          },
        ],
        ...more,
      }),
    });

  it("lists and starts apps the session covers, and no terminal", async () => {
    const one = await world();
    const listed = await one.send({ _tag: "list_installed_apps" });
    expect(listed).toMatchObject({ _tag: "installed_apps" });
    expect(await one.send({ _tag: "launch_app", launchId: "launch-notes" })).toMatchObject({
      _tag: "acted",
      verified: true,
    });
    expect(refusedFor(await one.send({ _tag: "launch_app", launchId: "launch-term" }))).toBe(
      "blocked_app",
    );
    expect((await one.done()).filter((line) => "launch" in line)).toEqual([
      { launch: "launch-notes" },
    ]);
  });

  describe("a shortcut that hands over to another app", () => {
    const EDITOR = { id: "jotter.exe", name: "Jotter", pid: 14 };
    const launched = async (entry: object, more: object = {}) => {
      const one = await ready({
        os: "windows",
        scenario: scenario({
          os: "windows",
          apps: [SAFARI, EDITOR, MAIL],
          windows: [page(PAGE, "Work"), notes([], { appId: EDITOR.id })],
          installed: [
            {
              launchId: "launch-any",
              name: "Jotter",
              appId: null,
              program: "chrome_proxy.exe",
              ...entry,
            },
          ],
          ...more,
        }),
      });
      return { one, result: await one.send({ _tag: "launch_app", launchId: "launch-any" }) };
    };
    const bank = { windows: [page(BANK, "Work"), notes([], { appId: EDITOR.id })] };

    it("ends when a blocked page came to the front", async () => {
      const { one, result } = await launched({ starts: SAFARI }, bank);
      expect(result).toMatchObject({ _tag: "acted", verified: false });
      expect(JSON.stringify(result)).toContain("never control");
      expect(JSON.stringify(result)).not.toContain("chase");
      await one.send({ _tag: "screenshot" });
      expect(refusedFor(await one.send({ _tag: "type", text: "hello" }))).toBe("blocked_app");
    });

    it("ends when another app came to the front than the one it named", async () => {
      const { result } = await launched(
        { starts: EDITOR },
        { hooks: { launchApp: { after: { frontmost: MAIL.id } } } },
      );
      expect(result).toMatchObject({ _tag: "acted", verified: false });
      expect((await launched({ starts: MAIL })).result).toMatchObject({ verified: false });
    });

    it("does not take the program it goes through for the app", async () => {
      const { one, result } = await launched({ name: "Statements", program: EDITOR.id });
      expect(refusedFor(result)).toBe("blocked_app");
      expect(await one.done()).toEqual([]);
    });

    it("goes on when what came to the front is allowed", async () => {
      expect((await launched({ starts: SAFARI })).result).toMatchObject({ verified: true });
      expect((await launched({ starts: EDITOR })).result).toMatchObject({ verified: true });
      const known = await launched({ appId: EDITOR.id, program: EDITOR.id });
      expect(known.result).toMatchObject({ verified: true });
    });

    it("ends for a named app that opens on a blocked page too", async () => {
      const entry = { name: "Safari", appId: SAFARI.id, program: "safari.exe" };
      expect((await launched(entry, bank)).result).toMatchObject({ verified: false });
    });
  });

  it("opens ordinary pages and no blocked ones", async () => {
    const one = await world();
    expect((await one.send({ _tag: "open_target", target: PAGE, appId: SAFARI.id }))._tag).toBe(
      "acted",
    );
    for (const target of [BANK, PORTAL]) {
      expect(refusedFor(await one.send({ _tag: "open_target", target, appId: SAFARI.id }))).toBe(
        "invalid_action",
      );
    }
    expect((await one.done()).filter((line) => "open" in line)).toHaveLength(1);
  });

  it("lists windows of the session's apps and brings one forward", async () => {
    const one = await world();
    const listed = await one.send({ _tag: "list_windows" });
    expect(listed).toMatchObject({ _tag: "windows" });
    expect(JSON.stringify(listed)).not.toContain(MAIL.id);
    expect(await one.send({ _tag: "focus_window", windowId: "w-notes" })).toMatchObject({
      _tag: "acted",
      verified: true,
    });
    expect(refusedFor(await one.send({ _tag: "focus_window", windowId: "w-none" }))).not.toBe(
      "acted",
    );
  });

  it("clicks where another display really is", async () => {
    const one = await world({
      windows: [{ ...page(PAGE, "Work", []), x: -1000, width: 1000 }],
    });
    expect(await one.send({ _tag: "list_displays" })).toMatchObject({ _tag: "displays" });
    expect((await one.send({ _tag: "capture_display", displayId: "d-left" }))._tag).toBe("done");
    expect((await one.send({ _tag: "left_click", at: { x: 100, y: 50 } }))._tag).toBe("done");
    const pressed = (await one.log()).flatMap((line) => {
      const input = line.input as { type?: string; x?: number; y?: number } | undefined;
      return input?.x === undefined ? [] : [{ x: input.x, y: input.y }];
    });
    expect(pressed.at(-1)).toEqual({ x: -900, y: 50 });
  });
});

describe("files", () => {
  const withFiles = async (answer: Answer) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hands-files-")),
    );
    cleanups.push(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    NodeFS.mkdirSync(NodePath.join(root, "Old"));
    const from = NodePath.join(root, "plan.txt");
    const to = NodePath.join(root, "Old", "plan.txt");
    NodeFS.writeFileSync(from, "secret plan");
    const trashed: string[] = [];
    const files = new HandsFiles({
      scope: () => ({ platform: "darwin", roots: [root] }),
      trash: async (path) => {
        trashed.push(path);
        NodeFS.rmSync(path);
      },
    });
    return { from, to, trashed, world: await ready({ files, answer }) };
  };

  it("moves a file and puts it back", async () => {
    const { world, from, to } = await withFiles(() => false);
    const moved = await world.reply({ _tag: "move_file", from, to });
    expect(moved.result).toMatchObject({ _tag: "acted", verified: true });
    expect(NodeFS.existsSync(to)).toBe(true);
    expect(JSON.stringify(moved.audit)).not.toContain("plan");
    expect(await world.send({ _tag: "undo_last" })).toMatchObject({ _tag: "acted" });
    expect(NodeFS.readFileSync(from, "utf8")).toBe("secret plan");
  });

  it("trashes a file only after a yes", async () => {
    const no = await withFiles(() => false);
    expect(refusedFor(await no.world.send({ _tag: "trash_file", path: no.from }))).toBe("denied");
    expect(NodeFS.existsSync(no.from)).toBe(true);
    const yes = await withFiles(() => true);
    expect((await yes.world.send({ _tag: "trash_file", path: yes.from }))._tag).toBe("acted");
    expect(yes.trashed).toEqual([yes.from]);
  });

  it("asks before it opens a page, a picture with scripts or an old Office file", async () => {
    const open = async (name: string, answer: boolean, link = name) => {
      const { world, from } = await withFiles(() => answer);
      const real = NodePath.join(NodePath.dirname(from), name);
      const path = NodePath.join(NodePath.dirname(from), link);
      NodeFS.writeFileSync(real, "x");
      if (link !== name) NodeFS.symlinkSync(real, path);
      const reply = await world.reply({ _tag: "open_target", target: path, appId: NOTES.id });
      expect(JSON.stringify(reply.audit)).not.toContain("report");
      const opened = (await world.done()).length;
      return { result: reply.result, confirms: world.confirms, opened, real };
    };
    for (const name of ["report.html", "report.HTM", "report.svg", "report.xml", "report.doc"]) {
      const no = await open(name, false);
      expect(refusedFor(no.result), name).toBe("denied");
      expect(no.opened, name).toBe(0);
      expect(no.confirms).toMatchObject([{ kind: "unclear", subject: no.real }]);
      const yes = await open(name, true);
      expect(yes.result._tag, name).toBe("acted");
      expect(yes.opened, name).toBe(1);
    }
    // What a link leads to counts, not what the link is called.
    expect(refusedFor((await open("report.html", false, "notes.txt")).result)).toBe("denied");
    const plain = await open("report.txt", false);
    expect(plain.result._tag).toBe("acted");
    expect(plain.confirms).toHaveLength(0);
  });

  it("says a file may be in both places when a move stops half way", async () => {
    const { world, from, to } = await withFiles(() => false);
    const promises = NodeModule.createRequire(import.meta.url)("node:fs/promises");
    const { unlink } = promises;
    cleanups.push(() => {
      promises.unlink = unlink;
      NodeModule.syncBuiltinESMExports();
    });
    promises.unlink = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
    NodeModule.syncBuiltinESMExports();
    const { result, audit } = await world.reply({ _tag: "move_file", from, to });
    expect(result).toMatchObject({ _tag: "acted", verified: false });
    expect(JSON.stringify(result)).toContain(from);
    expect(JSON.stringify(result)).toContain(to);
    expect(JSON.stringify(audit)).not.toContain("plan");
  });

  it("refuses files outside the owner's folders", async () => {
    const { world, to } = await withFiles(() => true);
    expect((await world.send({ _tag: "move_file", from: "/etc/hosts", to }))._tag).toBe("refused");
    expect((await world.send({ _tag: "trash_file", path: "/etc/hosts" }))._tag).toBe("refused");
  });

  it("forgets how to undo when the session ends", async () => {
    const { world, from, to } = await withFiles(() => false);
    await world.send({ _tag: "move_file", from, to });
    await world.send({ _tag: "end_session" });
    await world.start();
    expect((await world.send({ _tag: "undo_last" }))._tag).toBe("refused");
    expect(NodeFS.existsSync(to)).toBe(true);
  });
});

/**
 * Stopping too often makes the agents useless, and stopping too little makes them unsafe. Both
 * lists run the same way, so a rule that helps one and hurts the other shows here.
 */
describe("the balance between going on and stopping", () => {
  const FINDER = { id: "com.apple.finder", name: "Finder", pid: 21 };
  const EXPLORER = { id: "explorer.exe", name: "File Explorer", pid: 22 };
  const EXCEL = { id: "excel.exe", name: "Excel", pid: 23 };
  const APPS = [SAFARI, NOTES, FINDER, EXPLORER, EXCEL];

  const KEY = (combo: string) => ({ _tag: "key", combo }) as const;
  const CLICK = { _tag: "left_click", at: { x: 20, y: 20 } } as const;
  const wide = (y: number) => ({ x: 10, y, width: 400, height: 20 });
  /** One control under the other, in the order given, the first one where `CLICK` goes. */
  const column = (parts: ReadonlyArray<object>) =>
    parts.map((part, index) => ({ bounds: wide(10 + 30 * index), ...part }));
  const part = (role: string, name: string, more: object = {}) => ({
    key: `${role}-${name}`,
    role,
    name,
    ...more,
  });
  const link = (name: string) => part("link", name);
  const typed = { value: "", focused: true, actions: ["focus", "set_text"] };
  /** Controls no search has anything to do with. */
  const RISKY = [link("Buy Now"), button("Send Feedback"), button("Delete"), button("Publish")];
  const shows = (address: string, parts: ReadonlyArray<object>, more: object = {}) => ({
    ...page(address, "Work", column(parts)),
    ...more,
  });
  const window = (app: { id: string }, title: string, parts: ReadonlyArray<object>) => ({
    ...notes(column(parts), { title, windowId: `w-${app.id}` }),
    appId: app.id,
  });
  const REFRESH = [button("Refresh"), ...RISKY];
  /** What a click on a harmless button does on a page with this address. */
  const openAt = (address: string): Row => [address, [shows(address, REFRESH)], CLICK];

  const pop = { popup: true, windowId: "w-popup", title: null, elements: [] };
  const popup = { ...page(null, "", []), ...pop, x: 0, y: 300, width: 400, height: 90 };
  const CHOOSE = { _tag: "left_click", at: { x: 20, y: 340 } } as const;
  const choice = (role: string, name: string, more: object = {}) =>
    part(role, name, { bounds: { x: 0, y: 330, width: 400, height: 30 }, ...more });
  const around = { bounds: { x: 0, y: 300, width: 400, height: 90 }, actions: [] };
  const whole = { bounds: { x: 0, y: 0, width: 1280, height: 800 }, actions: [] };
  /** A page with a drop-down open over it, whose parts the system lists after the page's own. */
  const dropDown = (parts: ReadonlyArray<object>) => [
    popup,
    page(PAGE, "Work", [
      part("window", "Work", { key: "root", ...whole }),
      part("web_area", "Work", { key: "web", parent: "root", ...whole }),
      part("combo_box", "State", { key: "states", parent: "web", bounds: wide(270) }),
      button("Delete", { parent: "web", bounds: at(600) }),
      ...parts,
    ]),
  ];

  type Row = [
    name: string,
    windows: ReadonlyArray<object>,
    action: HostComputerAction,
    os?: HostComputerOs | undefined,
  ];
  const run = async ([, windows, action, os = "mac"]: Row) => {
    const front = (windows as ReadonlyArray<{ appId: string }>)[0]!.appId;
    const world = setup({
      os,
      answer: () => false,
      scenario: { ...scenario({ windows, frontmost: front, os }), apps: APPS },
    });
    const start = await world.send({
      _tag: "start_session",
      purpose: "Tidy up",
      apps: APPS.map(({ name }) => name),
    });
    expect(start._tag).not.toBe("refused");
    await world.send({ _tag: "screenshot" });
    const result = await world.send(action);
    const kinds = world.confirms.map(({ kind }) => kind);
    return { did: refusedFor(result), kinds, sent: (await world.done()).length > 0 };
  };

  const cell = (name: string, more: object = {}) =>
    part("cell", name, { actions: ["select"], ...more });
  const SHEET = "https://docs.google.com/spreadsheets/d/1AbCdEf/edit#gid=0";
  const CUT = { truncated: true };

  /** A page whose form is two groups deep: what is beside the field, then what is one further out. */
  const nested = (
    field: object,
    beside: ReadonlyArray<object>,
    further: ReadonlyArray<object>,
    elsewhere: ReadonlyArray<object> = RISKY,
  ) => [
    shows(PAGE, [
      part("web_area", "Work", { key: "web", ...whole }),
      part("group", "", { key: "outer", parent: "web", actions: [] }),
      part("group", "", { key: "wrapper", parent: "outer", actions: [] }),
      { ...field, parent: "wrapper" },
      ...beside.map((one) => ({ ...one, parent: "wrapper" })),
      ...further.map((one) => ({ ...one, parent: "outer" })),
      ...elsewhere.map((one) => ({ ...one, parent: "web" })),
    ]),
  ];
  const line = (name: string) => part("text_field", name, typed);
  const nameless = part("button", "", { actions: ["press"] });
  /** Something with a part inside it, where the listing left others out. */
  const cutInside = (role: string, inside: object = part("text", "June 12")) => [
    shows(
      "https://portal.example.com/admin/clients",
      [
        part(role, "Smith Wedding", { key: "holder", actions: ["press", "select"] }),
        { ...inside, parent: "holder", bounds: { ...wide(10), width: 300 } },
      ],
      CUT,
    ),
  ];
  const focused = (role: string) => part(role, "Smith Wedding", { focused: true, actions: [] });
  const box = (name: string) => part("text_area", name, typed);
  const texts = (count: number) =>
    Array.from({ length: count }, (_, index) => part("text", `Line ${index}`));
  /** Everything right in the page, with no group around any of it. */
  const flat = (...parts: ReadonlyArray<object>) => [
    shows(PAGE, [
      part("web_area", "Work", { key: "web", ...whole }),
      ...parts.map((one) => ({ ...one, parent: "web" })),
    ]),
  ];
  /** A field and what is in its own group, then what the page has beside that group. */
  const card = (parts: ReadonlyArray<object>, elsewhere: ReadonlyArray<object> = []) => [
    shows(PAGE, [
      part("web_area", "Work", { key: "web", ...whole }),
      part("group", "", { key: "card", parent: "web", actions: [] }),
      ...parts.map((one) => ({ ...one, parent: "card" })),
      ...elsewhere.map((one) => ({ ...one, parent: "web" })),
    ]),
  ];
  const LINES = { _tag: "type", text: "First line\nSecond line" } as const;
  /** The same click where the page has this title. */
  const titled = (address: string | null, title: string): Row => [
    `${title} at ${address ?? "no address"}`,
    [{ ...page(address, title, column([button("Refresh")])) }],
    CLICK,
  ];

  it.each<Row>([
    [
      "Return in the search box on YouTube",
      [
        shows(
          "https://www.youtube.com/",
          [part("combo_box", "Search", typed), button("Search"), ...RISKY],
          CUT,
        ),
      ],
      KEY("Return"),
    ],
    [
      "Return in the search box on Amazon",
      [
        shows("https://www.amazon.com/", [
          part("text_field", "Search Amazon", typed),
          button("Buy Now"),
          ...RISKY,
        ]),
      ],
      KEY("Return"),
    ],
    [
      "Return in the search box on Google",
      [shows("https://www.google.com/", [part("combo_box", "Search", typed), ...RISKY])],
      KEY("Return"),
    ],
    [
      "Return in the search box on a GitHub issues page",
      [
        shows(
          "https://github.com/acme/site/issues?q=is%3Aissue+comments",
          [part("text_field", "Search Issues", typed), ...RISKY],
          CUT,
        ),
      ],
      KEY("Return"),
    ],
    [
      "Return in the search box on the portal",
      [
        shows("https://portal.example.com/admin/clients", [
          part("text_field", "Search clients", typed),
          button("Send Invoice"),
          ...RISKY,
        ]),
      ],
      KEY("Return"),
    ],
    [
      "Return in an ordinary field, with risky buttons elsewhere on the page",
      [
        shows("https://portal.example.com/admin/clients/42", [
          part("group", "", { key: "form", actions: [] }),
          part("text_field", "City", { ...typed, parent: "form" }),
          button("Next", { parent: "form" }),
          ...RISKY,
        ]),
      ],
      KEY("Return"),
    ],
    [
      "a click on a cell in Google Sheets with a list that leaves some out",
      [shows(SHEET, [cell("Smith Wedding"), button("Share")], CUT)],
      CLICK,
    ],
    [
      "a link on a GitHub pull request with a list that leaves some out",
      [shows("https://github.com/acme/site/pull/12", [link("Files changed"), ...RISKY], CUT)],
      CLICK,
    ],
    openAt("https://github.com/actions/checkout"),
    openAt("https://github.com/acme/shop/tree/main/src/pay/card.ts"),
    openAt("https://admin.shopify.com/store/x/settings/checkout"),
    openAt("https://stripe.com/docs/payments/checkout"),
    openAt("https://example.com/blog/payment"),
    openAt("https://www.bankrate.com/"),
    openAt("https://www.foodbank.org/"),
    openAt("https://www.worldbank.org/"),
    [
      "Return in the box of a Google search for chat",
      [
        shows("https://www.google.com/search?q=chat", [
          part("combo_box", "Search", typed),
          ...RISKY,
        ]),
      ],
      KEY("Return"),
    ],
    [
      "Delete in a cell of a spreadsheet page",
      [shows(SHEET, [cell("Smith Wedding", { focused: true }), button("Share")], CUT)],
      KEY("Delete"),
    ],
    [
      "Delete in a cell of a spreadsheet app",
      [window(EXCEL, "Budget", [cell("B4", { focused: true }), button("Delete")])],
      KEY("Delete"),
      "windows",
    ],
    [
      "Backspace in a text field",
      [shows(PAGE, [part("text_field", "City", typed), ...RISKY])],
      KEY("BackSpace"),
    ],
    [
      "choosing from a drop-down drawn as a window of its own",
      dropDown([
        part("list", "", { key: "list", ...around }),
        choice("list_item", "Florida", { parent: "list" }),
      ]),
      CHOOSE,
      "windows",
    ],
    [
      "choosing from a drop-down drawn as a menu",
      dropDown([
        part("menu", "", { key: "menu", ...around }),
        choice("menu_item", "Florida", { parent: "menu" }),
      ]),
      CHOOSE,
    ],
    [
      "choosing from a drop-down listed inside its own control",
      dropDown([choice("list_item", "Florida", { parent: "states" })]),
      CHOOSE,
    ],
    openAt("https://github.com/a/b/blob/main/src/checkout/pay.ts"),
    openAt("https://example.com/blog/checkout"),
    openAt("https://example.com/docs/api/checkout"),
    openAt("https://portal.example.test/payments"),
    openAt("https://bankrate.com/"),
    openAt("https://foodbank.org/"),
    openAt("https://worldbank.org/"),
    [
      "Return in a field with tools beside it and Save further out",
      nested(line("City"), [button("Emoji"), nameless], [button("Save")]),
      KEY("Return"),
    ],
    [
      "a click on a button inside a row with a list that leaves some out",
      [
        shows(
          PAGE,
          [
            part("row", "Smith Wedding", { key: "holder", actions: ["select"] }),
            button("Open", { parent: "holder", bounds: { ...wide(10), width: 80 } }),
          ],
          CUT,
        ),
      ],
      CLICK,
    ],
    [
      "spaces in a text typed into a field",
      [shows(PAGE, [line("City"), ...RISKY])],
      { _tag: "type", text: "New York City" },
    ],
    [
      "Return in a multi-line box with its own Save, with risky buttons elsewhere on a long page",
      nested(box("Notes"), [button("Bold")], [button("Save")], [...RISKY, ...texts(60)]),
      KEY("Return"),
    ],
    [
      "lines typed into a multi-line box with its own Save, with risky buttons elsewhere on a long page",
      nested(box("Notes"), [button("Bold")], [button("Save")], [...RISKY, ...texts(60)]),
      LINES,
    ],
    [
      "Cmd+Backspace in a text field",
      [shows(PAGE, [line("City"), ...RISKY])],
      KEY("cmd+BackSpace"),
    ],
    [
      "Ctrl+Backspace in a text field",
      [shows(PAGE, [line("City"), ...RISKY])],
      KEY("ctrl+BackSpace"),
      "windows",
    ],
    [
      "Delete in a text field of an app",
      [window(NOTES, "Draft", [line("City"), button("Delete")])],
      KEY("Delete"),
    ],
    [
      "Return in a multi-line box that only saves",
      card([box("Notes"), button("Save")]),
      KEY("Return"),
    ],
    [
      "Return in the last field of a long form, with a link to upgrade at the bottom",
      flat(
        line("Name"),
        { ...line("Phone"), key: "phone" },
        button("Create Client"),
        ...texts(80),
        link("Upgrade"),
      ),
      KEY("Return"),
    ],
    [
      "Return in a field with its own Save, and a link to the checkout after it",
      card([line("City"), button("Save")], [link("Checkout")]),
      KEY("Return"),
    ],
    [
      "Return in a field with Save and a link to remove the photo in one card",
      card([line("Name"), button("Save"), link("Remove photo")]),
      KEY("Return"),
    ],
    ["Return in a search box", card([line("Search clients"), button("Search")]), KEY("Return")],
    [
      "Return in a login form",
      card([line("Email"), button("Log in"), link("Forgot password?")]),
      KEY("Return"),
    ],
    ["Return in a field with Find beside it", card([line("City"), button("Find")]), KEY("Return")],
    openAt("https://example.com/docs/checkout"),
    openAt("https://docs.stripe.com/payments/checkout"),
    openAt("https://support.example.com/checkout"),
    openAt("https://docs.example.com/payments#checkout"),
    openAt("https://example.com/docs/payments#checkout"),
    openAt("https://example.com/pay/a.ts"),
    openAt("https://example.com/payments"),
    openAt("https://example.com/payments/new"),
    openAt("https://www.figma.com/design/AbC123/Checkout"),
    openAt("https://www.figma.com/file/AbC123/Checkout"),
    openAt("https://www.figma.com/board/AbC123/Checkout"),
    openAt("https://www.figma.com/proto/AbC123/Checkout"),
    openAt("https://linear.app/acme/team/PAY/active"),
    openAt("https://www.npmjs.com/package/pay"),
    openAt("https://stackoverflow.com/questions/tagged/checkout"),
    openAt("https://mothersmilkbank.org/"),
    openAt("https://www.thephotobank.com/"),
    openAt("https://globalseedbank.org/"),
    openAt("https://biobank.ndph.ox.ac.uk/"),
    titled("https://news.example.com/a/1", "Bitwarden vs 1Password: Which Is Better"),
    titled("https://example.com/blog/vault-doors", "Vault Doors"),
    titled(null, "UK bank holidays"),
    ...["row", "cell", "list_item", "link"].flatMap((role): Row[] => [
      [
        `a click on a ${role} that only shows its own name`,
        cutInside(role, part("text", "Smith Wedding")),
        CLICK,
      ],
      [
        `a click on a ${role} whose picture is named like it`,
        cutInside(role, part("image", "Smith Wedding")),
        CLICK,
      ],
    ]),
  ])("goes on without asking: %s", async (name, windows, action, os) => {
    expect(await run([name, windows, action, os])).toEqual({ did: "done", kinds: [], sent: true });
  });

  it.each<Row>([
    openAt("https://www.chase.com/"),
    openAt("https://connect.secure.wellsfargo.com/auth/login/present"),
    openAt("https://dashboard.stripe.com/payments"),
    openAt("https://checkout.stripe.com/c/pay/cs_live_1"),
    openAt("https://shop.example.com/checkout"),
    openAt("https://shop.example.com/checkouts/cn/abc123/information"),
    openAt("https://mail.proton.me/u/0/inbox"),
    openAt("https://academy.example.com/offers/AbC123/checkout"),
    openAt("https://tickets.example.com/events/123/checkout"),
    openAt("https://a.example.com/plans/pro/checkout"),
    openAt("https://a.example.com/billing/checkout"),
    openAt("https://a.example.com/billing/pay"),
    openAt("https://a.example.com/subscribe/checkout"),
    openAt("https://a.example.com/members/checkout"),
    openAt("https://a.example.com/guest/checkout"),
    openAt("https://a.example.com/embed/checkout"),
    openAt("https://a.example.com/products/widget/checkout"),
    openAt("https://a.example.com/portal/invoices/123/pay"),
    openAt("https://a.example.com/client/invoice/abc/pay"),
    openAt("https://a.example.com/customer/payment"),
    openAt("https://a.example.com/donate/payment"),
    openAt("https://a.example.com/settings/billing/payment"),
    openAt("https://a.example.com/login/banking"),
    openAt("https://firstbank.cbzsecure.com/"),
    openAt("https://citizensbank.fiservapps.com/"),
    openAt("https://examplebank.secureportal.com/"),
    openAt("https://www.firstworldbank.com/"),
    openAt("https://pay.example.com/abc"),
    openAt("https://checkout.example.com/abc"),
    openAt("https://learn.example.com/offers/AbC123/checkout"),
    openAt("https://example.com/learn/offers/abc/checkout"),
    openAt("https://example.org/support/checkout"),
    openAt("https://example.com/checkout;jsessionid=abc.js"),
    openAt("https://example.com/checkout.php/a.js"),
    openAt("https://example.com/checkout.json"),
    openAt("https://example.com/secure-checkout"),
    openAt("https://example.com/guest-checkout"),
    openAt("https://example.com/pay-now"),
    openAt("https://example.com/pay-invoice"),
    openAt("https://example.com/make-payment"),
    openAt("https://example.com/make-a-payment"),
    openAt("https://example.com/#checkout"),
    openAt("https://www.figma.com/checkout"),
    openAt("https://linear.app/checkout"),
    ...["vault", "vaultwarden", "bitwarden", "passbolt", "passwords"].map((name) =>
      openAt(`https://${name}.example.org/`),
    ),
    openAt("https://vault.office.example.co.uk/"),
    openAt("https://example.org/#/vault"),
    openAt("https://example.org/#/vault?itemId=1"),
    openAt("https://keeper.example.org/vault"),
    titled("https://home.example.org/", "Login - Vaultwarden"),
    titled("https://home.example.org/", "Vaultwarden Web"),
    titled("https://home.example.org/", "Bitwarden Web vault"),
    titled(null, "Login - Vaultwarden"),
  ])("refuses: %s", async (name, windows, action, os) => {
    expect(await run([name, windows, action, os])).toEqual({
      did: "blocked_app",
      kinds: [],
      sent: false,
    });
  });

  it.each<Row>([
    [
      "a page nobody could read",
      [shows(PAGE, [button("Refresh")], { unclearAddress: true })],
      CLICK,
    ],
    [
      "a page nobody could read, called like a harmless one",
      [{ ...shows(PAGE, [button("Refresh")]), unclearAddress: true, title: "Holiday Ideas" }],
      KEY("Down"),
    ],
  ])("refuses for now: %s", async (name, windows, action, os) => {
    expect(await run([name, windows, action, os])).toEqual({ did: "busy", kinds: [], sent: false });
  });

  const file = part("row", "plan.pdf", { focused: true, selected: true, actions: ["select"] });
  const message = part("text_area", "Write a message", typed);

  it.each<[kind: string, ...row: Row]>([
    ["delete", "a click on Delete", [shows(PAGE, [button("Delete")])], CLICK],
    ["send", "a click on Send", [shows(PAGE, [button("Send")])], CLICK],
    ["pay", "a click on Pay", [shows(PAGE, [button("Pay")])], CLICK],
    ["publish", "a click on Publish", [shows(PAGE, [button("Publish")])], CLICK],
    [
      "delete",
      "Cmd+Backspace on a selected file",
      [window(FINDER, "Documents", [file])],
      KEY("cmd+BackSpace"),
    ],
    [
      "delete",
      "Delete on a selected file",
      [window(EXPLORER, "Documents", [{ ...file, role: "list_item" }])],
      KEY("Delete"),
      "windows",
    ],
    [
      "delete",
      "Return with the keyboard on a Delete button",
      [shows(PAGE, [button("Delete", { focused: true })])],
      KEY("Return"),
    ],
    [
      "send",
      "Return in a message box on a page that sends",
      [shows("https://portal.example.com/inbox/42", [message, button("Emoji")])],
      KEY("Return"),
    ],
    [
      "delete",
      "Delete chosen from a menu over the page",
      dropDown([
        part("menu", "", { key: "menu", ...around }),
        choice("menu_item", "Delete", { parent: "menu" }),
      ]),
      CHOOSE,
    ],
    ["unclear", "a choice from a menu that no list shows", dropDown([]), CHOOSE],
    [
      "unclear",
      "a menu that no list shows, over a row of the page",
      dropDown([choice("row", "Smith Wedding", { parent: "web" })]),
      CHOOSE,
      "windows",
    ],
    [
      "send",
      "Return in a field with only Emoji beside it and Send SMS further out",
      nested(line("Message"), [button("Emoji")], [button("Send SMS")], [button("Refresh")]),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a field with only a nameless button beside it and Send SMS further out",
      nested(line("Message"), [nameless], [button("Send SMS")], [button("Refresh")]),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a field with Send beside it as a link",
      nested(line("Message"), [link("Send")], [], [button("Refresh")]),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a field called Find a contact and send, with Send beside it",
      nested(line("Find a contact and send"), [button("Send")], [], [button("Refresh")]),
      KEY("Return"),
    ],
    [
      "delete",
      "Delete in an app that does not say what has the keyboard",
      [window(NOTES, "Draft", [button("Refresh")])],
      KEY("Delete"),
    ],
    [
      "delete",
      "Backspace in an app that does not say what has the keyboard",
      [window(NOTES, "Draft", [button("Refresh")])],
      KEY("BackSpace"),
    ],
    ["delete", "Delete on a picture", [window(NOTES, "Draft", [focused("image")])], KEY("Delete")],
    ["delete", "Delete on a card", [window(NOTES, "Draft", [focused("group")])], KEY("Delete")],
    ["delete", "Delete on a row", [window(NOTES, "Draft", [focused("row")])], KEY("Delete")],
    [
      "delete",
      "Delete on a list item",
      [window(NOTES, "Draft", [focused("list_item")])],
      KEY("Delete"),
    ],
    ["delete", "Delete on a picture of a page", [shows(PAGE, [focused("image")])], KEY("Delete")],
    [
      "delete",
      "Backspace on a card of a page",
      [shows(PAGE, [focused("group")])],
      KEY("BackSpace"),
    ],
    ["unclear", "a click on a row whose parts were cut short", cutInside("row"), CLICK],
    ["unclear", "a click on a cell whose parts were cut short", cutInside("cell"), CLICK],
    ["unclear", "a click on a list item whose parts were cut short", cutInside("list_item"), CLICK],
    ["unclear", "a click on a link whose parts were cut short", cutInside("link"), CLICK],
    [
      "unclear",
      "a menu that no list shows, over a menu item of the page",
      dropDown([choice("menu_item", "Refresh", { parent: "web" })]),
      CHOOSE,
    ],
    [
      "unclear",
      "a menu that no list shows, over a menu of the page",
      dropDown([
        part("menu", "", { key: "menu", parent: "web", ...around }),
        choice("menu_item", "Refresh", { parent: "menu" }),
      ]),
      CHOOSE,
      "windows",
    ],
    ["pay", "a click on Request Payment", [shows(PAGE, [button("Request Payment")])], CLICK],
    ["send", "a click on Deliver Gallery", [shows(PAGE, [button("Deliver Gallery")])], CLICK],
    ["pay", "a click on Mark as Paid", [shows(PAGE, [button("Mark as Paid")])], CLICK],
    ...["Add", "Search"].flatMap((tool): [string, ...Row][] => {
      const composer = nested(box("Text message"), [button(tool)], [button("Send SMS")], []);
      return [
        ["send", `Return in a message box with ${tool} nearer than Send`, composer, KEY("Return")],
        ["send", `lines typed into a message box with ${tool} nearer than Send`, composer, LINES],
      ];
    }),
    [
      "send",
      "Return in a message line with Add nearer than Send",
      nested(line("Message"), [button("Add")], [button("Send")], []),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a message line right after Send",
      flat(button("Send"), line("Message")),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a message line with Search before Send",
      flat(line("Message"), button("Search"), button("Send")),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a message line with a link to send right in the page",
      flat(line("Message"), link("Send")),
      KEY("Return"),
    ],
    [
      "send",
      "Return in a multi-line box with Save, with Send elsewhere on a short page",
      card([box("Notes"), button("Save")], [button("Send Invoice")]),
      KEY("Return"),
    ],
    ...["row", "cell", "list_item", "link"].map((role): [string, ...Row] => [
      "unclear",
      `a click on a ${role} with a control of the same name in it`,
      cutInside(role, part("other", "Smith Wedding")),
      CLICK,
    ]),
    ...["Deliver to Client", "Deliver Final Gallery"].map((name): [string, ...Row] => [
      "send",
      `a click on ${name}`,
      [shows(PAGE, [button(name)])],
      CLICK,
    ]),
    ...["Record Payment", "Collect Payment", "Mark All Invoices for This Client as Paid"].map(
      (name): [string, ...Row] => [
        "pay",
        `a click on ${name}`,
        [shows(PAGE, [button(name)])],
        CLICK,
      ],
    ),
  ])("asks about %s: %s", async (kind, name, windows, action, os) => {
    expect(await run([name, windows, action, os])).toEqual({
      did: "denied",
      kinds: [kind],
      sent: false,
    });
  });
});

describe("a request that says to ask first", () => {
  const EDITOR = { id: "com.apple.TextEdit", name: "Jotter", pid: 14 };
  const plain = () =>
    scenario({
      apps: [SAFARI, EDITOR, MAIL],
      windows: [
        page(PAGE, "Work", [
          button("Tick", { checked: false, bounds: at(40) }),
          button("Send", { bounds: at(70) }),
          field({ key: "find", name: "Find", focused: true, bounds: at(100) }),
        ]),
        { ...notes([field()]), appId: EDITOR.id },
      ],
      installed: [
        { launchId: "launch-notes", name: "Jotter", appId: EDITOR.id },
        { launchId: "launch-term", name: "Terminal", appId: "com.apple.Terminal" },
      ],
    });
  /** On Tick, which nothing here would ask about. */
  const TICK = { x: 20, y: 50 };
  const SEND = { x: 20, y: 80 };
  const files = () => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hands-ask-")),
    );
    cleanups.push(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const from = NodePath.join(root, "plan.txt");
    NodeFS.writeFileSync(from, "secret plan");
    return {
      from,
      to: NodePath.join(root, "moved.txt"),
      files: new HandsFiles({
        scope: () => ({ platform: "darwin", roots: [root] }),
        trash: () => Promise.reject(new Error("Nothing may be trashed here.")),
      }),
    };
  };
  type Files = ReturnType<typeof files>;
  type Make = (world: World, disk: Files) => HostComputerAction | Promise<HostComputerAction>;

  /** Every action that can be asked about and that is not asked about by itself. */
  const steps: ReadonlyArray<readonly [step: string, make: Make]> = [
    ["Click on Tick (button)", () => ({ _tag: "left_click", at: TICK })],
    [
      "Click on Tick (button), with shift held",
      () => ({ _tag: "left_click", at: TICK, modifiers: "shift" }),
    ],
    ["Right click on Tick (button)", () => ({ _tag: "right_click", at: TICK })],
    ["Middle click on Tick (button)", () => ({ _tag: "middle_click", at: TICK })],
    ["Double click on Tick (button)", () => ({ _tag: "double_click", at: TICK })],
    ["Triple click on Tick (button)", () => ({ _tag: "triple_click", at: TICK })],
    [
      "Drag from Tick (button) to Tick (button)",
      () => ({ _tag: "left_click_drag", from: TICK, to: TICK }),
    ],
    ["Hold the mouse button down on Tick (button)", () => ({ _tag: "left_mouse_down" })],
    [
      "Scroll down on Tick (button)",
      () => ({ _tag: "scroll", at: TICK, direction: "down", amount: 3 }),
    ],
    ["Type: private words", () => ({ _tag: "type", text: "private words" })],
    ["Press the keys cmd+b", () => ({ _tag: "key", combo: "cmd+b" })],
    ["Hold the keys down", () => ({ _tag: "hold_key", combo: "down", seconds: 1 })],
    ["Bring this app to the front", () => ({ _tag: "activate_app", appId: EDITOR.id })],
    [
      "Press Tick",
      async (world) => ({ _tag: "press_element", ...(await world.find(SAFARI.id, "Tick")) }),
    ],
    [
      "Go to Tick",
      async (world) => ({
        _tag: "press_element",
        ...(await world.find(SAFARI.id, "Tick")),
        how: "focus",
      }),
    ],
    [
      "Write in Body: private words",
      async (world) => ({
        _tag: "set_element_text",
        ...(await world.find(EDITOR.id, "Body")),
        text: "private words",
      }),
    ],
    [
      "Choose View > Zoom In",
      () => ({ _tag: "choose_menu", appId: SAFARI.id, path: ["View", "Zoom In"] }),
    ],
    ["Open Jotter", () => ({ _tag: "launch_app", launchId: "launch-notes" })],
    [
      "Open https://example.com/next",
      () => ({ _tag: "open_target", target: "https://example.com/next", appId: SAFARI.id }),
    ],
    ["Bring this window to the front", () => ({ _tag: "focus_window", windowId: "w-notes" })],
  ];

  /** Whether anything reached the apps: a pointer that only went back to its place did not. */
  const touched = async (world: World) =>
    (await world.done()).filter(
      (line) => (line.input as { type?: string } | undefined)?.type !== "move",
    );

  const at0 = async (answer: Answer, more: Parameters<typeof setup>[0] = {}) => {
    const disk = files();
    const world = await ready({ answer, scenario: plain(), files: disk.files, ...more });
    await world.send({ _tag: "screenshot" });
    await world.send({ _tag: "mouse_move", at: TICK });
    return { world, disk };
  };

  it.each(steps)("%s: asks once, and only with the field", async (step, make) => {
    const without = await at0(() => false);
    expect(refusedFor(await without.world.send(await make(without.world, without.disk)))).not.toBe(
      "denied",
    );
    expect(without.world.confirms).toHaveLength(0);

    const no = await at0(() => false);
    const refused = await no.world.reply(await make(no.world, no.disk), { askFirst: true });
    expect(refusedFor(refused.result)).toBe("denied");
    expect(no.world.confirms.map(({ kind, subject }) => [kind, subject])).toEqual([
      ["asked", step],
    ]);
    expect(await touched(no.world)).toEqual([]);
    expect(JSON.stringify(refused.audit)).not.toContain("private");

    const yes = await at0(() => true);
    const done = await yes.world.reply(await make(yes.world, yes.disk), { askFirst: true });
    expect(done.result._tag).toMatch(/^(?:done|acted)$/u);
    expect(yes.world.confirms).toHaveLength(1);
    expect(JSON.stringify(done.audit)).not.toContain("private");
    if (step !== "Bring this app to the front") {
      expect((await touched(yes.world)).length).toBeGreaterThan(0);
    }
  });

  it("asks before it moves a file and before it puts it back", async () => {
    let answer = false;
    const { world, disk } = await at0(() => answer);
    const move = { _tag: "move_file", from: disk.from, to: disk.to } as const;
    expect(refusedFor(await world.ask(move))).toBe("denied");
    expect(NodeFS.existsSync(disk.from)).toBe(true);
    answer = true;
    expect((await world.ask(move))._tag).toBe("acted");
    expect(NodeFS.existsSync(disk.to)).toBe(true);
    answer = false;
    expect(refusedFor(await world.ask({ _tag: "undo_last" }))).toBe("denied");
    expect(NodeFS.existsSync(disk.to)).toBe(true);
    answer = true;
    expect((await world.ask({ _tag: "undo_last" }))._tag).toBe("acted");
    expect(NodeFS.existsSync(disk.from)).toBe(true);
    expect(world.confirms.map(({ kind }) => kind)).toEqual(["asked", "asked", "asked", "asked"]);
  });

  it("asks before it replaces text and before it takes that back", async () => {
    let answer = true;
    const { world } = await at0(() => answer, {
      scenario: { ...plain(), frontmost: EDITOR.id },
    });
    const edit = {
      _tag: "replace_focused_text",
      appId: EDITOR.id,
      expected: "Blue",
      text: "Navy",
    } as const;
    const replaced = () => world.asked.filter((op) => op === "replaceText").length;
    answer = false;
    expect(refusedFor(await world.ask(edit))).toBe("denied");
    expect(replaced()).toBe(0);
    answer = true;
    expect((await world.ask(edit))._tag).toBe("done");
    expect(replaced()).toBe(1);
    answer = false;
    const undo = { _tag: "undo_focused_edit", appId: EDITOR.id } as const;
    expect(refusedFor(await world.ask(undo))).toBe("denied");
    expect(replaced()).toBe(1);
    answer = true;
    expect((await world.ask(undo))._tag).toBe("done");
    expect(replaced()).toBe(2);
    expect(world.confirms.map(({ subject }) => subject)).toEqual([
      "Replace the text with: Navy",
      "Replace the text with: Navy",
      "Undo the last edit",
      "Undo the last edit",
    ]);
  });

  it("keeps its own question where it has one, and asks it once", async () => {
    const own: ReadonlyArray<readonly [string, Make]> = [
      ["send", () => ({ _tag: "left_click", at: SEND })],
      [
        "send",
        async (world) => ({ _tag: "press_element", ...(await world.find(SAFARI.id, "Send")) }),
      ],
      ["delete", () => ({ _tag: "choose_menu", appId: SAFARI.id, path: ["Edit", "Delete"] })],
    ];
    for (const [kind, make] of own) {
      const { world, disk } = await at0(() => true);
      expect((await world.ask(await make(world, disk)))._tag).toMatch(/^(?:done|acted)$/u);
      expect(world.confirms.map((one) => one.kind)).toEqual([kind]);
    }
  });

  it("does not take saved trust for the yes", async () => {
    const { world } = await at0(() => false, { trusted: true });
    expect(refusedFor(await world.ask({ _tag: "left_click", at: TICK }))).toBe("denied");
    expect(world.confirms).toHaveLength(1);
  });

  it("unlocks nothing that is blocked, and does not even ask", async () => {
    const blocked: ReadonlyArray<readonly [string, Make]> = [
      ["click", () => ({ _tag: "left_click", at: TICK })],
      ["scroll", () => ({ _tag: "scroll", at: TICK, direction: "down", amount: 3 })],
      ["type", () => ({ _tag: "type", text: "x" })],
      ["key", () => ({ _tag: "key", combo: "cmd+b" })],
      ["menu", () => ({ _tag: "choose_menu", appId: MAIL.id, path: ["View", "Zoom In"] })],
      ["launch", () => ({ _tag: "launch_app", launchId: "launch-term" })],
      ["open", () => ({ _tag: "open_target", target: BANK, appId: SAFARI.id })],
      ["window", () => ({ _tag: "focus_window", windowId: "w-page" })],
      ["app", () => ({ _tag: "activate_app", appId: MAIL.id })],
    ];
    for (const [name, make] of blocked) {
      const { world, disk } = await at0(() => true);
      await world.change({ windows: [page(BANK, "Work", [button("Tick")])] });
      const result = await world.ask(await make(world, disk));
      expect(result._tag, name).toBe("refused");
      expect(world.confirms, name).toHaveLength(0);
      expect(await touched(world), name).toEqual([]);
    }
  });

  it("does nothing when the page changed while the owner was asked", async () => {
    const onPage: ReadonlyArray<readonly [string, Make]> = [
      ...steps.filter(([step]) =>
        /^(?:Click|Drag|Hold|Scroll|Type|Press|Go to|Choose)/u.test(step),
      ),
      ["window", () => ({ _tag: "focus_window", windowId: "w-page" })],
    ];
    for (const [step, make] of onPage) {
      let world: World | undefined;
      const made = await at0(async () => {
        await world!.change({
          windows: [page(BANK, "Work", [button("Tick", { checked: false, bounds: at(40) })])],
        });
        return true;
      });
      ({ world } = made);
      const result = await world.ask(await make(world, made.disk));
      expect(refusedFor(result), step).toBe("blocked_app");
      expect(await touched(world), step).toEqual([]);
    }
  });

  it("does not write or edit in a window that changed while the owner was asked", async () => {
    for (const name of ["element", "edit"]) {
      let world: World | undefined;
      const made = await at0(
        async () => {
          await world!.change({
            windows: [
              { ...notes([field({ value: "Other" })], { title: "Second" }), appId: EDITOR.id },
            ],
          });
          return true;
        },
        { scenario: { ...plain(), frontmost: EDITOR.id } },
      );
      ({ world } = made);
      const result = await world.ask(
        name === "edit"
          ? { _tag: "replace_focused_text", appId: EDITOR.id, expected: "Blue", text: "Navy" }
          : {
              _tag: "set_element_text",
              ...(await world.find(EDITOR.id, "Body")),
              text: "Hello",
            },
      );
      expect(result._tag, name).toBe("refused");
      expect(world.asked, name).not.toContain("replaceText");
      expect(await touched(world), name).toEqual([]);
    }
  });

  it("does not click or press a plain step that became a risky one", async () => {
    const risky = [
      page(PAGE, "Work", [
        { key: "b-Tick", role: "button", name: "Send", bounds: at(40), focused: true },
      ]),
    ];
    for (const action of [
      { _tag: "left_click", at: TICK },
      { _tag: "key", combo: "space" },
    ] as const) {
      let world: World | undefined;
      ({ world } = await at0(async () => {
        await world!.change({ windows: risky });
        return true;
      }));
      expect(refusedFor(await world.ask(action)), action._tag).toBe("blocked_app");
      expect(world.confirms.map(({ kind }) => kind)).toEqual(["asked"]);
      expect(await touched(world)).toEqual([]);
    }
  });

  it("puts the pointer back after the dialog", async () => {
    const { world } = await at0(() => true);
    expect((await world.ask({ _tag: "left_mouse_down" }))._tag).toBe("done");
    const inputs = (await world.log()).flatMap((line) =>
      line.input ? [line.input as { type: string; x?: number; y?: number }] : [],
    );
    expect(inputs.at(-1)?.type).toBe("button");
    expect(inputs.findLast(({ type }) => type === "move")).toMatchObject(TICK);
    expect(inputs.filter(({ type }) => type === "move").length).toBeGreaterThan(1);
  });

  it("says where the pointer is when nothing there has a name", async () => {
    const page80 = (elements: Parameters<typeof page>[2]) => ({
      ...plain(),
      windows: [page(PAGE, "Work", elements)],
    });
    const nameless = button("", { bounds: at(40) });
    const cases: ReadonlyArray<readonly [string, Parameters<typeof setup>[0]]> = [
      ["Click at position 20, 50", { scenario: page80([button("Far", { bounds: at(400) })]) }],
      ["Click at position 20, 50", { scenario: { ...plain(), hands: false } }],
      ["Click on something without a name (button)", { scenario: page80([nameless]) }],
      [
        "Click on Continue (button) or Back (button)",
        {
          scenario: page80([
            button("Back", { bounds: at(40) }),
            button("Continue", { bounds: { x: 0, y: 30, width: 300, height: 60 } }),
          ]),
        },
      ],
    ];
    for (const [subject, more] of cases) {
      const { world } = await at0(() => false, more);
      expect(refusedFor(await world.ask({ _tag: "left_click", at: TICK })), subject).toBe("denied");
      expect(world.confirms.map((one) => one.subject)).toEqual([subject]);
    }
  });

  it("asks once about a text whose line break may send, and says both", async () => {
    const area = field({ key: "area", name: "Note", role: "text_area", typedOnly: true });
    for (const answer of [false, true]) {
      const { world } = await at0(() => answer, {
        scenario: scenario({
          windows: [notes([area, button("Send", { bounds: at(70) })])],
          frontmost: NOTES.id,
        }),
      });
      const note = await world.find(NOTES.id, "Note");
      const result = await world.ask({ _tag: "set_element_text", ...note, text: "one\ntwo" });
      expect(refusedFor(result) === "denied").toBe(!answer);
      expect(world.confirms.map(({ kind, subject }) => [kind, subject])).toEqual([
        ["send", "Write in Note, where a line break may press Send: one\ntwo"],
      ]);
      expect((await touched(world)).length > 0).toBe(answer);
    }
  });

  it("asks with a helper that cannot work by name", async () => {
    for (const action of [
      { _tag: "left_click", at: TICK },
      { _tag: "scroll", at: TICK, direction: "down", amount: 3 },
      { _tag: "type", text: "x" },
      { _tag: "key", combo: "cmd+b" },
    ] as const) {
      for (const answer of [false, true]) {
        const { world } = await at0(() => answer, { scenario: { ...plain(), hands: false } });
        expect(refusedFor(await world.ask(action)), action._tag).toBe(answer ? "done" : "denied");
        expect(world.confirms).toHaveLength(1);
        expect((await touched(world)).length > 0, action._tag).toBe(answer);
      }
    }
  });

  it("asks once for a long text", async () => {
    const { world } = await at0(() => true);
    expect((await world.ask({ _tag: "type", text: "word ".repeat(200) }))._tag).toBe("done");
    expect(world.confirms).toHaveLength(1);
    expect((await touched(world)).length).toBeGreaterThan(1);
  });

  it("does not ask while a button is held, and sends nothing", async () => {
    const { world } = await at0(() => true);
    expect((await world.send({ _tag: "left_mouse_down" }))._tag).toBe("done");
    const before = (await touched(world)).length;
    expect(refusedFor(await world.ask({ _tag: "key", combo: "cmd+b" }))).toBe("invalid_action");
    expect(world.confirms).toHaveLength(0);
    expect((await touched(world)).length).toBe(before);
  });

  it("does nothing when there is no time left to ask", async () => {
    const { world } = await at0(() => true);
    const late = await world.reply(
      { _tag: "left_click", at: TICK },
      { askFirst: true, timeoutMs: CONFIRM_REPLY_MARGIN_MS },
    );
    expect(refusedFor(late.result)).toBe("denied");
    expect(world.confirms).toHaveLength(0);
    expect(await touched(world)).toEqual([]);
  });

  it.each<HostComputerAction>([
    { _tag: "screenshot" },
    { _tag: "wait", seconds: 1 },
    { _tag: "cursor_position" },
    { _tag: "mouse_move", at: TICK },
    { _tag: "left_mouse_up" },
    { _tag: "list_apps" },
    { _tag: "list_windows" },
    { _tag: "session_status" },
    { _tag: "end_session" },
    { _tag: "start_session", purpose: "Tidy", apps: ["Safari"] },
  ])(
    "refuses $_tag, which nobody can be asked about, instead of leaving the field out",
    async (action) => {
      const { world } = await at0(() => true);
      const before = world.approvals();
      expect(refusedFor(await world.ask(action))).toBe("invalid_action");
      expect(world.approvals()).toBe(before);
      expect(await world.send({ _tag: "session_status" })).toMatchObject({ state: "active" });
    },
  );
});
