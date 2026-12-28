import {
  HOST_ELEMENTS_MAX,
  type ComputerActionRefusal,
  type HostComputerResult,
  type HostElement,
  type HostHandsAction,
  type HostInstalledApp,
} from "@t3tools/contracts";
import type { BlockedCategory } from "@t3tools/shared/blockedApps";
import type { ConfirmKind } from "@t3tools/shared/riskyNames";

import { textParts, type ActionStep } from "./hostControlActions.ts";
import type { HandsFiles, FileOutcome } from "./handsFiles.ts";
import {
  ADDRESS_UNREAD,
  frontOf,
  judgeFront,
  openWindows,
  pageCategory,
  pageRefusal,
  readAddress,
  type OpenWindow,
  type PageRules,
} from "./handsPages.ts";
import {
  blockedMenuCategory,
  checkLaunch,
  checkOpenTarget,
  confirmKindOfElement,
  confirmKindOfMenu,
  isTypedInto,
  leadsToBlocked,
  pressOfKeys,
  pressOpens,
  wayOfPress,
  windowOf,
} from "./handsPolicy.ts";
import type { HelperApp } from "./helperProtocol.ts";
import { settled } from "./pressCheck.ts";
import { HostHelperError } from "./HostHelperProcess.ts";
import { isAppAllowed } from "./hostControlPolicy.ts";
import { stepWords } from "./stepWords.ts";

/** One listing the agent holds, tied to the process it came from. Kept in memory only. */
interface Listing {
  readonly app: HelperApp;
  readonly windowId: string;
  readonly title: string | null;
  readonly address: string | null;
  readonly elements: ReadonlyArray<HostElement>;
  /** Something was left out, so what surrounds a button may not all be here. */
  readonly partial: boolean;
}

const LISTINGS_MAX = 16;
/** Windows past this many in one list go by their title words. */
const ADDRESSES_MAX = 32;

/** What a session remembers between actions. It goes when the session ends. */
export interface HandsMemory {
  readonly listings: Map<string, Listing>;
  readonly installed: Map<string, HostInstalledApp>;
  /** The web pages a field was changed on, by `pageKey`. */
  readonly edited: Set<string>;
}
export const createHandsMemory = (): HandsMemory => ({
  listings: new Map(),
  installed: new Map(),
  edited: new Set(),
});

/** One web page of one browser, or null for a window without an address. */
export const pageKey = (app: Pick<HelperApp, "pid">, address: string | null) =>
  address === null ? null : `${app.pid} ${address.replace(/#.*$/u, "")}`;

/** What the owner is asked before something that cannot be taken back. */
export interface HandsQuestion {
  /**
   * `discard`: leaving a page where something was filled in and may not be saved. `asked`: nothing
   * here calls for a question, but the request came with `askFirst`.
   */
  readonly kind: ConfirmKind | "discard" | "asked";
  /** The button, menu item, key or file it is about, as the owner sees it. With `asked`, the step. */
  readonly subject: string;
  readonly app?: string;
  /** The page's address or the window's title. */
  readonly page?: string;
}

export interface HandsOutcome {
  readonly result: HostComputerResult;
  /** For the owner's timeline. Never a name, value, title, address or path from the screen. */
  readonly audit: {
    readonly refused: boolean;
    readonly app?: string;
    readonly detail?: string;
  };
}

export interface HandsContext extends PageRules {
  readonly memory: HandsMemory;
  readonly files: HandsFiles;
  /** Control changed since this action arrived: nothing more may be sent. */
  readonly interrupted: () => boolean;
  /** Called right before something is changed. */
  readonly sending: () => void;
  /** How long the server still waits for the answer. */
  readonly timeLeft: () => number;
  /** The owner's own click in the app's dialog. Saved trust never answers it. */
  readonly confirm: (question: HandsQuestion) => Promise<boolean>;
  /** The request came with `askFirst`, and the owner has not said yes to anything of it yet. */
  readonly mustAsk: () => boolean;
  readonly runStep: (step: ActionStep) => Promise<void>;
}

/** Control was taken back. The controller words the answer. */
export class HandsInterrupted extends Error {}

class Refusal extends Error {
  readonly reason: ComputerActionRefusal;
  /** What the owner's timeline says: nothing from the screen. */
  readonly detail: string;
  readonly app: string | undefined;
  constructor(reason: ComputerActionRefusal, message: string, detail: string, app?: string) {
    super(message);
    this.reason = reason;
    this.detail = detail;
    this.app = app;
  }
}

/** Nothing is started with less time than this: its answer would come after the server gave up. */
const ACT_MARGIN_MS = 5_000;
const ACT_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 20_000;

