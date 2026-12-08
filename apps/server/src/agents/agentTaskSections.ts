import {
  AGENT_TASKS_COMPLETED_PAGE,
  agentGoalTaskId,
  goalIdFromTaskId,
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  type AgentApproval,
  type AgentCheckIn,
  type AgentTaskCompletionKind,
  type AgentTaskItem,
  type AgentTaskNeed,
  type AgentTaskRequest,
  type AgentTaskSection,
  type AgentTasksLiveEvent,
  type DirectorRun,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { importedClaudeDisplayTitle } from "@t3tools/shared/claudeSessionTitle";
import { formatSubagentDisplayTitle } from "@t3tools/shared/subagentTitle";
import { threadPullRequestsOf } from "@t3tools/shared/threadPullRequests";
import * as DateTime from "effect/DateTime";

/**
 * What the Agents tab's Tasks list decides, with no I/O: every task in five sections, from the
 * threads, check-ins, Director runs, schedules and owner completions this environment holds.
 * Built here so the phone and the desktop show the same list.
 */

const UNTITLED_TASK = "Untitled task";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A failure on an ordinary thread older than this waits in the sidebar, not in Tasks. */
const STALE_FAILURE_MS = 7 * DAY_MS;
/**
 * Finished work waits for the owner's OK for this long; older work counts as done by itself, so
 * the first look at Tasks is not every conversation ever finished.
 */
export const READY_WINDOW_MS = 7 * DAY_MS;

const AGENT_TASK_SECTIONS: ReadonlyArray<AgentTaskSection> = [
  "needs-you",
  "working",
  "ready",
  "scheduled",
  "completed",
];

export interface TaskCompletionRecord {
  readonly completedAt: string | null;
  readonly reopenedAt: string | null;
}

const completionKey = (kind: AgentTaskCompletionKind, id: string) => `${kind}:${id}`;

export interface AgentTaskSources {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Every agent, archived ones included; only live agents own conversations. */
  readonly agents: ReadonlyArray<WorkspaceAgent>;
  readonly assignments?: ReadonlyArray<{ readonly threadId: string; readonly agentId: string }>;
  readonly directorAgentId: string | null;
  readonly checkIns: ReadonlyArray<AgentCheckIn>;
  readonly directorRuns: ReadonlyArray<DirectorRun>;
  readonly scheduledTasks: ReadonlyArray<ScheduledTask>;
  readonly completions: ReadonlyMap<string, TaskCompletionRecord>;
  /** Pending approvals and questions by request id, with what their cards show. */
  readonly requests?: ReadonlyMap<string, AgentTaskRequest>;
  /** Pending sign-in, spend and secret-use requests. */
  readonly approvals?: ReadonlyArray<AgentApproval>;
  /**
   * Threads that started themselves at least `RUNAWAY_RUNS` times within `RUNAWAY_WINDOW_MS`
   * (helper and provider wakes, retries, nudges; not a person's, a schedule's or another thread's
   * messages), with that count.
   */
  readonly runaways?: ReadonlyMap<string, number>;
  readonly nowMs: number;
}

export interface AgentTaskSectionsResult {
  readonly sections: Readonly<Record<AgentTaskSection, ReadonlyArray<AgentTaskItem>>>;
}

const iso = (value: DateTime.Utc) => DateTime.formatIso(value);
const isoOrNull = (value: DateTime.Utc | null | undefined) =>
  value === null || value === undefined ? null : iso(value);

/** The first one or two sentences of a message, on one line, capped. */
function firstSentences(text: string, count = 2, maxChars = 240): string {
  const flat = text
    .replace(/```[\s\S]*?```/g, " ")
    // A heading becomes a sentence of its own rather than running into the next line.
    .replace(/^\s*#{1,6}\s+(.+?)[\s:]*$/gm, (_, heading: string) =>
      /[.!?]$/.test(heading) ? heading : `${heading}.`,
    )
    .replace(/^\s*(?:>|[-*+])\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // A sentence ends at . ! or ? followed by a space, so "page.tsx:40" stays inside one.
  let end = 0;
  let found = 0;
  for (const match of flat.matchAll(/[.!?]+(?=\s|$)/g)) {
    end = match.index + match[0].length;
    if (++found === count) break;
  }
  const picked = (found >= count ? flat.slice(0, end) : flat).trim();
  if (picked.length <= maxChars) return picked;
  const cut = picked.slice(0, maxChars - 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > maxChars * 0.6 ? space : undefined).trimEnd()}…`;
}

// Each build trims every conversation's latest message, and builds run on every burst of events
// while agents stream, so the trimmed lines are remembered.
const ONE_LINE_CACHE_LIMIT = 4000;
const ONE_LINE_CACHE_TEXT_MAX = 1000;
const oneLineCache = new Map<string, string>();

const oneLine = (text: string | null | undefined, max = 160): string | null => {
  if (!text?.trim()) return null;
  const key = `${max}:${text}`;
  const cached = oneLineCache.get(key);
  if (cached !== undefined) return cached;
  const line = firstSentences(text, 1, max);
  // Shell excerpts are short; a long text (an error, a summary) is trimmed but not kept.
  if (text.length > ONE_LINE_CACHE_TEXT_MAX) return line;
  if (oneLineCache.size >= ONE_LINE_CACHE_LIMIT) oneLineCache.clear();
  oneLineCache.set(key, line);
  return line;
};

function threadDisplayTitle(thread: OrchestrationV2ThreadShell): string {
  const title =
    thread.lineage.relationshipToParent === "subagent"
      ? formatSubagentDisplayTitle(thread.title)
      : importedClaudeDisplayTitle(thread);
  return title.trim() || UNTITLED_TASK;
}

const STOPPED_BY_RESTART = "Stopped by a restart";
/** A thread that starts itself this often within the window is shown in Needs you with Stop. */
export const RUNAWAY_RUNS = 10;
export const RUNAWAY_WINDOW_MS = 6 * HOUR_MS;

type ThreadStatus = "approval" | "input" | "working" | "failed" | "limited" | "waiting" | "ready";

const ACTIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** The sidebar's status for a shell, read straight from the wire shape the clients present. */
function threadStatus(thread: OrchestrationV2ThreadShell): ThreadStatus {
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.kind !== "user_input" && request.kind !== "auth_refresh")
    return "approval";
  if (request?.kind === "user_input") return "input";
  const hasRuntime = thread.latestRunId !== null || thread.activeProviderThreadId !== null;
  const helpers = thread.pendingBackgroundTasks?.length ?? 0;
  // A remaining helper roster parks the thread at idle unless its own run failed.
  const runtimeStatus = !hasRuntime
    ? null
    : helpers > 0 && thread.status !== "failed"
      ? "idle"
      : (thread.activityRunStatus ?? thread.status);
  if (runtimeStatus !== null && ACTIVE_RUN.has(runtimeStatus)) return "working";
  if (runtimeStatus === "failed")
    return thread.lastErrorClass === "usage_limit" ? "limited" : "failed";
  if (helpers > 0) return "waiting";
  return "ready";
}

function latestRunSettled(thread: OrchestrationV2ThreadShell): boolean {
  if (thread.latestRunId === null) return false;
  const status = thread.status === "idle" ? "completed" : thread.status;
  if (ACTIVE_RUN.has(status)) return false;
  return thread.activeRunId !== thread.latestRunId;
}

function hasPlanToReview(thread: OrchestrationV2ThreadShell): boolean {
  return (
    thread.pendingRuntimeRequest?.kind !== "user_input" &&
    thread.interactionMode === "plan" &&
    latestRunSettled(thread) &&
    thread.hasActionableProposedPlan
  );
}

/**
 * Which agent owns each conversation: its primary thread, every thread it lists, and any the user
 * filed under it on their device. Later sources do not override an agent's own list.
 */
function agentThreadOwners(
  agents: ReadonlyArray<WorkspaceAgent>,
  assigned: ReadonlyArray<{ readonly threadId: string; readonly agentId: string }> = [],
): Map<string, string> {
  const owners = new Map<string, string>();
  const live = agents.filter((agent) => !agent.archivedAt);
  for (const agent of live) {
    for (const id of [agent.primaryThreadId, ...(agent.threadIds ?? [])]) {
      if (id && !owners.has(id)) owners.set(id, agent.profile.id);
    }
  }
  const known = new Set(live.map((agent) => agent.profile.id));
  for (const { threadId, agentId } of assigned) {
    if (known.has(agentId) && !owners.has(threadId)) owners.set(threadId, agentId);
  }
  return owners;
}

function ownerOf(
  thread: Pick<OrchestrationV2ThreadShell, "id" | "lineage">,
  owners: ReadonlyMap<string, string>,
  directorAgentId: string | null,
): string | null {
  return (
    owners.get(thread.id) ??
    owners.get(thread.lineage.rootThreadId) ??
    (thread.lineage.parentThreadId ? owners.get(thread.lineage.parentThreadId) : undefined) ??
    (isDirectorWorkerThread(thread.id) ? directorAgentId : null) ??
    null
  );
}

/** Whether the owner's Mark complete still covers work that finished at `finishedAt`. */
function completionState(
  record: TaskCompletionRecord | undefined,
  finishedAt: string,
): "complete" | "reopened" | "none" {
  if (record === undefined) return "none";
  const { completedAt, reopenedAt } = record;
  if (completedAt !== null && (reopenedAt === null || reopenedAt < completedAt))
    // Work that finished after the OK is new work and needs a new one.
    return finishedAt <= completedAt ? "complete" : "none";
  return reopenedAt !== null ? "reopened" : "none";
}

/** Finished work: Ready for the owner's OK, or Completed once given or long past. */
function finishedSection(
  record: TaskCompletionRecord | undefined,
  finishedAt: string,
  nowMs: number,
): "ready" | "completed" {
  const state = completionState(record, finishedAt);
  if (state === "complete") return "completed";
  if (state === "reopened") return "ready";
  return nowMs - Date.parse(finishedAt) <= READY_WINDOW_MS ? "ready" : "completed";
}

function newestOpenPullRequest(thread: OrchestrationV2ThreadShell): AgentTaskItem["pullRequest"] {
  let best: AgentTaskItem["pullRequest"];
  for (const link of threadPullRequestsOf(thread)) {
    if (link.source === "stack-dismissed") continue;
    const snapshot = link.snapshot;
    if (!snapshot || snapshot.state !== "open" || snapshot.isDraft) continue;
    const updatedAt = snapshot.updatedAt ?? link.linkedAt;
    if (best && best.updatedAt >= updatedAt) continue;
    best = {
      number: link.number,
      url: link.url,
      title: snapshot.title ?? `${link.repository} #${link.number}`,
      state: snapshot.state,
      updatedAt,
    };
  }
  return best;
}

