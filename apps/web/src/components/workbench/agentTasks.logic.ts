import {
  isDirectorWorkerThread,
  type AgentTaskItem,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describeSchedule } from "@t3tools/client-runtime/operations/agent-goals";
import * as DateTime from "effect/DateTime";

import type { ThreadShell } from "../../types";
import { hasPlanReadyPrompt, resolveSidebarThreadStatus } from "../Sidebar.logic";
import { whenInWords } from "./schedules.logic";

// The rules both apps share live in client-runtime, so the phone's Tasks list matches this one.
export {
  CLOSED_BY_OWNER,
  RETRY_MESSAGE,
  TASK_NEED_LABEL,
  TASK_SECTIONS,
  approveDecision,
  closeTarget,
  countTasksByAgent,
  notNowKey,
  scopeAgentTasks,
  splitNotNow,
  stopTarget,
  taskCardActions,
  taskHeadline,
  withoutAccessItems,
  type AgentTaskSections,
  type TaskCloseTarget,
  type TaskCardAction,
  type TaskNeed,
  type TaskSection,
} from "@t3tools/client-runtime/operations/agent-tasks";

/**
 * What the Agents tab decides about tasks, with no React and no I/O. The server builds the Tasks
 * sections (`agentTasks.live`); this scopes and words them, picks each card's actions, and
 * derives the Main chat's chips and Make list from the thread shells the client already holds.
 */

const UNTITLED_AGENT = "Untitled agent";
export const UNTITLED_TASK = "Untitled task";

/** The fields of a thread shell the derivations read, with the latest message flattened. */
export type TaskThread = Pick<
  ThreadShell,
  | "environmentId"
  | "id"
  | "title"
  | "archivedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "hasActionableProposedPlan"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "pendingBackgroundTasks"
  | "updatedAt"
  | "settledOverride"
  | "snoozedUntil"
> & {
  readonly lineage: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
    readonly rootThreadId: string;
  };
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  /** The assistant's last finished message, once its run settled; null while it streams. */
  readonly latestMessage: {
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly at: string;
  } | null;
};

export function taskThreadOf(shell: ThreadShell): TaskThread {
  const latest = shell.source.latestVisibleMessage;
  return {
    environmentId: shell.environmentId,
    id: shell.id,
    title: shell.title,
    archivedAt: shell.archivedAt,
    hasPendingApprovals: shell.hasPendingApprovals,
    hasPendingUserInput: shell.hasPendingUserInput,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
    interactionMode: shell.interactionMode,
    latestRun: shell.latestRun,
    runtime: shell.runtime,
    pendingBackgroundTasks: shell.pendingBackgroundTasks,
    updatedAt: shell.updatedAt,
    settledOverride: shell.settledOverride,
    snoozedUntil: shell.snoozedUntil,
    lineage: shell.lineage,
    pullRequests: shell.pullRequests,
    latestMessage: latest
      ? {
          id: latest.id,
          role: latest.role,
          text: latest.text,
          at: DateTime.formatIso(latest.updatedAt),
        }
      : null,
  };
}

export interface TaskAgent {
  readonly id: string;
  readonly name: string;
  readonly primaryThreadId?: string | null | undefined;
  readonly threadIds?: ReadonlyArray<string> | undefined;
}

export const agentName = (name: string | null | undefined): string =>
  name?.trim() ? name.trim() : UNTITLED_AGENT;

/**
 * Which agent owns each conversation: its primary thread, every thread it lists, and any the user
 * filed under it on this device. Later sources do not override an agent's own list.
 */
export function agentThreadOwners(
  agents: ReadonlyArray<TaskAgent>,
  assigned: ReadonlyArray<{ readonly threadId: string; readonly agentId: string }> = [],
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const agent of agents) {
    for (const id of [agent.primaryThreadId, ...(agent.threadIds ?? [])]) {
      if (id && !owners.has(id)) owners.set(id, agent.id);
    }
  }
  const known = new Set(agents.map((agent) => agent.id));
  for (const { threadId, agentId } of assigned) {
    if (known.has(agentId) && !owners.has(threadId)) owners.set(threadId, agentId);
  }
  return owners;
}

/**
 * The agent a thread works for, or undefined for ordinary threads. Helpers and forks count for the
 * agent whose conversation they came from; Director workers count for the Director's agent.
 */
