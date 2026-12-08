import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as AgentDirector from "./AgentDirector.ts";
import type * as AgentWorkspace from "./AgentWorkspace.ts";
import type { BriefFacts } from "./agentBriefPrompt.ts";

const MAX_DETAIL_CHARS = 200;

const oneLine = (text: string | null | undefined): string | null => {
  const flat = text?.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length <= MAX_DETAIL_CHARS ? flat : `${flat.slice(0, MAX_DETAIL_CHARS - 3)}...`;
};

/**
 * Reads what the headline and the morning brief count: active threads, which of them agents own,
 * goal check-ins waiting for the person, and uncertain Director runs. Only reads.
 */
export const collectBriefFacts = Effect.fn("collectBriefFacts")(function* (services: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly agents: AgentWorkspace.AgentWorkspace["Service"];
  readonly director: AgentDirector.AgentDirector["Service"];
  readonly sql: SqlClient.SqlClient;
}) {
  const { threads, agents, director, sql } = services;

  const { threads: shells } = yield* threads.getShellSnapshot({ location: "active" });
  const all = yield* agents.list.pipe(Effect.orElseSucceed(() => []));
  const live = all.filter((agent) => !agent.archivedAt);
  const agentThreadIds = new Set<string>();
  for (const agent of live) {
    for (const id of [agent.primaryThreadId, ...(agent.threadIds ?? [])]) {
      if (id) agentThreadIds.add(id);
    }
  }
  const goalTitles = new Map(
    live.flatMap((agent) => (agent.goals ?? []).map((goal) => [goal.id, goal.title] as const)),
  );
  const rows = yield* sql<{
    readonly id: string;
    readonly goal_id: string;
    readonly summary: string;
    readonly needs_from_owner: string | null;
  }>`
    SELECT id, goal_id, summary, needs_from_owner FROM workbench_agent_checkins
    WHERE status = 'pending'
      AND needs_from_owner IS NOT NULL AND TRIM(needs_from_owner) <> ''
    ORDER BY created_at DESC LIMIT 50
  `.pipe(Effect.orElseSucceed(() => []));
  const runs = yield* director.snapshot.pipe(
    Effect.map((snapshot) => snapshot.runs),
    Effect.orElseSucceed(() => []),
  );
  return {
    shells,
    agentThreadIds,
    checkIns: rows.map((row) => ({
      id: row.id,
      title: goalTitles.get(row.goal_id) ?? "Check-in",
      detail: oneLine(row.needs_from_owner) ?? oneLine(row.summary),
    })),
    uncertainRuns: runs
      .filter((run) => run.status === "uncertain")
      .map((run) => ({ id: run.id, title: "Director run" })),
  } satisfies BriefFacts;
});
