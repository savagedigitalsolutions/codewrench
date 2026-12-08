import type {
  AgentTaskItem,
  AgentTaskRequest,
  AgentTaskNeed,
  AgentTaskSection,
  AgentTasksLiveEvent,
} from "@t3tools/contracts";
import { agentHeadline } from "@t3tools/shared/agentHeadline";
import { shortHash } from "@t3tools/shared/inboxState";

/**
 * The Agents tab's Tasks list as a client holds it: the server sends every item once, then only
 * what changed, and this folds those messages into the five sections in display order.
 */
export interface AgentTasksState {
  readonly items: ReadonlyMap<string, AgentTaskItem>;
  readonly sections: Readonly<Record<AgentTaskSection, ReadonlyArray<AgentTaskItem>>>;
  /** Completed holds this many in all; only the newest page is in `sections.completed`. */
  readonly completedTotal: number;
}

/** Applies one stream message. Unchanged items keep their identity, so rows can skip renders. */
export function applyAgentTasksEvent(
  state: AgentTasksState | null,
  event: AgentTasksLiveEvent,
): AgentTasksState {
  const items = new Map(event.reset || state === null ? [] : state.items);
  for (const key of event.removed) items.delete(key);
  for (const item of event.upserts) items.set(item.key, item);
  const pick = (keys: ReadonlyArray<string>) =>
    keys.flatMap((key) => {
      const item = items.get(key);
      return item === undefined ? [] : [item];
    });
  return {
    items,
    sections: {
      "needs-you": pick(event.order["needs-you"]),
      working: pick(event.order.working),
      ready: pick(event.order.ready),
      scheduled: pick(event.order.scheduled),
      completed: pick(event.order.completed),
    },
    completedTotal: event.completedTotal,
  };
}

/*
 * How a client words and acts on the list, shared by the web Agents tab and the phone's Tasks
 * screen so both show the same sections, headline and buttons.
 */

export type TaskSection = AgentTaskSection;

export const TASK_SECTIONS: ReadonlyArray<{ readonly id: TaskSection; readonly label: string }> = [
  { id: "needs-you", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "ready", label: "Ready for your OK" },
  { id: "scheduled", label: "Scheduled" },
  { id: "completed", label: "Completed" },
];

export type TaskNeed = AgentTaskNeed;

export const TASK_NEED_LABEL: Readonly<Record<TaskNeed, string>> = {
  approval: "Approval waiting",
  input: "Question waiting",
  plan: "Plan to review",
  "check-in": "Check-in to review",
  failed: "Run failed",
  uncertain: "Outcome uncertain",
};

export type AgentTaskSections = Readonly<Record<TaskSection, ReadonlyArray<AgentTaskItem>>>;

/** Only the tasks of one agent, or everything for "All channels". */
export function scopeAgentTasks(
  tasks: AgentTaskSections,
  agentId: string | null,
): AgentTaskSections {
  if (agentId === null) return tasks;
  const keep = (list: ReadonlyArray<AgentTaskItem>) =>
    list.filter((task) => task.agentId === agentId);
  return {
    "needs-you": keep(tasks["needs-you"]),
    working: keep(tasks.working),
    ready: keep(tasks.ready),
    scheduled: keep(tasks.scheduled),
    completed: keep(tasks.completed),
  };
}

/** The demo's alert, from two counts and no model call: "5 things in progress and 2 that need you". */
export function taskHeadline(tasks: {
  readonly "needs-you": ReadonlyArray<unknown>;
  readonly working: ReadonlyArray<unknown>;
}): string {
  return agentHeadline(tasks.working.length, tasks["needs-you"].length);
}

export type TaskCardAction =
  | "approve"
  | "answer"
  | "approve-plan"
  | "review-check-in"
  | "retry"
  | "stop"
  | "mark-complete"
  | "reopen"
  | "not-now"
  | "close"
  | "open";

/** What Retry sends to a thread whose run failed: an ordinary message, through the composer's path. */
export const RETRY_MESSAGE = "Please try that again.";

/** The decision Approve sends: "accept", when the provider offers it or offers no list. */
export function approveDecision(request: NonNullable<AgentTaskItem["request"]>): "accept" | null {
  if (!request.options || request.options.length === 0) return "accept";
  return request.options.some((option) => option.decision === "accept") ? "accept" : null;
}

/**
 * The conversation Stop interrupts: a task's own, a helper's own, or a running thread that keeps
 * starting itself. A helper with no conversation of its own has no Stop, because interrupting
 * would stop its parent instead.
 */
