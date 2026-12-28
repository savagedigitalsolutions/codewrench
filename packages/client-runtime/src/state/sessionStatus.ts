import { formatQuietLabel } from "../work-log/runWait.ts";

/** Durable session activity, independent of whether the user's objective is finished. */
export interface SessionStatusInput {
  /** Connected AND the shell has synchronized an authoritative snapshot for this session. */
  readonly connectionConfirmed: boolean;
  readonly nowMs?: number | undefined;
  readonly latestRun?: { readonly status: string } | null | undefined;
  readonly runtime?:
    | {
        readonly status: string;
        readonly activeRunId?: string | null;
        /** Last time the thread projection changed; the only clock that advances with activity. */
        readonly updatedAt?: string | null;
        /** Why a starting run is held back by the cap on runs at once, e.g. "Waiting for a free slot (12 running)". */
        readonly holdReason?: string | null | undefined;
      }
    | null
    | undefined;
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
  /** Native provider request versus a durable asynchronous message question. */
  readonly hasBlockingUserInput?: boolean | undefined;
  readonly hasQueuedMessages?: boolean | undefined;
  /** The current durable roster includes resumed children and live nested work. */
  readonly pendingBackgroundTasks?:
    | readonly {
        readonly taskId: string;
        readonly kind: string;
        readonly childThreadId?: string | undefined;
        readonly state?: SessionHelperState | null | undefined;
        readonly needsInput?: boolean | undefined;
        readonly updatedAt?: string | null | undefined;
      }[]
    | undefined;
  readonly settledOverride?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
}

export type SessionHelperState = "running" | "queued" | "waiting" | "needs-input" | "unconfirmed";

export type SessionStatusKind =
  | "working"
  | "agents-working"
  | "queued"
  | "waiting"
  | "needs-input"
  | "failed"
  | "stopped"
  | "idle"
  | "reconnecting";
