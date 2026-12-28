// @effect-diagnostics nodeBuiltinImport:off -- Hashes screenshots for the audit trail with Node's crypto.
// @effect-diagnostics globalDate:off globalTimers:off -- Session deadlines and audit times run at Electron and helper callback boundaries outside any Effect fiber; tests pass a clock.

import { performSemanticAction, type EditSession } from "./semanticAction.ts";
import {
  approveHandoff,
  createWorkflowHandoffStore,
  handoffCheckpoint,
  validateHandoffTask,
  WorkflowHandoffError,
} from "./workflowHandoff.ts";
import * as NodeCrypto from "node:crypto";

import {
  canAskFirst,
  HOST_COMPUTER_DEFAULT_SESSION_MINUTES,
  isHostHandsAction,
  isStartedByOwner,
  type ComputerAction,
  type HostComputerSemanticAction,
  type ComputerActionRefusal,
  type EnvironmentId,
  type HostComputerOs,
  type HostComputerReply,
  type HostComputerRequest,
  type HostComputerResult,
  type HostHandsAction,
  type HostControlAuditEntry,
  type HostControlAuditKind,
} from "@t3tools/contracts";

import {
  changesText,
  keysPressed,
  leavesPage,
  planAction,
  SCREENSHOT_MAX_HEIGHT,
  SCREENSHOT_MAX_WIDTH,
  toImage,
  type ActionPlan,
  type ActionStep,
  type ScreenFrame,
} from "./hostControlActions.ts";
import {
  approvedAppSet,
  blockedAppCategory,
  BLOCKED_CATEGORY_LABELS,
  checkWindow,
  isAppAllowed,
  isOptInCategory,
  type SessionApps,
} from "./hostControlPolicy.ts";
import {
  handsRefusal,
  createHandsMemory,
  HandsInterrupted,
  mayHaveHappened,
  pageKey,
  runHandsAction,
  UNCERTAIN,
  type HandsMemory,
  type HandsQuestion,
} from "./handsActions.ts";
import type { HandsFiles } from "./handsFiles.ts";
import {
  bringForward,
  judgeAt,
  judgeFront,
  type PageRules,
  type PageVerdict,
} from "./handsPages.ts";
import { canPress, isFileManager, isTypedInto, leadsToBlocked } from "./handsPolicy.ts";
import type { HelperApp, HelperInput, HelperWindowInfo } from "./helperProtocol.ts";
import { HostHelperError, type HostHelper } from "./HostHelperProcess.ts";
import { stepWords } from "./stepWords.ts";
import {
  isInText,
  isStillFocused,
  type Focus,
  type OpenPage,
  pressOfKeyboard,
  type Looks,
  placesOf,
  type PressOnPage,
  pressUnderPointer,
} from "./pressCheck.ts";
import {
  freshFocus,
  matchesFocus,
  matchesIdentity,
  validGrant,
  type LocalAuthorization,
  type LocalHostAction,
  type LocalHostGrant,
  type LocalHostIdentity,
} from "./localHostGrant.ts";
import { createOwnerStops, type StopStore } from "./ownerStops.ts";
export type { LocalHostAction, LocalHostGrant, LocalHostIdentity } from "./localHostGrant.ts";

/** The owner's real mouse may wander this far, in screen units, before control is yielded. */
const PAUSE_DISTANCE = 8;
// Only before remote work is allowed. Allow a small movement off the approval button,
// then require the normal takeover threshold for the last 150 ms before enabling actions.
const APPROVAL_DRIFT_MS = 500;
const APPROVAL_SETTLE_MS = 150;
const APPROVAL_DRIFT_DISTANCE = 32;
/** Mouse movement further apart than this starts a fresh measurement. */
const MOVEMENT_WINDOW_MS = 1_000;
export const KILL_BLOCK_MS = 60 * 60 * 1000;
/** Allow pointer motion away from Resume, but never ignore a fresh click or key. */
const RESUME_MOTION_GRACE_MS = 2_000;
/** A session left paused this long ends: a bumped mouse must not leave an approval open all night. */
export const MAX_PAUSE_MS = 15 * 60_000;
/** Yielded control comes back once the owner has left the mouse and keyboard alone this long. */
export const OWNER_QUIET_MS = 1_500;
/** Work that arrives while the owner has the computer waits at most this long, then is refused. */
export const YIELD_WAIT_MS = 15_000;
/** Someone working next to the agent must not fill its timeline: at most one yield line per minute. */
const YIELD_AUDIT_EVERY_MS = 60_000;
/** What the agent reads on its next reply after the owner handed control back. */
const RESUMED_NOTE =
  "The owner paused control and has now handed it back. The screen may have changed: take a new screenshot before the next click.";
const CHANGED_NOTE =
  "The owner used the computer and the screen changed. This screenshot is current; anything you saw before it is not.";
/** Time left for the server's own reply once the approval dialog has an answer. */
const APPROVAL_REPLY_MARGIN_MS = 5_000;
/** A session that would start with less than this left is not started: the server may miss the answer. */
const START_REPLY_MARGIN_MS = 1_000;
/** Time left to act and answer after the owner's yes. The dialog closes as declined before it. */
export const CONFIRM_REPLY_MARGIN_MS = 25_000;
/** Less time than this is not enough to read the question. */
const CONFIRM_MIN_MS = 5_000;
/** The click on the dialog's button is still arriving when its answer does. */
const CONFIRM_SETTLE_MS = 150;
/** The hand is still leaving the button. */
const CONFIRM_MOTION_GRACE_MS = 500;

export type SessionEndReason =
  | "escape"
  | "kill_switch"
  | "expired"
  | "stopped"
  | "agent"
  | "quit"
  | "helper_stopped"
  | "screen_locked"
  | "window_closed"
  | "trust_off";

export type OwnerCommand = "stop" | "resume" | "pause" | "kill";

/** Why a request that Trust This Computer could have covered is asked about all the same. */
export type WhyDespiteTrust = "terminal" | "background_agent" | "old_server" | "stopped";

/** Why the question about one request cannot offer Always Allow. */
export type WhyNoAlways =
  | WhyDespiteTrust
  | "declined"
  | "no_answer"
  | "signed_out"
  | "suspended"
  | "unavailable"
  | "newer_controls"
  | "macos_14";

/** The server that Always Allow would trust, as the main process knows it. */
export interface TrustedName {
  readonly label: string;
  readonly environmentId: string;
}

export interface TrustOffer extends TrustedName {
  /**
   * Saves the trust after the owner's click on Always Allow; false when it was not saved.
   * `stillAsked` tells, right before saving, whether the request is still there.
   */
  readonly accept: (stillAsked: () => boolean) => Promise<boolean>;
}

export interface ApprovalAnswer {
  readonly allowed: boolean;
  readonly allowTerminals: boolean;
  /** The owner clicked Always Allow. Counts only when the request offered it. */
  readonly always?: boolean;
}

export interface ApprovalRequest {
  readonly requesterLabel: string;
  readonly purpose: string;
  readonly apps: ReadonlyArray<string>;
  readonly refusedApps: ReadonlyArray<string>;
  readonly minutes: number;
  readonly os: HostComputerOs;
  /** Show the "also allow terminals" checkbox: the agent asked for one. */
  readonly offerTerminals: boolean;
  /** Set for the owner's own request when trust can be given: the question has Always Allow. */
  readonly always: TrustedName | null;
  /** The known reason that `always` is missing while trust is off, to show the owner. */
  readonly whyNoAlways: WhyNoAlways | null;
  /** Set when the owner turned trust on for this server and still gets the question. */
  readonly whyDespiteTrust: WhyDespiteTrust | null;
  readonly signal: AbortSignal;
}

export type ControlPhase = "active" | "yielding" | "paused";

/** One action that cannot be taken back, waiting for the owner's click. */
export interface ConfirmRequest extends HandsQuestion {
  readonly requesterLabel: string;
  readonly os: HostComputerOs;
  /** Aborted when time runs out or control ends: the dialog closes as declined. */
  readonly signal: AbortSignal;
}

export interface BannerState {
  readonly localEditor?: boolean;
  /** `yielding`: the owner has the mouse and keyboard; control comes back by itself. */
  readonly phase: ControlPhase;
  readonly requesterLabel: string;
  readonly endsAt: number;
  readonly pausedBecause?: "owner_input" | "owner";
}

/** The parts that touch Electron, kept out so the rules can be tested without it. */
/**
 * What the owner clicked and what became of it: Always Allow with the session running anyway, Always
 * Allow for a request that had already ended, or Trust This Computer.
 */
export type TrustNotSaved = "session_runs" | "request_ended" | "trust_question";

export interface HostControlUi {
  readonly askApproval: (request: ApprovalRequest) => Promise<ApprovalAnswer>;
  /** True only for the owner's click on the button that allows it. */
  readonly askConfirm: (request: ConfirmRequest) => Promise<boolean>;
  readonly showBanner: (state: BannerState) => void;
  readonly hideBanner: () => void;
  /** Tells the owner that the trust they clicked was not saved. Never waits for an answer. */
  readonly showTrustNotSaved: (what: TrustNotSaved) => void;
  /** Mac: walks the owner to System Settings for a missing permission. */
  readonly showPermissionHelp: (
    missing: ReadonlyArray<"accessibility" | "screen-recording">,
  ) => void;
}

export interface HostControlClock {
  readonly now: () => number;
  /** Milliseconds from any fixed point, by a clock that setting the time does not move. */
  readonly monotonic: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly sleep: (ms: number) => Promise<void>;
}

export const systemClock: HostControlClock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface Owner {
  readonly local?: LocalAuthorization;
  readonly environmentId: EnvironmentId;
  readonly threadId: HostComputerRequest["requester"]["threadId"];
  readonly label: string;
  /** The owner's spoken command, not the thread's agent. */
  readonly byVoice: boolean;
  /** The run behind this request was started by the owner, by the word of the connected server. */
  readonly startedByOwner: boolean;
  /** When the owner last wrote to that run (server time, ms); null when the server did not say. */
  readonly ownerMessageAt: number | null;
  /** How far this computer's clock was ahead of the server's when it asked; null when not known. */
  readonly clockAhead: number | null;
}

/** A session ended by one of these holds until the owner writes to that thread again. */
const OWNER_STOPS: ReadonlySet<SessionEndReason> = new Set(["escape", "stopped", "kill_switch"]);

const sameThread = (left: Owner, right: Owner) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

const sameOwner = (left: Owner, right: Owner) =>
  sameThread(left, right) &&
  left.byVoice === right.byVoice &&
  left.local?.grant === right.local?.grant &&
  left.local?.focus.pid === right.local?.focus.pid;

/**
 * Whether `owner` may use `session`. One that started on saved trust serves only runs the owner
 * started, so a wake-up or scheduled run in the same thread cannot inherit it.
 */
const mayUse = (session: Session, owner: Owner) =>
  sameOwner(session.owner, owner) && (!session.trusted || owner.startedByOwner);

/** The window in front, held in memory only to tell whether it is still the same one. */
interface FrontWindow {
  readonly pid: number;
  readonly appId: string;
  readonly title: string | null;
}