/** The helper refused before it touched anything. */
const NOTHING_DONE: Readonly<Record<string, ComputerActionRefusal>> = {
  stale_element: "stale_element",
  not_found: "not_found",
  text_changed: "text_changed",
  secure_field: "secure_field",
  elevated_target: "blocked_app",
  permission_denied: "not_available",
  invalid_request: "invalid_action",
  unsupported: "not_available",
};
/** After this error from the helper it may have done what it was asked, or a part of it. */
export const mayHaveHappened = (error: unknown) =>
  !(error instanceof HostHelperError && error.code in NOTHING_DONE);
/**
 * What the helper has not done when it says the app did not answer in time (`capture_failed`). In a
 * web page it may have moved the keyboard to the element or scrolled to it before that.
 */
const REFUSED_IN_TIME: ReadonlySet<string> = new Set(["act", "setText", "menu"]);
/** Nothing is ever sent a second time after this, by name or any other way. */
export const UNCERTAIN =
  "Uncertain: the control helper did not confirm this, so it may have happened. It will not be repeated. Take a screenshot and check before continuing.";
/** The agent's words for a helper error. The helper's own are not passed on. */
const ERROR_WORDS: Readonly<Record<string, string>> = {
  stale_element: "That element is no longer there or has changed. List the elements again.",
  not_found: "That is no longer there. List again.",
  text_changed: "The text there is not what you expected. Nothing was written. Read it again.",
  secure_field: "That is a password field. Agents never read or fill these.",
  elevated_target: "That app runs as administrator, so CodeWrench cannot control it.",
  permission_denied: "The system does not let CodeWrench do that yet.",
  invalid_request: "The helper did not understand that.",
  unsupported: "That cannot be done by name here. Use a screenshot and the mouse or keyboard.",
  capture_failed:
    "The app did not answer in time. Nothing was pressed or written, but the keyboard may have moved. List the elements again, and click the field again before typing.",
};

export const handsRefusal = (code: string): { reason: ComputerActionRefusal; message: string } => ({
  reason: NOTHING_DONE[code] ?? "not_available",
  message: ERROR_WORDS[code] ?? "The control helper failed.",
});

/** Same text as the owner sees it: accents either way, and one line break a field adds itself. */
const plainText = (text: string) => text.normalize("NFC").replace(/\r\n?/gu, "\n");
const sameText = (field: string, wanted: string) => {
  const [has, wants] = [plainText(field), plainText(wanted)];
  return has === wants || has === `${wants}\n`;
};

/** Getting the keyboard is left out: a button takes it when pressed, whether or not it worked. */
const SHOWN_STATE = ["checked", "selected", "expanded", "enabled", "value"] as const;
const changed = (before: HostElement, after: HostElement) =>
  SHOWN_STATE.some((key) => before[key] !== after[key]);

/** A password field never carries its text, whatever the helper sent. */
const withoutSecret = (element: HostElement): HostElement => {
  if (!element.secure) return element;
  const { value: _value, valueLength: _length, ...rest } = element;
  return { ...rest, name: element.name };
};

type Page = { readonly title: string | null; readonly address: string | null };
const samePage = (left: Page, right: Page) =>
  left.title === right.title && left.address === right.address;

const CHECK_NOTE =
  "It was sent, but nothing on it shows that it worked. Look again before going on, and do not repeat it blindly.";
const BLOCKED_NOTE =
  "What is on screen now is something agents never control, so nothing from it is given.";

/**
 * Runs one action by name inside a session the controller already checked. Every one of them goes
 * the same way: app, window and page, the element, the owner's yes where it is needed, all of that
 * again, the action, and a look at what came of it.
 */
