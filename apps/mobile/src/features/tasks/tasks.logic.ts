import { describeSchedule } from "@t3tools/client-runtime/operations/agent-goals";
import {
  TASK_SECTIONS,
  notNowKey,
  splitNotNow,
  stopTarget,
  taskCardActions,
  type AgentTasksState,
  type TaskSection,
} from "@t3tools/client-runtime/operations/agent-tasks";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import type {
  AgentTaskItem,
  EnvironmentId,
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts";

/**
 * What the phone's Tasks screen decides, with no React and no I/O. The server builds the five
 * sections (`agentTasks.live`) and client-runtime holds the rules the web Agents tab uses; this
 * puts several environments into one list and picks what a card can do from a phone.
 */

export interface EnvironmentTasks {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Null until the first list arrives. */
  readonly state: AgentTasksState | null;
  readonly error: string | null;
  /** The server predates the Tasks list; `error` says to update it, and there is nothing to retry. */
  readonly unsupported?: boolean;
}

export interface TaskRow {
  readonly environmentId: EnvironmentId;
  /** Set when more than one environment is shown, so each card says which machine it is on. */
  readonly environmentLabel: string | null;
  readonly item: AgentTaskItem;
}

export type TaskRows = Readonly<Record<TaskSection, ReadonlyArray<TaskRow>>>;

export interface MergedTasks {
  readonly sections: TaskRows;
  /** Every environment has sent its first list or failed. */
  readonly ready: boolean;
  /** An environment sent a list (or none is shown), so the sections and headline mean something. */
  readonly loaded: boolean;
  /** Completed holds this many across environments; only the newest pages are loaded. */
  readonly completedTotal: number;
  readonly errors: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly error: string;
    readonly unsupported: boolean;
  }>;
}

const EMPTY_ROWS: TaskRows = {
  "needs-you": [],
  working: [],
  ready: [],
  scheduled: [],
  completed: [],
};

const EMPTY_NOT_NOW: ReadonlySet<string> = new Set();

/** One list from each environment's stream, in the order the environments are shown. */
export function mergeEnvironmentTasks(environments: ReadonlyArray<EnvironmentTasks>): MergedTasks {
  const showMachine = environments.length > 1;
  const sections: Record<TaskSection, TaskRow[]> = {
    "needs-you": [],
    working: [],
    ready: [],
    scheduled: [],
    completed: [],
  };
  let completedTotal = 0;
  const errors: MergedTasks["errors"][number][] = [];
  for (const environment of environments) {
    if (environment.error !== null)
      errors.push({
        environmentId: environment.environmentId,
        label: environment.label,
        error: environment.error,
        unsupported: environment.unsupported === true,
      });
    if (environment.state === null) continue;
    completedTotal += environment.state.completedTotal;
    for (const { id } of TASK_SECTIONS)
      for (const item of environment.state.sections[id])
        sections[id].push({
          environmentId: environment.environmentId,
          environmentLabel: showMachine ? environment.label : null,
          item,
        });
  }
  // Completed is newest first across machines, as each machine sends its own newest first.
  sections.completed.sort((a, b) =>
    (b.item.completion?.completedAt ?? b.item.updatedAt ?? "").localeCompare(
      a.item.completion?.completedAt ?? a.item.updatedAt ?? "",
    ),
  );
  return {
    sections: environments.length === 0 ? EMPTY_ROWS : sections,
    ready: environments.every(
      (environment) => environment.state !== null || environment.error !== null,
    ),
    loaded:
      environments.length === 0 || environments.some((environment) => environment.state !== null),
    completedTotal,
    errors,
  };
}

/** A card's stable identity across machines: two environments can both have `thread:<id>`. */
export const taskRowKey = (row: TaskRow): string =>
  `${row.environmentId}|${row.item.key}|${row.item.request?.id ?? row.item.checkInId ?? ""}`;

/**
 * The server-synced `notNow` dismissal key for a `needs-you` item, matching Desktop's Agents tab
 * (`notNowKey(item)` from `@t3tools/client-runtime/operations/agent-tasks`).
 */
export function taskNotNowKey(item: AgentTaskItem): string | null {
  if (item.section !== "needs-you") return null;
  const candidate =
    "notNowKey" in item && typeof item.notNowKey === "string"
      ? item.notNowKey.trim()
      : notNowKey(item).trim();
  return candidate.length > 0 && candidate !== "|" ? candidate : null;
}

/**
 * Splits merged `needs-you` rows into active (`shown`) and put-off (`later`) rows using each row's
 * own environment `notNow` set so dismissals never leak across machines.
 */
export function splitTaskRowsNotNow(
  rows: ReadonlyArray<TaskRow>,
  notNowByEnvironment: ReadonlyMap<EnvironmentId, ReadonlySet<string>>,
): { readonly shown: TaskRow[]; readonly later: TaskRow[] } {
  const shown: TaskRow[] = [];
  const later: TaskRow[] = [];
  for (const row of rows) {
    const keys = notNowByEnvironment.get(row.environmentId) ?? EMPTY_NOT_NOW;
    if (keys.size === 0) {
      shown.push(row);
      continue;
    }
    const explicitKey =
      "notNowKey" in row.item && typeof row.item.notNowKey === "string"
        ? row.item.notNowKey.trim()
        : null;
    const isPutOff =
      explicitKey !== null ? keys.has(explicitKey) : splitNotNow([row.item], keys).later.length > 0;
    if (isPutOff) {
      later.push(row);
    } else {
      shown.push(row);
    }
  }
  return { shown, later };
}