export interface SessionStatus {
  readonly kind: SessionStatusKind;
  readonly label: string;
  readonly isSpinning: boolean;
  readonly progressUnconfirmed?: boolean;
  /** Set only when the foreground run itself has gone quiet. */
  readonly quietMinutes?: number;
  /**
   * Known live agents only; null when the provider does not identify its work. The
   * "agents-working" label already carries it ("2 agents working"); other kinds show it beside.
   */
  readonly activeAgentCount: number | null;
  /**
   * The agent is waiting on the user (an approval or a question), kept apart from execution so a
   * client can show an attention mark next to a spinner. False while reconnecting.
   */
  readonly needsInput: boolean;
  /** Background work that is not an agent (commands, monitors, unnamed provider tasks). */
  readonly backgroundTaskCount: number;
  /**
   * How the thread's own turn ended when helpers are still running after it, so "Failed" or
   * "Stopped" is not hidden behind the helpers' spinner. Null otherwise.
   */
  readonly foregroundOutcome: "failed" | "stopped" | null;
}
const labels: Record<SessionStatusKind, string> = {
  working: "Working",
  "agents-working": "Agents working",
  queued: "Queued",
  waiting: "Waiting",
  "needs-input": "Needs your input",
  failed: "Failed",
  stopped: "Stopped",
  idle: "Idle",
  reconnecting: "Reconnecting—status unavailable",
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function resolveSessionStatus(input: SessionStatusInput): SessionStatus {
  if (!input.connectionConfirmed)
    return {
      kind: "reconnecting",
      label: labels.reconnecting,
      isSpinning: false,
      activeAgentCount: null,
      needsInput: false,
      backgroundTaskCount: 0,
      foregroundOutcome: null,
    };
  // Settlement/archival organize the inbox; they do not prove execution stopped.
  // A display-time reading of the wall clock; callers that already hold a clock pass nowMs.
  // @effect-diagnostics-next-line globalDate:off -- session status measures silence against real time, and the caller may supply nowMs instead.
  const nowMs = input.nowMs ?? Date.now();
  const tasks = (input.pendingBackgroundTasks ?? [])
    .filter((task) => task.state !== null)
    .map((task) =>
      (task.state ?? "running") === "running" &&
      task.updatedAt &&
      nowMs - Date.parse(task.updatedAt) >= 5 * 60_000
        ? { ...task, state: "unconfirmed" as const }
        : task,
    );
  const runningTasks = tasks.filter((task) => (task.state ?? "running") === "running");
  const agentIds = new Set(
    runningTasks
      .filter((task) => task.kind === "subagent")
      .map((task) => task.childThreadId ?? task.taskId),
  );
  const backgroundTaskCount = runningTasks.filter((task) => task.kind !== "subagent").length;
  const count = agentIds.size > 0 ? agentIds.size : tasks.length > 0 ? null : 0;
  const needsInput =
    input.hasPendingApprovals === true ||
    input.hasPendingUserInput === true ||
    tasks.some((task) => task.needsInput || task.state === "needs-input");
  const runtime = input.runtime?.status;
  const run = input.latestRun?.status;
  // Idle runtime can arrive before the durable run during startup/recovery.
  // Only an explicit terminal runtime outcome overrides a still-active latest run.
  const execution = runtime === "idle" ? run : (runtime ?? run);
  const foreground =
    input.hasPendingApprovals !== true &&
    input.hasBlockingUserInput !== true &&
    ["preparing", "starting", "running"].includes(execution ?? "");
  const outcome: SessionStatus["foregroundOutcome"] =
    execution === "failed"
      ? "failed"
      : ["interrupted", "cancelled", "rolled_back"].includes(execution ?? "")
        ? "stopped"
        : null;
  const result = (
    kind: SessionStatusKind,
    isSpinning = false,
    label: string = labels[kind],
    foregroundOutcome: SessionStatus["foregroundOutcome"] = null,
  ): SessionStatus => ({
    kind,
    label,
    isSpinning,
    activeAgentCount: count,
    needsInput,
    backgroundTaskCount,
    foregroundOutcome,
    ...(tasks.some((task) => task.state === "unconfirmed") ? { progressUnconfirmed: true } : {}),
  });
  const helperStates = new Map<SessionHelperState, { agents: Set<string>; tasks: number }>();
  for (const task of tasks) {
    const state = task.state ?? "running";
    const group = helperStates.get(state) ?? { agents: new Set<string>(), tasks: 0 };
    if (task.kind === "subagent") group.agents.add(task.childThreadId ?? task.taskId);
    else group.tasks++;
    helperStates.set(state, group);
  }
  const helperLabel = [...helperStates]
    .map(([state, group]) => {
      const names = [
        group.agents.size > 0 ? plural(group.agents.size, "agent", "agents") : null,
        group.tasks > 0 ? plural(group.tasks, "background task", "background tasks") : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return `${names} ${state === "needs-input" ? "needs your input" : state === "unconfirmed" ? "status unavailable" : state}`;
    })
    .join(" · ");
  // Questions are attention, not evidence that an asynchronous caller stopped executing.
  if (needsInput)
    return result(
      "needs-input",
      foreground || runningTasks.length > 0,
      [outcome === null ? null : labels[outcome], labels["needs-input"], helperLabel || null]
        .filter(Boolean)
        .join(" · "),
      outcome,
    );
  // Held by the cap on runs at once: it has not begun, so its silence is not a stall.
  const holdReason = execution === "starting" ? input.runtime?.holdReason : null;
  if (holdReason) return result("queued", false, holdReason);
  // Only the projection's own update time moves while work is happening. A run's start
  // time is fixed, so using it would call every run older than five minutes unconfirmed.
  const lastActivityAt = input.runtime?.updatedAt;
  const lastActivityMs = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN;
  const quietMinutes = Math.floor((nowMs - lastActivityMs) / 60_000);
  if (foreground && quietMinutes >= 5) {
    return {
      ...result("waiting", false, formatQuietLabel(quietMinutes)),
      progressUnconfirmed: true,
      quietMinutes,
    };
  }
  if (execution === "starting" || execution === "preparing") {
    return result("queued", false, execution === "starting" ? "Starting agent" : "Preparing agent");
  }
  if (tasks.some((task) => task.state !== undefined && task.state !== "running")) {
    const kind =
      foreground || runningTasks.length > 0
        ? "working"
        : (outcome ?? (tasks.some((task) => task.state === "queued") ? "queued" : "waiting"));
    return result(
      kind,
      foreground || runningTasks.length > 0,
      [outcome === null ? (foreground ? labels.working : null) : labels[outcome], helperLabel]
        .filter(Boolean)
        .join(" · "),
      outcome,
    );
  }
  if (foreground) return result("working", true);
  if (tasks.length > 0) {
    // The main turn ended and only helpers run: name them, so "Working" never shows over an
    // idle conversation, and keep a failed or stopped turn visible beside them.
    const taskLabel = plural(backgroundTaskCount, "background task", "background tasks");
    const helpers =
      agentIds.size > 0
        ? `${plural(agentIds.size, "agent", "agents")} working${backgroundTaskCount > 0 ? ` · ${taskLabel}` : ""}`
        : `${taskLabel} running`;
    const label = outcome === null ? helpers : `${labels[outcome]} · ${helpers}`;
    return result(agentIds.size > 0 ? "agents-working" : "working", true, label, outcome);
  }
  if (input.hasQueuedMessages || runtime === "queued" || run === "queued") return result("queued");
  // Waiting is not confirmation of execution.
  if (execution === "waiting") return result("waiting");
  if (outcome !== null) return result(outcome);
  return result("idle");
}

/**
 * The status line every surface shows (header, tabs, phone): the label, plus the helpers when the
 * label does not already name them, so "Needs your input" never hides helpers still running.
 */
export function describeSessionStatus(status: SessionStatus): string {
  if (status.label !== labels[status.kind]) return status.label;
  if (status.kind === "agents-working" || status.kind === "reconnecting") return status.label;
  const parts = [status.label];
  const agents = status.activeAgentCount ?? 0;
  if (agents > 0) parts.push(plural(agents, "agent", "agents"));
  if (status.backgroundTaskCount > 0)
    parts.push(plural(status.backgroundTaskCount, "background task", "background tasks"));
  return parts.join(" · ");
}

/** A child's own evidence takes precedence over the parent's possibly stale roster. */
export function resolveSessionHelperStatus(
  child: Omit<SessionStatusInput, "connectionConfirmed">,
  connectionConfirmed: boolean,
): {
  readonly state: SessionHelperState | null;
  readonly needsInput: boolean;
  /** The child's last activity, so a display-time caller can judge silence with its own clock. */
  readonly updatedAt?: string | undefined;
} {
  // Roster derivation runs inside a memoized atom graph with no clock, so measure the child
  // against its own last activity here and leave the silence judgement to the display caller.
  const ownActivityAt = child.runtime?.updatedAt ?? null;
  const status = resolveSessionStatus({
    ...child,
    connectionConfirmed: true,
    nowMs: ownActivityAt === null ? undefined : Date.parse(ownActivityAt),
  });
  const tasks = child.pendingBackgroundTasks ?? [];
  const state = status.isSpinning
    ? "running"
    : status.needsInput
      ? "needs-input"
      : status.kind === "queued" || tasks.some((task) => task.state === "queued")
        ? "queued"
        : tasks.some((task) => task.state === "waiting")
          ? "waiting"
          : tasks.some((task) => task.state === "unconfirmed")
            ? "unconfirmed"
            : status.kind === "waiting"
              ? "waiting"
              : null;
  return {
    state: state === null || connectionConfirmed ? state : "unconfirmed",
    needsInput: connectionConfirmed && status.needsInput,
    ...(ownActivityAt === null ? {} : { updatedAt: ownActivityAt }),
  };
}

/** What `findQuestionThread` needs from a thread shell. */
export interface QuestionThreadCandidate {
  readonly id: string;
  readonly lineage: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: string | null;
  };
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
}

/**
 * The thread holding the question behind a "Needs your input" label: the thread itself, or the
 * nearest helper below it with a pending question or approval, however deep. Null when there is
 * none, so a label with nothing to answer links nowhere.
 */
export function findQuestionThread<Thread extends QuestionThreadCandidate>(
  threads: Iterable<Thread>,
  threadId: string,
): Thread | null {
  const byId = new Map<string, Thread>();
  const children = new Map<string, Thread[]>();
  for (const thread of threads) {
    byId.set(thread.id, thread);
    const parentId = thread.lineage.parentThreadId;
    if (parentId === null || thread.lineage.relationshipToParent !== "subagent") continue;
    const siblings = children.get(parentId) ?? [];
    siblings.push(thread);
    children.set(parentId, siblings);
  }
  const start = byId.get(threadId);
  if (start === undefined) return null;
  const seen = new Set<string>();
  const queue = [start];
  for (let index = 0; index < queue.length; index++) {
    const thread = queue[index]!;
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    if (thread.hasPendingApprovals === true || thread.hasPendingUserInput === true) return thread;
    queue.push(...(children.get(thread.id) ?? []));
  }
  return null;
}
