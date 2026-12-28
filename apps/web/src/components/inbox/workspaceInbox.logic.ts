import { notNowKey } from "@t3tools/client-runtime/operations/agent-tasks";
import {
  hiddenAsAutomation,
  isThreadActivelyShelvedAsSettled,
  isThreadMarkedSettled,
  matchesThreadAttentionFilter,
  sortThreadsByLastUpdate,
} from "@t3tools/client-runtime/state/thread-attention";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadRowSecondLine } from "@t3tools/client-runtime/state/thread-row-summary";
import {
  hasPlanReadyPrompt,
  resolveThreadStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  type AgentTaskItem,
  type EnvironmentId,
} from "@t3tools/contracts";
import { formatSubagentDisplayTitle } from "@t3tools/shared/subagentTitle";

export const INBOX_GROUPS = [
  { id: "decide", title: "Decide" },
  { id: "issues", title: "System Issues" },
  { id: "working", title: "Working On" },
  { id: "finished", title: "Finished or Stopped" },
  { id: "later", title: "Put Off" },
] as const;
export type InboxGroupId = (typeof INBOX_GROUPS)[number]["id"];
/** What a session's mark shows: its group, except for work that was stopped or waits for a limit. */
export type InboxState = InboxGroupId | "stopped" | "paused";
export type InboxGroups = Readonly<Record<InboxGroupId, ReadonlyArray<EnvironmentThreadShell>>>;

const ACCESS_NEED = {
  "sign-in": "Needs you to sign in",
  spend: "Needs a spend approved",
  secret: "Needs a secret allowed",
} as const;

/** What the user has to answer before this thread can go on, or null when it waits on nothing. */
export function inboxNeed(thread: EnvironmentThreadShell): string | null {
  if (thread.hasPendingApprovals) return "Needs approval";
  if (thread.hasPendingUserInput) return "Needs your answer";
  const access = thread.source.pendingAccessRequest;
  if (access) return ACCESS_NEED[access.kind];
  if (hasPlanReadyPrompt(thread)) return "Plan ready to review";
  return null;
}

/** What opening a waiting session is for, or null where nothing is asked. */
export function inboxAction(thread: EnvironmentThreadShell, group: InboxGroupId): string | null {
  if (group === "issues") return "Recover";
  if (group !== "decide") return null;
  if (thread.hasPendingApprovals) return "Review";
  if (thread.hasPendingUserInput) return "Answer";
  return thread.source.pendingAccessRequest?.kind === "sign-in" ? "Sign In" : "Review";
}

/** Paused by a usage limit with Auto-resume on, so it continues without the user. */
export function resumesOnItsOwn(thread: EnvironmentThreadShell): boolean {
  return (
    resolveThreadStatus(thread) === "limited" &&
    thread.limitRecovery?.autoResume === true &&
    thread.limitRecovery.runId === thread.latestRun?.runId
  );
}

/** Cut off by a server restart and not picked up again by itself, so someone has to continue it. */
function stoppedByRestart(thread: EnvironmentThreadShell): boolean {
  return thread.source.stoppedByRestart === true && resolveThreadStatus(thread) !== "working";
}

/** Why a session waits on the user, in a few words. */
export function inboxReason(thread: EnvironmentThreadShell, nowMs: number): string {
  return (
    inboxNeed(thread) ??
    (stoppedByRestart(thread) ? "Stopped by a restart" : threadRowSecondLine(thread, nowMs).status)
  );
}

export interface InboxHelper {
  readonly id: string;
  readonly title: string;
}

/**
 * The helpers at work for each session, by `inboxThreadKey`. A delegated helper is a session of its
 * own; one the provider started itself is only on its parent's background list.
 */
export function inboxHelpersByThread(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyMap<string, ReadonlyArray<InboxHelper>> {
  const helpers = new Map<string, InboxHelper[]>();
  const add = (key: string, helper: InboxHelper) => {
    const list = helpers.get(key);
    if (!list) helpers.set(key, [helper]);
    else if (!list.some(({ id }) => id === helper.id)) list.push(helper);
  };
  for (const thread of threads) {
    const { parentThreadId, relationshipToParent } = thread.lineage;
    const status = resolveThreadStatus(thread);
    if (
      relationshipToParent === "subagent" &&
      parentThreadId !== null &&
      (status === "working" || status === "waiting")
    ) {
      add(inboxThreadKey(thread.environmentId, parentThreadId), {
        id: thread.id,
        title: formatSubagentDisplayTitle(thread.title),
      });
    }
  }
  for (const thread of threads) {
    for (const task of thread.pendingBackgroundTasks) {
      if (task.kind !== "subagent") continue;
      add(inboxThreadKey(thread.environmentId, thread.id), {
        id: task.childThreadId ?? task.taskId,
        title: formatSubagentDisplayTitle(task.description ?? "Helper"),
      });
    }
  }
  return helpers;
}

/**
 * The Not Now keys of what each session asks, by `inboxThreadKey`, from the servers' Needs You
 * lists. Check-ins and Director runs are left out: the sidebar lists those on their own.
 */
export function inboxNotNowKeys(
  reports: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly items: ReadonlyArray<AgentTaskItem>;
  }>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const keys = new Map<string, string[]>();
  for (const { environmentId, items } of reports) {
    for (const item of items) {
      if (item.source !== "thread" || item.threadId === null) continue;
      const threadKey = inboxThreadKey(environmentId, item.threadId);
      const list = keys.get(threadKey);
      if (list) list.push(notNowKey(item));
      else keys.set(threadKey, [notNowKey(item)]);
    }
  }
  return keys;
}