/** What a card offers from the phone. Retry and plan approval stay in the thread for now. */
export type MobileTaskAction =
  | "access"
  | "approval"
  | "answer"
  | "review-check-in"
  | "stop"
  | "mark-complete"
  | "reopen"
  | "open";

/**
 * The choices an approval offers: the provider's own, as the thread's approval card shows them,
 * or Approve and Deny when the provider sends no list.
 */
export function approvalChoices(
  request: NonNullable<AgentTaskItem["request"]>,
): ReadonlyArray<ProviderApprovalOption> {
  if (request.options && request.options.length > 0) return request.options;
  return [
    { decision: "accept", label: "Approve" },
    { decision: "decline", label: "Deny" },
  ];
}

export const approvalTone = (
  decision: ProviderApprovalDecision,
): "primary" | "danger" | "neutral" =>
  decision === "accept"
    ? "primary"
    : decision === "decline" || decision === "cancel"
      ? "danger"
      : "neutral";

/** What happened, in the words the card shows once you acted. */
export function approvalResult(decision: ProviderApprovalDecision): string {
  return decision === "decline" || decision === "cancel" ? "Denied" : "Approved";
}

export function mobileTaskActions(item: AgentTaskItem): ReadonlyArray<MobileTaskAction> {
  const shared = taskCardActions(item);
  const actions: MobileTaskAction[] = [];
  const request = item.request;
  // Sign-in, spend, and saved-key secret_use approvals are all answerable on the phone.
  if (item.section === "needs-you" && item.access) actions.push("access");
  if (
    item.section === "needs-you" &&
    item.need === "approval" &&
    request?.respondable === true &&
    item.threadId !== null
  )
    actions.push("approval");
  if (shared.includes("answer")) actions.push("answer");
  if (shared.includes("review-check-in")) actions.push("review-check-in");
  if (shared.includes("stop")) actions.push("stop");
  if (shared.includes("mark-complete")) actions.push("mark-complete");
  if (shared.includes("reopen")) actions.push("reopen");
  if (shared.includes("open")) actions.push("open");
  return actions;
}

/** A line under the card's buttons when the phone cannot act on it here. */
export function taskHint(item: AgentTaskItem): string | null {
  if (item.section === "needs-you" && item.request && !item.request.respondable)
    return "This one needs an answer in its thread. Open it to respond.";
  if (item.section === "working" && item.source === "helper" && stopTarget(item) === null)
    return "Stops with the conversation it helps";
  if (item.section === "needs-you" && (item.need === "plan" || item.need === "failed"))
    return item.need === "plan"
      ? "Open the thread to review the plan."
      : "Open the thread to retry.";
  return null;
}

/** The questions of a pending request, in the shape the thread's own answer helpers take. */
export function questionsOf(item: AgentTaskItem): ReadonlyArray<ThreadUserInputQuestion> {
  return (item.request?.questions ?? []).map((question) => ({
    ...question,
    multiSelect: question.multiSelect ?? false,
  }));
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A duration in words: "5 minutes", "2 hours", "3 days". */
export function span(ms: number): string {
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  if (ms < HOUR) return unit(Math.max(1, Math.round(ms / MINUTE)), "minute");
  if (ms < DAY) return unit(Math.round(ms / HOUR), "hour");
  return unit(Math.round(ms / DAY), "day");
}

/** When, in words: how long it has run, when it runs next, or when it last changed. */
export function taskWhen(item: AgentTaskItem, now: number): string | null {
  const schedule = item.schedule;
  if (item.section === "scheduled" && schedule) {
    const cadence = schedule.cadence ? describeSchedule(schedule.cadence) : null;
    const next =
      schedule.state === "paused"
        ? "Paused"
        : schedule.state === "running"
          ? "Running now"
          : schedule.nextRunAt === null || Number.isNaN(Date.parse(schedule.nextRunAt))
            ? "Not scheduled"
            : Date.parse(schedule.nextRunAt) <= now
              ? "Due now"
              : `Next run in ${span(Date.parse(schedule.nextRunAt) - now)}`;
    return cadence ? `${next} \u00b7 ${cadence}` : next;
  }
  if (item.pausedForLimit) return "Paused until the usage limit resets";
  const at = (iso: string | null) => {
    const time = iso === null ? Number.NaN : Date.parse(iso);
    return Number.isNaN(time) ? null : Math.max(0, now - time);
  };
  const running = item.section === "working" ? at(item.startedAt) : null;
  if (running !== null) return running < MINUTE ? "Just started" : `Running for ${span(running)}`;
  const updated = at(item.updatedAt);
  if (updated === null) return null;
  return updated < MINUTE ? "Just now" : `${span(updated)} ago`;
}

/** "$12.50", or null when the request names no amount. */
export function accessAmount(access: NonNullable<AgentTaskItem["access"]>): string | null {
  if (access.amountUsd === null) return null;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    access.amountUsd,
  );
}
