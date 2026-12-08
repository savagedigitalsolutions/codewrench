// @effect-diagnostics nodeBuiltinImport:off -- Hashes screenshots for the audit trail with Node's crypto.
// @effect-diagnostics globalDate:off globalTimers:off -- Session deadlines and audit times run at Electron and helper callback boundaries outside any Effect fiber; tests pass a clock.

import * as NodeCrypto from "node:crypto";

import {
  HOST_COMPUTER_DEFAULT_SESSION_MINUTES,
  type ComputerAction,
  type ComputerActionRefusal,
  type EnvironmentId,
  type HostComputerOs,
  type HostComputerReply,
  type HostComputerRequest,
  type HostComputerResult,
  type HostControlAuditEntry,
  type HostControlAuditKind,
} from "@t3tools/contracts";

import {
  planAction,
  SCREENSHOT_MAX_HEIGHT,
  SCREENSHOT_MAX_WIDTH,
  toImage,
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
import type { HelperApp, HelperInput } from "./helperProtocol.ts";
import { HostHelperError, type HostHelper } from "./HostHelperProcess.ts";

/** The owner's real mouse may wander this far, in screen units, before control pauses. */
const PAUSE_DISTANCE = 8;
/** Mouse movement further apart than this starts a fresh measurement. */
const MOVEMENT_WINDOW_MS = 1_000;
export const KILL_BLOCK_MS = 60 * 60 * 1000;
/** After Resume, the owner's hand is still on the mouse: input this soon does not pause again. */
const RESUME_GRACE_MS = 2_000;
/** A session left paused this long ends: a bumped mouse must not leave an approval open all night. */
export const MAX_PAUSE_MS = 15 * 60_000;
/** What the agent reads on its next reply after the owner handed control back. */
const RESUMED_NOTE =
  "The owner paused control and has now handed it back. The screen may have changed: take a new screenshot before the next click.";
/** Time left for the server's own reply once the approval dialog has an answer. */
const APPROVAL_REPLY_MARGIN_MS = 5_000;

export type SessionEndReason =
  | "escape"
  | "kill_switch"
  | "expired"
  | "stopped"
  | "agent"
  | "quit"
  | "helper_stopped"
  | "screen_locked"
  | "window_closed";

export type OwnerCommand = "stop" | "resume" | "pause" | "kill";

export interface ApprovalRequest {
  readonly requesterLabel: string;
  readonly purpose: string;
  readonly apps: ReadonlyArray<string>;
  readonly refusedApps: ReadonlyArray<string>;
  readonly minutes: number;
  readonly os: HostComputerOs;
  /** Show the "also allow terminals" checkbox: the agent asked for one. */
  readonly offerTerminals: boolean;
  readonly signal: AbortSignal;
}

export interface BannerState {
  readonly phase: "active" | "paused";
  readonly requesterLabel: string;
  readonly endsAt: number;
  readonly pausedBecause?: "owner_input" | "owner";
}

/** The parts that touch Electron, kept out so the rules can be tested without it. */
export interface HostControlUi {
  readonly askApproval: (
    request: ApprovalRequest,
  ) => Promise<{ readonly allowed: boolean; readonly allowTerminals: boolean }>;
  readonly showBanner: (state: BannerState) => void;
  readonly hideBanner: () => void;
  /** Mac: walks the owner to System Settings for a missing permission. */
  readonly showPermissionHelp: (
    missing: ReadonlyArray<"accessibility" | "screen-recording">,
  ) => void;
}

export interface HostControlClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly sleep: (ms: number) => Promise<void>;
}

const systemClock: HostControlClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

interface Owner {
  readonly environmentId: EnvironmentId;
  readonly threadId: HostComputerRequest["requester"]["threadId"];
  readonly label: string;
}