const SIGN_IN_WALLS = {
  login: "Sign-in page",
  two_factor: "Two-step code",
  captcha: "Captcha",
  other: "Sign-in needed",
} as const;

/**
 * What a sign-in, spend or secret-use card shows. `requestId` is the id the answer route takes;
 * a sign-in card already stands for every conversation waiting on that site.
 */
function accessDraft(approval: AgentApproval): Pick<Draft, "key" | "title" | "detail" | "access"> {
  switch (approval._tag) {
    case "sign_in":
      return {
        key: `access:sign-in:${approval.id}`,
        title: `Sign in to ${approval.host}`,
        detail: SIGN_IN_WALLS[approval.wall],
        access: {
          kind: "sign-in",
          requestId: approval.id,
          service: approval.host,
          url: approval.url,
          amountUsd: null,
          reason: SIGN_IN_WALLS[approval.wall],
        },
      };
    case "spend": {
      const amount = Number(approval.amount);
      return {
        key: `access:spend:${approval.id}`,
        title: `Approve ${approval.amount} ${approval.currency} to ${approval.payee}`,
        detail: oneLine(approval.purpose),
        access: {
          kind: "spend",
          requestId: approval.id,
          service: approval.payee,
          url: approval.link,
          amountUsd: approval.currency === "USD" && Number.isFinite(amount) ? amount : null,
          reason: approval.purpose,
        },
      };
    }
    case "secret_use":
      return {
        key: `access:secret:${approval.id}`,
        title: `Use the secret ${approval.secretName}`,
        detail: oneLine(approval.purpose),
        access: {
          kind: "secret",
          requestId: approval.id,
          service: approval.secretName,
          url: null,
          amountUsd: null,
          reason: approval.purpose,
        },
      };
  }
}