const frontWindow = (window: HelperWindowInfo): FrontWindow | null =>
  window.app ? { pid: window.app.pid, appId: window.app.id, title: window.title } : null;

const sameWindow = (left: FrontWindow | null, right: FrontWindow | null) =>
  left !== null &&
  right !== null &&
  left.pid === right.pid &&
  left.appId === right.appId &&
  left.title === right.title;

/** Set while the owner has the mouse and keyboard. */
interface Yield {
  readonly since: number;
  /** Something besides the pointer changed, so the agent has to look again. */
  changed: boolean;
  /** The next check for quiet. */
  timer: unknown;
  /** Its start was reported, so its end is too. */
  readonly reported: boolean;
}

interface Session extends EditSession {
  readonly id: string;
  /** The running helper this session works through: when it stops, so does the session. */
  readonly helper: HostHelper;
  readonly owner: Owner;
  readonly apps: ReadonlyArray<string>;
  readonly allowed: SessionApps;
  readonly startedAt: number;
  readonly releases: Map<string, () => Promise<unknown>>;
  /** Moves later by the time spent paused: the owner's pause is not the agent's time. */
  endsAt: number;
  timer: unknown;
  watchReady: boolean;
  /** Set until the helper says it listens to the owner again. No action begins before that. */
  unheard?: object;
  phase: ControlPhase;
  /** Rests on saved trust, also when Always Allow in its own question gave it: ends with it. */
  readonly trusted: boolean;
  pausedAt?: number;
  yielding?: Yield;
  /** Counts the owner's inputs while yielding, so a check that raced with one is thrown away. */
  inputs: number;
  /** Rises whenever the owner takes over: work that began before then stops for good. */
  epoch: number;
  /** Looks that arrived before this `controlGeneration` are refused like any other old work. */
  looksSince: number;
  /** The running action has sent input. */
  sent: boolean;
  /** The helper went away, which ended this session. */
  helperStopped: boolean;
  /** Only looking is allowed until the next full screenshot. */
  mustLook: boolean;
  /** The pointer is where the owner left it. Cleared by the next full screenshot. */
  pointerMoved: boolean;
  /** The window that was in front when the agent last looked or acted. */
  front: FrontWindow | null;
  /** How much more time spent yielding may be added to `endsAt`. */
  yieldCredit: number;
  lastYieldReport: number;
  /** Wakes actions waiting for the owner to finish. */
  readonly waiters: Set<() => void>;
  motionGraceUntil: number;
  /** Told to the agent once on its next successful reply. */
  note: string | null;
  /** The owner is being asked about one action: their click on the answer is not a takeover. */
  confirming: AbortController | null;
  readonly hands: HandsMemory;
  /** The `Press.key` of what the held mouse button is on, which letting go there finishes. */
  heldPress: string | null;
  pausedBecause?: "owner_input" | "owner";
  frame: ScreenFrame | null;
  /** Owner movement measured since `movementAt`, for the pause rule. */
  movement: number;
  movementAt: number;
}

type ControllerState =
  | { readonly kind: "idle" }
  | { readonly kind: "asking"; readonly owner: Owner; readonly abort: AbortController }
  | { readonly kind: "session"; readonly session: Session };

export interface HostControlControllerOptions {
  readonly os: HostComputerOs;
  /** Read from authenticated main-process state, never the routed request. */
  readonly onLocalStop?: () => void;
  readonly localIdentity?: () => LocalHostIdentity | null;
  readonly executablePath?: (pid: number) => Promise<string | null>;
  /** Starts the native helper; called on first use and again after it stops. */
  readonly startHelper: (callbacks: {
    readonly onInput: (input: HelperInput) => void;
    readonly onExit: (error: Error) => void;
  }) => Promise<HostHelper>;
  readonly ui: HostControlUi;
  /**
   * Whether the owner's saved trust covers this server right now. It replaces only the dialog,
   * and only for requests the owner started. Read from main-process state, never the request.
   * `running` asks about a session trust already started, so that not knowing does not end it.
   */
  readonly trusted?: (environmentId: EnvironmentId, use: "start" | "running") => boolean;
  /**
   * What Always Allow would trust for this server, why it cannot be given, or null without either.
   * Asked only for requests that trust would cover. Read from main-process state too.
   */
  readonly offerTrust?: (environmentId: EnvironmentId) => TrustOffer | WhyNoAlways | null;
  /** The owner is answering another question on this screen, so no request may add its own. */
  readonly questionOpen?: () => boolean;
  /** Audit lines that happened without a request, for the session owner's server. */
  readonly onAudit: (
    environmentId: EnvironmentId,
    entries: ReadonlyArray<HostControlAuditEntry>,
  ) => void;
  /** Process ids whose capture-excluded windows (the banner) the helper looks through. */
  readonly ownPids: ReadonlyArray<number>;
  /** This app's own bundle id or executable name, so it is blocked like the rest. */
  readonly ownAppIds?: ReadonlyArray<string>;
  /** Called when what `handsState` says about the helper changed. */
  readonly onHandsChanged?: () => void;
  /** File moves inside the owner's own folders. Without it they are refused. */
  readonly files?: HandsFiles;
  /** Hosts CodeWrench is served from, so its own pages stay blocked in a browser. */
  readonly ownHosts?: () => ReadonlyArray<string>;
  /** True while a session runs, so the machine is not allowed to sleep under it. */
  readonly keepAwake?: (on: boolean) => void;
  /** The end of a block the owner set earlier, kept across an app relaunch. */
  readonly blockedUntil?: number;
  readonly onBlockedUntil?: (until: number) => void;
  /** Where the owner's Stops outlive the app; without it they last until it quits. */
  readonly stopStore?: StopStore;
  readonly clock?: HostControlClock;
  readonly randomId?: () => string;
}

const refused = (reason: ComputerActionRefusal, message: string): HostComputerResult => ({
  _tag: "refused",
  reason,
  message,
});
/** Only for when nothing was sent: the server then forgets the operation soon. */
const unavailable = (message: string): HostComputerResult => ({
  _tag: "refused",
  reason: "not_available",
  message,
  nothingDone: true,
});
const errorReply = (
  error: unknown,
  nothingDone: boolean,
): { result: HostComputerResult; audit: HostControlAuditEntry[] } => {
  const code = error instanceof HostHelperError ? error.code : "unsupported";
  if (code === "secure_field") {
    const { reason, message } = handsRefusal(code);
    return { result: refused(reason, message), audit: [] };
  }
  const message = errorMessage(error);
  if (code === "elevated_target") return { result: refused("blocked_app", message), audit: [] };
  return {
    result: nothingDone ? unavailable(message) : refused("not_available", message),
    audit: [],
  };
};

/** Looking changes nothing on screen, so it may run when acting may not. */
const isLook = (action: ComputerAction | HostComputerSemanticAction | HostHandsAction) =>
  action._tag === "list_elements" ||
  action._tag === "read_element" ||
  action._tag === "list_windows" ||
  action._tag === "list_displays" ||
  action._tag === "list_installed_apps" ||
  action._tag === "capture_display" ||
  action._tag === "screenshot" ||
  action._tag === "zoom" ||
  action._tag === "cursor_position" ||
  action._tag === "wait";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : "The control helper failed.";

/**
 * One control session at a time on this computer, for one agent. Every request is answered with
 * a result and the audit lines it produced; nothing here throws to the caller.
 */
export const HELLO_TIMEOUT_MS = 3_000;
/** The pauses between the questions while the helper starts. */
const HELLO_PAUSES_MS = [250, 1_000];
/** How often one running helper is asked at most, later questions included. */
const MAX_HELLOS = 6;
/** How long Settings leaves a helper alone that did not start or stopped. */
export const HELPER_REST_MS = 60_000;

/**
 * What is known about the helper, for the owner to read. Only `ready` can work by name; the rest say
 * why not: it said so, it was not asked yet, it gave no answer, or it is not running.
 */
export type HandsState = "ready" | "none" | "checking" | "no_answer" | "not_running";

