import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import type { MobileAgentBoardEntry } from "../../state/agent-board-entries";

// Only offer a shortcut to the exact conversation that supplied the board status.
export function teamActivity(
  entries: readonly MobileAgentBoardEntry[],
  connected: readonly EnvironmentId[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "title" | "archivedAt" | "deletedAt"
  >[],
) {
  const byThread = new Map<string, MobileAgentBoardEntry>();
  for (const entry of entries) {
    const { agent, status } = entry;
    if (
      !agent.primaryThreadId ||
      !connected.includes(agent.environmentId) ||
      (status === "idle" && !entry.waitingOn?.length) ||
      status === "not-started"
    )
      continue;
    byThread.set(agent.environmentId + "\0" + agent.primaryThreadId, entry);
  }
  const live = new Map<MobileAgentBoardEntry, (typeof threads)[number]>();
  if (byThread.size) {
    for (const thread of threads) {
      if (thread.archivedAt || thread.deletedAt) continue;
      const row = byThread.get(thread.environmentId + "\0" + thread.id);
      if (row) live.set(row, thread);
    }
  }
  const active = entries.flatMap((entry) => {
    const thread = live.get(entry);
    return thread ? [{ entry, thread }] : [];
  });
  const needsReview = ({ entry }: (typeof active)[number]) =>
    entry.status !== "working" || entry.quietMinutes != null || !!entry.waitingOn?.length;
  return {
    attention: active.filter(needsReview),
    working: active.filter((row) => !needsReview(row)),
  };
}

export function teamContext(entry: MobileAgentBoardEntry, status: string) {
  const details: string[] = [];
  if (entry.status === "failed") details.push("Run failed. Open the conversation for the error.");
  else if (entry.status === "limited") details.push("Paused at a usage limit");
  else if (entry.status === "needs-you") details.push(status);
  if (entry.waitingOn.length) details.push("Waiting on " + entry.waitingOn.join(", "));
  if (entry.quietMinutes != null) details.push("No update for " + entry.quietMinutes + " min");
  if (entry.askedBy) details.push("Answering " + entry.askedBy);
  return details.join(" · ") || status;
}

// The board supplies names for handoffs. A name alone must never cross workspaces
// or send someone to the wrong conversation when agents share a name.
export function dependencyThread(
  entry: MobileAgentBoardEntry,
  name: string,
  entries: readonly MobileAgentBoardEntry[],
) {
  const matches = entries.filter(
    (row) => row.agent.environmentId === entry.agent.environmentId && row.agent.name === name,
  );
  const match = matches[0];
  return matches.length === 1 &&
    match &&
    match.agent.id !== entry.agent.id &&
    match.askedBy === entry.agent.name
    ? match.agent.primaryThreadId
    : null;
}
