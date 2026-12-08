import {
  resolveSessionHelperStatus,
  type SessionStatusInput,
} from "@t3tools/client-runtime/state/session-status";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** No helper has reported anything for this long: say so instead of a bare spinner. */
export const WORKING_NOW_STALL_MS = 15 * 60_000;
const LATEST_STEP_MAX_LENGTH = 160;

export type WorkingNowSubagent = Pick<
  OrchestrationV2Subagent,
  "id" | "title" | "prompt" | "childThreadId" | "status" | "progress" | "updatedAt"
>;

/** The child thread's shell, as the sidebar sees it. */
export interface WorkingNowChildShell extends Omit<SessionStatusInput, "connectionConfirmed"> {
  readonly id: ThreadId;
  readonly title: string;
  readonly updatedAt: string;
  /** Which provider instance runs this thread, for the logo on the "Working" line. */
  readonly runtime?:
    | {
        readonly status: string;
        readonly activeRunId?: string | null;
        readonly providerInstanceId?: string | null;
      }
    | null
    | undefined;
  readonly modelSelection?: { readonly instanceId?: string | null } | null;
  readonly source?: {
    readonly latestVisibleMessage: { readonly text: string; readonly updatedAt: unknown } | null;
    readonly creationSource?: string | undefined;
    readonly lineage?: { readonly relationshipToParent: string | null };
  };
}

/** Agents are delegated sessions; everything else (commands, monitors, unnamed work) is a task. */
export type WorkingNowHelperKind = "agent" | "background_task";
/**
 * What is known about a helper right now. Only `running` is claimed as executing; `unconfirmed`
 * means the environment is not connected, so the last known details are kept without a claim.
 */
export type WorkingNowHelperState =
  | "running"
  | "queued"
  | "waiting"
  | "needs-input"
  | "unconfirmed";

export interface WorkingNowHelper {
  readonly key: string;
  readonly kind: WorkingNowHelperKind;
  readonly state: WorkingNowHelperState;
  readonly needsInput?: boolean;
  readonly title: string;
  /** One line: the helper's own progress note, else its newest finished message. */
  readonly latestStep: string | null;
  /** When this helper itself last reported; null when its provider gives no time. */
  readonly updatedAtMs: number | null;
  /**
   * The helper's own thread, when it has one. Only such a helper can be opened or stopped on
   * its own (a run interrupt on that thread, as `task_cancel` sends; no worktree is touched).
   * Work without a thread stops only with all of the parent's background work.
   */
  readonly childThreadId: ThreadId | null;
  /** The provider instance running this helper; null when nothing says. */
  readonly providerInstanceId: string | null;
}

export interface WorkingNow {
  readonly helpers: ReadonlyArray<WorkingNowHelper>;
  /** Running helpers that have each been quiet for `WORKING_NOW_STALL_MS`. */
  readonly stalled: ReadonlyArray<string>;
}

function epochMillis(value: unknown): number | null {
  if (DateTime.isDateTime(value)) {
    const millis = DateTime.toEpochMillis(value);
    return Number.isFinite(millis) ? millis : null;
  }
  if (typeof value === "string") {
    const millis = Date.parse(value);
    return Number.isFinite(millis) ? millis : null;
  }
  return null;
}

function latest(...values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : Math.max(...known);
}

/** First non-empty line, whitespace collapsed, cut to fit one row. */
export function oneLine(text: string | null | undefined): string | null {
  const line = text
    ?.split(/\r?\n/u)
    .map((part) => part.replace(/\s+/gu, " ").trim())
    .find((part) => part.length > 0);
  if (!line) return null;
  return line.length > LATEST_STEP_MAX_LENGTH
    ? `${line.slice(0, LATEST_STEP_MAX_LENGTH - 1).trimEnd()}…`
    : line;
}

const SUBAGENT_RECORD_STATES: ReadonlyMap<string, WorkingNowHelperState> = new Map([
  ["pending", "queued"],
  ["running", "running"],
  ["waiting", "waiting"],
]);

