import {
  buildAgentBoard,
  compareAgentBoardEntries,
  type AgentBoardEntry,
  type AgentBoardThread,
} from "@t3tools/client-runtime/state/agent-board";
import type { EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";

/** One connected environment's agents and the check-ins waiting on them, by agent id. */
export interface AgentBoardEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<WorkspaceAgent>;
  readonly pendingCheckIns: Readonly<Record<string, number>>;
}

export interface MobileBoardAgent {
  readonly id: string;
  readonly name: string;
  readonly primaryThreadId: string | null;
  readonly threadIds: ReadonlyArray<string> | undefined;
  readonly environmentId: EnvironmentId;
  readonly agent: WorkspaceAgent;
}

export type MobileAgentBoardEntry = AgentBoardEntry<MobileBoardAgent>;

/**
 * The desktop's agent board across every connected environment, in board order. The phone has no
 * environment of its own, so each environment's agents are built against their own threads and
 * merged. With agent sync on, the same agent is held by two environments; the copy with the most
 * urgent status stays and the other is dropped.
 */
export function buildEnvironmentsAgentBoard(
  environments: ReadonlyArray<AgentBoardEnvironmentInput>,
  threads: ReadonlyArray<AgentBoardThread>,
  nowMs?: number,
): MobileAgentBoardEntry[] {
  // `map` and `flatMap` return a new array, so it is sorted in place; Hermes has no `toSorted`.
  const merged = environments
    .flatMap((environment) =>
      buildAgentBoard({
        agents: environment.agents
          .filter((agent) => !agent.archivedAt)
          .map((agent): MobileBoardAgent => ({
            id: agent.profile.id,
            name: agent.profile.name,
            primaryThreadId: agent.primaryThreadId,
            threadIds: agent.threadIds,
            environmentId: environment.environmentId,
            agent,
          })),
        threads,
        ...(nowMs !== undefined ? { nowMs } : {}),
        workspaceEnvironmentId: environment.environmentId,
        localEnvironmentId: null,
        pendingCheckIns: environment.pendingCheckIns,
      }),
    )
    .sort(compareAgentBoardEntries);
  const seen = new Set<string>();
  return merged.filter((entry) => {
    if (seen.has(entry.agent.id)) return false;
    seen.add(entry.agent.id);
    return true;
  });
}

/**
 * The board's environments: live ones first, then the saved board of any environment still on
 * this phone whose live agent list has not arrived (disconnected, or still connecting). An
 * environment that was removed is not brought back by its saved copy.
 */
export function withCachedAgentBoards(
  live: ReadonlyArray<AgentBoardEnvironmentInput>,
  cached: ReadonlyArray<AgentBoardEnvironmentInput>,
  knownEnvironmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<AgentBoardEnvironmentInput> {
  const known = new Set(knownEnvironmentIds);
  const liveIds = new Set(live.map((environment) => environment.environmentId));
  const stale = cached.filter(
    (environment) =>
      known.has(environment.environmentId) && !liveIds.has(environment.environmentId),
  );
  return stale.length === 0 ? live : [...live, ...stale];
}
