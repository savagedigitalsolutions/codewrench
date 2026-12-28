import type {
  ComputerActionRefusal,
  EnvironmentId,
  HostComputerAction,
  HostComputerApp,
  HostComputerDeviceId,
  HostComputerOs,
  HostComputerResult,
  HostWindow,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HostComputerBroker from "../mcp/HostComputerBroker.ts";
import {
  checkPlannerAction,
  pressMethod,
  type PlannerAction,
  type PlannerCheck,
  type PlannerRefusal,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";

/**
 * Sends what `checkPlannerAction` let through to the owner's computer, and reads each answer into
 * one plain outcome. It decides nothing about what is allowed: the check did, and the desktop app
 * does once more. Nothing here is logged, because actions carry typed text, names and paths.
 */

/** One command of the owner's, and the computer it is for. */
export interface ComputerTarget {
  readonly environmentId: EnvironmentId;
  /** The Director's thread, which is where the computer shows the control as coming from. */
  readonly threadId: ThreadId;
  readonly deviceId: HostComputerDeviceId;
  /** Server time of the words that asked for this (ISO). Saved trust needs it. */
  readonly ownerMessageAt: string;
  /** Once this is true nothing more is sent. */
  readonly isStopped: () => boolean;
  /** Called as each request leaves. */
  readonly onSend?: (action: HostComputerAction["_tag"]) => void;
}

export type NothingDoneReason =
  | ComputerActionRefusal
  | Exclude<PlannerRefusal, "needs_confirmation">
  | "stopped"
  | "app_not_found"
  | "home_unknown"
  | "other_agent"
  /** The Director's own agent has the computer, in the conversation the command was said in. */
  | "director"
  /** The owner did something in between. The screen has been read again, so it may be retried. */
  | "screen_changed"
  /** The page became another one between the desktop's two looks at it. */
  | "page_changed";

export type ComputerOutcome =
  | { readonly kind: "done"; readonly result: HostComputerResult }
  /** `message` may name the computer or an app, so it is for the owner's ears and not for a log. */
  | { readonly kind: "nothing_done"; readonly why: NothingDoneReason; readonly message?: string }
  /** The planner has a question, and nothing was sent. */
  | { readonly kind: "asked"; readonly say: string }
  /** The owner is using the computer, or paused the session. Nothing was sent. */
  | { readonly kind: "waiting" }
  /** It may have happened. Never send it again. */
  | { readonly kind: "unknown" };

export interface SendContext {
  /** The screen the action was checked against. */
  readonly screen: PlannerScreen;
  /** The refs the planner was shown, for the second check of a path. */
  readonly shown: ReadonlyArray<string>;
  /** The id of the app `screen` is of. */
  readonly appId: string;
  /** The owner's home folder on that computer. Without it a path from `~` is not opened. */
  readonly home?: string;
  readonly allowTerminals?: boolean;
  /** The app of this session that opens a file or an address. Without it nothing is opened. */
  readonly openIn?: string;
  /** Have the owner asked on that computer, also when the check would let it through. */
  readonly askFirst?: boolean;
}

export type ComputerReading =
  | { readonly kind: "read"; readonly screen: PlannerScreen }
  | Exclude<ComputerOutcome, { kind: "done" }>;

export type ComputerLook =
  | {
      readonly kind: "seen";
      readonly apps: ReadonlyArray<HostComputerApp>;
      /** The app in front. Null when it is one no agent may see, or the desktop app is too old. */
      readonly front: HostComputerApp | null;
      readonly session: Extract<HostComputerResult, { _tag: "session" }>;
    }
  | Exclude<ComputerOutcome, { kind: "done" }>;

export class ComputerPlannerSend extends Context.Service<
  ComputerPlannerSend,
  {
    /** The running apps and the control session, read together. */
    readonly look: (target: ComputerTarget) => Effect.Effect<ComputerLook>;
    /** The window that has the keyboard, or null when the computer does not say. */
    readonly frontWindow: (target: ComputerTarget) => Effect.Effect<HostWindow["windowId"] | null>;
    /**
     * Makes sure the session covers one of these apps. Its apps are fixed when it starts, so for
     * another app the Director's own session ends and a new one starts.
     */
    readonly cover: (
      target: ComputerTarget,
      look: Extract<ComputerLook, { kind: "seen" }>,
      apps: ReadonlyArray<string>,
    ) => Effect.Effect<ComputerOutcome>;
    /**
     * What is on the screen of one app of this session, in the planner's shape. An app without a
     * window reads as an empty screen.
     */
    readonly read: (
      target: ComputerTarget,
      app: HostComputerApp,
      os: HostComputerOs,
      query?: string,
    ) => Effect.Effect<ComputerReading>;
    /** Takes the answer of `checkPlannerAction`, so nothing unchecked can be handed in by mistake. */
    readonly send: (
      target: ComputerTarget,
      check: PlannerCheck,
      context: SendContext,
    ) => Effect.Effect<ComputerOutcome>;
    /** Brings a running app of this session to the front. */
    readonly activate: (target: ComputerTarget, appId: string) => Effect.Effect<ComputerOutcome>;
    /** Types into what has the keyboard, in the front app of this session. */
    readonly type: (target: ComputerTarget, text: string) => Effect.Effect<ComputerOutcome>;
    /** Gives the computer back when the Director is done with it. It does not count as a Stop. */
    readonly end: (target: ComputerTarget) => Effect.Effect<ComputerOutcome>;
    /** The owner said stop: it counts as their Stop on that computer. Works after `isStopped`. */
    readonly stop: (target: ComputerTarget) => Effect.Effect<ComputerOutcome>;
  }
>()("t3/voice/ComputerPlannerSend") {}

/** What the owner reads when the computer asks them, so never their own words. */
const PURPOSE = "Do what you asked for by voice.";
const LABEL = "Director";

/** These work on whatever is on the screen, so after a change they are not sent by themselves. */
const isTiedToScreen = (action: HostComputerAction) =>
  action._tag !== "list_installed_apps" &&
  action._tag !== "list_windows" &&
  action._tag !== "list_elements" &&
  action._tag !== "launch_app" &&
  action._tag !== "activate_app";

const nothingDone = (
  why: NothingDoneReason,
  message?: string,
): Extract<ComputerOutcome, { kind: "nothing_done" }> => ({
  kind: "nothing_done",
  why,
  ...(message === undefined ? {} : { message }),
});

/** Only a reason listed here means that nothing was done. */
const readReceipt = (result: HostComputerResult): ComputerOutcome => {
  // `verified: false` was carried out, and nobody saw it work.
  if (result._tag === "acted" && !result.verified) return { kind: "unknown" };
  if (result._tag !== "refused") return { kind: "done", result };
  if (result.uncertain) return { kind: "unknown" };
  switch (result.reason) {
    case "human_in_control":
      // Desktop apps from before the field say it only in words.
      if (/^uncertain/i.test(result.message)) return { kind: "unknown" };
      return /^control changed/i.test(result.message)
        ? nothingDone("screen_changed")
        : { kind: "waiting" };
    case "session_paused":
      return { kind: "waiting" };
    case "blocked_app":
      // The desktop has no reason of its own for this one, so only its words tell it apart.
      return nothingDone(
        /^the page changed/i.test(result.message) ? "page_changed" : "blocked_app",
        result.message,
      );
    case "not_available":
      return result.nothingDone
        ? nothingDone("not_available", result.message)
        : { kind: "unknown" };
    case "session_required":
    case "denied":
    case "busy":
    case "invalid_action":
    case "stale_element":
    case "not_found":
    case "text_changed":
    case "secure_field":
      return nothingDone(result.reason, result.message);
    default:
      // A new reason fails the typecheck here until somebody sorts it.
      result.reason satisfies never;
      return { kind: "unknown" };
  }
};

/** `~` as a full path, in the way that computer writes one. A closing separator is kept. */
const fromHome = (target: string, home: string, os: PlannerScreen["os"]): string => {
  const path = home.replace(/[\\/]+$/u, "") + target.slice(1);
  return os === "windows" ? path.replaceAll("/", "\\") : path;
};

const same = (one: string, other: string) =>
  one.trim().toLowerCase() === other.trim().toLowerCase();

const make = Effect.gen(function* () {
  const broker = yield* HostComputerBroker.HostComputerBroker;
  const crypto = yield* Crypto.Crypto;

  const request = Effect.fn("ComputerPlannerSend.request")(function* (
    target: ComputerTarget,
    action: HostComputerAction,
    options: {
      readonly askFirst?: boolean;
      readonly ownerStop?: boolean;
      readonly frontWindow?: boolean;
    } = {},
  ) {
    const operationId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    if (target.isStopped() && !options.ownerStop) return nothingDone("stopped");
    target.onSend?.(action._tag);
    return readReceipt(
      yield* broker.invoke({
        scope: { environmentId: target.environmentId, threadId: target.threadId },
        device: target.deviceId,
        operationId,
        requester: {
          threadId: target.threadId,
          label: LABEL,
          startedBy: "owner",
          byVoice: true,
        },
        ownerMessageAt: target.ownerMessageAt,
        action,
        ...(options.askFirst ? { askFirst: true as const } : {}),
        ...(options.ownerStop ? { ownerStop: true as const } : {}),
        ...(options.frontWindow ? { frontWindow: true as const } : {}),
      }),
    );
  });

  /**
   * After the owner took over, the computer does nothing until the screen was looked at again. The
   * picture is dropped: only that it was taken counts.
   */
  const perform = Effect.fn("ComputerPlannerSend.perform")(function* (
    target: ComputerTarget,
    action: HostComputerAction,
    askFirst = false,
  ) {
    const first = yield* request(target, action, { askFirst });
    if (first.kind !== "nothing_done" || first.why !== "screen_changed") return first;
    const seen = yield* request(target, { _tag: "screenshot" });
    if (seen.kind !== "done") return seen.kind === "unknown" ? first : seen;
    return isTiedToScreen(action) ? first : yield* request(target, action, { askFirst });
  });

  const stop: ComputerPlannerSend["Service"]["stop"] = (target) =>
    request(target, { _tag: "end_session" }, { ownerStop: true });

  const look: ComputerPlannerSend["Service"]["look"] = Effect.fn("ComputerPlannerSend.look")(
    function* (target) {
      const [listed, status] = yield* Effect.all(
        [request(target, { _tag: "list_apps" }), request(target, { _tag: "session_status" })],
        { concurrency: 2 },
      );
      if (listed.kind !== "done") return listed;
      if (status.kind !== "done") return status;
      if (listed.result._tag !== "apps" || status.result._tag !== "session") {
        return nothingDone("not_available");
      }
      const { apps, front } = listed.result;
      return {
        kind: "seen" as const,
        apps,
        front: apps.find((app) => app.id === front) ?? null,
        session: status.result,
      };
    },
  );

  const frontWindow: ComputerPlannerSend["Service"]["frontWindow"] = (target) =>
    request(target, { _tag: "list_apps" }, { frontWindow: true }).pipe(
      Effect.map((listed) =>
        listed.kind === "done" && listed.result._tag === "apps"
          ? (listed.result.frontWindow ?? null)
          : null,
      ),
    );

  const cover: ComputerPlannerSend["Service"]["cover"] = Effect.fn("ComputerPlannerSend.cover")(
    function* (target, { session }, apps) {
      if (session.state !== "none" && !session.yours)
        return nothingDone(session.sameThread ? "director" : "other_agent");
      if (session.state === "asking") return nothingDone("busy");
      if (session.state !== "none") {
        if (session.apps.some((name) => apps.some((app) => same(app, name)))) {
          return session.state === "paused"
            ? { kind: "waiting" as const }
            : { kind: "done" as const, result: session };
        }
        const ended = yield* request(target, { _tag: "end_session" });
        if (ended.kind !== "done") return ended;
      }
      const started = yield* request(target, { _tag: "start_session", purpose: PURPOSE, apps });
      // Stop came while it was starting, so there was nothing yet for it to end.
      if (target.isStopped()) {
        yield* stop(target);
        return nothingDone("stopped");
      }
      if (started.kind !== "done" || started.result._tag !== "session") return started;
      if (started.result.yours && started.result.state === "active") return started;
      return started.result.state === "paused"
        ? { kind: "waiting" as const }
        : nothingDone("session_required");
    },
  );

  const read: ComputerPlannerSend["Service"]["read"] = Effect.fn("ComputerPlannerSend.read")(
    function* (target, app, os, query) {
      const windows = yield* perform(target, { _tag: "list_windows" });
      if (windows.kind !== "done") return windows;
      const listed = yield* perform(target, {
        _tag: "list_elements",
        appId: app.id,
        ...(query === undefined ? {} : { query }),
      });
      const isEmpty = listed.kind === "nothing_done" && listed.why === "not_found";
      if (listed.kind !== "done" && !isEmpty) return listed;
      if (windows.result._tag !== "windows") return nothingDone("not_available");
      const around = {
        os: os === "mac" ? ("macos" as const) : ("windows" as const),
        app: app.name,
        windows: windows.result.windows.map(({ windowId, appName, title }) => ({
          windowId,
          app: appName,
          title: title ?? "",
        })),
      };
      if (listed.kind !== "done") {
        const screen = { ...around, title: "", elements: [], truncated: false };
        return { kind: "read" as const, screen };
      }
      if (listed.result._tag !== "elements") return nothingDone("not_available");
      const { snapshot, title, address, elements, truncated, menuMode, keyTips } = listed.result;
      return {
        kind: "read" as const,
        screen: {
          ...around,
          snapshot,
          title: title ?? "",
          elements,
          truncated,
          ...(address === undefined ? {} : { address }),
          ...(menuMode === undefined ? {} : { menuMode }),
          ...(keyTips === undefined ? {} : { keyTips }),
        },
      };
    },
  );

  const launch = Effect.fn("ComputerPlannerSend.launch")(function* (
    target: ComputerTarget,
    name: string,
    askFirst: boolean,
  ) {
    const found = yield* perform(target, { _tag: "list_installed_apps", query: name });
    if (found.kind !== "done") return found;
    const app =
      found.result._tag === "installed_apps"
        ? found.result.apps.find((one) => same(one.name, name))
        : undefined;
    return app === undefined
      ? nothingDone("app_not_found")
      : yield* perform(target, { _tag: "launch_app", launchId: app.launchId }, askFirst);
  });

  const openTarget = Effect.fn("ComputerPlannerSend.openTarget")(function* (
    target: ComputerTarget,
    wanted: Extract<PlannerAction, { action: "open_target" }>,
    context: SendContext,
    askFirst: boolean,
  ) {
    const appId = context.openIn;
    if (appId === undefined) return nothingDone("app_not_found");
    if (!wanted.target.startsWith("~")) {
      return yield* perform(
        target,
        { _tag: "open_target", target: wanted.target, appId },
        askFirst,
      );
    }
    if (context.home === undefined || context.home.trim() === "")
      return nothingDone("home_unknown");
    // The full path can lead somewhere the short one did not say, so it is judged again.
    const again = checkPlannerAction(
      { ...wanted, target: fromHome(wanted.target, context.home, context.screen.os) },
      context.screen,
      { shown: context.shown, allowTerminals: context.allowTerminals },
    );
    if (!again.ok && again.refusal !== "needs_confirmation") return nothingDone(again.refusal);
    if (again.action.action !== "open_target") return nothingDone("malformed");
    return yield* perform(
      target,
      { _tag: "open_target", target: again.action.target, appId },
      askFirst || !again.ok,
    );
  });

  const send: ComputerPlannerSend["Service"]["send"] = Effect.fn("ComputerPlannerSend.send")(
    function* (target, check, context) {
      if (!check.ok && check.refusal !== "needs_confirmation") return nothingDone(check.refusal);
      const { action } = check;
      const askFirst = !check.ok || context.askFirst === true;
      const { screen, appId } = context;
      const act = (wanted: HostComputerAction) => perform(target, wanted, askFirst);
      switch (action.action) {
        case "ask":
        case "confirm":
          return { kind: "asked" as const, say: action.say };
        case "done":
          return nothingDone("empty");
        case "launch_app":
          return yield* launch(target, action.app, askFirst);
        case "open_target":
          return yield* openTarget(target, action, context, askFirst);
        case "press_keys":
          return yield* act({ _tag: "key", combo: action.keys });
        case "choose_menu":
          return yield* act({ _tag: "choose_menu", appId, path: action.path });
        case "focus_window":
          return yield* act({ _tag: "focus_window", windowId: action.windowId });
        case "list_windows":
          return yield* act({ _tag: "list_windows" });
        case "list_displays":
          return yield* act({ _tag: "list_displays" });
        case "list_elements":
          return yield* act({
            _tag: "list_elements",
            appId,
            ...(action.query === undefined ? {} : { query: action.query }),
          });
        case "press_element":
        case "set_element_text": {
          const element = screen.elements.find((one) => one.ref === action.ref);
          // A ref means nothing without the reading of the screen it came from.
          if (element === undefined || screen.snapshot === undefined) {
            return nothingDone("unknown_ref");
          }
          const at = { snapshot: screen.snapshot, ref: action.ref };
          if (action.action === "set_element_text") {
            // Only what the planner saw there is replaced.
            const expected = element.value ? { expected: element.value } : {};
            return yield* act({ _tag: "set_element_text", ...at, text: action.text, ...expected });
          }
          const how = pressMethod(element, action.how);
          return how === null
            ? nothingDone("unsupported_action")
            : yield* act({ _tag: "press_element", ...at, how });
        }
      }
    },
  );

  return ComputerPlannerSend.of({
    look,
    frontWindow,
    cover,
    read,
    send,
    activate: (target, appId) => perform(target, { _tag: "activate_app", appId }),
    type: (target, text) => perform(target, { _tag: "type", text }),
    end: (target) => request(target, { _tag: "end_session" }),
    stop,
  });
});

export const layer = Layer.effect(ComputerPlannerSend, make);