/** The child session's own state, or null when it is not doing anything the parent waits on. */
function childState(
  shell: WorkingNowChildShell,
  connectionConfirmed: boolean,
): WorkingNowHelperState | null {
  return resolveSessionHelperStatus(shell, connectionConfirmed).state;
}

/**
 * A subagent the provider started itself (a Claude background agent). Its thread never gets
 * runs, so its session always looks idle; the parent's record of it is the truth, and is settled
 * when the subagent finishes or its process ends.
 */
function isProviderNativeChild(shell: WorkingNowChildShell): boolean {
  return (
    shell.source?.creationSource === "provider" &&
    shell.source.lineage?.relationshipToParent === "subagent"
  );
}

/**
 * The helpers a thread is waiting on right now, for the "Working" line under the last message. Sources, in order:
 * the projection's delegated subagents (including ones whose thread does not exist yet), child
 * threads the relationship graph links as this thread's subagents, and the provider's own
 * background roster. Each helper appears once.
 */
export function deriveWorkingNow(input: {
  readonly subagents: ReadonlyArray<WorkingNowSubagent>;
  /** Subagent child thread ids from `deriveThreadRelationshipGraph`, outgoing edges only. */
  readonly childThreadIds: ReadonlyArray<ThreadId>;
  readonly pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly shellsById: ReadonlyMap<ThreadId, WorkingNowChildShell>;
  /** The environment is connected and its snapshot is current; otherwise nothing is claimed. */
  readonly connectionConfirmed: boolean;
  readonly now: number;
  /** Work without its own thread runs on the parent's provider instance. */
  readonly parentProviderInstanceId?: string | null;
}): WorkingNow {
  const confirmed = (state: WorkingNowHelperState): WorkingNowHelperState =>
    input.connectionConfirmed ? state : "unconfirmed";
  const helpers: WorkingNowHelper[] = [];
  const seenThreads = new Set<ThreadId>();
  const seenTasks = new Set<string>();
  // Provider-native subagents can be listed twice, once as a projected node and once in the
  // provider roster under its own task id; a threadless pair matches by name.
  const threadlessTitles = new Set<string>();

  const parentInstanceId = input.parentProviderInstanceId ?? null;
  const instanceOf = (shell: WorkingNowChildShell | undefined): string | null =>
    shell
      ? (shell.runtime?.providerInstanceId ?? shell.modelSelection?.instanceId ?? parentInstanceId)
      : parentInstanceId;

  const fromChild = (shell: WorkingNowChildShell | undefined) => ({
    step: oneLine(shell?.source?.latestVisibleMessage?.text),
    updatedAtMs: latest(
      shell ? epochMillis(shell.updatedAt) : null,
      epochMillis(shell?.source?.latestVisibleMessage?.updatedAt),
    ),
  });

  // What the parent's records say about each provider-native child, so a stale roster entry
  // never outlives a settled record.
  const nativeRecordStates = new Map<ThreadId, WorkingNowHelperState | null>();
  for (const subagent of input.subagents) {
    if (subagent.childThreadId === null) continue;
    const recordState = SUBAGENT_RECORD_STATES.get(subagent.status);
    nativeRecordStates.set(
      subagent.childThreadId,
      recordState === undefined ? null : confirmed(recordState),
    );
  }

  for (const subagent of input.subagents) {
    const shell =
      subagent.childThreadId === null ? undefined : input.shellsById.get(subagent.childThreadId);
    const recordState = SUBAGENT_RECORD_STATES.get(subagent.status);
    const fromRecord = recordState === undefined ? null : confirmed(recordState);
    // A resumed delegated child can outlive its delegation record; its own session is the truth.
    // A provider-native child has no session of its own to ask.
    const state = shell
      ? (childState(shell, input.connectionConfirmed) ??
        (isProviderNativeChild(shell) ? fromRecord : null))
      : fromRecord;
    if (state === null) continue;
    seenTasks.add(subagent.id);
    if (subagent.childThreadId !== null) seenThreads.add(subagent.childThreadId);
    const child = fromChild(shell);
    const title =
      oneLine(subagent.title ? formatSubagentDisplayTitle(subagent.title) : null) ??
      oneLine(shell?.title) ??
      oneLine(subagent.prompt) ??
      "Untitled agent";
    if (subagent.childThreadId === null) threadlessTitles.add(title);
    helpers.push({
      key: `subagent:${subagent.id}`,
      kind: "agent",
      state,
      ...(shell && resolveSessionHelperStatus(shell, input.connectionConfirmed).needsInput
        ? { needsInput: true }
        : {}),
      title,
      latestStep: oneLine(subagent.progress) ?? child.step,
      updatedAtMs: latest(epochMillis(subagent.updatedAt), child.updatedAtMs),
      childThreadId: subagent.childThreadId,
      providerInstanceId: instanceOf(shell),
    });
  }

  for (const childThreadId of input.childThreadIds) {
    if (seenThreads.has(childThreadId)) continue;
    const shell = input.shellsById.get(childThreadId);
    const state = shell ? childState(shell, input.connectionConfirmed) : null;
    if (!shell || state === null) continue;
    seenThreads.add(childThreadId);
    const child = fromChild(shell);
    helpers.push({
      key: `thread:${childThreadId}`,
      kind: "agent",
      state,
      ...(resolveSessionHelperStatus(shell, input.connectionConfirmed).needsInput
        ? { needsInput: true }
        : {}),
      title: oneLine(shell.title) ?? "Untitled agent",
      latestStep: child.step,
      updatedAtMs: child.updatedAtMs,
      childThreadId,
      providerInstanceId: instanceOf(shell),
    });
  }

  for (const task of input.pendingBackgroundTasks) {
    const childThreadId = task.kind === "subagent" ? (task.childThreadId ?? null) : null;
    if (
      seenTasks.has(task.taskId) ||
      (childThreadId !== null && seenThreads.has(childThreadId)) ||
      (task.kind === "subagent" &&
        childThreadId === null &&
        threadlessTitles.has(oneLine(task.description) ?? ""))
    )
      continue;
    seenTasks.add(task.taskId);
    if (childThreadId !== null) seenThreads.add(childThreadId);
    const shell = childThreadId === null ? undefined : input.shellsById.get(childThreadId);
    const child = fromChild(shell);
    // The roster lists work the provider still holds open; a child thread can say more.
    const fromRoster = task.state === null ? null : confirmed(task.state ?? "running");
    const state = shell
      ? (childState(shell, input.connectionConfirmed) ??
        (!isProviderNativeChild(shell)
          ? null
          : childThreadId !== null && nativeRecordStates.has(childThreadId)
            ? (nativeRecordStates.get(childThreadId) ?? null)
            : fromRoster))
      : fromRoster;
    if (state === null) continue;
    helpers.push({
      key: `task:${task.taskId}`,
      kind: task.kind === "subagent" ? "agent" : "background_task",
      state,
      ...((
        shell
          ? resolveSessionHelperStatus(shell, input.connectionConfirmed).needsInput
          : input.connectionConfirmed && task.needsInput
      )
        ? { needsInput: true }
        : {}),
      title:
        oneLine(task.description) ??
        oneLine(shell?.title) ??
        (task.kind === "subagent" ? "Untitled agent" : "Background task"),
      latestStep: child.step,
      updatedAtMs: latest(epochMillis(task.updatedAt), child.updatedAtMs),
      childThreadId,
      providerInstanceId: instanceOf(shell),
    });
  }

  return { helpers, stalled: stalledWorkingNowHelpers(helpers, input.now) };
}