export function createHostControlController(options: HostControlControllerOptions) {
  const clock = options.clock ?? systemClock;
  const own = { ownAppIds: options.ownAppIds ?? [], ownPids: options.ownPids };
  const randomId = options.randomId ?? (() => NodeCrypto.randomUUID());
  let state: ControllerState = { kind: "idle" };
  let grant: LocalHostGrant | null = null;
  let blockedUntil = options.blockedUntil ?? 0;
  let helper: Promise<HostHelper> | null = null;
  /** The running helper, once its own hello said it can work by name. */
  let handsHelper: HostHelper | null = null;
  /** The running helper while it still owes an answer to `hello`, and how often it was asked. */
  let unanswered: { readonly helper: HostHelper; asked: number } | null = null;
  /** For the owner to read. Whether trust counts is decided by `handsHelper` alone. */
  let handsState: HandsState = "checking";
  let helperDownAt = Number.NEGATIVE_INFINITY;
  // Bind queued requests to the uninterrupted period of control in which they arrived.
  let controlGeneration = 0;
  // Screen actions run one at a time, in the order they arrived.
  let queue: Promise<unknown> = Promise.resolve();

  const entry = (
    kind: HostControlAuditKind,
    fields: Omit<HostControlAuditEntry, "id" | "at" | "kind"> = {},
  ): HostControlAuditEntry => ({
    id: randomId(),
    at: new Date(clock.now()).toISOString(),
    kind,
    ...fields,
  });

  const setHandsState = (next: HandsState) => {
    if (next === handsState) return;
    handsState = next;
    options.onHandsChanged?.();
  };
  const helperDown = () => {
    helperDownAt = clock.now();
    setHandsState("not_running");
  };

  /** Asks the running helper what it can do, unless it said so before. */
  const askHello = async (started: HostHelper): Promise<void> => {
    const open = unanswered;
    if (open?.helper !== started || open.asked >= MAX_HELLOS) return;
    open.asked += 1;
    const settle = (hands: boolean) => {
      if (unanswered !== open) return;
      unanswered = null;
      handsHelper = hands ? started : null;
      setHandsState(hands ? "ready" : "none");
    };
    await started.request({ op: "hello" }, HELLO_TIMEOUT_MS).then(
      (hello) => settle(hello.hands === true),
      (error: unknown) => {
        // A helper from before this question says it does not know it.
        if (error instanceof HostHelperError && error.code === "invalid_request") settle(false);
      },
    );
  };

  const getHelper = (): Promise<HostHelper> => {
    if (helper) return helper;
    const starting = options
      .startHelper({
        onInput: (input) => onOwnerInput(input),
        onExit: () => {
          if (helper === starting) {
            helper = null;
            handsHelper = null;
            unanswered = null;
            helperDown();
          }
          if (state.kind === "session") state.session.helperStopped = true;
          endSession("helper_stopped");
        },
      })
      .then(async (started) => {
        try {
          await started.request({ op: "configure", ignorePids: [...options.ownPids] });
        } catch (error) {
          started.close();
          throw error;
        }
        if (helper !== starting) return started;
        unanswered = { helper: started, asked: 0 };
        await askHello(started);
        for (const pause of HELLO_PAUSES_MS) {
          if (unanswered?.helper !== started) break;
          await clock.sleep(pause);
          await askHello(started);
        }
        if (unanswered?.helper === started) setHandsState("no_answer");
        return started;
      });
    helper = starting;
    setHandsState("checking");
    starting.catch(() => {
      if (helper !== starting) return;
      helper = null;
      helperDown();
    });
    return starting;
  };

  /**
   * What is known right now, without waiting. Starts the helper in the background when none runs, and
   * asks it nothing more, so looking at Settings uses up none of a session's questions.
   */
  const readHands = (): HandsState => {
    if (!helper && clock.now() - helperDownAt >= HELPER_REST_MS) {
      void getHelper().catch(() => undefined);
    }
    return handsState;
  };

  /** Whether this computer's helper can work by name. False too when it does not start. */
  const canUseHands = () =>
    getHelper().then(
      async (started) => {
        await askHello(started);
        return started === handsHelper && options.files !== undefined;
      },
      () => false,
    );

  /**
   * Saved trust counts only while the running helper said it can work by name. Without that nothing
   * can tell what a click lands on, so Send or Pay would go through unasked.
   */
  const hasHands = () => handsHelper !== null;
  const trustCovers = (environmentId: EnvironmentId, use: "start" | "running") =>
    hasHands() && (options.trusted?.(environmentId, use) ?? false);

  const sessionResult = (owner: Owner, message: string): HostComputerResult => {
    const blocked =
      blockedUntil > clock.now() ? { blockedUntil: new Date(blockedUntil).toISOString() } : {};
    const isAgentOfThread = (holder: Owner) =>
      owner.byVoice && !holder.byVoice && sameThread(holder, owner) ? { sameThread: true } : {};
    if (state.kind === "asking") {
      return {
        _tag: "session",
        state: "asking",
        yours: sameOwner(state.owner, owner),
        ...isAgentOfThread(state.owner),
        apps: [],
        message,
        ...blocked,
      };
    }
    if (state.kind === "session") {
      const session = state.session;
      const yours = mayUse(session, owner);
      const notes = [
        message,
        ...(yours && session.note ? [session.note] : []),
        ...(yours && session.phase === "yielding"
          ? ["The owner is using the computer. Control comes back by itself when they stop."]
          : []),
      ];
      return {
        _tag: "session",
        state: !session.watchReady
          ? "asking"
          : session.phase === "yielding"
            ? "paused"
            : session.phase,
        yours,
        ...isAgentOfThread(session.owner),
        apps: yours ? [...session.apps] : [],
        ...(yours ? { endsAt: new Date(session.endsAt).toISOString() } : {}),
        message: notes.join(" "),
        ...blocked,
      };
    }
    return { _tag: "session", state: "none", yours: false, apps: [], message, ...blocked };
  };

  const banner = (session: Session) =>
    options.ui.showBanner({
      phase: session.phase,
      requesterLabel: session.owner.label,
      ...(session.owner.local ? { localEditor: true } : {}),
      endsAt: session.endsAt,
      ...(session.pausedBecause ? { pausedBecause: session.pausedBecause } : {}),
    });

  // Release only acknowledged presses from this session, even during a long hold.
  // The helper processes these in order before any new work after Resume.
  const releaseHeldInputs = (session: Session) => {
    const releases = [...session.releases.values()].toReversed();
    session.releases.clear();
    for (const release of releases) {
      void release().catch(() => {
        if (state.kind === "session" && state.session === session) endSession("helper_stopped");
      });
    }
  };

  const wake = (session: Session) => {
    for (const waiter of session.waiters) waiter();
  };

  /** Resolves when the session changes phase, ends or is heard again, and at `until` at the latest. */
  const phaseChange = (session: Session, until: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        session.waiters.delete(done);
        clock.clearTimeout(timer);
        resolve();
      };
      const timer = clock.setTimeout(done, Math.max(0, until - clock.now()));
      session.waiters.add(done);
    });

  const stops = createOwnerStops({
    now: clock.now,
    monotonic: clock.monotonic,
    ...(options.stopStore ? { store: options.stopStore } : {}),
  });

  /**
   * Lets go of everything when a session ends, gives way or fails halfway. "Watch off" goes first:
   * the helpers then drop what was asked before it, also a press that is acknowledged only later.
   * Letting go over what was pressed would complete the click, so the helper does that away from
   * it: on Windows when the release below arrives, on a Mac by itself at once, after which that
   * release does nothing. A Mac helper from before it did so still completes the click.
   */
  const cutInputs = (session: Session) => {
    void session.helper.request({ op: "watch", on: false }).catch(() => undefined);
    releaseHeldInputs(session);
    const goesOn = () => state.kind === "session" && state.session === session;
    if (!goesOn()) return;
    // Esc and the owner's hands count while it waits as well. Unheard, it may not go on.
    const unheard = (session.unheard = {});
    void session.helper.request({ op: "watch", on: true }).then(
      () => {
        // A later "watch off" has its own answer to wait for.
        if (session.unheard !== unheard) return;
        delete session.unheard;
        wake(session);
      },
      () => {
        if (goesOn()) endSession("helper_stopped");
      },
    );
  };

  /** Ends the current session (or pending approval) for `reason`. Returns the audit line. */
  function endSession(reason: SessionEndReason, report = true): HostControlAuditEntry | null {
    if (reason === "kill_switch") {
      blockedUntil = clock.now() + KILL_BLOCK_MS;
      options.onBlockedUntil?.(blockedUntil);
    }
    if (state.kind === "asking") {
      const { abort, owner } = state;
      abort.abort();
      state = { kind: "idle" };
      if (OWNER_STOPS.has(reason) && !owner.local) stops.remember(owner);
      return null;
    }
    if (state.kind !== "session") return null;
    const session = state.session;
    state = { kind: "idle" };
    if (session.owner.local) options.onLocalStop?.();
    session.confirming?.abort();
    session.hands.listings.clear();
    session.hands.installed.clear();
    session.hands.edited.clear();
    options.files?.clear();
    cutInputs(session);
    clock.clearTimeout(session.yielding?.timer);
    wake(session);
    clock.clearTimeout(session.timer);
    options.keepAwake?.(false);
    options.ui.hideBanner();
    // Written to disk at once, but only after the session has let go of the computer.
    if (OWNER_STOPS.has(reason) && !session.owner.local) stops.remember(session.owner);
    const line = entry("session_ended", {
      sessionId: session.id,
      threadId: session.owner.threadId,
      detail: reason,
    });
    if (report) options.onAudit(session.owner.environmentId, [line]);
    return line;
  }

  const revokeLocalTrust = () => {
    grant = null;
    if (
      (state.kind === "asking" && state.owner.local) ||
      (state.kind === "session" && state.session.owner.local)
    )
      endSession("stopped");
  };

  const currentGrant = () => {
    if (grant && !matchesIdentity(grant, options.localIdentity?.() ?? null)) revokeLocalTrust();
    return grant;
  };

  const validLocal = (local: LocalAuthorization) =>
    currentGrant() === local.grant && freshFocus(local, clock.now());

  const verifyFocus = async (
    started: HostHelper,
    local: LocalAuthorization,
    allowed: SessionApps,
  ) => {
    if (!validLocal(local)) return false;
    if (local.grant.path && (await options.executablePath?.(local.focus.pid)) !== local.grant.path)
      return false;
    const front = await started.request({ op: "frontmost" });
    const verdict = checkWindow(front, allowed, own);
    return verdict.ok && matchesFocus(local, verdict.app) && validLocal(local);
  };

  const pause = (input?: HelperInput["kind"]) => {
    const because = input ? "owner_input" : "owner";
    if (state.kind !== "session" || state.session.phase === "paused") return;
    const session = state.session;
    session.inverse = null;
    if (session.owner.local && options.onLocalStop) {
      endSession("stopped");
      return;
    }
    if (session.yielding) {
      finishYield(session);
      session.mustLook = true;
    }
    session.confirming?.abort();
    session.phase = "paused";
    session.epoch++;
    cutInputs(session);
    session.pausedBecause = because;
    session.pausedAt = clock.now();
    clock.clearTimeout(session.timer);
    session.timer = clock.setTimeout(
      () => endSession("expired"),
      session.owner.local ? Math.max(0, session.endsAt - clock.now()) : MAX_PAUSE_MS,
    );
    banner(session);
    options.onAudit(session.owner.environmentId, [
      entry("session_paused", {
        sessionId: session.id,
        threadId: session.owner.threadId,
        detail: input ? `owner_input:${input}` : because,
      }),
    ]);
    wake(session);
  };

  /** Closes the books on a yield: the owner's time is not the agent's, up to a limit. */
  const finishYield = (session: Session) => {
    const yielded = session.yielding;
    if (!yielded) return;
    clock.clearTimeout(yielded.timer);
    const credit = Math.min(clock.now() - yielded.since, session.yieldCredit);
    session.yieldCredit -= credit;
    session.endsAt += credit;
    delete session.yielding;
  };

  /** The owner took the mouse or keyboard: let go at once, and come back when they stop. */
  const yieldControl = (session: Session, input: HelperInput["kind"]) => {
    const now = clock.now();
    session.inputs++;
    session.movement = 0;
    const running = session.yielding;
    if (running) {
      clock.clearTimeout(running.timer);
      if (input !== "mouse") running.changed = true;
      running.timer = clock.setTimeout(() => void afterQuiet(session), OWNER_QUIET_MS);
      return;
    }
    const reported = now - session.lastYieldReport >= YIELD_AUDIT_EVERY_MS;
    session.phase = "yielding";
    session.pausedBecause = "owner_input";
    session.epoch++;
    session.inverse = null;
    // The helpers do not report scrolling, so the same window can show something else under an old
    // coordinate: every click after this needs a new picture.
    session.frame = null;
    session.pointerMoved = true;
    session.yielding = {
      since: now,
      // A half-finished action or a key let go early leaves a screen the agent has not seen.
      changed: input !== "mouse" || session.sent || session.releases.size > 0,
      timer: clock.setTimeout(() => void afterQuiet(session), OWNER_QUIET_MS),
      reported,
    };
    // The helpers stop by themselves for a click or a key, but not always for the mouse alone.
    if (session.sent || session.releases.size > 0) cutInputs(session);
    clock.clearTimeout(session.timer);
    session.timer = clock.setTimeout(() => endSession("expired"), MAX_PAUSE_MS);
    banner(session);
    if (!reported) return;
    session.lastYieldReport = now;
    options.onAudit(session.owner.environmentId, [
      entry("session_paused", {
        sessionId: session.id,
        threadId: session.owner.threadId,
        detail: `owner_input:${input}`,
      }),
    ]);
  };

  /** The owner has been quiet: look at what is in front before taking control back. */
  const afterQuiet = async (session: Session) => {
    const inputs = session.inputs;
    const front = await getHelper()
      .then((started) => started.request({ op: "frontmost" }))
      .catch(() => null);
    const yielded = session.yielding;
    // Ended, paused, or the owner moved again meanwhile, which set its own timer.
    if (state.kind !== "session" || state.session !== session) return;
    if (!yielded || session.inputs !== inputs) return;
    if (!front) {
      yielded.timer = clock.setTimeout(() => void afterQuiet(session), OWNER_QUIET_MS);
      return;
    }
    const changed =
      yielded.changed ||
      !checkWindow(front, session.allowed, own).ok ||
      !sameWindow(session.front, frontWindow(front));
    finishYield(session);
    session.phase = "active";
    delete session.pausedBecause;
    session.movement = 0;
    if (changed) {
      controlGeneration++;
      session.mustLook = true;
      session.note = CHANGED_NOTE;
    }
    clock.clearTimeout(session.timer);
    session.timer = clock.setTimeout(
      () => endSession("expired"),
      Math.max(0, session.endsAt - clock.now()),
    );
    banner(session);
    if (yielded.reported)
      options.onAudit(session.owner.environmentId, [
        entry("session_resumed", { sessionId: session.id, threadId: session.owner.threadId }),
      ]);
    wake(session);
  };

  const resume = () => {
    if (state.kind !== "session" || state.session.phase !== "paused") return;
    const session = state.session;
    const now = clock.now();
    session.looksSince = ++controlGeneration;
    session.phase = "active";
    delete session.pausedBecause;
    if (!session.owner.local) session.endsAt += now - (session.pausedAt ?? now);
    delete session.pausedAt;
    clock.clearTimeout(session.timer);
    session.timer = clock.setTimeout(
      () => endSession("expired"),
      Math.max(0, session.endsAt - now),
    );
    session.movement = 0;
    // The screen changed while the owner had it: pointer actions need a fresh screenshot.
    session.frame = null;
    session.motionGraceUntil = now + RESUME_MOTION_GRACE_MS;
    session.note = RESUMED_NOTE;
    banner(session);
    options.onAudit(session.owner.environmentId, [
      entry("session_resumed", { sessionId: session.id, threadId: session.owner.threadId }),
    ]);
  };

  /** The owner's own mouse and keyboard: any of it takes over, Esc ends, the stop shortcut blocks. */
  function onOwnerInput(input: HelperInput) {
    if (state.kind !== "session") return;
    const session = state.session;
    // The Notepad trial has no agent waiting to come back, so it pauses until the owner resumes.
    const takeOver = (kind: HelperInput["kind"]) =>
      session.owner.local ? pause(kind) : yieldControl(session, kind);
    if (input.kind === "key" && input.key === "escape") {
      const stopShortcut =
        input.modifiers.includes("shift") &&
        (input.modifiers.includes("control") || input.modifiers.includes("meta"));
      if (stopShortcut) endSession("kill_switch");
      else if (input.modifiers.length === 0) endSession("escape");
      else if (session.confirming) return;
      else if (session.phase !== "paused") takeOver(input.kind);
      return;
    }
    // The owner is reading and answering the question. What they changed is checked after it.
    if (session.phase === "paused" || session.confirming) return;
    if (input.kind === "mouse") {
      const now = clock.now();
      if (now < session.motionGraceUntil) return;
      if (now - session.movementAt > MOVEMENT_WINDOW_MS) session.movement = 0;
      session.movementAt = now;
      session.movement += Math.hypot(input.dx, input.dy);
      const leavingApproval =
        !session.watchReady && !session.owner.local && now - session.startedAt < APPROVAL_DRIFT_MS;
      if (session.movement > (leavingApproval ? APPROVAL_DRIFT_DISTANCE : PAUSE_DISTANCE))
        takeOver("mouse");
      return;
    }
    takeOver(input.kind);
  }

  const ownerOf = (environmentId: EnvironmentId, request: HostComputerRequest): Owner => {
    const time = (text: string | undefined) => {
      const at = Date.parse(text ?? "");
      return Number.isNaN(at) ? null : at;
    };
    const sentAt = time(request.requester.sentAt);
    return {
      environmentId,
      threadId: request.requester.threadId,
      label: request.requester.label,
      byVoice: request.requester.byVoice === true,
      startedByOwner: isStartedByOwner(request.requester),
      ownerMessageAt: time(request.requester.ownerMessageAt),
      clockAhead: sentAt === null ? null : clock.now() - sentAt,
    };
  };

  const matchApps = (requested: ReadonlyArray<string>, running: ReadonlyArray<HelperApp>) =>
    requested.map((name) => {
      const lower = name.trim().toLowerCase();
      const app = running.find(
        (candidate) =>
          candidate.id.toLowerCase() === lower || candidate.name.toLowerCase() === lower,
      );
      return app ? { id: app.id, name: app.name } : { id: lower, name: name.trim() };
    });

  const listApps = async (withFront: boolean, withWindow: boolean): Promise<HostComputerResult> => {
    const started = await getHelper();
    const [{ apps }, front] = await Promise.all([
      started.request({ op: "apps" }),
      // Only an extra: the list stands without it.
      withFront ? started.request({ op: "frontmost" }).catch(() => null) : null,
    ]);
    const seen = new Set<string>();
    const listed = apps.flatMap((app) => {
      if (seen.has(app.id)) return [];
      seen.add(app.id);
      const category = blockedAppCategory(app, own);
      return category === null ? [{ id: app.id, name: app.name }] : [];
    });
    const frontApp = listed.some((app) => app.id === front?.app?.id) ? front?.app : undefined;
    if (!frontApp) return { _tag: "apps", apps: listed };
    const windows = withWindow
      ? await started
          .request({ op: "windows", appIds: [frontApp.id] })
          .then((answer) => answer.windows)
          .catch(() => [])
      : [];
    // Only the one that has the keyboard: a guess would name the wrong window.
    const window = windows.find((one) => one.pid === frontApp.pid && one.focused && !one.minimized);
    return {
      _tag: "apps",
      apps: listed,
      front: frontApp.id,
      ...(window ? { frontWindow: window.windowId } : {}),
    };
  };

  const startSession = async (
    owner: Owner,
    request: HostComputerRequest,
    action: Extract<HostComputerRequest["action"], { _tag: "start_session" }>,
    arrivedAt: number,
  ): Promise<{ result: HostComputerResult; audit: HostControlAuditEntry[] }> => {
    const audit: HostControlAuditEntry[] = [];
    if (blockedUntil > clock.now()) {
      return {
        result: unavailable(
          `The owner blocked control of this computer until ${new Date(blockedUntil).toISOString()}.`,
        ),
        audit,
      };
    }
    if (state.kind === "session" && sameOwner(state.session.owner, owner)) {
      return {
        result: mayUse(state.session, owner)
          ? sessionResult(owner, "You already have a session on this computer.")
          : refused(
              "busy",
              "This thread already has a session on this computer. A run the owner started can keep using it; any other run must end it with end_session and ask for its own.",
            ),
        audit,
      };
    }
    if (state.kind !== "idle") {
      return { result: refused("busy", "Another agent is using this computer."), audit };
    }
    if (options.questionOpen?.()) {
      return {
        result: refused(
          "busy",
          "The owner is answering another question on this computer. Try again in a moment.",
        ),
        audit,
      };
    }
    // Reserve the prompt before the first await. Lock, quit and Stop can cancel setup too.
    const abort = new AbortController();
    state = { kind: "asking", owner, abort };
    try {
      return await requestApproval(owner, request, action, abort, arrivedAt);
    } finally {
      // A cancelled request can finish after another request has taken its place.
      if (state.kind === "asking" && state.abort === abort) state = { kind: "idle" };
    }
  };

  const requestApproval = async (
    owner: Owner,
    request: HostComputerRequest,
    action: Extract<HostComputerRequest["action"], { _tag: "start_session" }>,
    abort: AbortController,
    arrivedAt: number,
  ): Promise<{ result: HostComputerResult; audit: HostControlAuditEntry[] }> => {
    const audit: HostControlAuditEntry[] = [];
    // The server counts from its request, so a slow helper takes from the same time.
    const timeLeft = () => arrivedAt + request.timeoutMs - clock.now();
    const tooLate = () => !owner.local && timeLeft() < START_REPLY_MARGIN_MS;
    const cancelled = () => ({
      result: refused("denied", "The control request was cancelled before approval."),
      audit,
    });
    const started = await getHelper();
    // A helper that has not said yet what it can do gets one more chance before the owner is asked.
    if (!owner.local && (options.offerTrust || options.trusted?.(owner.environmentId, "start")))
      await askHello(started);
    if (abort.signal.aborted) return cancelled();
    const permissions = await started.request({ op: "permissions" });
    if (abort.signal.aborted) return cancelled();
    const missing = [
      ...(permissions.accessibility ? [] : (["accessibility"] as const)),
      ...(permissions.screenRecording ? [] : (["screen-recording"] as const)),
    ];
    if (missing.length > 0) {
      options.ui.showPermissionHelp(missing);
      return {
        result: unavailable(
          "CodeWrench needs Accessibility and Screen Recording permission on this Mac. The owner was shown how to turn them on; try again after they have.",
        ),
        audit,
      };
    }
    const { apps: running } = await started.request({ op: "apps" });
    if (abort.signal.aborted) return cancelled();
    const local = owner.local;
    const matched = local
      ? running.filter((app) => matchesFocus(local, app))
      : matchApps(action.apps, running);
    if (
      local &&
      (matched.length !== 1 ||
        action.apps.length !== 1 ||
        action.apps[0] !== local.grant.appId ||
        matched.some((app) => blockedAppCategory(app, own) !== null))
    ) {
      return {
        result: refused("blocked_app", "Local trust requires the exact approved running app."),
        audit,
      };
    }
    const refusedApps: string[] = [];
    const allowedApps: { id: string; name: string }[] = [];
    let offerTerminals = false;
    for (const app of matched) {
      const category = blockedAppCategory(app, own);
      if (category !== null && isOptInCategory(category)) {
        offerTerminals = true;
        allowedApps.push(app);
      } else if (category !== null) {
        refusedApps.push(`${app.name} (${BLOCKED_CATEGORY_LABELS[category]})`);
      } else {
        allowedApps.push(app);
      }
    }
    if (allowedApps.length === 0) {
      return {
        result: refused(
          "blocked_app",
          `Agents may never control these apps: ${refusedApps.join(", ")}.`,
        ),
        audit,
      };
    }
    const minutes = local ? 1 : (action.minutes ?? HOST_COMPUTER_DEFAULT_SESSION_MINUTES);
    const requested = entry("session_requested", {
      threadId: owner.threadId,
      detail:
        `${minutes} min; apps: ${allowedApps.map((app) => app.name).join(", ")}; purpose: ${action.purpose}`.slice(
          0,
          500,
        ),
    });
    audit.push(requested);
    // Terminals keep their own checkbox, so asking for one always asks the owner.
    const covered = started === handsHelper && trustCovers(owner.environmentId, "start");
    const beyondTrust: WhyDespiteTrust | null = offerTerminals
      ? "terminal"
      : !owner.startedByOwner
        ? "background_agent"
        : owner.ownerMessageAt === null || owner.clockAhead === null
          ? "old_server"
          : !stops.wroteSince(owner)
            ? "stopped"
            : null;
    /** Started on saved trust, without a question. */
    const unasked = !local && covered && beyondTrust === null;
    // Trust is offered only for a request that it would have covered.
    const offered =
      local || covered ? null : (beyondTrust ?? options.offerTrust?.(owner.environmentId) ?? null);
    const whyNoAlways: WhyNoAlways | null =
      typeof offered === "string"
        ? offered
        : offered === null
          ? null
          : started !== handsHelper
            ? "no_answer"
            : stops.wroteSinceDecline(owner)
              ? null
              : "declined";
    const offer = typeof offered === "object" && whyNoAlways === null ? offered : null;
    let answer: ApprovalAnswer;
    if (unasked) {
      answer = { allowed: true, allowTerminals: false };
    } else if (local) {
      answer = {
        allowed: await verifyFocus(started, local, {
          approved: approvedAppSet(allowedApps),
          allowTerminals: false,
        }),
        allowTerminals: false,
      };
    } else {
      // The dialog closes on its own before the server stops waiting for this answer.
      const askFor = timeLeft() - APPROVAL_REPLY_MARGIN_MS;
      if (askFor < 1_000) {
        audit.push(entry("session_denied", { threadId: owner.threadId, detail: "no time to ask" }));
        return {
          result: refused(
            "denied",
            "The computer controls took too long to start, so the owner was not asked. Try again.",
          ),
          audit,
        };
      }
      const giveUp = clock.setTimeout(() => abort.abort(), askFor);
      try {
        answer = await options.ui.askApproval({
          requesterLabel: owner.label,
          purpose: action.purpose,
          apps: allowedApps.map((app) => app.name),
          refusedApps,
          minutes,
          os: options.os,
          offerTerminals,
          always: offer && { label: offer.label, environmentId: offer.environmentId },
          whyNoAlways,
          whyDespiteTrust: covered ? beyondTrust : null,
          signal: abort.signal,
        });
        // A question that closed by itself is no answer.
        if (!answer.allowed && !abort.signal.aborted) stops.decline(owner);
      } catch {
        answer = { allowed: false, allowTerminals: false };
      } finally {
        clock.clearTimeout(giveUp);
      }
    }
    // A quit or the stop shortcut while the dialog was open already moved on.
    // So did the server when this computer slept meanwhile.
    const stillAsked = () =>
      state.kind === "asking" && state.abort === abort && !abort.signal.aborted && !tooLate();
    const noAnswer = () => {
      audit.push(entry("session_denied", { threadId: owner.threadId, detail: "no answer" }));
      return {
        result: refused("denied", "The owner did not answer the request to control this computer."),
        audit,
      };
    };
    const always = offer !== null && answer.allowed && answer.always === true;
    if (!stillAsked()) {
      if (always) options.ui.showTrustNotSaved("request_ended");
      return noAnswer();
    }
    if (!answer.allowed) {
      audit.push(entry("session_denied", { threadId: owner.threadId }));
      return {
        result: refused(
          "denied",
          local
            ? "Local focus or trust could not be verified."
            : "The owner declined control of this computer.",
        ),
        audit,
      };
    }
    const saved = always && (await offer.accept(stillAsked).catch(() => false));
    if (always && !stillAsked()) {
      if (!saved) options.ui.showTrustNotSaved("request_ended");
      return noAnswer();
    }
    // Turned off or locked again at once: nothing may start on it.
    if (saved && !trustCovers(owner.environmentId, "start")) return noAnswer();
    const trusted = unasked || saved;
    const kept = allowedApps.filter((app) => {
      const category = blockedAppCategory(app, own);
      return category === null || answer.allowTerminals;
    });
    const now = clock.now();
    const sessionId = randomId();
    const endsAt = now + minutes * 60_000;
    const session: Session = {
      id: sessionId,
      helper: started,
      approvedProcesses: running.filter((app) => kept.some((a) => a.id === app.id)),
      inverse: null,
      owner,
      apps: kept.map((app) => app.name),
      allowed: { approved: approvedAppSet(kept), allowTerminals: answer.allowTerminals },
      startedAt: now,
      releases: new Map(),
      endsAt,
      timer: clock.setTimeout(() => endSession("expired"), endsAt - now),
      watchReady: false,
      phase: "active",
      trusted,
      inputs: 0,
      epoch: 0,
      looksSince: ++controlGeneration,
      sent: false,
      helperStopped: false,
      mustLook: false,
      pointerMoved: false,
      front: null,
      yieldCredit: MAX_PAUSE_MS,
      lastYieldReport: Number.NEGATIVE_INFINITY,
      waiters: new Set(),
      motionGraceUntil: 0,
      note: null,
      confirming: null,
      hands: createHandsMemory(),
      heldPress: null,
      frame: null,
      movement: 0,
      movementAt: 0,
    };
    state = { kind: "session", session };
    options.keepAwake?.(true);
    audit.push(
      entry("session_approved", {
        sessionId,
        threadId: owner.threadId,
        detail:
          `${local ? "local trust; " : unasked ? "trusted computer; " : saved ? "always allow, trust turned on; " : always ? "always allow, trust not saved; " : ""}${minutes} min; apps: ${session.apps.join(", ")}${answer.allowTerminals ? "; terminals allowed" : ""}`.slice(
            0,
            500,
          ),
      }),
    );
    banner(session);
    if (always && !saved) options.ui.showTrustNotSaved("session_runs");
    try {
      await started.request({ op: "watch", on: true });
    } catch (error) {
      // Without the owner's input watch, Esc and the pause rule would not work: refuse to run.
      const ended =
        state.kind === "session" && state.session === session
          ? endSession("helper_stopped", false)
          : null;
      if (ended) audit.push(ended);
      return { result: unavailable(errorMessage(error)), audit };
    }
    // Keep the input watch live and watchReady false: no capture, activation or edit
    // may run or queue during handoff. Without a dialog there is no button to leave.
    if (
      !local &&
      !unasked &&
      state.kind === "session" &&
      state.session === session &&
      session.phase === "active"
    ) {
      const remaining = session.startedAt + APPROVAL_DRIFT_MS + APPROVAL_SETTLE_MS - clock.now();
      if (remaining > 0) await clock.sleep(remaining);
      if (clock.now() - session.movementAt >= APPROVAL_SETTLE_MS) session.movement = 0;
    }
    if (state.kind !== "session" || state.session !== session) {
      return { result: refused("denied", "Control ended while starting the session."), audit };
    }
    if (local) {
      const verified = await verifyFocus(started, local, session.allowed).catch(() => false);
      if (state.kind !== "session" || state.session !== session) return cancelled();
      if (!verified) {
        const ended = endSession("stopped", false);
        if (ended) audit.push(ended);
        return cancelled();
      }
    }
    if (tooLate()) {
      const ended = endSession("expired", false);
      if (ended) audit.push(ended);
      return {
        result: refused("denied", "The session took too long to start. Try again."),
        audit,
      };
    }
    session.watchReady = true;
    return {
      result: sessionResult(
        owner,
        `${unasked ? "Started on the owner's saved trust" : "Approved"} for ${minutes} minute${minutes === 1 ? "" : "s"}. Take a screenshot to see the approved apps; everything else shows black.${always && !saved ? " Always Allow could not be saved, so the owner is asked again next time." : ""}${unasked && refusedApps.length > 0 ? ` Left out, because agents may never control them: ${refusedApps.join(", ")}.` : ""}`,
      ),
      audit,
    };
  };

  const sha256 = (base64: string) =>
    NodeCrypto.createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");

  const runStep = async (started: HostHelper, session: Session, step: ActionStep) => {
    if (step.type === "wait") return clock.sleep(step.ms);
    const event = step.event;
    const id =
      event.type === "key"
        ? `key:${event.key}`
        : event.type === "button"
          ? `button:${event.button}`
          : null;
    // A normal release already in flight must not be sent twice.
    if (id && "action" in event && event.action === "up") session.releases.delete(id);
    const letGoLater = () => {
      if (!id || !("action" in event) || event.action !== "down") return;
      // Release a drag at the cursor, never at the intended destination.
      session.releases.set(id, () =>
        started.request({
          op: "input",
          event:
            event.type === "key"
              ? { ...event, action: "up" }
              : { type: "button", button: event.button, action: "up" },
        }),
      );
    };
    try {
      await started.request({ op: "input", event }, 15_000);
    } catch (error) {
      if (mayHaveHappened(error)) letGoLater();
      throw error;
    }
    letGoLater();
  };

  type Arrival = {
    readonly generation: number;
    readonly at: number;
    readonly timeoutMs: number;
    readonly askFirst: boolean;
  };

  /**
   * The owner's own yes to one action. Saved trust is not asked and does not answer. No answer,
   * no time left, Esc, Stop and the end of the session are all a no.
   */
  const confirmWithOwner = async (
    session: Session,
    arrived: Arrival,
    question: HandsQuestion,
  ): Promise<boolean> => {
    const left = arrived.at + arrived.timeoutMs - CONFIRM_REPLY_MARGIN_MS - clock.now();
    if (left < CONFIRM_MIN_MS) return false;
    const abort = new AbortController();
    session.confirming = abort;
    const closed = new Promise<boolean>((resolve) =>
      abort.signal.addEventListener("abort", () => resolve(false), { once: true }),
    );
    const timer = clock.setTimeout(() => abort.abort(), left);
    try {
      const answer = options.ui.askConfirm({
        ...question,
        requesterLabel: session.owner.label,
        os: options.os,
        signal: abort.signal,
      });
      const yes = await Promise.race([answer.catch(() => false), closed]);
      if (!abort.signal.aborted) await clock.sleep(CONFIRM_SETTLE_MS);
      return yes && !abort.signal.aborted;
    } finally {
      clock.clearTimeout(timer);
      session.confirming = null;
      session.movement = 0;
      session.motionGraceUntil = clock.now() + CONFIRM_MOTION_GRACE_MS;
    }
  };

  /** Runs one screen action inside the agent's own active session. */
  const runAction = async (
    owner: Owner,
    action: ComputerAction | HostComputerSemanticAction | HostHandsAction,
    arrived: Arrival,
  ): Promise<{ result: HostComputerResult; audit: HostControlAuditEntry[] }> => {
    if (state.kind !== "session") {
      return {
        result: refused(
          "session_required",
          "Start a session first with start_session: the owner approves it on this computer.",
        ),
        audit: [],
      };
    }
    const session = state.session;
    if (!sameOwner(session.owner, owner)) {
      return { result: refused("busy", "Another agent is using this computer."), audit: [] };
    }
    if (!mayUse(session, owner)) {
      return {
        result: refused(
          "session_required",
          "The session in this thread belongs to the owner's own request. Ask for your own: end it with end_session, then start_session.",
        ),
        audit: [],
      };
    }
    const base = { sessionId: session.id, threadId: owner.threadId, action: action._tag };
    const refuse = (reason: ComputerActionRefusal, message: string, app?: string) => ({
      result: refused(reason, message),
      audit: [
        entry("action_refused", {
          ...base,
          detail: message.slice(0, 500),
          ...(app ? { app } : {}),
        }),
      ],
    });
    const looks = isLook(action);
    // Wait for the owner to finish and to be heard, but never past the time the agent is still listening.
    const until = arrived.at + Math.min(YIELD_WAIT_MS, arrived.timeoutMs / 2);
    const waits = () =>
      state.kind === "session" &&
      state.session === session &&
      (session.phase === "yielding" || (session.phase === "active" && session.unheard));
    while (waits()) {
      if (clock.now() >= until) {
        if (session.phase === "active")
          return refuse("busy", "The input watch is still starting. Nothing was sent.");
        return refuse(
          "human_in_control",
          "The owner is using the computer. Nothing was sent. Control comes back by itself when they stop: check session_status before trying again.",
        );
      }
      await phaseChange(session, until);
    }
    if (state.kind !== "session" || state.session !== session)
      return refuse("session_required", "Control ended while this waited. Nothing was sent.");
    if (clock.now() >= arrived.at + arrived.timeoutMs)
      return refuse("busy", "This waited too long for its turn. Nothing was sent.");
    if (session.phase === "paused") {
      return session.pausedBecause === "owner_input"
        ? refuse(
            "human_in_control",
            "The owner is using the computer, so the session is paused until they resume it. Check session_status; do not retry in a loop.",
          )
        : refuse("session_paused", "The owner paused this session.");
    }
    const local = owner.local;
    const { epoch } = session;
    const interrupted = () =>
      state.kind !== "session" ||
      state.session !== session ||
      session.epoch !== epoch ||
      session.phase !== "active" ||
      (looks
        ? arrived.generation < session.looksSince
        : arrived.generation !== controlGeneration || session.mustLook) ||
      (local !== undefined && (!validLocal(local) || clock.now() >= session.endsAt));
    /** Lets go of what this session still holds down, without completing a click. */
    const dropHeld = () => {
      if (session.releases.size === 0) return;
      const goesOn =
        state.kind === "session" && state.session === session && session.epoch === epoch;
      if (goesOn) cutInputs(session);
      // "Watch off" went out when it ended or gave way. A second one could leave a later session unheard.
      // Actions run one at a time, so nothing held here is a newer one's.
      else releaseHeldInputs(session);
    };
    let saidYes = false;
    /** The request came with `askFirst`, and the owner has not said yes to any of it yet. */
    const mustAsk = () => arrived.askFirst && !saidYes;
    const confirm = async (question: HandsQuestion) => {
      const yes = await confirmWithOwner(session, arrived, question);
      saidYes ||= yes;
      return yes;
    };
    /** Every way to act has asked by now. One that has not does nothing. */
    const notAsked = () =>
      refuse(
        "invalid_action",
        "The owner could not be asked about this first, so nothing was sent.",
      );
    let sent = false;
    /** Call right before input goes out: from here an interruption leaves the outcome open. */
    const sending = () => {
      sent = true;
      session.sent = true;
    };
    const interruptedReply = () => {
      // Nobody took over: the server has to file this as an unknown outcome.
      if (sent && session.helperStopped) return refuse("not_available", UNCERTAIN);
      if (!sent) {
        return refuse(
          "human_in_control",
          "Control changed before this action ran. Nothing was sent. The screen may be different: take a new screenshot first.",
        );
      }
      const reply = refuse(
        "human_in_control",
        "Uncertain: control changed during this action, so it may have partly happened. It will not be repeated. Take a screenshot and check before continuing.",
      );
      return { ...reply, result: { ...reply.result, uncertain: true as const } };
    };
    if (interrupted()) return interruptedReply();
    /**
     * Asks the owner about an app command, a click or a key: one that would send, pay, delete or
     * publish, or may, or one that came with `askFirst`. The dialog had the front, so the app gets
     * it back. Null when they said yes.
     */
    const askAbout = async (
      helper: HostHelper,
      press: Pick<HandsQuestion, "kind" | "subject">,
      page: Pick<OpenPage, "app" | "title" | "address">,
    ) => {
      if (session.releases.size > 0) {
        return refuse("invalid_action", "Let go of the held button or key first.", page.app.name);
      }
      const yes = await confirm({
        kind: press.kind,
        subject: press.subject,
        app: page.app.name,
        ...((page.address ?? page.title) ? { page: page.address ?? page.title ?? "" } : {}),
      });
      if (interrupted()) return interruptedReply();
      if (!yes) {
        return refuse(
          "denied",
          "The owner did not say yes to this. Nothing was sent. Do not ask again unless they tell you to.",
          page.app.name,
        );
      }
      await helper.request({ op: "activateApp", pid: page.app.pid, appId: page.app.id });
      return interrupted() ? interruptedReply() : null;
    };
    const pageMoved = () =>
      refuse(
        "blocked_app",
        "The page changed while it was checked, so nothing was sent. Take a new screenshot first.",
      );
    /** Remembers the window in front, to compare with after the owner has used the computer. */
    const seeFront = (window: HelperWindowInfo | null) => {
      session.front = window ? frontWindow(window) : null;
    };
    /** On a helper that can read it, a page is judged by its real address. */
    const rulesFor = (running: HostHelper): PageRules | null =>
      local || running !== handsHelper
        ? null
        : {
            helper: running,
            os: options.os,
            allowed: session.allowed,
            own,
            ownHosts: options.ownHosts?.() ?? [],
          };
    if (isHostHandsAction(action) && action._tag !== "capture_display") {
      const running = await getHelper();
      if (interrupted()) return interruptedReply();
      const rules = rulesFor(running);
      if (!rules || !options.files) {
        const message = `This app cannot do ${action._tag} yet.`;
        return { ...refuse("not_available", message), result: unavailable(message) };
      }
      // Another window may be in front after these, so old coordinates mean nothing.
      if (
        action._tag === "focus_window" ||
        action._tag === "launch_app" ||
        action._tag === "open_target"
      ) {
        session.frame = null;
      }
      try {
        const { result, audit } = await runHandsAction(
          {
            ...rules,
            os: options.os,
            memory: session.hands,
            files: options.files,
            interrupted,
            sending,
            timeLeft: () => arrived.at + arrived.timeoutMs - clock.now(),
            confirm,
            mustAsk,
            runStep: (step) => runStep(running, session, step),
          },
          action,
        );
        if (!looks) {
          const front = await running.request({ op: "frontmost" }).catch(() => null);
          if (interrupted()) return interruptedReply();
          seeFront(front);
        }
        const { refused: isRefused, ...fields } = audit;
        return {
          result,
          audit: [entry(isRefused ? "action_refused" : "action", { ...base, ...fields })],
        };
      } catch (error) {
        if (error instanceof HandsInterrupted) return interruptedReply();
        throw error;
      }
    }
    if (
      action._tag === "activate_app" ||
      action._tag === "replace_focused_text" ||
      action._tag === "undo_focused_edit"
    ) {
      session.frame = null;
      const helper = await getHelper();
      if (interrupted()) return interruptedReply();
      if (
        local &&
        (action._tag === "activate_app" || !(await verifyFocus(helper, local, session.allowed)))
      )
        return refuse("blocked_app", "Trusted actions require the approved foreground app.");
      const rules = rulesFor(helper);
      if (rules && action._tag !== "activate_app") {
        const front = await helper.request({ op: "frontmost" });
        const page = await judgeFront(rules, front);
        if (interrupted()) return interruptedReply();
        if (!page.ok) {
          return refuse(page.unread ? "busy" : "blocked_app", page.reason, front.app?.name);
        }
      }
      if (mustAsk()) {
        const app = session.approvedProcesses.find(({ id }) => id === action.appId);
        const before =
          action._tag === "activate_app" ? null : await helper.request({ op: "frontmost" });
        if (interrupted()) return interruptedReply();
        const isReady = (window: HelperWindowInfo) =>
          window.app?.pid === app?.pid && checkWindow(window, session.allowed, own).ok;
        if (!app || !isAppAllowed(app, session.allowed, own) || (before && !isReady(before))) {
          return refuse(
            "invalid_action",
            "The app or window could not be verified. Do not retry automatically.",
          );
        }
        const declined = await askAbout(
          helper,
          { kind: "asked", subject: stepWords(action) },
          { app, title: before?.title ?? null, address: null },
        );
        if (declined) return declined;
        if (before) {
          const now = await helper.request({ op: "frontmost" });
          const page = rules ? await judgeFront(rules, now) : null;
          if (interrupted()) return interruptedReply();
          if (!isReady(now) || now.title !== before.title || page?.ok === false) return pageMoved();
        }
      }
      if (mustAsk()) return notAsked();
      sending();
      const outcome = await performSemanticAction(
        helper,
        session,
        action,
        options.os,
        own,
        () => interrupted() || clock.now() >= session.endsAt,
        local?.focus.target,
      ).catch(() => "unverified" as const);
      if (interrupted()) return interruptedReply();
      if (!local) {
        const front = await helper.request({ op: "frontmost" }).catch(() => null);
        if (interrupted()) return interruptedReply();
        seeFront(front);
      }
      if (outcome !== "done") {
        const message =
          typeof outcome === "object"
            ? outcome.fieldFailure + " No edit was sent to the field."
            : {
                unverified: "The app, window or expected content could not be verified.",
                uncertain: "The document may have changed. Verify its contents before continuing.",
              }[outcome];
        return refuse(
          outcome === "uncertain" ? "not_available" : "invalid_action",
          message + " Do not retry automatically.",
        );
      }
      return { result: { _tag: "done" }, audit: [entry("action", base)] };
    }
    const plan: ActionPlan =
      action._tag === "capture_display"
        ? { kind: "screenshot" }
        : planAction(action, session.frame, options.os);
    if (plan.kind === "invalid") return refuse("invalid_action", plan.message);
    if (session.pointerMoved && plan.kind === "pointer" && plan.targets.includes("cursor")) {
      return refuse(
        "human_in_control",
        "The owner moved the pointer. Nothing was sent. Take a new screenshot first.",
      );
    }
    const started = await getHelper();
    if (interrupted()) return interruptedReply();
    const rules = rulesFor(started);

    const focusLost = () => {
      dropHeld();
      session.frame = null;
      return refuse("blocked_app", "Local focus or trust changed. Verify the approved app again.");
    };
    if (
      local &&
      (plan.kind === "cursor" || plan.kind === "wait") &&
      (!(await verifyFocus(started, local, session.allowed)) || interrupted())
    )
      return focusLost();

    if (plan.kind === "wait") {
      await clock.sleep(plan.ms);
      if (interrupted()) return interruptedReply();
      return { result: { _tag: "done" }, audit: [entry("action", base)] };
    }
    if (plan.kind === "cursor") {
      const cursor = await started.request({ op: "cursor" });
      if (interrupted()) return interruptedReply();
      const frame = session.frame;
      return {
        result: { _tag: "done", ...(frame ? { cursor: toImage(cursor, frame) } : {}) },
        audit: [entry("action", base)],
      };
    }
    if (plan.kind === "screenshot") {
      // Only the approved apps' windows are drawn; apps approved by name are found again by id.
      const { apps: running } = await started.request({ op: "apps" });
      if (interrupted()) return interruptedReply();
      // Capture is keyed by id alone. Refuse ambiguous ids, including case variants.
      const safeCapture = (authorization: LocalAuthorization, apps: readonly HelperApp[]) => {
        const candidates = apps.filter(
          (app) => app.id.toLowerCase() === authorization.grant.appId.toLowerCase(),
        );
        const [candidate] = candidates;
        return (
          candidates.length === 1 &&
          candidate !== undefined &&
          matchesFocus(authorization, candidate) &&
          isAppAllowed(candidate, session.allowed, own)
        );
      };
      if (
        local &&
        (!safeCapture(local, running) ||
          !(await verifyFocus(started, local, session.allowed)) ||
          interrupted())
      )
        return focusLost();
      // Read first: a window that comes forward during the capture then counts as a change.
      const front =
        local || plan.region ? null : await started.request({ op: "frontmost" }).catch(() => null);
      if (interrupted()) return interruptedReply();
      const appIds = local
        ? [local.grant.appId]
        : running.filter((app) => isAppAllowed(app, session.allowed, own)).map((app) => app.id);
      // A closer look stays on the screen the last picture was of.
      const displayId =
        action._tag === "capture_display"
          ? action.displayId
          : plan.region
            ? session.frame?.displayId
            : undefined;
      const shot = await started.request(
        {
          op: "capture",
          appIds,
          maxWidth: SCREENSHOT_MAX_WIDTH,
          maxHeight: SCREENSHOT_MAX_HEIGHT,
          ...(plan.region ? { region: plan.region } : {}),
          ...(displayId === undefined ? {} : { displayId }),
        },
        20_000,
      );
      if (interrupted()) return interruptedReply();
      if (local) {
        const after = await started.request({ op: "apps" });
        if (
          !safeCapture(local, after.apps) ||
          !(await verifyFocus(started, local, session.allowed)) ||
          interrupted()
        )
          return focusLost();
      }
      if (!plan.region) {
        session.frame = {
          width: shot.width,
          height: shot.height,
          screenWidth: shot.screenWidth,
          screenHeight: shot.screenHeight,
          ...(displayId === undefined ? {} : { displayId }),
          ...(shot.screenX === undefined ? {} : { screenX: shot.screenX }),
          ...(shot.screenY === undefined ? {} : { screenY: shot.screenY }),
        };
        session.pointerMoved = false;
        if (!local) seeFront(front);
        if (session.mustLook) {
          session.mustLook = false;
          // Whatever was decided before this picture was decided without it.
          controlGeneration++;
        }
      }
      return {
        result: {
          _tag: "done",
          screenshot: {
            mimeType: shot.mimeType,
            dataBase64: shot.dataBase64,
            width: shot.width,
            height: shot.height,
          },
        },
        audit: [entry("action", { ...base, screenshotSha256: sha256(shot.dataBase64) })],
      };
    }

    // Input: check where it lands before anything is sent.
    let auditPoint: { x: number; y: number } | undefined;
    let auditApp: string | undefined;
    const judge = async (
      window: HelperWindowInfo,
      point: { readonly x: number; readonly y: number } | null,
    ): Promise<PageVerdict> => {
      if (rules) return point ? judgeAt(rules, window, point) : judgeFront(rules, window);
      const verdict = checkWindow(window, session.allowed, own);
      return verdict.ok
        ? { ...verdict, title: window.title, address: null, windowIds: [], sure: false }
        : verdict;
    };
    /** Where the pointer goes, as last checked. */
    let pages: Array<OpenPage & { readonly x: number; readonly y: number }> = [];
    const checkTargets = async () => {
      if (plan.kind !== "pointer") return null;
      pages = [];
      for (const target of plan.targets) {
        const point = target === "cursor" ? await started.request({ op: "cursor" }) : target;
        const window = await started.request({ op: "windowAt", x: point.x, y: point.y });
        const verdict = await judge(window, point);
        if (local && (!verdict.ok || !matchesFocus(local, verdict.app) || interrupted()))
          return focusLost();
        if (!verdict.ok) {
          return refuse(verdict.unread ? "busy" : "blocked_app", verdict.reason, window.app?.name);
        }
        auditPoint ??= point;
        auditApp ??= verdict.app.name;
        pages.push({ ...verdict, x: point.x, y: point.y });
      }
      return null;
    };
    const isSamePage = (left: OpenPage, right: OpenPage | undefined) =>
      right !== undefined &&
      left.app.pid === right.app.pid &&
      left.title === right.title &&
      left.address === right.address;
    /** Looks again at where the pointer goes. Null when all of it is still as it was. */
    const recheck = async (before: typeof pages) => {
      const failure = await checkTargets();
      if (interrupted()) return interruptedReply();
      if (failure) return failure;
      const isSame = before.every((page, index) => {
        const now = pages[index];
        return isSamePage(page, now) && now?.x === page.x && now.y === page.y;
      });
      return isSame ? null : pageMoved();
    };
    /** Whether the keyboard is still on the page that was judged. Null when it is. */
    const recheckFront = async (page: OpenPage) => {
      const now = await judge(await started.request({ op: "frontmost" }), null);
      if (interrupted()) return interruptedReply();
      return now.ok && isSamePage(page, now) ? null : pageMoved();
    };
    /** The question an action gets only because it came with `askFirst`. */
    const asked = async (targets: typeof pages = [], looks?: Looks) => ({
      kind: "asked" as const,
      subject: stepWords(action, "", await placesOf(rules, targets, looks)),
    });
    /** A question about a click on what nobody could judge or name says where the click goes. */
    const placed = async (
      found: PressOnPage,
      targets: typeof pages,
      looks: Looks,
    ): Promise<PressOnPage> =>
      found.press.key.endsWith("|unknown") || found.press.subject.trim() === ""
        ? { ...found, press: { ...found.press, subject: (await asked(targets, looks)).subject } }
        : found;
    /** The owner's hand moved the pointer to the dialog, so it goes back to where it was. */
    const pointBack = async ({ x, y }: { readonly x: number; readonly y: number }) => {
      if (plan.kind !== "pointer" || !plan.targets.includes("cursor")) return;
      await started.request({ op: "input", event: { type: "move", x, y } });
    };
    if (!local && plan.kind === "pointer") {
      const failure = await checkTargets();
      if (failure) return failure;
      if (
        rules &&
        plan.steps.some((step) => step.type === "input" && step.event.type === "button")
      ) {
        const before = pages;
        if (
          options.os === "mac" &&
          session.releases.size === 0 &&
          action._tag !== "left_mouse_up"
        ) {
          const wasBehind = await bringForward(rules, before[0]!);
          if (interrupted()) return interruptedReply();
          const moved = wasBehind ? await recheck(before) : null;
          if (moved) return moved;
        }
        const looks: Looks = new Map();
        const opens = action._tag === "double_click" || action._tag === "triple_click";
        const found = await pressUnderPointer(rules, before, looks, opens);
        if (interrupted()) return interruptedReply();
        if (found?.press.blocked) {
          return refuse("blocked_app", leadsToBlocked(found.press.blocked), found.page.app.name);
        }
        const isRelease = action._tag === "left_mouse_up";
        const question = found
          ? isRelease
            ? null
            : await placed(found, before, looks)
          : mustAsk()
            ? { press: await asked(before, looks), page: before[0]! }
            : null;
        if (interrupted()) return interruptedReply();
        if (found && isRelease) {
          // The button is already down, so there is no time to ask.
          if (found.press.key !== session.heldPress) {
            return refuse(
              "invalid_action",
              "Letting go here may send, pay, delete or publish something. Move back to where you pressed and let go there, or use left_click_drag.",
              found.page.app.name,
            );
          }
        } else if (question) {
          const declined = await askAbout(started, question.press, question.page);
          if (declined) return declined;
          await pointBack(before[0]!);
          const again = await pressUnderPointer(rules, before, new Map(), opens);
          if (interrupted()) return interruptedReply();
          // A plain step that has become a risky one was not what the owner was asked about.
          if (again && again.press.key !== found?.press.key) return pageMoved();
          if (found && !again && !found.press.key.endsWith("|unknown")) return pageMoved();
        }
        const moved = await recheck(before);
        if (moved) return moved;
        if (action._tag === "left_mouse_down") session.heldPress = found?.press.key ?? null;
      } else if (mustAsk()) {
        const before = pages;
        const press = await asked(before);
        if (interrupted()) return interruptedReply();
        const declined = await askAbout(started, press, before[0]!);
        if (declined) return declined;
        await pointBack(before[0]!);
        const moved = await recheck(before);
        if (moved) return moved;
      }
    }
    /** A click, key or text of this action went through. Moving the pointer changes nothing. */
    let delivered = false;
    const failed = (error: unknown) => {
      dropHeld();
      if (interrupted()) return interruptedReply();
      if (delivered || (sent && mayHaveHappened(error))) return refuse("not_available", UNCERTAIN);
      return errorReply(error, true);
    };
    /**
     * Stops before the next part. What went before it is there already, so the answer is an
     * uncertain one, which the server keeps: a repeat would type that part again.
     */
    const stop = (reason: ComputerActionRefusal, message: string, app?: string) =>
      delivered
        ? refuse(
            "not_available",
            `${message} The rest was not sent. Check the partial text before continuing.`,
            app,
          )
        : refuse(reason, message, app);
    /** What the keyboard was on when this action's keys were checked, and what the owner allowed. */
    let typing: { page: OpenPage; focus: Focus | null; allowed: string | null } | null = null;
    let keyboardTarget: HelperApp | undefined;
    for (const step of plan.steps) {
      if (interrupted()) return interruptedReply();
      // Recheck focus for each text chunk. Never redirect the rest to a second approved app.
      if (local && step.type === "input") {
        try {
          if (!(await verifyFocus(started, local, session.allowed)) || interrupted()) {
            const lost = focusLost();
            return delivered ? refuse("not_available", UNCERTAIN) : lost;
          }
          if (plan.kind === "pointer") {
            const failure = await checkTargets();
            if (failure) return delivered ? refuse("not_available", UNCERTAIN) : failure;
            if (interrupted()) return interruptedReply();
          }
          auditApp ??= local.grant.appId;
        } catch (error) {
          return failed(error);
        }
      } else if (
        !local &&
        plan.kind === "keyboard" &&
        (!keyboardTarget || action._tag === "type")
      ) {
        let front: HelperWindowInfo;
        try {
          front = await started.request({ op: "frontmost" });
        } catch (error) {
          return failed(error);
        }
        if (interrupted()) return interruptedReply();
        const verdict = await judge(front, null);
        if (interrupted()) return interruptedReply();
        if (!verdict.ok && verdict.unread) {
          return stop(
            "busy",
            delivered ? "The page's address could not be read during typing." : verdict.reason,
            front.app?.name,
          );
        }
        if (!verdict.ok) {
          return stop(
            "blocked_app",
            `${verdict.reason} Keys go to the app in front; click into an approved app first.`,
            front.app?.name,
          );
        }
        if (
          keyboardTarget &&
          (keyboardTarget.pid !== verdict.app.pid || keyboardTarget.id !== verdict.app.id)
        ) {
          return stop("blocked_app", "The front app changed during typing.", verdict.app.name);
        }
        if (rules && !typing) {
          const keys = keysPressed(plan.steps, options.os);
          const edited = pageKey(verdict.app, verdict.address);
          const leaves =
            edited !== null &&
            session.hands.edited.has(edited) &&
            leavesPage(plan.steps, options.os);
          if (leaves === true || (leaves && !(await isInText(rules, verdict)))) {
            if (interrupted()) return interruptedReply();
            const subject = action._tag === "key" || action._tag === "hold_key" ? action.combo : "";
            const declined = await askAbout(started, { kind: "discard", subject }, verdict);
            if (declined) return declined;
            const moved = await recheckFront(verdict);
            if (moved) return moved;
            session.hands.edited.delete(edited!);
          }
          let focus: Focus | null = null;
          let allowed: string | null = null;
          if (canPress(keys, verdict.address, isFileManager(verdict.app))) {
            const found = await pressOfKeyboard(rules, verdict, keys);
            if (interrupted()) return interruptedReply();
            if (found.press?.blocked) {
              return refuse("blocked_app", leadsToBlocked(found.press.blocked), verdict.app.name);
            }
            ({ focus } = found);
            if (found.press) {
              const declined = await askAbout(started, found.press, verdict);
              if (declined) return declined;
              allowed = found.press.key;
              const again = await pressOfKeyboard(rules, verdict, keys);
              if (interrupted()) return interruptedReply();
              if (again.press ? again.press.key !== allowed : !allowed.endsWith("|unknown")) {
                return pageMoved();
              }
              ({ focus } = again);
            } else if (mustAsk()) {
              const declined = await askAbout(started, await asked(), verdict);
              if (declined) return declined;
              const again = await pressOfKeyboard(rules, verdict, keys);
              if (interrupted()) return interruptedReply();
              if (again.press) return pageMoved();
              ({ focus } = again);
            }
            const moved = await recheckFront(verdict);
            if (moved) return moved;
          }
          typing = { page: verdict, focus, allowed };
        } else if (rules && typing) {
          // The first part was judged for the whole text, as long as it still goes to the same place.
          const samePage: boolean = verdict.address === typing.page.address;
          const keys = keysPressed([step], options.os);
          if (canPress(keys, verdict.address, isFileManager(verdict.app))) {
            const same = samePage && (!typing.focus || (await isStillFocused(rules, typing.focus)));
            if (!same) {
              const { press, focus } = await pressOfKeyboard(rules, verdict, keys);
              if (press && !(samePage && press.key === typing.allowed)) {
                return stop(
                  "blocked_app",
                  "The page changed during typing, and the next part may send, pay, delete or publish something.",
                  verdict.app.name,
                );
              }
              typing = { page: verdict, focus, allowed: samePage ? typing.allowed : null };
            }
            if (interrupted()) return interruptedReply();
          }
        }
        // Keys that press nothing, or a helper that cannot tell.
        if (mustAsk()) {
          const declined = await askAbout(started, await asked(), verdict);
          if (declined) return declined;
          const moved = await recheckFront(verdict);
          if (moved) return moved;
        }
        keyboardTarget = verdict.app;
        auditApp = verdict.app.name;
      }
      if (step.type === "input") {
        if (mustAsk()) return notAsked();
        sending();
      }
      if (typing) {
        const { page, focus } = typing;
        const writes = changesText(step, options.os);
        const key = pageKey(page.app, page.address);
        // A lone key is a shortcut on many pages, so it counts only where a field is known.
        if (key && writes && (focus ? isTypedInto(focus.element) : writes === true)) {
          session.hands.edited.add(key);
        }
      }
      try {
        await runStep(started, session, step);
        delivered ||= step.type === "input" && step.event.type !== "move";
      } catch (error) {
        return failed(error);
      }
      // The helper may report takeover before acknowledging a press.
      if (interrupted()) {
        dropHeld();
        return interruptedReply();
      }
    }
    const front = await started.request({ op: "frontmost" }).catch(() => null);
    if (interrupted()) return interruptedReply();
    seeFront(front);
    const detail =
      action._tag === "type"
        ? `sent ${action.text.length} characters`
        : action._tag === "key"
          ? action.combo
          : undefined;
    return {
      result: {
        _tag: "done",
        ...(front?.app && (!local || matchesFocus(local, front.app))
          ? { frontmostApp: front.app.name }
          : {}),
      },
      audit: [
        entry("action", {
          ...base,
          ...(auditPoint ? { x: auditPoint.x, y: auditPoint.y } : {}),
          ...(auditApp ? { app: auditApp } : {}),
          ...(detail ? { detail } : {}),
        }),
      ],
    };
  };

  /** The first successful reply after the owner had the computer says so. */
  const tellNote = (
    session: Session | null,
    reply: { result: HostComputerResult; audit: HostControlAuditEntry[] },
  ) => {
    const { result } = reply;
    if (!session?.note || (result._tag !== "done" && result._tag !== "acted")) return reply;
    // After a change the note belongs with the screenshot that shows it.
    if (session.mustLook) return reply;
    const { note } = session;
    session.note = null;
    const both = result.note ? `${note} ${result.note}`.slice(0, 500) : note;
    return { ...reply, result: { ...result, note: both } };
  };

  const handleUnsafe = async (
    environmentId: EnvironmentId,
    request: HostComputerRequest,
    local?: LocalAuthorization,
  ): Promise<HostComputerReply> => {
    const owner: Owner = { ...ownerOf(environmentId, request), ...(local ? { local } : {}) };
    stops.arrived(owner);
    const action = request.action;
    if (request.askFirst && (local || !canAskFirst(action))) {
      return {
        result: refused(
          "invalid_action",
          `${action._tag} cannot be asked about first. Nothing was sent.`,
        ),
        audit: [],
      };
    }
    switch (action._tag) {
      case "list_apps":
        return {
          result: await listApps(owner.byVoice, owner.byVoice && request.frontWindow === true),
          audit: [],
        };
      case "session_status":
        return {
          result: sessionResult(owner, "Current control session on this computer."),
          audit: [],
        };
      case "end_session": {
        // A request still on screen has no session yet, so only the owner's own word takes it back.
        const byOwner = request.ownerStop === true;
        // The owner's Stop is for all that goes on in the thread, whoever began it.
        const isTheirs = byOwner ? sameThread : sameOwner;
        if (byOwner && state.kind === "asking" && isTheirs(state.owner, owner)) {
          endSession("stopped", false);
          return { result: sessionResult(owner, "Control request withdrawn."), audit: [] };
        }
        if (state.kind === "session" && isTheirs(state.session.owner, owner)) {
          const ended = endSession(byOwner ? "stopped" : "agent", false);
          return { result: sessionResult(owner, "Session ended."), audit: ended ? [ended] : [] };
        }
        return { result: sessionResult(owner, "You have no session on this computer."), audit: [] };
      }
      case "start_session":
        return startSession(owner, request, action, clock.now());
      default: {
        const arrived = {
          generation: controlGeneration,
          at: clock.now(),
          timeoutMs: request.timeoutMs,
          askFirst: request.askFirst === true,
        };
        // The server only sends these to an app that says it can do them.
        if (isHostHandsAction(action) && (local || !(await canUseHands()))) {
          return {
            result: unavailable(`This app cannot do ${action._tag} yet.`),
            audit: [],
          };
        }
        // Do not queue input until the helper can detect Esc and owner takeover.
        if (state.kind === "session" && !state.session.watchReady) {
          return { result: refused("busy", "The input watch is still starting."), audit: [] };
        }
        const run = queue.then(async () => {
          const session = state.kind === "session" ? state.session : null;
          try {
            return tellNote(session, await runAction(owner, action, arrived));
          } catch (error) {
            return errorReply(error, !session?.sent);
          } finally {
            if (session) session.sent = false;
          }
        });
        queue = run.catch(() => undefined);
        return run;
      }
    }
  };

  const handleRequest = async (
    environmentId: EnvironmentId,
    request: HostComputerRequest,
    context?: LocalHostAction,
  ): Promise<HostComputerReply> => {
    try {
      if (!context) return await handleUnsafe(environmentId, request);
      const active = currentGrant();
      const local = active && { grant: active, focus: { ...context.focus } };
      if (
        !local ||
        context.source !== "local-owner" ||
        !matchesIdentity(local.grant, context) ||
        !freshFocus(local, clock.now())
      ) {
        return {
          result: refused("denied", "Local owner trust and fresh focus are required."),
          audit: [],
        };
      }
      return await handleUnsafe(environmentId, request, local);
    } catch (error) {
      // What an open session runs answers for itself, so this is about opening one or listing.
      return errorReply(error, state.kind !== "session");
    }
  };

  return {
    localHelper: getHelper,
    /** Starts the helper if needed. True only once it said it can work by name. */
    canUseHands,
    /** Whether the helper running right now said so. Saved trust counts only then. */
    hasHands,
    readHands,
    handsState: () => handsState,
    /** Routed requests never receive local authorization, even with identical requester fields. */
    handle: (environmentId: EnvironmentId, request: HostComputerRequest) =>
      handleRequest(environmentId, request),
    /** Main process only. Never expose these methods to IPC or infer consent from an approval. */
    grantLocalTrust: (input: LocalHostGrant) => {
      if (
        !validGrant(input, options.os, own) ||
        !matchesIdentity(input, options.localIdentity?.() ?? null) ||
        (options.os === "windows" && !options.executablePath) ||
        blockedUntil > clock.now()
      )
        return false;
      revokeLocalTrust();
      grant = { ...input };
      return true;
    },
    revokeLocalTrust,
    handleLocal: (context: LocalHostAction, request: HostComputerRequest) =>
      handleRequest(context.environmentId, request, context),
    /** Call after saved trust shrank: a session that rests on it ends with it. */
    trustReduced: () => {
      if (state.kind !== "session" || !state.session.trusted) return;
      if (!trustCovers(state.session.owner.environmentId, "running")) endSession("trust_off");
    },
    /** The banner, the tray, the stop shortcut and the system (lock, sleep, quit). */
    command: (command: OwnerCommand | { readonly end: SessionEndReason }) => {
      if (typeof command === "object") endSession(command.end);
      else if (command === "stop") endSession("stopped");
      else if (command === "kill") endSession("kill_switch");
      else if (command === "pause") pause();
      else resume();
    },
    close: () => {
      grant = null;
      endSession("quit");
      void helper?.then((started) => started.close()).catch(() => undefined);
      helper = null;
      handsHelper = null;
      unanswered = null;
      // Settings may still read while the app quits, and must not leave a new helper behind.
      handsState = "not_running";
      helperDownAt = Number.POSITIVE_INFINITY;
    },
    /** Main process only. Authenticated cross-device handoff never transfers grants or auto-executes. */
    handoff: {
      createStore: createWorkflowHandoffStore,
      approve: approveHandoff,
      checkpoint: handoffCheckpoint,
      validateTask: validateHandoffTask,
      isError: (error: unknown): error is WorkflowHandoffError =>
        error instanceof WorkflowHandoffError,
    },
    /** For tests and the tray: the state right now. */
    snapshot: () => ({
      state:
        state.kind === "session"
          ? state.session.phase
          : state.kind === "asking"
            ? "asking"
            : "none",
      blockedUntil,
    }),
  };
}
export type HostControlController = ReturnType<typeof createHostControlController>;