/** What one session needs on its own, before its helpers or Not Now are counted. */
export function inboxGroupOf(thread: EnvironmentThreadShell): InboxGroupId | null {
  if (inboxNeed(thread) !== null) return "decide";
  const status = resolveThreadStatus(thread);
  if (status === "failed" || status === "limited" || stoppedByRestart(thread)) {
    if (isThreadMarkedSettled(thread)) return null;
    return resumesOnItsOwn(thread) ? "working" : "issues";
  }
  if (status === "working" || status === "waiting") return "working";
  // A conversation that never ran has nothing to report yet; the sidebar still lists it.
  return thread.latestRun === null ? null : "finished";
}

export function inboxStateOf(
  thread: EnvironmentThreadShell,
  group: InboxGroupId | null,
): InboxState | null {
  if (group === "working" && resumesOnItsOwn(thread)) return "paused";
  const status = thread.latestRun?.status;
  return group === "finished" && (status === "interrupted" || status === "cancelled")
    ? "stopped"
    : group;
}

/**
 * Every open session, grouped by what it needs from the user. Archived, settled and snoozed
 * sessions stay out by the same rules as the sidebar, with one difference: opening a failed
 * session does not clear it from System Issues, even for automation. It stays until it is retried
 * or settled. What the user put off with Not Now waits in its own group until it asks again.
 *
 * A saved agent's session is listed only while the server says it needs the user; the rest of its
 * work is under Agents. The Director's own runs are left to the decisions it raises.
 */
export function groupInboxThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: {
    readonly nowMs: number;
    readonly hideAutomation: boolean;
    readonly helpers?: ReturnType<typeof inboxHelpersByThread>;
    readonly isPutOff?: (thread: EnvironmentThreadShell) => boolean;
    readonly isAgentOwned?: (thread: EnvironmentThreadShell) => boolean;
    readonly isAsking?: (thread: EnvironmentThreadShell) => boolean;
  },
): InboxGroups {
  const groups: Record<InboxGroupId, EnvironmentThreadShell[]> = {
    decide: [],
    issues: [],
    working: [],
    finished: [],
    later: [],
  };
  const helpers = options.helpers ?? inboxHelpersByThread(threads);
  for (const thread of sortThreadsByLastUpdate(threads)) {
    if (thread.lineage.relationshipToParent === "subagent") continue;
    const ownGroup = inboxGroupOf(thread);
    const helpersWork = helpers.has(inboxThreadKey(thread.environmentId, thread.id));
    const group = ownGroup === "finished" && helpersWork ? "working" : ownGroup;
    if (group === null || !matchesThreadAttentionFilter(thread, "all", options.nowMs)) continue;
    if (group !== "decide") {
      if (isThreadActivelyShelvedAsSettled(thread)) continue;
      if (options.hideAutomation && group !== "issues" && hiddenAsAutomation(thread)) continue;
    }
    const waits = group === "decide" || group === "issues";
    if (
      options.isAgentOwned?.(thread) &&
      (!waits ||
        !options.isAsking?.(thread) ||
        isDirectorWorkerThread(thread.id) ||
        isDirectorPlannerThread(thread.id))
    )
      continue;
    groups[waits && options.isPutOff?.(thread) ? "later" : group].push(thread);
  }
  return groups;
}

export function inboxWaitingCount(groups: InboxGroups): number {
  return groups.decide.length + groups.issues.length;
}

export const inboxThreadKey = (environmentId: string, threadId: string) =>
  `${environmentId}|${threadId}`;

/**
 * The threads the Inbox already asks about, so the sidebar's Needs You list can leave them out.
 * A helper with no question of its own counts with a parent that is listed for recovery. A parent
 * waiting on an answer says nothing about its helper's failure, so that helper stays listed.
 */
export function inboxCoveredThreadKeys(
  groups: InboxGroups,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlySet<string> {
  const keyOf = (thread: EnvironmentThreadShell) => inboxThreadKey(thread.environmentId, thread.id);
  const recovering = new Set(
    [...groups.issues, ...groups.later.filter((thread) => inboxNeed(thread) === null)].map(keyOf),
  );
  const covered = new Set([...groups.decide.map(keyOf), ...recovering]);
  for (const thread of threads) {
    if (
      thread.lineage.relationshipToParent === "subagent" &&
      inboxNeed(thread) === null &&
      recovering.has(inboxThreadKey(thread.environmentId, thread.lineage.rootThreadId))
    ) {
      covered.add(keyOf(thread));
    }
  }
  return covered;
}