/**
 * Keys of running helpers that have each been quiet for `WORKING_NOW_STALL_MS`, judged one by
 * one so a busy helper never hides a stuck one. Helpers without a time are not judged.
 */
export function stalledWorkingNowHelpers(
  helpers: ReadonlyArray<Pick<WorkingNowHelper, "key" | "state" | "updatedAtMs">>,
  now: number,
): ReadonlyArray<string> {
  return helpers
    .filter(
      (helper) =>
        helper.state === "running" &&
        helper.updatedAtMs !== null &&
        now - helper.updatedAtMs >= WORKING_NOW_STALL_MS,
    )
    .map((helper) => helper.key);
}

/** Counts retain execution states; queued helpers are never counted as running. */
export function describeWorkingNowCounts(
  helpers: ReadonlyArray<Pick<WorkingNowHelper, "kind" | "state">>,
): string {
  const states = ["running", "queued", "waiting", "needs-input", "unconfirmed"] as const;
  return states
    .flatMap((state) => {
      const matching = helpers.filter((helper) => helper.state === state);
      const agents = matching.filter((helper) => helper.kind === "agent").length;
      const tasks = matching.length - agents;
      const label = state === "needs-input" ? "awaiting input" : state;
      return [
        agents > 0 ? `${agents} ${agents === 1 ? "agent" : "agents"} ${label}` : null,
        tasks > 0
          ? `${tasks} ${tasks === 1 ? "background task" : "background tasks"} ${label}`
          : null,
      ].filter((part) => part !== null);
    })
    .join(" · ");
}