export async function runHandsAction(
  context: HandsContext,
  action: Exclude<HostHandsAction, { _tag: "capture_display" }>,
): Promise<HandsOutcome> {
  /** Something was sent, but the helper has not said what became of it. */
  let acting = false;
  /** The helper did it: whatever fails after this, the answer is no longer "nothing happened". */
  let happened = false;
  let auditApp: string | undefined;
  const platform = context.os === "mac" ? "darwin" : "win32";
  const live = () => {
    if (context.interrupted()) throw new HandsInterrupted();
  };
  /** Waits for a helper answer and stops if the owner took over meanwhile. */
  const after = async <A>(work: Promise<A>): Promise<A> => {
    const value = await work;
    live();
    return value;
  };
  const ask: PageRules["helper"]["request"] = (request, timeoutMs) =>
    after(context.helper.request(request, timeoutMs));
  const act = () => {
    live();
    // Every way to act has asked by now. One that has not does nothing.
    if (context.mustAsk()) {
      throw new Refusal(
        "invalid_action",
        "The owner could not be asked about this first, so nothing was sent.",
        "not asked first",
      );
    }
    if (context.timeLeft() < ACT_MARGIN_MS) {
      throw new Refusal("busy", "There was no time left for this. Nothing was sent.", "too late");
    }
    acting = true;
    context.sending();
  };
  /** Sends one thing by name. Afterwards `acting` says whether it may have happened. */
  const send: PageRules["helper"]["request"] = async (request, timeoutMs) => {
    act();
    return ask(request, timeoutMs).catch((error: unknown) => {
      const tooSlow = error instanceof HostHelperError && error.code === "capture_failed";
      if (tooSlow && REFUSED_IN_TIME.has(request.op)) acting = false;
      throw error;
    });
  };
  const perform: PageRules["helper"]["request"] = async (request, timeoutMs) => {
    // The answer has to reach the server while it still waits for one.
    const limit = Math.min(timeoutMs ?? 10_000, context.timeLeft() - 1_000);
    const answer = await send(request, limit);
    happened = true;
    return answer;
  };

  const covers = (app: { readonly id: string; readonly name: string; readonly pid?: number }) =>
    isAppAllowed(app, context.allowed, context.own);
  const runningApps = async () => (await ask({ op: "apps" })).apps;
  const notCovered = () =>
    new Refusal(
      "blocked_app",
      "That app is not running or is not one of the apps approved for this session.",
      "app not in session",
    );
  const appFor = async (wanted: string): Promise<HelperApp> => {
    const name = wanted.trim().toLowerCase();
    const matches = (await runningApps()).filter(
      (app) => app.id.toLowerCase() === name || app.name.toLowerCase() === name,
    );
    const app = matches.find(covers);
    if (!app) throw notCovered();
    auditApp = app.name;
    return app;
  };
  const sameProcess = async (app: HelperApp): Promise<void> => {
    const now = (await runningApps()).find((one) => one.pid === app.pid && one.id === app.id);
    if (!now) {
      throw new Refusal("stale_element", "That app was closed or restarted. List again.", "stale");
    }
    if (!covers(now)) throw notCovered();
  };

  /** What a window shows now, or a refusal when it may not be touched. */
  const pageIn = async (app: HelperApp, windowId?: string): Promise<Page & { id?: string }> => {
    const windows = await after(openWindows(context, app));
    const window =
      windowId === undefined ? frontOf(windows) : windows.find((one) => one.windowId === windowId);
    if (windowId !== undefined && !window) {
      throw new Refusal("stale_element", "That window is closed. List again.", "stale window");
    }
    const title = window?.title ?? null;
    const address = await after(readAddress(context, app, window?.windowId));
    if (address === undefined) {
      throw new Refusal("busy", ADDRESS_UNREAD, "address not read", app.name);
    }
    const category = pageCategory(context, app, title, address);
    if (category !== null) {
      throw new Refusal("blocked_app", pageRefusal(category), "blocked page", app.name);
    }
    return { title, address, ...(window ? { id: window.windowId } : {}) };
  };
  /** What the window shows after an action. `unknown` when that could not be told. */
  const pageAfter = async (
    app: HelperApp,
    windowId?: string,
  ): Promise<
    | ({ readonly state: "open"; readonly id?: string } & Page)
    | { readonly state: "gone" | "blocked" | "unknown" }
  > => {
    try {
      return { state: "open", ...(await pageIn(app, windowId)) };
    } catch (error) {
      if (error instanceof HandsInterrupted) throw error;
      const reason = error instanceof Refusal ? error.reason : null;
      return {
        state:
          reason === "stale_element" ? "gone" : reason === "blocked_app" ? "blocked" : "unknown",
      };
    }
  };

  const confirmed = async (question: HandsQuestion): Promise<void> => {
    const yes = await context.confirm(question);
    live();
    if (!yes) {
      throw new Refusal(
        "denied",
        "The owner did not say yes to this, so nothing was sent. Do not ask again unless they tell you to.",
        "not confirmed",
        question.app,
      );
    }
  };
  /** The dialog took the front from the app, so it gets it back when it had it. */
  const inFront = async (app: HelperApp) => (await ask({ op: "frontmost" })).app?.pid === app.pid;
  const confirmedFor = async (app: HelperApp, question: HandsQuestion): Promise<void> => {
    const hadFront = await inFront(app);
    await confirmed(question);
    if (hadFront && !(await inFront(app))) {
      await ask({ op: "activateApp", pid: app.pid, appId: app.id });
    }
  };
  const changedMeanwhile = (app: HelperApp) =>
    new Refusal(
      "stale_element",
      "The page or window changed while the owner was asked, so nothing was sent. Look again.",
      "changed after the question",
      app.name,
    );

  const listing = (snapshot: string): Listing => {
    const found = context.memory.listings.get(snapshot);
    if (!found) {
      throw new Refusal(
        "stale_element",
        "That list is too old or from another session. List the elements again.",
        "unknown snapshot",
      );
    }
    auditApp = found.app.name;
    return found;
  };
  const listed = (from: Listing, ref: string): HostElement => {
    const element = from.elements.find((one) => one.ref === ref);
    if (!element) {
      throw new Refusal("stale_element", "That list has no such element.", "unknown element");
    }
    return element;
  };
  const fieldChanged = (app: HelperApp, page: Page) => {
    const key = pageKey(app, page.address);
    if (key !== null) context.memory.edited.add(key);
  };
  const leadsAway = (category: BlockedCategory, app: HelperApp) =>
    new Refusal("blocked_app", leadsToBlocked(category), "leads to a blocked app", app.name);
  const isSecret = () =>
    new Refusal("secure_field", ERROR_WORDS.secure_field!, "password field", auditApp);
  /** The page and the element as they are now, which must still be the ones the agent chose. */
  const check = async (from: Listing, snapshot: string, chosen: HostElement) => {
    if (chosen.secure) throw isSecret();
    await sameProcess(from.app);
    const page = await pageIn(from.app, from.windowId);
    const element = await ask({
      op: "element",
      pid: from.app.pid,
      appId: from.app.id,
      snapshot,
      ref: chosen.ref,
    });
    if (element.secure) throw isSecret();
    if (element.role !== chosen.role || element.name !== chosen.name) {
      throw new Refusal("stale_element", ERROR_WORDS.stale_element!, "element changed");
    }
    return { page, element };
  };

  const outcome = (result: HostComputerResult, detail?: string): HandsOutcome => ({
    result,
    audit: {
      refused: false,
      ...(auditApp ? { app: auditApp } : {}),
      ...(detail ? { detail } : {}),
    },
  });
  const acted = (
    verified: boolean,
    fields: Omit<Extract<HostComputerResult, { _tag: "acted" }>, "_tag" | "verified"> = {},
    detail?: string,
  ) =>
    outcome(
      { _tag: "acted", verified, ...fields },
      [detail, verified ? "checked" : "not confirmed on screen"].filter(Boolean).join("; "),
    );
  const fileReply = (file: FileOutcome): HandsOutcome => {
    if (file.ok) return acted(true, file.note ? { note: file.note } : {});
    if (file.code === "uncertain") return acted(false, { note: file.reason });
    throw new Refusal(
      { blocked: "invalid_action", not_found: "not_found", failed: "not_available" }[
        file.code
      ] as ComputerActionRefusal,
      file.reason,
      `file ${file.code}`,
    );
  };

  const setText = async (
    set: Extract<HostHandsAction, { _tag: "set_element_text" }>,
  ): Promise<HandsOutcome> => {
    const from = listing(set.snapshot);
    const chosen = listed(from, set.ref);
    const { app } = from;
    const expected = set.expected ?? "";
    const target = { pid: app.pid, appId: app.id, snapshot: set.snapshot, ref: set.ref };
    const expect = { role: chosen.role, name: chosen.name };
    const role = `role ${chosen.role}`;
    const { page, element } = await check(from, set.snapshot, chosen);
    /** Asks about writing here. Then page, field and text must still be the ones asked about. */
    const confirmedHere = async (question: Pick<HandsQuestion, "kind" | "subject">) => {
      await confirmedFor(app, {
        ...question,
        app: app.name,
        page: page.address ?? page.title ?? "",
      });
      const again = await check(from, set.snapshot, chosen);
      if (!samePage(page, again.page) || again.element.value !== element.value) {
        throw changedMeanwhile(app);
      }
    };
    const text = plainText(set.text);
    const breaks = text.includes("\n");
    /** What a line break in the text may press, where it has to be typed. */
    const press =
      breaks && chosen.role === "text_area"
        ? settled(
            pressOfKeys({ return: true, space: false, letters: false, afterTab: "" }, element, {
              elements: from.elements,
              ...page,
              truncated: from.partial || !samePage(from, page),
            }),
            page.address,
            chosen.name,
          )
        : null;
    // Nobody knows yet whether it will be typed, so one question covers both.
    const isAsked = context.mustAsk();
    if (isAsked) {
      const field = element.name || "something without a name";
      const pressed = press?.key.endsWith("|unknown") ? "something" : press?.subject || "something";
      await confirmedHere({
        kind: press?.kind ?? "asked",
        subject: stepWords(
          set,
          press ? `${field}, where a line break may press ${pressed}` : element.name,
        ),
      });
    }
    try {
      const now = await perform(
        { op: "setText", ...target, expect, expected, text: set.text },
        ACT_TIMEOUT_MS,
      );
      fieldChanged(app, page);
      const verified = !now.secure && now.value !== undefined && sameText(now.value, set.text);
      const shown = await pageAfter(app, from.windowId);
      return acted(
        verified,
        {
          method: "direct",
          ...(shown.state === "open" ? { element: withoutSecret(now) } : {}),
          ...(verified
            ? {}
            : { note: "The field does not show that text. Read it before doing anything else." }),
        },
        role,
      );
    } catch (error) {
      const cannot = error instanceof HostHelperError && error.code === "unsupported";
      if (acting && mayHaveHappened(error)) fieldChanged(app, page);
      live();
      if (!cannot) throw error;
      acting = false;
    }

    // The field takes no text by name, so it is typed the way the owner would. Select-all in
    // anything else, such as a sheet or a list, would take in far more than this one thing.
    if (!isTypedInto(chosen)) {
      throw new Refusal(
        "not_available",
        "That takes no text by name, and only text fields are typed into this way. Nothing was changed.",
        "not a text field",
      );
    }
    if (element.value === undefined || element.valueLength !== undefined) {
      throw new Refusal("not_available", "What is in that field cannot be read.", "unreadable");
    }
    if (!sameText(element.value, expected)) {
      throw new Refusal("text_changed", ERROR_WORDS.text_changed!, "text changed");
    }
    if (/[^\P{Cc}\n]/u.test(text)) {
      throw new Refusal("invalid_action", "Tabs and control characters are not typed.", "control");
    }
    if (breaks && chosen.role !== "text_area") {
      throw new Refusal("invalid_action", "That field takes one line only.", "line break");
    }
    if (press && !isAsked) await confirmedHere({ kind: press.kind, subject: press.subject });
    if (!(await inFront(app))) {
      await ask({ op: "activateApp", pid: app.pid, appId: app.id });
    }
    await send({ op: "act", ...target, expect, action: "focus" }, ACT_TIMEOUT_MS);
    /** Keys go to whatever is in front, so each part checks that this is still the field. */
    const ready = async () => {
      if (context.timeLeft() < ACT_MARGIN_MS) return "It ran out of time.";
      if (!(await inFront(app))) return "Another app came to the front.";
      const now = await check(from, set.snapshot, chosen);
      if (now.page.address !== page.address) return "The page changed.";
      return now.element.focused ? null : "The field lost the keyboard.";
    };
    const steps: ActionStep[] = [
      ...(element.value === ""
        ? []
        : [
            {
              type: "input" as const,
              event: {
                type: "key" as const,
                key: "a",
                modifiers: [context.os === "mac" ? ("meta" as const) : ("control" as const)],
                action: "press" as const,
              },
            },
          ]),
      ...(text === ""
        ? element.value === ""
          ? []
          : [
              {
                type: "input" as const,
                event: {
                  type: "key" as const,
                  key: "backspace",
                  modifiers: [],
                  action: "press" as const,
                },
              },
            ]
        : textParts(text).map((part) => ({
            type: "input" as const,
            event: { type: "text" as const, text: part },
          }))),
    ];
    for (const step of steps) {
      let stopped: string | null;
      try {
        stopped = await ready();
      } catch (error) {
        if (!happened || error instanceof HandsInterrupted) throw error;
        stopped = "The page or the field changed.";
      }
      if (stopped !== null) {
        return acted(
          false,
          {
            method: "typed",
            note: `${stopped} ${happened ? "Only part of the text was typed." : "Nothing was typed."} Read the field before doing anything else.`,
          },
          role,
        );
      }
      const before = happened;
      happened = true;
      fieldChanged(app, page);
      try {
        await context.runStep(step);
      } catch (error) {
        happened = before || mayHaveHappened(error);
        throw error;
      }
      live();
    }
    const end = await check(from, set.snapshot, chosen);
    const verified = end.element.value !== undefined && sameText(end.element.value, set.text);
    return acted(
      verified,
      {
        method: "typed",
        element: end.element,
        ...(verified
          ? {}
          : { note: "The field does not show that text. Read it before doing anything else." }),
      },
      role,
    );
  };

  const run = async (): Promise<HandsOutcome> => {
    switch (action._tag) {
      case "list_elements": {
        const app = await appFor(action.appId);
        const page = await pageIn(app, action.windowId);
        if (page.id === undefined) {
          throw new Refusal("not_found", "That app has no open window.", "no window");
        }
        const found = await ask(
          {
            op: "elements",
            pid: app.pid,
            appId: app.id,
            windowId: page.id,
            ...(action.query === undefined ? {} : { query: action.query }),
            max: HOST_ELEMENTS_MAX,
          },
          LIST_TIMEOUT_MS,
        );
        // The page may have turned into another one while it was read.
        const now = await pageIn(app, page.id);
        // A list without an address does not say which page it is of, only that nobody could tell.
        // The address read apart from it can refuse then, but not allow what the title refuses.
        const category =
          pageCategory(context, app, found.title, found.address ?? now.address) ??
          (found.address === undefined ? pageCategory(context, app, found.title, null) : null);
        if (category !== null) {
          throw new Refusal("blocked_app", pageRefusal(category), "blocked page");
        }
        const elements = found.elements.map(withoutSecret);
        const { listings } = context.memory;
        listings.set(found.snapshot, {
          app,
          windowId: page.id,
          title: now.title,
          address: now.address,
          elements,
          partial: found.truncated || action.query !== undefined,
        });
        if (listings.size > LISTINGS_MAX) listings.delete(listings.keys().next().value!);
        return outcome({ _tag: "elements", appId: app.id, ...found, elements });
      }
      case "read_element": {
        const from = listing(action.snapshot);
        const chosen = listed(from, action.ref);
        const { element } = await check(from, action.snapshot, chosen);
        await pageIn(from.app, from.windowId);
        return outcome({ _tag: "element", element }, `role ${chosen.role}`);
      }
      case "press_element": {
        const from = listing(action.snapshot);
        const chosen = listed(from, action.ref);
        const { app } = from;
        const how = action.how ?? "press";
        let { page, element } = await check(from, action.snapshot, chosen);
        const parts = {
          elements: from.elements,
          ...page,
          truncated: from.partial || !samePage(from, page),
          window: windowOf(context, app),
        };
        const way =
          how === "scroll_into_view"
            ? null
            : wayOfPress([chosen, element], parts, pressOpens(how, parts.window));
        if (way !== null && way !== "unclear") throw leadsAway(way, app);
        const kind =
          how === "press" || how === "select"
            ? (confirmKindOfElement(element, parts) ?? way)
            : null;
        const asks = kind ?? (context.mustAsk() ? "asked" : null);
        if (asks !== null) {
          await confirmedFor(app, {
            kind: asks,
            subject: asks === "asked" ? stepWords(action, element.name) : element.name,
            app: app.name,
            page: page.address ?? page.title ?? "",
          });
          const again = await check(from, action.snapshot, chosen);
          if (!samePage(page, again.page)) throw changedMeanwhile(app);
          ({ page, element } = again);
        }
        const { element: now } = await perform(
          {
            op: "act",
            pid: app.pid,
            appId: app.id,
            snapshot: action.snapshot,
            ref: action.ref,
            expect: { role: chosen.role, name: chosen.name },
            action: how,
          },
          ACT_TIMEOUT_MS,
        );
        if (now && (now.checked !== element.checked || now.value !== element.value)) {
          fieldChanged(app, page);
        }
        const shown = await pageAfter(app, from.windowId);
        const pageChanged =
          shown.state === "gone" ||
          shown.state === "blocked" ||
          (shown.state === "open" && !samePage(shown, page));
        const verified =
          now === null
            ? how === "press"
            : how === "focus"
              ? now.focused === true
              : how === "expand"
                ? now.expanded === true
                : how === "select"
                  ? now.selected === true || now.checked === true
                  : changed(element, now) || (how === "press" && pageChanged);
        return acted(
          verified,
          {
            ...(now !== null && shown.state === "open" ? { element: withoutSecret(now) } : {}),
            ...(shown.state === "blocked"
              ? { note: BLOCKED_NOTE }
              : verified
                ? {}
                : { note: CHECK_NOTE }),
          },
          `${how}; role ${chosen.role}${asks ? "; confirmed by the owner" : ""}`,
        );
      }
      case "set_element_text":
        return setText(action);
      case "choose_menu": {
        const app = await appFor(action.appId);
        const page = await pageIn(app);
        const category = blockedMenuCategory(action.path, windowOf(context, app));
        if (category !== null) throw leadsAway(category, app);
        const kind = confirmKindOfMenu(action.path);
        const asks = kind ?? (context.mustAsk() ? "asked" : null);
        if (asks !== null) {
          await confirmedFor(app, {
            kind: asks,
            subject: asks === "asked" ? stepWords(action) : action.path.join(" > "),
            app: app.name,
            page: page.address ?? page.title ?? "",
          });
          await sameProcess(app);
          const again = await pageIn(app);
          if (!samePage(page, again) || page.id !== again.id) throw changedMeanwhile(app);
        }
        await perform(
          { op: "menu", pid: app.pid, appId: app.id, path: action.path },
          ACT_TIMEOUT_MS,
        );
        const shown = await pageAfter(app);
        const verified =
          shown.state === "blocked" ||
          (shown.state === "open" && (shown.id !== page.id || !samePage(shown, page)));
        return acted(
          verified,
          shown.state === "blocked" ? { note: BLOCKED_NOTE } : verified ? {} : { note: CHECK_NOTE },
          asks ? "confirmed by the owner" : undefined,
        );
      }
      case "list_installed_apps": {
        const found = await ask(
          {
            op: "installedApps",
            ...(action.query === undefined ? {} : { query: action.query }),
          },
          LIST_TIMEOUT_MS,
        );
        const apps = found.apps.filter(mayStart);
        for (const app of apps) context.memory.installed.set(app.launchId, app);
        return outcome({ _tag: "installed_apps", apps, truncated: found.truncated });
      }
      case "launch_app": {
        const app =
          context.memory.installed.get(action.launchId) ??
          (await ask({ op: "installedApps" }, LIST_TIMEOUT_MS)).apps.find(
            (one) => one.launchId === action.launchId,
          );
        if (!app) {
          throw new Refusal("not_found", "List the installed apps again.", "unknown app");
        }
        const verdict = checkLaunch(app, { ...context.own, platform });
        if (!verdict.ok) throw new Refusal("blocked_app", verdict.reason, "blocked app");
        if (!mayStart(app)) throw notCovered();
        if (context.mustAsk()) {
          await confirmed({ kind: "asked", subject: stepWords(action, app.name), app: app.name });
        }
        const started = await perform(
          { op: "launchApp", launchId: action.launchId },
          LIST_TIMEOUT_MS,
        );
        // What a shortcut names and what it starts can differ, so the running app decides.
        if (!covers(started)) {
          return acted(false, {
            note: "What started is not an app this session covers, so it cannot be controlled.",
          });
        }
        auditApp = started.name;
        const isRunning = (await runningApps()).some(
          (one) => one.pid === started.pid && one.id === started.id,
        );
        if (!isRunning) return acted(false, { note: "It did not stay open. Look again." });
        const front = await ask({ op: "frontmost" });
        const isInFront = front.app?.pid === started.pid;
        // A launcher can hand over to any app, so for one of those whatever is in front counts.
        if (isInFront || isLauncher(app)) {
          const shown = await after(judgeFront(context, front));
          if (!shown.ok) {
            return acted(false, {
              note: shown.unread ? "It may still be opening. Look before going on." : BLOCKED_NOTE,
            });
          }
        }
        return isInFront || !isLauncher(app)
          ? acted(true)
          : acted(false, { note: "It may still be opening. Look before going on." });
      }
      case "open_target": {
        if (action.appId === undefined) {
          throw new Refusal(
            "invalid_action",
            "Say which app of this session opens it, with appId. Its usual app may be one the owner did not approve.",
            "no app named",
          );
        }
        const app = await appFor(action.appId);
        const isWeb = /^https?:/iu.test(action.target);
        const place = isWeb
          ? checkOpenTarget(action.target, {
              platform,
              ownHosts: context.ownHosts,
            })
          : await after(context.files.checkOpen(action.target));
        if (!place.ok) {
          const missing = "code" in place && place.code === "not_found";
          throw new Refusal(
            missing ? "not_found" : "invalid_action",
            place.reason,
            missing ? "nothing there" : "target not allowed",
          );
        }
        const target = place.kind === "web" ? place.url : place.path;
        if (place.kind === "path" && place.asks) {
          await confirmed({ kind: "unclear", subject: target });
        } else if (context.mustAsk()) {
          await confirmed({ kind: "asked", subject: stepWords(action, target), app: app.name });
        }
        await sameProcess(app);
        const opened = await perform({ op: "openTarget", target, appId: app.id }, LIST_TIMEOUT_MS);
        if (opened.app && !covers(opened.app)) {
          return acted(false, { note: "It opened in an app this session does not cover." });
        }
        const shown = await pageAfter(app);
        const verified =
          shown.state === "open" &&
          (place.kind === "web"
            ? shown.address !== null && URL.parse(shown.address)?.host === URL.parse(target)?.host
            : (shown.title ?? "").includes(target.split(/[\\/]/u).at(-1)!));
        return acted(
          verified,
          shown.state === "blocked"
            ? { note: BLOCKED_NOTE }
            : verified
              ? {}
              : { note: "It may still be opening. Look before going on." },
        );
      }
      case "list_windows": {
        const apps = (await runningApps()).filter(covers).slice(0, 64);
        if (apps.length === 0) return outcome({ _tag: "windows", windows: [] });
        const { windows } = await ask({ op: "windows", appIds: apps.map((app) => app.id) });
        const appOf = (window: OpenWindow) =>
          apps.find((app) => app.pid === window.pid && app.id === window.appId);
        const mine = windows.filter((window) => appOf(window) !== undefined);
        const addresses = new Map<OpenWindow, string | null | undefined>();
        /** Browsers that do not answer, so their other windows are not waited for. */
        const silent = new Set<number>();
        for (const window of mine.slice(0, ADDRESSES_MAX)) {
          const app = appOf(window)!;
          const address = silent.has(app.pid)
            ? undefined
            : await after(readAddress(context, app, window.windowId));
          if (address === undefined) silent.add(app.pid);
          addresses.set(window, address);
        }
        const isShown = (window: OpenWindow) => {
          const address = addresses.has(window) ? addresses.get(window) : null;
          return (
            address !== undefined &&
            pageCategory(context, appOf(window)!, window.title, address) === null
          );
        };
        return outcome({
          _tag: "windows",
          windows: mine.map((window) => {
            const { pid: _pid, ...shown } = window;
            return { ...shown, title: isShown(window) ? window.title : null };
          }),
        });
      }
      case "focus_window": {
        const apps = (await runningApps()).filter(covers).slice(0, 64);
        const { windows } =
          apps.length === 0
            ? { windows: [] }
            : await ask({ op: "windows", appIds: apps.map((app) => app.id) });
        const window = windows.find((one) => one.windowId === action.windowId);
        const app = apps.find((one) => one.pid === window?.pid && one.id === window.appId);
        if (!window || !app) {
          throw new Refusal("not_found", "That window is closed. List again.", "unknown window");
        }
        auditApp = app.name;
        const page = await pageIn(app, window.windowId);
        if (context.mustAsk()) {
          await confirmed({
            kind: "asked",
            subject: stepWords(action),
            app: app.name,
            page: page.address ?? page.title ?? "",
          });
          await sameProcess(app);
          if (!samePage(page, await pageIn(app, window.windowId))) throw changedMeanwhile(app);
        }
        await perform(
          { op: "focusWindow", pid: app.pid, appId: app.id, windowId: window.windowId },
          ACT_TIMEOUT_MS,
        );
        const front = await inFront(app);
        const shown = await pageAfter(app);
        const verified =
          front &&
          (shown.state === "blocked" || (shown.state === "open" && shown.id === window.windowId));
        return acted(
          verified,
          shown.state === "blocked"
            ? { note: BLOCKED_NOTE }
            : verified
              ? {}
              : { note: "Another window is in front. Look before going on." },
        );
      }
      case "list_displays":
        return outcome({ _tag: "displays", ...(await ask({ op: "displays" })) });
      case "move_file":
        if (context.mustAsk()) await confirmed({ kind: "asked", subject: stepWords(action) });
        act();
        return fileReply(await after(context.files.move(action.from, action.to)));
      case "undo_last":
        if (context.mustAsk()) await confirmed({ kind: "asked", subject: stepWords(action) });
        act();
        return fileReply(await after(context.files.undo()));
      case "trash_file": {
        const item = await after(context.files.checkTrash(action.path));
        if (!item.ok) return fileReply(item);
        await confirmed({ kind: "delete", subject: item.path });
        act();
        return fileReply(await after(context.files.trash(item)));
      }
    }
  };
  /** Its program is known, but not which app that opens: the shortcut's arguments decide. */
  const isLauncher = (app: HostInstalledApp) => app.appId === null && app.program !== undefined;
  const mayStart = (app: HostInstalledApp) =>
    checkLaunch(app, { ...context.own, platform }).ok &&
    covers({ id: app.appId ?? app.name, name: app.name });

  const refusal = (
    reason: ComputerActionRefusal,
    message: string,
    detail: string,
    app?: string,
  ) => {
    const named = app ?? auditApp;
    return {
      // What may have happened is answered before this, so here nothing was done.
      result: {
        _tag: "refused" as const,
        reason,
        message,
        ...(reason === "not_available" ? { nothingDone: true as const } : {}),
      },
      audit: { refused: true, detail, ...(named ? { app: named } : {}) },
    };
  };
  try {
    return await run();
  } catch (error) {
    if (error instanceof HandsInterrupted) throw error;
    // The helper stopping ends the session, so this also covers its death in the middle.
    live();
    if (happened) return acted(false, { note: UNCERTAIN });
    if (error instanceof Refusal) {
      return refusal(error.reason, error.message, error.detail, error.app);
    }
    if (acting && mayHaveHappened(error)) return acted(false, { note: UNCERTAIN });
    const code = error instanceof HostHelperError ? error.code : "failed";
    const { reason, message } = handsRefusal(code);
    return refusal(reason, message, code);
  }
}
