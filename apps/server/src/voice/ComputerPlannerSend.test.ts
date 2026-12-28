import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ComputerActionRefusal,
  EnvironmentId,
  HostComputerDeviceId,
  ThreadId,
  type HostComputerAction,
  type HostComputerResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HostComputerBroker from "../mcp/HostComputerBroker.ts";
import {
  checkPlannerAction,
  type PlannerAction,
  type PlannerElement,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";
import * as ComputerPlannerSend from "./ComputerPlannerSend.ts";
import { control } from "./ComputerPlannerScreen.testkit.ts";

type Answer = (action: HostComputerAction) => HostComputerResult;

const acted: HostComputerResult = { _tag: "acted", verified: true };
const refused = (
  reason: Extract<HostComputerResult, { _tag: "refused" }>["reason"],
  message = "No.",
  extra: { readonly nothingDone?: true; readonly uncertain?: true } = {},
): HostComputerResult => ({ _tag: "refused", reason, message, ...extra });
const session = (
  overrides: Partial<Extract<HostComputerResult, { _tag: "session" }>> = {},
): Extract<HostComputerResult, { _tag: "session" }> => ({
  _tag: "session",
  state: "active",
  yours: true,
  apps: ["Notes"],
  message: "",
  ...overrides,
});
const changed = refused(
  "human_in_control",
  "Control changed before this action ran. Nothing was sent. The screen may be different: take a new screenshot first.",
);
const picture: HostComputerResult = { _tag: "done", frontmostApp: "Notes" };

/** The sender in front of a computer that answers with `answer`. */
const withComputer = <A>(
  answer: Answer,
  use: (
    sender: ComputerPlannerSend.ComputerPlannerSend["Service"],
    sent: HostComputerBroker.HostComputerInvokeInput[],
  ) => Effect.Effect<A>,
) => {
  const sent: HostComputerBroker.HostComputerInvokeInput[] = [];
  const broker = Layer.succeed(HostComputerBroker.HostComputerBroker, {
    connect: () => Effect.die("not used"),
    respond: () => Effect.void,
    recordAudit: () => Effect.void,
    listDevices: () => Effect.succeed([]),
    invoke: (input) =>
      Effect.sync(() => {
        sent.push(input);
        return answer(input.action);
      }),
  });
  return Effect.gen(function* () {
    return yield* use(yield* ComputerPlannerSend.ComputerPlannerSend, sent);
  }).pipe(
    Effect.provide(
      ComputerPlannerSend.layer.pipe(Layer.provide(broker), Layer.provide(NodeServices.layer)),
    ),
  );
};

const target = (
  overrides: Partial<ComputerPlannerSend.ComputerTarget> = {},
): ComputerPlannerSend.ComputerTarget => ({
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-director"),
  deviceId: HostComputerDeviceId.make("device-mac"),
  ownerMessageAt: "2026-12-26T15:00:00.000Z",
  isStopped: () => false,
  ...overrides,
});

const element = (overrides: Partial<PlannerElement> = {}): PlannerElement => ({
  ref: "e1",
  role: "button",
  name: "Bold",
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: ["press"],
  ...overrides,
});
const screen = (overrides: Partial<PlannerScreen> = {}): PlannerScreen => ({
  snapshot: "s1",
  os: "macos",
  app: "Notes",
  title: "",
  elements: [element()],
  truncated: false,
  windows: [],
  ...overrides,
});

/** Checks an action the way the caller has to, then sends what came out. */
const sendAction = (
  sender: ComputerPlannerSend.ComputerPlannerSend["Service"],
  action: PlannerAction,
  options: {
    readonly screen?: PlannerScreen;
    readonly home?: string;
    readonly target?: ComputerPlannerSend.ComputerTarget;
  } = {},
) => {
  const on = options.screen ?? screen();
  const shown = on.elements.map(({ ref }) => ref);
  return sender.send(options.target ?? target(), checkPlannerAction(action, on, { shown }), {
    screen: on,
    shown,
    appId: "com.apple.Notes",
    openIn: "opener",
    ...(options.home === undefined ? {} : { home: options.home }),
  });
};

describe("ComputerPlannerSend.send", () => {
  it.effect("sends each action as the computer knows it", () =>
    withComputer(
      (action) =>
        action._tag === "list_installed_apps"
          ? {
              _tag: "installed_apps",
              apps: [
                { launchId: "l2", name: "Notes Helper", appId: null },
                { launchId: "l1", name: "Notes", appId: "com.apple.Notes" },
              ],
              truncated: false,
            }
          : acted,
      (sender, sent) =>
        Effect.gen(function* () {
          const row = element({ ref: "e2", role: "row", name: "Ideas", actions: ["select"] });
          const field = element({
            ref: "e3",
            role: "text field",
            name: "Title",
            value: "Old",
            actions: ["set_text", "focus"],
          });
          const on = screen({ elements: [element(), row, field] });
          const cases: ReadonlyArray<readonly [PlannerAction, HostComputerAction]> = [
            [
              { action: "press_element", ref: "e1" },
              { _tag: "press_element", snapshot: "s1", ref: "e1", how: "press" },
            ],
            [
              { action: "press_element", ref: "e2" },
              { _tag: "press_element", snapshot: "s1", ref: "e2", how: "select" },
            ],
            [
              { action: "set_element_text", ref: "e3", text: "New" },
              {
                _tag: "set_element_text",
                snapshot: "s1",
                ref: "e3",
                text: "New",
                expected: "Old",
              },
            ],
            [
              { action: "press_keys", keys: "cmd+z" },
              { _tag: "key", combo: "cmd+z" },
            ],
            [
              { action: "choose_menu", path: ["View", "Zoom In"] },
              { _tag: "choose_menu", appId: "com.apple.Notes", path: ["View", "Zoom In"] },
            ],
            [
              { action: "launch_app", app: "notes" },
              { _tag: "launch_app", launchId: "l1" },
            ],
            [{ action: "list_windows" }, { _tag: "list_windows" }],
            [{ action: "list_displays" }, { _tag: "list_displays" }],
            [
              { action: "list_elements", query: "bold" },
              { _tag: "list_elements", appId: "com.apple.Notes", query: "bold" },
            ],
          ];
          for (const [action, expected] of cases) {
            expect(yield* sendAction(sender, action, { screen: on })).toMatchObject({
              kind: "done",
            });
            expect(sent.at(-1)?.action).toEqual(expected);
          }
          expect(new Set(sent.map(({ operationId }) => operationId)).size).toBe(sent.length);
          expect(sent.every(({ askFirst }) => askFirst === undefined)).toBe(true);
          expect(sent[0]).toMatchObject({
            device: "device-mac",
            requester: {
              threadId: "thread-director",
              label: "Director",
              startedBy: "owner",
              byVoice: true,
            },
            ownerMessageAt: "2026-12-26T15:00:00.000Z",
          });
        }),
    ),
  );

  it.effect("sends the action the check gave back, not the one that was asked for", () =>
    withComputer(
      () => acted,
      (sender, sent) =>
        Effect.gen(function* () {
          const on = screen({ os: "windows", app: "File Explorer" });
          yield* sendAction(sender, { action: "open_target", target: "D:\\Jobs" }, { screen: on });
          expect(sent.map(({ action }) => action)).toEqual([
            { _tag: "open_target", target: "D:\\Jobs\\", appId: "opener" },
          ]);
        }),
    ),
  );

  it.effect("writes out ~ and has the whole path checked again", () =>
    withComputer(
      () => acted,
      (sender, sent) =>
        Effect.gen(function* () {
          const open = (path: string, home?: string, on = screen()) =>
            sendAction(
              sender,
              { action: "open_target", target: path },
              { screen: on, ...(home === undefined ? {} : { home }) },
            );
          expect(yield* open("~/Documents/", "/Users/owner")).toMatchObject({ kind: "done" });
          yield* open(
            "~/Documents/",
            "C:\\Users\\owner",
            screen({ os: "windows", app: "File Explorer" }),
          );
          expect(sent.map(({ action }) => action)).toEqual([
            { _tag: "open_target", target: "/Users/owner/Documents/", appId: "opener" },
            { _tag: "open_target", target: "C:\\Users\\owner\\Documents\\", appId: "opener" },
          ]);
          expect(yield* open("~/Documents/")).toEqual({
            kind: "nothing_done",
            why: "home_unknown",
          });
          // A home inside a system folder is fine as "~" and not as what it stands for.
          expect(yield* open("~/Documents/", "/Library/owner")).toMatchObject({
            kind: "nothing_done",
          });
          expect(sent).toHaveLength(2);
        }),
    ),
  );

  it.effect("never makes a web address out of something else", () =>
    withComputer(
      () => acted,
      (sender, sent) =>
        Effect.gen(function* () {
          yield* sendAction(sender, { action: "open_target", target: "https://example.com/a" });
          for (const { action } of sent) {
            expect(action).toEqual({
              _tag: "open_target",
              target: "https://example.com/a",
              appId: "opener",
            });
          }
          sent.length = 0;
          yield* sendAction(sender, { action: "open_target", target: "example" });
          expect(sent.filter(({ action }) => JSON.stringify(action).includes("https"))).toEqual([]);
        }),
    ),
  );

  it.effect("has the owner asked about what needs a yes", () =>
    withComputer(
      () => acted,
      (sender, sent) =>
        Effect.gen(function* () {
          const on = screen({ elements: [element({ name: "Delete" })] });
          const check = checkPlannerAction({ action: "press_element", ref: "e1" }, on, {
            shown: ["e1"],
          });
          expect(check).toMatchObject({ ok: false, refusal: "needs_confirmation" });
          yield* sendAction(sender, { action: "press_element", ref: "e1" }, { screen: on });
          expect(sent.map(({ askFirst }) => askFirst)).toEqual([true]);
        }),
    ),
  );

  it.effect("sends nothing for a refused check, a question or a finished plan", () =>
    withComputer(
      () => acted,
      (sender, sent) =>
        Effect.gen(function* () {
          expect(yield* sendAction(sender, { action: "launch_app", app: "1Password" })).toEqual({
            kind: "nothing_done",
            why: "blocked_app",
          });
          expect(yield* sendAction(sender, { action: "press_element", ref: "e9" })).toEqual({
            kind: "nothing_done",
            why: "unknown_ref",
          });
          expect(yield* sendAction(sender, { action: "ask", say: "Which note?" })).toEqual({
            kind: "asked",
            say: "Which note?",
          });
          expect(yield* sendAction(sender, { action: "done" })).toMatchObject({
            kind: "nothing_done",
          });
          expect(sent).toEqual([]);
        }),
    ),
  );

  it.effect("does not start another app when the one it wants is not installed", () =>
    withComputer(
      () => ({
        _tag: "installed_apps",
        apps: [{ launchId: "l2", name: "Notes Helper", appId: null }],
        truncated: false,
      }),
      (sender, sent) =>
        Effect.gen(function* () {
          expect(yield* sendAction(sender, { action: "launch_app", app: "Notes" })).toEqual({
            kind: "nothing_done",
            why: "app_not_found",
          });
          expect(sent.map(({ action }) => action._tag)).toEqual(["list_installed_apps"]);
        }),
    ),
  );

  const receipts: ReadonlyArray<
    readonly [string, HostComputerResult, Partial<ComputerPlannerSend.ComputerOutcome>]
  > = [
    ["carried out", { _tag: "done", frontmostApp: "Notes" }, { kind: "done" }],
    ["seen to work", acted, { kind: "done" }],
    ["not seen to work", { _tag: "acted", verified: false }, { kind: "unknown" }],
    [
      "the owner is busy there",
      refused("human_in_control", "The owner is using the computer. Nothing was sent."),
      { kind: "waiting" },
    ],
    [
      "control changed halfway",
      refused("human_in_control", "In other words.", { uncertain: true }),
      { kind: "unknown" },
    ],
    [
      "control changed halfway, from an older app",
      refused("human_in_control", "Uncertain: control changed during this action."),
      { kind: "unknown" },
    ],
    ["paused", refused("session_paused"), { kind: "waiting" }],
    ["no answer in time", refused("not_available"), { kind: "unknown" }],
    [
      "never sent",
      refused("not_available", "Too old to ask.", { nothingDone: true }),
      { kind: "nothing_done", why: "not_available", message: "Too old to ask." },
    ],
    ...(
      [
        "blocked_app",
        "session_required",
        "denied",
        "busy",
        "invalid_action",
        "stale_element",
        "not_found",
        "text_changed",
        "secure_field",
      ] as const
    ).map((why) => [why, refused(why), { kind: "nothing_done", why }] as const),
    [
      "the page changed while it was checked",
      refused(
        "blocked_app",
        "The page changed while it was checked, so nothing was sent. Take a new screenshot first.",
      ),
      { kind: "nothing_done", why: "page_changed" },
    ],
  ];
  it.effect.each(receipts)("reads the receipt: %s, and sends once", ([, result, expected]) =>
    withComputer(
      () => result,
      (sender, sent) =>
        Effect.gen(function* () {
          expect(yield* sendAction(sender, { action: "press_keys", keys: "cmd+z" })).toMatchObject(
            expected,
          );
          expect(sent).toHaveLength(1);
        }),
    ),
  );

  // A new reason from the desktop belongs in here, and in `readReceipt`, before it can be relied on.
  const sorted: Record<ComputerActionRefusal, ComputerPlannerSend.ComputerOutcome["kind"]> = {
    human_in_control: "waiting",
    session_paused: "waiting",
    not_available: "unknown",
    blocked_app: "nothing_done",
    session_required: "nothing_done",
    denied: "nothing_done",
    busy: "nothing_done",
    invalid_action: "nothing_done",
    stale_element: "nothing_done",
    not_found: "nothing_done",
    text_changed: "nothing_done",
    secure_field: "nothing_done",
  };
  const kindOf = (result: HostComputerResult) =>
    withComputer(
      () => result,
      (sender) =>
        Effect.map(sendAction(sender, { action: "press_keys", keys: "cmd+z" }), ({ kind }) => kind),
    );

  it.effect("every reason the desktop can give is sorted", () =>
    Effect.gen(function* () {
      expect(Object.keys(sorted).toSorted()).toEqual(
        [...ComputerActionRefusal.literals].toSorted(),
      );
      for (const reason of ComputerActionRefusal.literals) {
        expect([reason, yield* kindOf(refused(reason))]).toEqual([reason, sorted[reason]]);
        // Whatever the reason, the desktop's own "uncertain" wins.
        expect([reason, yield* kindOf(refused(reason, "No.", { uncertain: true }))]).toEqual([
          reason,
          "unknown",
        ]);
      }
    }),
  );

  it.effect("a reason nobody sorted may have happened", () =>
    Effect.gen(function* () {
      expect(yield* kindOf(refused("timeout" as ComputerActionRefusal))).toBe("unknown");
    }),
  );

  it.effect("looks again after the owner took over, and repeats only what needs no screen", () => {
    let refusals = 0;
    return withComputer(
      (action) => {
        if (action._tag === "screenshot") return picture;
        refusals += 1;
        return refusals === 1 ? changed : acted;
      },
      (sender, sent) =>
        Effect.gen(function* () {
          expect(yield* sender.activate(target(), "com.apple.Notes")).toMatchObject({
            kind: "done",
          });
          expect(sent.map(({ action }) => action._tag)).toEqual([
            "activate_app",
            "screenshot",
            "activate_app",
          ]);
          expect(new Set(sent.map(({ operationId }) => operationId)).size).toBe(3);
          refusals = 0;
          sent.length = 0;
          expect(yield* sendAction(sender, { action: "press_keys", keys: "cmd+w" })).toEqual({
            kind: "nothing_done",
            why: "screen_changed",
          });
          expect(sent.map(({ action }) => action._tag)).toEqual(["key", "screenshot"]);
        }),
    );
  });

  it.effect("repeats at most once", () =>
    withComputer(
      (action) => (action._tag === "screenshot" ? picture : changed),
      (sender, sent) =>
        Effect.gen(function* () {
          expect(yield* sender.activate(target(), "com.apple.Notes")).toMatchObject({
            kind: "nothing_done",
            why: "screen_changed",
          });
          expect(sent).toHaveLength(3);
        }),
    ),
  );

  it.effect("stops between two requests of one command", () => {
    let isStopped = false;
    return withComputer(
      () => {
        isStopped = true;
        return {
          _tag: "installed_apps",
          apps: [{ launchId: "l1", name: "Notes", appId: null }],
          truncated: false,
        };
      },
      (sender, sent) =>
        Effect.gen(function* () {
          const outcome = yield* sendAction(
            sender,
            { action: "launch_app", app: "Notes" },
            { target: target({ isStopped: () => isStopped }) },
          );
          expect(outcome).toEqual({ kind: "nothing_done", why: "stopped" });
          expect(sent).toHaveLength(1);
        }),
    );
  });
});

describe("ComputerPlannerSend.send, as the step loop calls it", () => {
  const sendWith = (action: PlannerAction, more: { openIn?: string; askFirst?: boolean }) =>
    withComputer(
      () => acted,
      (sender, sent) =>
        Effect.gen(function* () {
          const on = screen();
          const outcome = yield* sender.send(
            target(),
            checkPlannerAction(action, on, { shown: ["e1"] }),
            { screen: on, shown: ["e1"], appId: "com.apple.Notes", ...more },
          );
          return { outcome, sent };
        }),
    );

  it.effect("has the owner asked on the computer when the loop wants it", () =>
    Effect.gen(function* () {
      const press: PlannerAction = { action: "press_element", ref: "e1" };
      expect((yield* sendWith(press, { askFirst: true })).sent[0]?.askFirst).toBe(true);
      expect((yield* sendWith(press, {})).sent[0]?.askFirst).not.toBe(true);
    }),
  );

  it.effect("opens a page in the app it was given, and nothing without one", () =>
    Effect.gen(function* () {
      const open: PlannerAction = { action: "open_target", target: "https://example.com/" };
      const { sent } = yield* sendWith(open, { openIn: "com.apple.Safari" });
      expect(sent.map(({ action }) => action)).toMatchObject([
        { _tag: "open_target", appId: "com.apple.Safari" },
      ]);
      const without = yield* sendWith(open, {});
      expect(without.outcome).toMatchObject({ kind: "nothing_done", why: "app_not_found" });
      expect(without.sent).toEqual([]);
    }),
  );
});

describe("ComputerPlannerSend.read", () => {
  const windows: HostComputerResult = {
    _tag: "windows",
    windows: [
      {
        windowId: "w1",
        appId: "com.apple.Notes",
        appName: "Notes",
        title: "Groceries",
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        focused: true,
        minimized: false,
      },
    ],
  };
  const reading = (elements: HostComputerResult, listed: HostComputerResult = windows) =>
    withComputer(
      ({ _tag }) => (_tag === "list_windows" ? listed : elements),
      (sender, sent) =>
        Effect.gen(function* () {
          const app = { id: "com.apple.Notes", name: "Notes" };
          return { out: yield* sender.read(target(), app, "mac", "bold"), sent };
        }),
    );

  it.effect("gives the planner the windows and the controls of one app", () =>
    Effect.gen(function* () {
      const { out, sent } = yield* reading({
        _tag: "elements",
        appId: "com.apple.Notes",
        snapshot: "s7",
        truncated: false,
        title: "Groceries",
        address: "https://example.com/",
        elements: [control("e1", "Bold")],
      });
      expect(sent[1]?.action).toEqual({
        _tag: "list_elements",
        appId: "com.apple.Notes",
        query: "bold",
      });
      expect(out).toMatchObject({
        kind: "read",
        screen: {
          os: "macos",
          app: "Notes",
          snapshot: "s7",
          title: "Groceries",
          address: "https://example.com/",
          windows: [{ windowId: "w1", app: "Notes", title: "Groceries" }],
          elements: [{ ref: "e1" }],
        },
      });
    }),
  );

  it.effect("reads an app without a window as an empty screen", () =>
    Effect.gen(function* () {
      const { out } = yield* reading(refused("not_found", "No.", { nothingDone: true }));
      expect(out).toMatchObject({ kind: "read", screen: { app: "Notes", elements: [] } });
    }),
  );

  it.effect("passes on why it could not read, and lists nothing after a refused window list", () =>
    Effect.gen(function* () {
      const blocked = refused("blocked_app", "No.", { nothingDone: true });
      expect((yield* reading(blocked)).out).toMatchObject({ kind: "nothing_done" });
      const { out, sent } = yield* reading(acted, blocked);
      expect(out).toMatchObject({ kind: "nothing_done" });
      expect(sent).toHaveLength(1);
    }),
  );
});

describe("ComputerPlannerSend, when an answer to a mere look makes no sense", () => {
  const nothing = { kind: "nothing_done", why: "not_available" };
  const windows: HostComputerResult = { _tag: "windows", windows: [] };
  const app = { id: "com.apple.Notes", name: "Notes" };

  it.effect.each<[string, HostComputerResult, HostComputerResult]>([
    ["the windows", acted, acted],
    ["the controls", windows, acted],
  ])("takes it for nothing done: %s", ([, listed, elements]) =>
    withComputer(
      ({ _tag }) => (_tag === "list_windows" ? listed : elements),
      (sender) =>
        Effect.gen(function* () {
          expect(yield* sender.read(target(), app, "mac")).toMatchObject(nothing);
        }),
    ),
  );

  it.effect("takes it for nothing done: the apps", () =>
    withComputer(
      () => acted,
      (sender) =>
        Effect.gen(function* () {
          expect(yield* sender.look(target())).toMatchObject(nothing);
        }),
    ),
  );
});

describe("ComputerPlannerSend sessions", () => {
  const apps: HostComputerResult = {
    _tag: "apps",
    apps: [
      { id: "com.apple.Notes", name: "Notes" },
      { id: "com.apple.Safari", name: "Safari" },
    ],
    front: "com.apple.Safari",
  };
  const covering = (status: HostComputerResult, started: HostComputerResult = session()) =>
    withComputer(
      (action) => {
        switch (action._tag) {
          case "list_apps":
            return apps;
          case "session_status":
            return status;
          case "start_session":
            return started;
          default:
            return session({ state: "none", yours: false, apps: [] });
        }
      },
      (sender, sent) =>
        Effect.gen(function* () {
          const look = yield* sender.look(target());
          if (look.kind !== "seen") throw new Error(look.kind);
          expect(look.front?.name).toBe("Safari");
          const outcome = yield* sender.cover(target(), look, ["Notes"]);
          return { outcome, sent: sent.slice(2).map(({ action }) => action) };
        }),
    );

  it.effect("starts one with a fixed purpose when there is none", () =>
    Effect.gen(function* () {
      const { outcome, sent } = yield* covering(session({ state: "none", yours: false, apps: [] }));
      expect(outcome).toMatchObject({ kind: "done" });
      expect(sent).toEqual([
        { _tag: "start_session", purpose: "Do what you asked for by voice.", apps: ["Notes"] },
      ]);
    }),
  );

  it.effect("goes on in its own session for the same app", () =>
    Effect.gen(function* () {
      const { outcome, sent } = yield* covering(session());
      expect(outcome).toMatchObject({ kind: "done" });
      expect(sent).toEqual([]);
    }),
  );

  it.effect("ends its own session to go to another app", () =>
    Effect.gen(function* () {
      const { sent } = yield* covering(session({ apps: ["Safari"] }));
      expect(sent.map(({ _tag }) => _tag)).toEqual(["end_session", "start_session"]);
    }),
  );

  it.effect("leaves another agent's session alone", () =>
    Effect.gen(function* () {
      const { outcome, sent } = yield* covering(session({ yours: false, apps: [] }));
      expect(outcome).toEqual({ kind: "nothing_done", why: "other_agent" });
      expect(sent).toEqual([]);
      const director = yield* covering(session({ yours: false, sameThread: true, apps: [] }));
      expect(director.outcome).toEqual({ kind: "nothing_done", why: "director" });
      expect(director.sent).toEqual([]);
    }),
  );

  it.effect("waits while the owner paused it", () =>
    Effect.gen(function* () {
      const { outcome } = yield* covering(session({ state: "paused" }));
      expect(outcome).toEqual({ kind: "waiting" });
    }),
  );

  it.effect("says so when the owner did not allow it", () =>
    Effect.gen(function* () {
      const { outcome } = yield* covering(
        session({ state: "none", yours: false, apps: [] }),
        refused("denied"),
      );
      expect(outcome).toMatchObject({ kind: "nothing_done", why: "denied" });
    }),
  );

  it.effect("ends a session that only opened after Stop, as the owner's stop", () => {
    let isStopped = false;
    return withComputer(
      (action) => {
        if (action._tag === "start_session") isStopped = true;
        return session();
      },
      (sender, sent) =>
        Effect.gen(function* () {
          const outcome = yield* sender.cover(
            target({ isStopped: () => isStopped }),
            {
              kind: "seen",
              apps: [],
              front: null,
              session: session({ state: "none", yours: false, apps: [] }),
            },
            ["Notes"],
          );
          expect(outcome).toEqual({ kind: "nothing_done", why: "stopped" });
          expect(sent.at(-1)).toMatchObject({ action: { _tag: "end_session" }, ownerStop: true });
        }),
    );
  });
});
