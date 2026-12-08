/** An agent counts as unused after this many days with no change to it or any of its conversations. */
const UNUSED_AGENT_IDLE_DAYS = 14;

export interface RosterAgent {
  readonly profile: { readonly id: string; readonly name: string };
  readonly primaryThreadId: string | null;
  readonly threadIds?: ReadonlyArray<string> | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly updatedAt: string;
}

export interface RosterThread {
  readonly id: string;
  readonly updatedAt: string;
}

const time = (iso: string | null | undefined) => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? 0 : ms;
};

/**
 * Agents nobody has used lately, oldest first: not archived, not Main, and neither the agent nor
 * any of its conversations has changed for `idleDays`. Offered for archiving in one step; each one
 * can be restored from Archived agents.
 */
export function findUnusedAgents<A extends RosterAgent>(input: {
  readonly agents: ReadonlyArray<A>;
  readonly threads: ReadonlyArray<RosterThread>;
  readonly keepAgentIds: ReadonlyArray<string>;
  readonly now: number;
  readonly idleDays?: number;
}): A[] {
  const cutoff = input.now - (input.idleDays ?? UNUSED_AGENT_IDLE_DAYS) * 24 * 60 * 60 * 1000;
  const threadUpdatedAt = new Map(
    input.threads.map((thread) => [thread.id, time(thread.updatedAt)]),
  );
  const keep = new Set(input.keepAgentIds);
  const lastActive = (agent: A) => {
    const ids = [agent.primaryThreadId, ...(agent.threadIds ?? [])];
    return Math.max(
      time(agent.updatedAt),
      ...ids.map((id) => (id ? (threadUpdatedAt.get(id) ?? 0) : 0)),
    );
  };
  return input.agents
    .filter((agent) => !agent.archivedAt && !keep.has(agent.profile.id))
    .map((agent) => ({ agent, at: lastActive(agent) }))
    .filter((entry) => entry.at < cutoff)
    .toSorted((a, b) => a.at - b.at)
    .map((entry) => entry.agent);
}
