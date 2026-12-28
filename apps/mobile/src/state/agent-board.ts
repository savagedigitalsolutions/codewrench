import { useAtomValue } from "@effect/atom-react";
import { countPendingByAgent } from "@t3tools/client-runtime/operations/agent-check-ins";
import type { AgentCheckInFilter } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useEffect, useMemo } from "react";

import { loadCachedAgentBoards, saveCachedAgentBoard } from "../lib/agentBoardDatabaseCache";
import {
  buildEnvironmentsAgentBoard,
  withCachedAgentBoards,
  type AgentBoardEnvironmentInput,
  type MobileAgentBoardEntry,
} from "./agent-board-entries";
import { connectedEnvironmentIdsAtom, environmentIdsAtom } from "./agent-owned-threads";
import { appAtomRegistry } from "./atom-registry";
import { useThreadShells } from "./entities";
import { serverEnvironment } from "./server";

const PENDING: AgentCheckInFilter = { status: "pending" };

/**
 * Each connected environment's agents with their waiting check-ins. Environments whose agent list
 * has not loaded are left out, so `loaded` stays false until at least one has answered.
 */
const liveAgentBoardEnvironmentsAtom = Atom.make((get) => {
  const environments: AgentBoardEnvironmentInput[] = [];
  for (const environmentId of get(connectedEnvironmentIdsAtom)) {
    const agents = Option.getOrNull(
      AsyncResult.value(get(serverEnvironment.agentList({ environmentId, input: {} }))),
    );
    if (agents === null) continue;
    const checkIns = Option.getOrNull(
      AsyncResult.value(
        get(serverEnvironment.agentCheckInsLive({ environmentId, input: PENDING })),
      ),
    );
    environments.push({
      environmentId,
      agents,
      pendingCheckIns: checkIns ? countPendingByAgent(checkIns.checkIns) : {},
    });
  }
  return environments;
}).pipe(Atom.withLabel("mobile-agent-board-live-environments"));

/** The boards saved on this phone, read once per launch so the board shows before connecting. */
const cachedAgentBoardsAtom = Atom.make<ReadonlyArray<AgentBoardEnvironmentInput>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-agent-board-cached"),
);
let cachedAgentBoardsRequested = false;

/** What was last written per environment, so an unchanged board is not written again. */
const savedAgentBoards = new Map<string, string>();

const agentBoardEnvironmentsAtom = Atom.make((get) =>
  withCachedAgentBoards(
    get(liveAgentBoardEnvironmentsAtom),
    get(cachedAgentBoardsAtom),
    get(environmentIdsAtom),
  ),
).pipe(Atom.withLabel("mobile-agent-board-environments"));

export interface AgentBoardView {
  readonly entries: ReadonlyArray<MobileAgentBoardEntry>;
  /** True once any connected environment has returned its agents. */
  readonly loaded: boolean;
}

/** The agent board shown on Home and on the Agents screen. */
export function useAgentBoard(nowMs?: number): AgentBoardView {
  const environments = useAtomValue(agentBoardEnvironmentsAtom);
  const live = useAtomValue(liveAgentBoardEnvironmentsAtom);
  useEffect(() => {
    if (cachedAgentBoardsRequested) return;
    cachedAgentBoardsRequested = true;
    void loadCachedAgentBoards().then((boards) => {
      if (boards.length > 0) appAtomRegistry.set(cachedAgentBoardsAtom, boards);
    });
  }, []);
  useEffect(() => {
    for (const board of live) {
      const key = JSON.stringify(board);
      if (savedAgentBoards.get(board.environmentId) === key) continue;
      savedAgentBoards.set(board.environmentId, key);
      void saveCachedAgentBoard(board);
    }
  }, [live]);
  const threads = useThreadShells();
  return useMemo(
    () => ({
      entries: buildEnvironmentsAgentBoard(environments, threads, nowMs),
      loaded: environments.length > 0,
    }),
    [environments, threads, nowMs],
  );
}