const STATE_TEXT: Record<WorkingNowHelperState, string> = {
  running: "Running",
  queued: "Queued, not started",
  waiting: "Waiting",
  "needs-input": "Needs your input",
  unconfirmed: "Status unavailable until reconnected",
};

/** The state in words, for the row and its accessible name. */
export function describeWorkingNowState(state: WorkingNowHelperState): string {
  return STATE_TEXT[state];
}

/** What the row's second line says when the helper has not reported a step. */
export function workingNowFallbackStep(state: WorkingNowHelperState): string {
  return state === "running" ? "No progress reported yet" : STATE_TEXT[state];
}

/** "updated 40s ago", "updated 3m ago": short enough for one row. */
export function formatUpdatedAgo(updatedAtMs: number | null, now: number): string | null {
  if (updatedAtMs === null) return null;
  const seconds = Math.max(0, Math.round((now - updatedAtMs) / 1000));
  if (seconds < 60) return `updated ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `updated ${hours}h ago`;
  return `updated ${Math.floor(hours / 24)}d ago`;
}

function plural(count: number, singular: string, pluralWord: string): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/**
 * The words on the one-line indicator under the last message. "Working" claims execution, so it
 * is used only while a helper is confirmed running; otherwise the line says "Background work"
 * and the caller keeps it still.
 */
export function describeWorkingAgentsLine(
  helpers: ReadonlyArray<Pick<WorkingNowHelper, "kind" | "state">>,
): { readonly lead: string; readonly counts: string; readonly running: boolean } {
  const agents = helpers.filter((helper) => helper.kind === "agent").length;
  const tasks = helpers.length - agents;
  const counts = [
    agents > 0 ? plural(agents, "agent", "agents") : null,
    tasks > 0 ? plural(tasks, "task", "tasks") : null,
  ].filter((part) => part !== null);
  const running = helpers.some((helper) => helper.state === "running");
  return {
    lead: running ? "Working" : "Background work",
    // "2 background tasks" when tasks are all there is; "2 agents, 1 task" when mixed.
    counts: agents === 0 ? plural(tasks, "background task", "background tasks") : counts.join(", "),
    running,
  };
}

/** One provider instance id per distinct provider, in helper order, capped for the line. */
export function workingAgentsLineProviders(
  helpers: ReadonlyArray<Pick<WorkingNowHelper, "providerInstanceId">>,
  max = 3,
): { readonly instanceIds: ReadonlyArray<string>; readonly hasUnknown: boolean } {
  const seen = new Set<string>();
  let hasUnknown = false;
  for (const helper of helpers) {
    if (helper.providerInstanceId === null) hasUnknown = true;
    else seen.add(helper.providerInstanceId);
  }
  return { instanceIds: [...seen].slice(0, max), hasUnknown };
}