interface Session {
  readonly id: string;
  readonly owner: Owner;
  readonly apps: ReadonlyArray<string>;
  readonly allowed: SessionApps;
  readonly startedAt: number;
  /** Moves later by the time spent paused: the owner's pause is not the agent's time. */
  endsAt: number;
  timer: unknown;
  phase: "active" | "paused";
  pausedAt?: number;
  /** Owner input before this time is the hand leaving the mouse, not a new takeover. */
  graceUntil: number;
  /** Set on resume; told to the agent once on its next reply. */
  resumed: boolean;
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
  /** Starts the native helper; called on first use and again after it stops. */
  readonly startHelper: (callbacks: {
    readonly onInput: (input: HelperInput) => void;
    readonly onExit: (error: Error) => void;
  }) => Promise<HostHelper>;
  readonly ui: HostControlUi;
  /** Audit lines that happened without a request, for the session owner's server. */
  readonly onAudit: (
    environmentId: EnvironmentId,
    entries: ReadonlyArray<HostControlAuditEntry>,
  ) => void;
  /** Process ids whose capture-excluded windows (the banner) the helper looks through. */
  readonly ownPids: ReadonlyArray<number>;
  /** This app's own bundle id or executable name, so it is blocked like the rest. */
  readonly ownAppIds?: ReadonlyArray<string>;
  /** True while a session runs, so the machine is not allowed to sleep under it. */
  readonly keepAwake?: (on: boolean) => void;
  /** The end of a block the owner set earlier, kept across an app relaunch. */
  readonly blockedUntil?: number;
  readonly onBlockedUntil?: (until: number) => void;
  readonly clock?: HostControlClock;
  readonly randomId?: () => string;
}

const refused = (reason: ComputerActionRefusal, message: string): HostComputerResult => ({
  _tag: "refused",
  reason,
  message,
});

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : "The control helper failed.";

/**
 * One control session at a time on this computer, for one agent. Every request is answered with
 * a result and the audit lines it produced; nothing here throws to the caller.
 */
