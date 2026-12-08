import type { AgentTaskItem } from "@t3tools/contracts";

/** A task as `agentTasks.live` sends it, with only what a test sets. */
export function taskItem(overrides: Partial<AgentTaskItem> = {}): AgentTaskItem {
  return {
    key: "thread:t1",
    section: "working",
    source: "thread",
    title: "Fix the login page",
    agentId: null,
    ownerLabel: null,
    need: null,
    detail: null,
    startedAt: null,
    updatedAt: null,
    threadId: "t1",
    ...overrides,
  } as AgentTaskItem;
}