/** How many older asks from one goal ride on its newest card. */
export const EARLIER_ASKS_MAX = 10;
/** The longest ask sent whole so a client can judge whether it only points at a board item. */
const ASK_TEXT_MAX = 600;

/**
 * The Director board items a check-in's ask names, as `item_<first 8 hex>` (agents usually write
 * the short form), in order of first mention.
 */
function boardItemRefs(text: string): ReadonlyArray<string> {
  const refs = new Set<string>();
  for (const match of text.matchAll(/\bitem_([0-9a-f]{8})(?:-[0-9a-f-]+)?\b/gi))
    refs.add(`item_${match[1]!.toLowerCase()}`);
  return [...refs];
}

const byNewest = (a: AgentTaskItem, b: AgentTaskItem) =>
  (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.title.localeCompare(b.title);

type Draft = Omit<AgentTaskItem, "section">;

function threadItem(
  thread: OrchestrationV2ThreadShell,
  agentId: string | null,
  sources: AgentTaskSources,
): { readonly section: AgentTaskSection; readonly item: Draft } | null {
  const status = threadStatus(thread);
  const latest = thread.latestVisibleMessage;
  const message = latest?.role === "assistant" ? latest.text : null;
  const title = threadDisplayTitle(thread);
  const updatedAt = latest ? iso(latest.updatedAt) : iso(thread.updatedAt);
  const base = {
    key: `thread:${thread.id}`,
    source: "thread" as const,
    title,
    agentId,
    ownerLabel: agentId === null ? "Thread" : null,
    startedAt: null,
    updatedAt,
    threadId: thread.id as string,
  };
  const need = (
    kind: AgentTaskNeed,
    detail: string | null,
  ): { section: AgentTaskSection; item: Draft } => ({
    section: "needs-you",
    item: {
      ...base,
      need: kind,
      detail,
      ...(thread.pendingRuntimeRequest !== null && (kind === "approval" || kind === "input")
        ? {
            request: sources.requests?.get(thread.pendingRuntimeRequest.id) ?? {
              id: thread.pendingRuntimeRequest.id,
              kind: thread.pendingRuntimeRequest.kind,
              createdAt: iso(thread.pendingRuntimeRequest.createdAt),
              respondable: false,
              detail: null,
            },
          }
        : {}),
    },
  });
  const blocked = status === "approval" || status === "input";
  // Recovery continues a cut run on its own; one still stopped needs someone to continue it.
  const stoppedByRestart = thread.stoppedByRestart === true;
  const failed = status === "failed" || stoppedByRestart;
  // An ordinary thread you settled or snoozed, or whose failure is over a week old, waits in the
  // sidebar rather than here, unless it is blocked on you.
  if (
    agentId === null &&
    !blocked &&
    (thread.settledOverride === "settled" ||
      (thread.snoozedUntil != null &&
        DateTime.toEpochMillis(thread.snoozedUntil) > sources.nowMs) ||
      (failed && sources.nowMs - DateTime.toEpochMillis(thread.updatedAt) > STALE_FAILURE_MS))
  )
    return null;
  if (status === "approval") return need("approval", oneLine(message));
  if (status === "input") return need("input", oneLine(message));
  if (hasPlanToReview(thread)) return need("plan", oneLine(message));
  if (stoppedByRestart) return need("failed", STOPPED_BY_RESTART);
  if (failed) return need("failed", oneLine(thread.lastError) ?? oneLine(message));
  const runaway = sources.runaways?.get(thread.id);
  if (runaway !== undefined) {
    const flagged = need(
      "uncertain",
      `Started itself ${runaway} times in ${RUNAWAY_WINDOW_MS / HOUR_MS} hours`,
    );
    const running = status === "working" || status === "waiting";
    return running ? { ...flagged, item: { ...flagged.item, runaway: true } } : flagged;
  }
  const startedAt =
    isoOrNull(thread.activityRunStartedAt) ??
    isoOrNull(thread.latestRunStartedAt) ??
    isoOrNull(thread.latestRunRequestedAt);
  const working = (detail: string | null) => ({
    section: "working" as const,
    item: { ...base, need: null, detail, startedAt },
  });
  if (status === "limited")
    return {
      section: "working",
      item: {
        ...base,
        need: null,
        detail: "Paused until the usage limit resets",
        startedAt: null,
        pausedForLimit: true,
      },
    };
  if (status === "waiting") {
    const helpers = thread.pendingBackgroundTasks?.length ?? 0;
    return working(`Waiting on ${helpers} ${helpers === 1 ? "helper" : "helpers"}`);
  }
  if (status === "working") return working(oneLine(message));
  // A conversation that never ran is not a task; one whose run finished is. A helper that finished
  // has reported back to the conversation it helped, which then asks for the OK itself.
  if (thread.latestRunId === null || thread.lineage.relationshipToParent === "subagent")
    return null;
  // Not `updatedAt`: any later event would move it and bring completed work back to Ready.
  const finishedAt =
    isoOrNull(thread.latestRunCompletedAt) ??
    isoOrNull(thread.latestRunStartedAt) ??
    isoOrNull(thread.latestRunRequestedAt) ??
    iso(thread.createdAt);
  const record = sources.completions.get(completionKey("thread", thread.id));
  const pullRequest = newestOpenPullRequest(thread);
  return {
    section: finishedSection(record, finishedAt, sources.nowMs),
    item: {
      ...base,
      need: null,
      detail: oneLine(message),
      completion: { kind: "thread", id: thread.id, completedAt: record?.completedAt ?? null },
      ...(pullRequest ? { pullRequest } : {}),
    },
  };
}

const STATE_ORDER = { running: 0, on: 1, paused: 2 } as const;

function scheduleItems(sources: AgentTaskSources): AgentTaskItem[] {
  const taskById = new Map(sources.scheduledTasks.map((task) => [task.id as string, task]));
  const folded = new Set<string>();
  const rows: Array<{ readonly item: AgentTaskItem; readonly nextAt: number }> = [];
  const push = (item: Omit<AgentTaskItem, "section">, nextRunAt: string | null) =>
    rows.push({
      item: { ...item, section: "scheduled" },
      nextAt: nextRunAt ? Date.parse(nextRunAt) : Number.POSITIVE_INFINITY,
    });
  for (const agent of sources.agents) {
    for (const goal of agent.goals ?? []) {
      const taskId = goal.scheduledTaskId ?? agentGoalTaskId(goal.id);
      folded.add(taskId);
      // A done goal is not scheduled work any more.
      if (goal.status === "done") continue;
      const task = taskById.get(taskId);
      const state =
        goal.status === "paused" ? "paused" : task?.lastRunStatus === "running" ? "running" : "on";
      const nextRunAt = task?.nextRunAt ?? null;
      push(
        {
          key: `schedule:goal:${agent.profile.id}:${goal.id}`,
          source: "schedule",
          title: goal.title,
          agentId: agent.profile.id,
          ownerLabel: null,
          need: null,
          detail: null,
          startedAt: null,
          updatedAt: null,
          threadId: task?.threadId ?? task?.runThreadId ?? agent.primaryThreadId,
          schedule: { taskId: task?.id ?? null, state, nextRunAt, cadence: goal.schedule },
        },
        nextRunAt,
      );
    }
  }
  const live = sources.agents.filter((agent) => !agent.archivedAt);
  for (const task of sources.scheduledTasks) {
    if (folded.has(task.id)) continue;
    const threadId = task.threadId;
    const agent =
      threadId === null
        ? undefined
        : live.find(
            (entry) =>
              entry.primaryThreadId === threadId || (entry.threadIds ?? []).includes(threadId),
          );
    const state = !task.enabled ? "paused" : task.lastRunStatus === "running" ? "running" : "on";
    push(
      {
        key: `schedule:task:${task.id}`,
        source: "schedule",
        title: task.title,
        agentId: agent?.profile.id ?? null,
        ownerLabel:
          agent !== undefined
            ? null
            : threadId !== null
              ? "A thread"
              : task.createdBy === "agent"
                ? "An agent"
                : "No thread",
        need: null,
        detail: goalIdFromTaskId(task.id) === null ? null : "Runs an agent's goal",
        startedAt: null,
        updatedAt: null,
        threadId: threadId ?? task.runThreadId ?? null,
        schedule: { taskId: task.id, state, nextRunAt: task.nextRunAt, cadence: task.schedule },
      },
      task.nextRunAt,
    );
  }
  return rows
    .toSorted(
      (a, b) =>
        STATE_ORDER[a.item.schedule!.state] - STATE_ORDER[b.item.schedule!.state] ||
        (a.nextAt === b.nextAt ? 0 : a.nextAt < b.nextAt ? -1 : 1) ||
        a.item.title.localeCompare(b.item.title),
    )
    .map((row) => row.item);
}

/**
 * Every task, in the five sections of the Tasks view: agent work first-class, ordinary threads
 * too. A helper with no conversation of its own still shows under Working; Director workers show
 * through their runs, not as threads. Completed is whole here; the stream pages it.
 */
export function buildAgentTaskSections(sources: AgentTaskSources): AgentTaskSectionsResult {
  const sections: Record<AgentTaskSection, AgentTaskItem[]> = {
    "needs-you": [],
    working: [],
    ready: [],
    scheduled: [],
    completed: [],
  };
  const add = (section: AgentTaskSection, item: Draft) =>
    sections[section].push({ ...item, section });
  const owners = agentThreadOwners(sources.agents, sources.assignments);
  // Archived helpers count as known too, so they are not shown again as threadless helpers.
  const known = new Set(sources.threads.map((thread) => thread.id as string));
  for (const thread of sources.threads) {
    if (thread.archivedAt !== null || thread.deletedAt != null) continue;
    if (isDirectorWorkerThread(thread.id) || isDirectorPlannerThread(thread.id)) continue;
    const agentId = ownerOf(thread, owners, sources.directorAgentId);
    const derived = threadItem(thread, agentId, sources);
    if (derived) add(derived.section, derived.item);
    // A helper the provider started before (or without) giving it a conversation.
    for (const task of thread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent") continue;
      const childThreadId = "childThreadId" in task ? (task.childThreadId ?? null) : null;
      if (childThreadId !== null && known.has(childThreadId)) continue;
      add("working", {
        key: `helper:${thread.id}:${task.taskId}`,
        source: "helper",
        title: task.description ?? "Helper",
        agentId,
        ownerLabel: agentId === null ? "Helper" : null,
        need: null,
        detail: `Helping with ${threadDisplayTitle(thread)}`,
        startedAt: null,
        updatedAt: iso(thread.updatedAt),
        threadId: thread.id,
        helper: { parentThreadId: thread.id, taskId: task.taskId, childThreadId },
      });
    }
  }
  const goalTitles = new Map<string, string>(
    sources.agents.flatMap((agent) =>
      (agent.goals ?? []).map((goal) => [`${agent.profile.id}:${goal.id}`, goal.title] as const),
    ),
  );
  // Only check-ins that ask the owner for a decision belong in Needs you (matching
  // AgentGoals.pendingCount); routine status reports are FYI. The newest pending ask per goal is
  // the card; older pending asks from the same goal ride on it as `earlierAsks`, still pending, so
  // repeated wakes do not stack duplicate cards and nothing is lost.
  const asksByGoal = new Map<string, Array<{ checkIn: AgentCheckIn; ask: string }>>();
  const newestCheckInsFirst = [...sources.checkIns].toSorted(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
  for (const checkIn of newestCheckInsFirst) {
    if (checkIn.status !== "pending") continue;
    const ask = oneLine(checkIn.needsFromOwner);
    if (ask === null) continue;
    const goalKey = `${checkIn.agentId}:${checkIn.goalId}`;
    const asks = asksByGoal.get(goalKey);
    if (asks) asks.push({ checkIn, ask });
    else asksByGoal.set(goalKey, [{ checkIn, ask }]);
  }
  for (const [goalKey, [newest, ...earlier]] of asksByGoal) {
    if (newest === undefined) continue;
    const { checkIn, ask } = newest;
    const itemRefs = boardItemRefs(checkIn.needsFromOwner ?? "");
    const askText = (checkIn.needsFromOwner ?? "").replace(/\s+/g, " ").trim();
    add("needs-you", {
      key: `check-in:${checkIn.id}`,
      source: "check-in",
      title: goalTitles.get(goalKey) ?? "Check-in",
      agentId: checkIn.agentId,
      ownerLabel: null,
      need: "check-in",
      detail: ask,
      startedAt: null,
      updatedAt: checkIn.createdAt,
      threadId:
        checkIn.threadId ??
        sources.agents.find((entry) => entry.profile.id === checkIn.agentId)?.primaryThreadId ??
        null,
      checkInId: checkIn.id,
      ...(itemRefs.length > 0 ? { itemRefs } : {}),
      ...(itemRefs.length === 1 && askText.length <= ASK_TEXT_MAX ? { askText } : {}),
      ...(earlier.length > 0
        ? {
            earlierAsks: earlier.slice(0, EARLIER_ASKS_MAX).map((entry) => {
              const entryRefs = boardItemRefs(entry.checkIn.needsFromOwner ?? "");
              const entryAskText = (entry.checkIn.needsFromOwner ?? "").replace(/\s+/g, " ").trim();
              return {
                checkInId: entry.checkIn.id,
                detail: entry.ask,
                createdAt: entry.checkIn.createdAt,
                ...(entryRefs.length > 0 ? { itemRefs: entryRefs } : {}),
                ...(entryRefs.length === 1 && entryAskText.length <= ASK_TEXT_MAX
                  ? { askText: entryAskText }
                  : {}),
              };
            }),
            earlierAsksTotal: earlier.length,
          }
        : {}),
    });
  }
  const threadsById = new Map(sources.threads.map((thread) => [thread.id as string, thread]));
  for (const approval of sources.approvals ?? []) {
    const thread = threadsById.get(approval.threadId);
    const agentId = thread ? ownerOf(thread, owners, sources.directorAgentId) : null;
    add("needs-you", {
      ...accessDraft(approval),
      source: "thread",
      agentId,
      ownerLabel: agentId === null ? approval.agentLabel : null,
      need: "input",
      startedAt: null,
      updatedAt: approval.createdAt,
      threadId: approval.threadId,
    });
  }
  const scheduleTitles = new Map(
    sources.scheduledTasks.map((task) => [task.id as string, task.title]),
  );
  for (const run of sources.directorRuns) {
    const base = {
      key: `director:${run.id}`,
      source: "director" as const,
      title: scheduleTitles.get(run.taskId) ?? "Director run",
      agentId: sources.directorAgentId,
      ownerLabel: sources.directorAgentId ? null : "Director",
      updatedAt: run.createdAt,
      threadId: run.workerThreadId as string,
    };
    const summary = oneLine(run.report?.summary ?? null);
    if (run.status === "uncertain")
      add("needs-you", {
        ...base,
        need: "uncertain",
        detail: "Check the worker before it runs again.",
        startedAt: null,
      });
    else if (run.status === "completed") {
      const record = sources.completions.get(completionKey("director", run.id));
      add(finishedSection(record, run.createdAt, sources.nowMs), {
        ...base,
        need: null,
        detail: summary,
        startedAt: null,
        completion: { kind: "director", id: run.id, completedAt: record?.completedAt ?? null },
      });
    } else add("working", { ...base, need: null, detail: summary, startedAt: run.createdAt });
  }
  return {
    sections: {
      "needs-you": sections["needs-you"].toSorted(byNewest),
      working: sections.working.toSorted(byNewest),
      ready: sections.ready.toSorted(byNewest),
      scheduled: scheduleItems(sources),
      completed: sections.completed.toSorted(byNewest),
    },
  };
}

/** What a subscriber has been sent, to diff the next build against. */
export interface AgentTasksSent {
  readonly items: ReadonlyMap<string, AgentTaskItem>;
  /** Each sent item as JSON, so the next build compares strings instead of encoding twice. */
  readonly encoded: ReadonlyMap<string, string>;
  readonly order: AgentTasksLiveEvent["order"];
  readonly completedTotal: number;
}

const sameKeys = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((key, index) => key === b[index]);

/**
 * The next message for a subscriber: everything when `previous` is null, otherwise only changed
 * items, with null when nothing it can see changed. Completed is cut to `completedLimit`.
 */
export function nextAgentTasksEvent(
  previous: AgentTasksSent | null,
  built: AgentTaskSectionsResult,
  completedLimit = AGENT_TASKS_COMPLETED_PAGE,
  /** Only these sections are sent; the rest go out empty. Absent sends all. */
  sections?: ReadonlyArray<AgentTaskSection>,
): { readonly event: AgentTasksLiveEvent; readonly sent: AgentTasksSent } | null {
  const shown = (section: AgentTaskSection) => sections === undefined || sections.includes(section);
  const visible = Object.fromEntries(
    AGENT_TASK_SECTIONS.map((section) => [
      section,
      !shown(section)
        ? []
        : section === "completed"
          ? built.sections.completed.slice(0, completedLimit)
          : built.sections[section],
    ]),
  ) as Record<AgentTaskSection, ReadonlyArray<AgentTaskItem>>;
  const order = Object.fromEntries(
    AGENT_TASK_SECTIONS.map((section) => [section, visible[section].map((item) => item.key)]),
  ) as unknown as AgentTasksLiveEvent["order"];
  const items = new Map(
    AGENT_TASK_SECTIONS.flatMap((section) => visible[section].map((item) => [item.key, item])),
  );
  const encoded = new Map([...items].map(([key, item]) => [key, JSON.stringify(item)]));
  const completedTotal = built.sections.completed.length;
  const sent = { items, encoded, order, completedTotal };
  if (previous === null)
    return {
      event: { reset: true, upserts: [...items.values()], removed: [], order, completedTotal },
      sent,
    };
  const upserts = [...items.values()].filter(
    (item) => previous.encoded.get(item.key) !== encoded.get(item.key),
  );
  const removed = [...previous.items.keys()].filter((key) => !items.has(key));
  const moved = AGENT_TASK_SECTIONS.some(
    (section) => !sameKeys(previous.order[section], order[section]),
  );
  if (
    upserts.length === 0 &&
    removed.length === 0 &&
    !moved &&
    completedTotal === previous.completedTotal
  )
    return null;
  return { event: { reset: false, upserts, removed, order, completedTotal }, sent };
}