export function ownerOf(
  thread: Pick<TaskThread, "id" | "lineage">,
  owners: ReadonlyMap<string, string>,
  directorAgentId: string | null,
): string | undefined {
  return (
    owners.get(thread.id) ??
    owners.get(thread.lineage.rootThreadId) ??
    (thread.lineage.parentThreadId ? owners.get(thread.lineage.parentThreadId) : undefined) ??
    (isDirectorWorkerThread(thread.id) ? (directorAgentId ?? undefined) : undefined)
  );
}

/** The first one or two sentences of a message, on one line, capped for a bubble. */
export function firstSentences(text: string, count = 2, maxChars = 240): string {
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
  // Fewer sentence ends than asked for: the rest is part of what was said.
  const picked = (found >= count ? flat.slice(0, end) : flat).trim();
  if (picked.length <= maxChars) return picked;
  const cut = picked.slice(0, maxChars - 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > maxChars * 0.6 ? space : undefined).trimEnd()}…`;
}

export type TaskChipStatus = "done" | "working" | "needs-you" | "failed";

/** The tick or dot on a task chip: what the task is doing now. */
export function taskChipStatus(thread: TaskThread | undefined): TaskChipStatus {
  if (!thread) return "done";
  const status = resolveSidebarThreadStatus(thread);
  if (status === "approval" || status === "input" || hasPlanReadyPrompt(thread)) return "needs-you";
  if (status === "failed") return "failed";
  if (status === "working" || status === "waiting" || status === "limited") return "working";
  return "done";
}

export interface MadeItem {
  readonly key: string;
  readonly title: string;
  readonly label: string;
  readonly url: string;
  /** "owner/repo" on its host. */
  readonly repository: string;
  readonly state: string;
  readonly updatedAt: string;
  /** Null for an ordinary thread, which shows only under All channels. */
  readonly agentId: string | null;
  readonly threadTitle: string;
  readonly open: { readonly environmentId: string; readonly threadId: string };
}

/** Pull requests linked to conversations, newest first, each pull request once. */
export function buildMadeItems(input: {
  readonly environmentId: string;
  readonly threads: ReadonlyArray<TaskThread>;
  readonly owners: ReadonlyMap<string, string>;
  readonly directorAgentId: string | null;
}): MadeItem[] {
  const items = new Map<string, MadeItem>();
  for (const thread of input.threads) {
    if (thread.environmentId !== input.environmentId || thread.archivedAt !== null) continue;
    const agentId = ownerOf(thread, input.owners, input.directorAgentId) ?? null;
    for (const link of thread.pullRequests) {
      if (link.source === "stack-dismissed") continue;
      const key = `${link.host}/${link.repository}#${link.number}`.toLowerCase();
      const updatedAt = link.snapshot?.updatedAt ?? link.linkedAt;
      const held = items.get(key);
      if (held && held.updatedAt >= updatedAt) continue;
      items.set(key, {
        key,
        title: link.snapshot?.title ?? `${link.repository} #${link.number}`,
        label: `PR #${link.number}`,
        url: link.url,
        repository: link.repository,
        state: link.snapshot ? (link.snapshot.isDraft ? "draft" : link.snapshot.state) : "linked",
        updatedAt,
        agentId,
        threadTitle: thread.title.trim() || UNTITLED_TASK,
        open: { environmentId: thread.environmentId, threadId: thread.id },
      });
    }
  }
  return [...items.values()].toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** When scheduled work runs next and how often, in words, in this device's time zone. */
export function scheduledWhen(
  item: AgentTaskItem,
  now: Date,
): { readonly when: string | null; readonly cadence: string | null } {
  const schedule = item.schedule;
  if (!schedule) return { when: null, cadence: null };
  const cadence = schedule.cadence ? describeSchedule(schedule.cadence) : null;
  if (schedule.state === "paused") return { when: "Paused", cadence };
  if (schedule.state === "running") return { when: "Running now", cadence };
  if (schedule.nextRunAt === null) return { when: "Not scheduled", cadence };
  // A time already past and still waiting is due, which "5 minutes ago" would misstate.
  if (Date.parse(schedule.nextRunAt) < now.getTime()) return { when: "Due now", cadence };
  return { when: whenInWords(schedule.nextRunAt, now) ?? "Not scheduled", cadence };
}