export function createHostControlController(options: HostControlControllerOptions) {
  const clock = options.clock ?? systemClock;
  const own = { ownAppIds: options.ownAppIds ?? [], ownPids: options.ownPids };
  const randomId = options.randomId ?? (() => NodeCrypto.randomUUID());
  let state: ControllerState = { kind: "idle" };
  let blockedUntil = options.blockedUntil ?? 0;
  let helper: Promise<HostHelper> | null = null;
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

  const getHelper = (): Promise<HostHelper> => {
    if (helper) return helper;
    const starting = options
      .startHelper({
        onInput: (input) => onOwnerInput(input),
        onExit: () => {
          if (helper === starting) helper = null;
          endSession("helper_stopped");
        },
      })
      .then(async (started) => {
        await started.request({ op: "configure", ignorePids: [...options.ownPids] });
        return started;
      });
    helper = starting;
    starting.catch(() => {
      if (helper === starting) helper = null;
    });
    return starting;
  };

  const sessionResult = (owner: Owner | null, message: string): HostComputerResult => {
    const blocked =
      blockedUntil > clock.now() ? { blockedUntil: new Date(blockedUntil).toISOString() } : {};
    if (state.kind === "asking") {
      return {
        _tag: "session",
        state: "asking",
        yours: owner !== null && state.owner.threadId === owner.threadId,
        apps: [],
        message,
        ...blocked,
      };
    }
    if (state.kind === "session") {
      const session = state.session;
      return {
        _tag: "session",
        state: session.phase,
        yours: owner !== null && session.owner.threadId === owner.threadId,
        apps: [...session.apps],
        endsAt: new Date(session.endsAt).toISOString(),
        message: session.resumed ? `${message} ${RESUMED_NOTE}` : message,
        ...blocked,
      };
    }
    return { _tag: "session", state: "none", yours: false, apps: [], message, ...blocked };
  };

  const banner = (session: Session) =>
    options.ui.showBanner({
      phase: session.phase,
      requesterLabel: session.owner.label,
      endsAt: session.endsAt,
      ...(session.pausedBecause ? { pausedBecause: session.pausedBecause } : {}),
    });

  /** Ends the current session (or pending approval) for `reason`. Returns the audit line. */
  function endSession(reason: SessionEndReason, report = true): HostControlAuditEntry | null {
    if (reason === "kill_switch") {
      blockedUntil = clock.now() + KILL_BLOCK_MS;
      options.onBlockedUntil?.(blockedUntil);
    }
    if (state.kind === "asking") {
      state.abort.abort();
      state = { kind: "idle" };
      return null;
    }
    if (state.kind !== "session") return null;
    const session = state.session;
    state = { kind: "idle" };
    clock.clearTimeout(session.timer);
    options.keepAwake?.(false);
    options.ui.hideBanner();
    void helper
      ?.then((started) => started.request({ op: "watch", on: false }))
      .catch(() => undefined);
    const line = entry("session_ended", {
      sessionId: session.id,
      threadId: session.owner.threadId,
      detail: reason,
    });
    if (report) options.onAudit(session.owner.environmentId, [line]);
    return line;
  }

  const pause = (because: "owner_input" | "owner") => {
    if (state.kind !== "session" || state.session.phase === "paused") return;
    const session = state.session;
    session.phase = "paused";
    session.pausedBecause = because;
    session.pausedAt = clock.now();
    clock.clearTimeout(session.timer);
    session.timer = clock.setTimeout(() => endSession("expired"), MAX_PAUSE_MS);
    banner(session);
    options.onAudit(session.owner.environmentId, [
      entry("session_paused", {
        sessionId: session.id,
        threadId: session.owner.threadId,
        detail: because,
      }),
    ]);
  };

  const resume = () => {
    if (state.kind !== "session" || state.session.phase !== "paused") return;
    const session = state.session;
    const now = clock.now();
    session.phase = "active";
    delete session.pausedBecause;
    session.endsAt += now - (session.pausedAt ?? now);
    delete session.pausedAt;
    session.timer = clock.setTimeout(
      () => endSession("expired"),
      Math.max(0, session.endsAt - now),
    );
    session.movement = 0;
    // The screen changed while the owner had it: pointer actions need a fresh screenshot.
    session.frame = null;
    session.graceUntil = now + RESUME_GRACE_MS;
    session.resumed = true;
    banner(session);
    options.onAudit(session.owner.environmentId, [
      entry("session_resumed", { sessionId: session.id, threadId: session.owner.threadId }),
    ]);
  };

  /** The owner's own mouse and keyboard: any of it pauses, Esc ends, the stop shortcut blocks. */
  function onOwnerInput(input: HelperInput) {
    if (state.kind !== "session") return;
    const session = state.session;
    if (input.kind === "key" && input.key === "escape") {
      const stopShortcut =
        input.modifiers.includes("shift") &&
        (input.modifiers.includes("control") || input.modifiers.includes("meta"));
      if (stopShortcut) endSession("kill_switch");
      else if (input.modifiers.length === 0) endSession("escape");
      else pause("owner_input");
      return;
    }
    if (session.phase === "paused") return;
    if (clock.now() < session.graceUntil) return;
    if (input.kind === "mouse") {
      const now = clock.now();
      if (now - session.movementAt > MOVEMENT_WINDOW_MS) session.movement = 0;
      session.movementAt = now;
      session.movement += Math.hypot(input.dx, input.dy);
      if (session.movement > PAUSE_DISTANCE) pause("owner_input");
      return;
    }
    pause("owner_input");
  }

  const ownerOf = (environmentId: EnvironmentId, request: HostComputerRequest): Owner => ({
    environmentId,
    threadId: request.requester.threadId,
    label: request.requester.label,
  });

  const matchApps = (requested: ReadonlyArray<string>, running: ReadonlyArray<HelperApp>) =>
    requested.map((name) => {
      const lower = name.trim().toLowerCase();
      const app = running.find(
        (candidate) =>
          candidate.id.toLowerCase() === lower || candidate.name.toLowerCase() === lower,
      );
      return app ? { id: app.id, name: app.name } : { id: lower, name: name.trim() };
    });

  const listApps = async (): Promise<HostComputerResult> => {
    const started = await getHelper();
    const { apps } = await started.request({ op: "apps" });
    const seen = new Set<string>();
    return {
      _tag: "apps",
      apps: apps.flatMap((app) => {
        if (seen.has(app.id)) return [];
        seen.add(app.id);
        const category = blockedAppCategory(app, own);
        return category === null ? [{ id: app.id, name: app.name }] : [];
      }),
    };
  };

  const startSession = async (
    owner: Owner,
    request: HostComputerRequest,
    action: Extract<HostComputerRequest["action"], { _tag: "start_session" }>,
  ): Promise<{ result: HostComputerResult; audit: HostControlAuditEntry[] }> => {
    const audit: HostControlAuditEntry[] = [];
    if (blockedUntil > clock.now()) {
      return {
        result: refused(
          "not_available",
          `The owner blocked control of this computer until ${new Date(blockedUntil).toISOString()}.`,
        ),
        audit,
      };
    }
    if (state.kind === "session" && state.session.owner.threadId === owner.threadId) {
      return {
        result: sessionResult(owner, "You already have a session on this computer."),
        audit,
      };
    }
    if (state.kind !== "idle") {
      return { result: refused("busy", "Another agent is using this computer."), audit };
    }
    const started = await getHelper();
    const permissions = await started.request({ op: "permissions" });
    const missing = [
      ...(permissions.accessibility ? [] : (["accessibility"] as const)),
      ...(permissions.screenRecording ? [] : (["screen-recording"] as const)),
    ];
    if (missing.length > 0) {
      options.ui.showPermissionHelp(missing);
      return {
        result: refused(
          "not_available",
          "CodeWrench needs Accessibility and Screen Recording permission on this Mac. The owner was shown how to turn them on; try again after they have.",
        ),
        audit,
      };
    }
    const { apps: running } = await started.request({ op: "apps" });
    const matched = matchApps(action.apps, running);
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
    const minutes = action.minutes ?? HOST_COMPUTER_DEFAULT_SESSION_MINUTES;
    const abort = new AbortController();
    state = { kind: "asking", owner, abort };
    const requested = entry("session_requested", {
      threadId: owner.threadId,
      detail:
        `${minutes} min; apps: ${allowedApps.map((app) => app.name).join(", ")}; purpose: ${action.purpose}`.slice(
          0,
          500,
        ),
    });
    audit.push(requested);
    // The dialog closes on its own before the server stops waiting for this answer.
    const giveUp = clock.setTimeout(
      () => abort.abort(),
      Math.max(1_000, request.timeoutMs - APPROVAL_REPLY_MARGIN_MS),
    );
    let answer: { allowed: boolean; allowTerminals: boolean };
    try {
      answer = await options.ui.askApproval({
        requesterLabel: owner.label,
        purpose: action.purpose,
        apps: allowedApps.map((app) => app.name),
        refusedApps,
        minutes,
        os: options.os,
        offerTerminals,
        signal: abort.signal,
      });
    } catch {
      answer = { allowed: false, allowTerminals: false };
    } finally {
      clock.clearTimeout(giveUp);
    }
    // A quit or the stop shortcut while the dialog was open already moved on.
    if (state.kind !== "asking" || state.abort !== abort || abort.signal.aborted) {
      if (state.kind === "asking" && state.abort === abort) state = { kind: "idle" };
      audit.push(entry("session_denied", { threadId: owner.threadId, detail: "no answer" }));
      return {
        result: refused("denied", "The owner did not answer the request to control this computer."),
        audit,
      };
    }
    if (!answer.allowed) {
      state = { kind: "idle" };
      audit.push(entry("session_denied", { threadId: owner.threadId }));
      return { result: refused("denied", "The owner declined control of this computer."), audit };
    }
    const kept = allowedApps.filter((app) => {
      const category = blockedAppCategory(app, own);
      return category === null || answer.allowTerminals;
    });
    const now = clock.now();
    const sessionId = randomId();
    const endsAt = now + minutes * 60_000;
    const session: Session = {
      id: sessionId,
      owner,
      apps: kept.map((app) => app.name),
      allowed: { approved: approvedAppSet(kept), allowTerminals: answer.allowTerminals },
      startedAt: now,
      endsAt,
      timer: clock.setTimeout(() => endSession("expired"), endsAt - now),
      phase: "active",
      graceUntil: 0,
      resumed: false,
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
          `${minutes} min; apps: ${session.apps.join(", ")}${answer.allowTerminals ? "; terminals allowed" : ""}`.slice(
            0,
            500,
          ),
      }),
    );
    banner(session);
    try {
      await started.request({ op: "watch", on: true });
    } catch (error) {
      // Without the owner's input watch, Esc and the pause rule would not work: refuse to run.
      const ended = endSession("helper_stopped", false);
      if (ended) audit.push(ended);
      return { result: refused("not_available", errorMessage(error)), audit };
    }
    return {
      result: sessionResult(
        owner,
        `Approved for ${minutes} minutes. Take a screenshot to see the approved apps; everything else shows black.`,
      ),
      audit,
    };
  };

  const sha256 = (base64: string) =>
    NodeCrypto.createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");

  const runStep = async (started: HostHelper, step: ActionStep) => {
    if (step.type === "wait") await clock.sleep(step.ms);
    else await started.request({ op: "input", event: step.event }, 15_000);
  };

  /** Runs one screen action inside the agent's own active session. */
  const runAction = async (
    owner: Owner,
    action: ComputerAction,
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
    if (session.owner.threadId !== owner.threadId) {
      return { result: refused("busy", "Another agent is using this computer."), audit: [] };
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
    if (session.phase === "paused") {
      return session.pausedBecause === "owner_input"
        ? refuse(
            "human_in_control",
            "The owner is using the computer, so the session is paused until they resume it. Check session_status; do not retry in a loop.",
          )
        : refuse("session_paused", "The owner paused this session.");
    }
    const plan = planAction(action, session.frame, options.os);
    if (plan.kind === "invalid") return refuse("invalid_action", plan.message);
    const started = await getHelper();

    if (plan.kind === "wait") {
      await clock.sleep(plan.ms);
      return { result: { _tag: "done" }, audit: [entry("action", base)] };
    }
    if (plan.kind === "cursor") {
      const cursor = await started.request({ op: "cursor" });
      const frame = session.frame;
      return {
        result: { _tag: "done", ...(frame ? { cursor: toImage(cursor, frame) } : {}) },
        audit: [entry("action", base)],
      };
    }
    if (plan.kind === "screenshot") {
      // Only the approved apps' windows are drawn; apps approved by name are found again by id.
      const { apps: running } = await started.request({ op: "apps" });
      const appIds = running
        .filter((app) => isAppAllowed(app, session.allowed, own))
        .map((app) => app.id);
      const shot = await started.request(
        {
          op: "capture",
          appIds,
          maxWidth: SCREENSHOT_MAX_WIDTH,
          maxHeight: SCREENSHOT_MAX_HEIGHT,
          ...(plan.region ? { region: plan.region } : {}),
        },
        20_000,
      );
      if (!plan.region) {
        session.frame = {
          width: shot.width,
          height: shot.height,
          screenWidth: shot.screenWidth,
          screenHeight: shot.screenHeight,
        };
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
    if (plan.kind === "pointer") {
      for (const target of plan.targets) {
        const point = target === "cursor" ? await started.request({ op: "cursor" }) : target;
        const window = await started.request({ op: "windowAt", x: point.x, y: point.y });
        const verdict = checkWindow(window, session.allowed, own);
        if (!verdict.ok) return refuse("blocked_app", verdict.reason, window.app?.name);
        auditPoint ??= point;
        auditApp ??= verdict.app.name;
      }
    } else {
      const front = await started.request({ op: "frontmost" });
      const verdict = checkWindow(front, session.allowed, own);
      if (!verdict.ok) {
        return refuse(
          "blocked_app",
          `${verdict.reason} Keys go to the app in front; click into an approved app first.`,
          front.app?.name,
        );
      }
      auditApp = verdict.app.name;
    }
    for (const step of plan.steps) {
      // The owner may take over between steps of a drag or a held key.
      if (state.kind !== "session" || state.session !== session || session.phase !== "active") {
        return refuse(
          "human_in_control",
          "The session was paused or ended part way through this action.",
        );
      }
      await runStep(started, step);
    }
    const front = await started.request({ op: "frontmost" }).catch(() => null);
    const detail =
      action._tag === "type"
        ? `typed ${action.text.length} characters`
        : action._tag === "key"
          ? action.combo
          : undefined;
    return {
      result: {
        _tag: "done",
        ...(front?.app ? { frontmostApp: front.app.name } : {}),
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

  /** The first successful reply after a resume says so, so the agent re-reads the screen. */
  const tellResumed =
    (owner: Owner) => (reply: { result: HostComputerResult; audit: HostControlAuditEntry[] }) => {
      if (state.kind !== "session" || state.session.owner.threadId !== owner.threadId) return reply;
      if (!state.session.resumed || reply.result._tag !== "done") return reply;
      state.session.resumed = false;
      return { ...reply, result: { ...reply.result, note: RESUMED_NOTE } };
    };

  const handleUnsafe = async (
    environmentId: EnvironmentId,
    request: HostComputerRequest,
  ): Promise<HostComputerReply> => {
    const owner = ownerOf(environmentId, request);
    const action = request.action;
    switch (action._tag) {
      case "list_apps":
        return { result: await listApps(), audit: [] };
      case "session_status":
        return {
          result: sessionResult(owner, "Current control session on this computer."),
          audit: [],
        };
      case "end_session": {
        if (state.kind === "session" && state.session.owner.threadId === owner.threadId) {
          const ended = endSession("agent", false);
          return { result: sessionResult(owner, "Session ended."), audit: ended ? [ended] : [] };
        }
        return { result: sessionResult(owner, "You have no session on this computer."), audit: [] };
      }
      case "start_session":
        return startSession(owner, request, action);
      default: {
        const run = queue.then(() => runAction(owner, action)).then(tellResumed(owner));
        queue = run.catch(() => undefined);
        return run;
      }
    }
  };

  return {
    /** Answers one routed request. Helper failures come back as refusals, never as throws. */
    handle: async (
      environmentId: EnvironmentId,
      request: HostComputerRequest,
    ): Promise<HostComputerReply> => {
      try {
        return await handleUnsafe(environmentId, request);
      } catch (error) {
        const code = error instanceof HostHelperError ? error.code : "unsupported";
        const reason: ComputerActionRefusal =
          code === "elevated_target" ? "blocked_app" : "not_available";
        return { result: refused(reason, errorMessage(error)), audit: [] };
      }
    },
    /** The banner, the tray, the stop shortcut and the system (lock, sleep, quit). */
    command: (command: OwnerCommand | { readonly end: SessionEndReason }) => {
      if (typeof command === "object") endSession(command.end);
      else if (command === "stop") endSession("stopped");
      else if (command === "kill") endSession("kill_switch");
      else if (command === "pause") pause("owner");
      else resume();
    },
    close: () => {
      endSession("quit");
      void helper?.then((started) => started.close()).catch(() => undefined);
      helper = null;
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