export function stopTarget(item: AgentTaskItem): string | null {
  if (item.runaway && item.threadId) return item.threadId;
  if (item.section !== "working" || item.pausedForLimit) return null;
  if (item.source === "helper") return item.helper?.childThreadId ?? null;
  if (item.source === "thread" || item.source === "director") return item.threadId;
  return null;
}

/** The buttons a task card has, from what it is and what can be answered from here. */
export function taskCardActions(item: AgentTaskItem): ReadonlyArray<TaskCardAction> {
  const actions: TaskCardAction[] = [];
  if (item.section === "needs-you") {
    const request = item.request;
    if (item.need === "approval" && request?.respondable && approveDecision(request))
      actions.push("approve");
    if (item.need === "input" && request?.respondable && (request.questions?.length ?? 0) > 0)
      actions.push("answer");
    if (item.need === "plan" && item.threadId) actions.push("approve-plan");
    if (item.need === "check-in" && item.checkInId) actions.push("review-check-in");
    if (item.need === "failed" && item.threadId) actions.push("retry");
    actions.push("not-now", "close");
  }
  if (stopTarget(item)) actions.push("stop");
  if (item.completion && item.section === "ready") actions.push("mark-complete");
  if (item.completion && item.section === "completed") actions.push("reopen");
  if (item.threadId) actions.push("open");
  return actions;
}

/** The longest key kept whole; the server stores them, so they stay small. */
const NOT_NOW_KEY_MAX_LENGTH = 160;

/** "Not now" holds one request or check-in, so a new one on the same task shows again. */
export const notNowKey = (item: AgentTaskItem): string => {
  const key = `${item.key}|${item.request?.id ?? item.checkInId ?? item.updatedAt ?? ""}`.trim();
  return key.length > NOT_NOW_KEY_MAX_LENGTH ? `${key.slice(0, 120)}~${shortHash(key)}` : key;
};

/** Needs you, with what the owner put off moved to its own group at the end. */
export function splitNotNow(
  items: ReadonlyArray<AgentTaskItem>,
  notNow: ReadonlySet<string>,
): { readonly shown: AgentTaskItem[]; readonly later: AgentTaskItem[] } {
  const shown: AgentTaskItem[] = [];
  const later: AgentTaskItem[] = [];
  for (const item of items) (notNow.has(notNowKey(item)) ? later : shown).push(item);
  return { shown, later };
}

/** The note a request closed from its card keeps. */
export const CLOSED_BY_OWNER = "Closed by Owner";

/**
 * What Close does to a card: cancels its question or approval, closes its sign-in, spend or
 * secret request, or, for a card with nothing to cancel (a check-in, a failed run, a plan), puts
 * it away like Not now.
 */
export type TaskCloseTarget =
  | {
      readonly kind: "request";
      readonly threadId: string;
      readonly requestId: AgentTaskRequest["id"];
    }
  | {
      readonly kind: "access";
      readonly access: "sign-in" | "spend" | "secret";
      readonly requestId: string;
    }
  | { readonly kind: "put-away"; readonly key: string };

export function closeTarget(item: AgentTaskItem): TaskCloseTarget {
  if (item.access) {
    return { kind: "access", access: item.access.kind, requestId: item.access.requestId };
  }
  if (item.request && item.threadId) {
    return { kind: "request", threadId: item.threadId, requestId: item.request.id };
  }
  return { kind: "put-away", key: notNowKey(item) };
}

/**
 * Needs-you items without the sign-in, spend and secret rows: a client that shows the approval
 * cards already shows each of those once.
 */
export const withoutAccessItems = (items: ReadonlyArray<AgentTaskItem>): AgentTaskItem[] =>
  items.filter((item) => !item.access);

/** Per agent: what needs the owner (less what they put off with Not now) and what is working. */
export function countTasksByAgent(
  sections: {
    readonly "needs-you": ReadonlyArray<AgentTaskItem>;
    readonly working: ReadonlyArray<AgentTaskItem>;
  } | null,
  notNow: ReadonlySet<string>,
): Map<string, { needs: number; working: number }> {
  const counts = new Map<string, { needs: number; working: number }>();
  const add = (items: ReadonlyArray<AgentTaskItem>, key: "needs" | "working") => {
    for (const task of items) {
      if (!task.agentId) continue;
      const entry = counts.get(task.agentId) ?? { needs: 0, working: 0 };
      entry[key] += 1;
      counts.set(task.agentId, entry);
    }
  };
  if (sections === null) return counts;
  add(splitNotNow(sections["needs-you"], notNow).shown, "needs");
  add(sections.working, "working");
  return counts;
}
