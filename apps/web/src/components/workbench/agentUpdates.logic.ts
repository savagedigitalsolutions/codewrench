import {
  UNTITLED_TASK,
  firstSentences,
  ownerOf,
  type TaskAgent,
  type TaskThread,
} from "./agentTasks.logic";

/**
 * Main's update bubbles: when an agent's run settles or any helper reports back, the first sentence
 * or two of its newest message. Read from the thread shells; the full reply stays in its thread.
 */

export interface AgentUpdate {
  /** The message's id, so the same reply never shows twice. */
  readonly id: string;
  /** The task it belongs to: the conversation a helper was started from, else its own. */
  readonly taskThreadId: string;
  readonly taskTitle: string;
  readonly environmentId: string;
  /** The conversation that wrote it. */
  readonly threadId: string;
  readonly text: string;
  readonly at: string;
}

export interface AgentUpdateGroup {
  readonly key: string;
  readonly taskThreadId: string;
  readonly taskTitle: string;
  readonly environmentId: string;
  readonly updates: ReadonlyArray<AgentUpdate>;
}

/**
 * One update per agent conversation whose latest run left a finished reply. Main's own
 * conversation is left out because its replies are already in the chat below.
 */
export function collectAgentUpdates(input: {
  readonly environmentId: string;
  readonly threads: ReadonlyArray<TaskThread>;
  readonly owners: ReadonlyMap<string, string>;
  readonly directorAgentId: string | null;
  readonly mainThreadId: string | null;
}): AgentUpdate[] {
  const byId = new Map(
    input.threads
      .filter((thread) => thread.environmentId === input.environmentId)
      .map((thread) => [thread.id as string, thread]),
  );
  const updates: AgentUpdate[] = [];
  for (const thread of byId.values()) {
    if (thread.archivedAt !== null || thread.id === input.mainThreadId) continue;
    const message = thread.latestMessage;
    if (!message || message.role !== "assistant" || !message.text.trim()) continue;
    // A helper reports under the task it was started for, when that task is on this machine,
    // whoever started it. Otherwise only agent conversations post updates.
    const task =
      thread.lineage.relationshipToParent === "subagent"
        ? (byId.get(thread.lineage.parentThreadId ?? "") ?? byId.get(thread.lineage.rootThreadId))
        : undefined;
    if (!task && ownerOf(thread, input.owners, input.directorAgentId) === undefined) continue;
    const owner = task ?? thread;
    updates.push({
      id: message.id,
      taskThreadId: owner.id,
      taskTitle: owner.title.trim() || UNTITLED_TASK,
      environmentId: thread.environmentId,
      threadId: thread.id,
      text: firstSentences(message.text),
      at: message.at,
    });
  }
  return updates.toSorted((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/**
 * Adds what just arrived to what this session has already shown, oldest first, keeping the
 * newest `limit`. A thread shell only carries its latest reply, so earlier ones live here.
 */
export function mergeAgentUpdates(
  history: ReadonlyArray<AgentUpdate>,
  incoming: ReadonlyArray<AgentUpdate>,
  limit = 40,
): AgentUpdate[] {
  const byId = new Map(history.map((update) => [update.id, update]));
  for (const update of incoming) byId.set(update.id, update);
  return [...byId.values()]
    .toSorted((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    .slice(-limit);
}

/** Consecutive updates from the same task share one chip. */
export function groupAgentUpdates(updates: ReadonlyArray<AgentUpdate>): AgentUpdateGroup[] {
  const groups: Array<{ -readonly [K in keyof AgentUpdateGroup]: AgentUpdateGroup[K] }> = [];
  for (const update of updates) {
    const last = groups.at(-1);
    if (last && last.taskThreadId === update.taskThreadId) {
      last.updates = [...last.updates, update];
      continue;
    }
    groups.push({
      key: update.id,
      taskThreadId: update.taskThreadId,
      taskTitle: update.taskTitle,
      environmentId: update.environmentId,
      updates: [update],
    });
  }
  return groups;
}

export type MainAgentState<TAgent extends TaskAgent> =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "choose"; readonly reason: "unset" | "missing" }
  | { readonly kind: "ready"; readonly agent: TAgent };

/**
 * Main is the Director's agent. With none chosen, or one that was archived or removed, the tab
 * asks which agent is Main; it never picks one by itself. `directorAgentId` is undefined while the
 * Director's settings load.
 */
export function resolveMainAgent<TAgent extends TaskAgent>(input: {
  readonly directorAgentId: string | null | undefined;
  readonly failed: boolean;
  readonly agents: ReadonlyArray<TAgent>;
}): MainAgentState<TAgent> {
  if (input.directorAgentId === undefined)
    return input.failed ? { kind: "unavailable" } : { kind: "loading" };
  if (input.directorAgentId === null) return { kind: "choose", reason: "unset" };
  const agent = input.agents.find((candidate) => candidate.id === input.directorAgentId);
  return agent ? { kind: "ready", agent } : { kind: "choose", reason: "missing" };
}
