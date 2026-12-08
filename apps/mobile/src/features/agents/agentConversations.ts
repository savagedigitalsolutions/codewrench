import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";

export interface AgentConversation {
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly main: boolean;
}

/**
 * The conversations an agent owns on one environment, newest first. Threads that have not loaded
 * on this phone, or were archived, are left out rather than shown as blank rows.
 */
export function agentConversations(
  agent: Pick<WorkspaceAgent, "primaryThreadId" | "threadIds">,
  environmentId: EnvironmentId,
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "title" | "updatedAt" | "archivedAt">
  >,
): AgentConversation[] {
  const owned = new Set(
    [agent.primaryThreadId, ...(agent.threadIds ?? [])].filter((id) => id != null),
  );
  return threads
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        owned.has(thread.id) &&
        thread.archivedAt === null,
    )
    .map((thread) => ({
      threadId: thread.id,
      title: thread.title,
      updatedAt: thread.updatedAt,
      main: thread.id === agent.primaryThreadId,
    }))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
