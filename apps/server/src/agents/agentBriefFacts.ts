import {
  goalIdFromTaskId,
  type DirectorSnapshot,
  type OrchestrationV2ThreadShell,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { isPrivateScoutThread } from "../director/ScoutSources.ts";
import { isClaudeOnlyLane } from "../director/ClaudeOnlyLanes.ts";
import { directorItemIdOfThread } from "../director/DirectorDispatch.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as AgentDirector from "./AgentDirector.ts";
import type * as AgentWorkspace from "./AgentWorkspace.ts";
import { headlineTasks, type BriefFacts } from "./agentBriefPrompt.ts";

const MAX_DETAIL_CHARS = 200;

const oneLine = (text: string | null | undefined): string | null => {
  const flat = text?.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length <= MAX_DETAIL_CHARS ? flat : `${flat.slice(0, MAX_DETAIL_CHARS - 3)}...`;
};

interface Services {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly agents: AgentWorkspace.AgentWorkspace["Service"];
  readonly director: AgentDirector.AgentDirector["Service"];
  readonly sql: SqlClient.SqlClient;
}

// The briefing and Director session tools share this lookup. Archived agents and retired workers can still have
// active conversations, pending check-ins and schedules under IDs unrelated to the lane name.
export const privateSources = Effect.fn("privateBriefSources")(function* (
  sql: SqlClient.SqlClient,
  agents: readonly WorkspaceAgent[],
  director: DirectorSnapshot | null,
  shells: readonly OrchestrationV2ThreadShell[],
) {
  const threads = new Set<string>();
  const goals = new Set<string>();
  const tasks = new Set<string>();
  const items = new Set<string>();
  for (const agent of agents) {
    const privateOwner = isClaudeOnlyLane(agent.profile.id);
    if (privateOwner) {
      for (const id of [agent.primaryThreadId, ...(agent.threadIds ?? [])]) {
        if (id) threads.add(id);
      }
    }
    for (const goal of agent.goals ?? []) {
      if (!privateOwner && !isClaudeOnlyLane(goal.id)) continue;
      goals.add(goal.id);
      if (goal.scheduledTaskId) tasks.add(goal.scheduledTaskId);
    }
  }
  // A check-in retains its original owner even after a goal is removed or its wake is evicted.
  const owners = yield* sql<{ agent_id: string | null }>`
    SELECT agent_id FROM workbench_agent_checkins
    UNION SELECT lane_agent_id FROM director_items
    UNION SELECT requested_by_agent_id FROM director_items`;
  const privateOwners = owners.map((row) => row.agent_id).filter(isClaudeOnlyLane);
  if (privateOwners.length) {
    const history = yield* sql<{ goal_id: string; thread_id: string }>`
      SELECT DISTINCT goal_id, thread_id FROM workbench_agent_checkins
      WHERE agent_id IN ${sql.in(privateOwners)}`;
    for (const row of history) {
      goals.add(row.goal_id);
      threads.add(row.thread_id);
    }
    const workers = yield* sql<{ id: string; thread_id: string | null }>`
      SELECT id, thread_id FROM director_items
      WHERE lane_agent_id IN ${sql.in(privateOwners)} OR requested_by_agent_id IN ${sql.in(privateOwners)}`;
    for (const row of workers) {
      items.add(row.id);
      if (row.thread_id) threads.add(row.thread_id);
    }
  }

  const goal = (id: string) => goals.has(id) || isClaudeOnlyLane(id);
  const task = (id: string) => {
    const goalId = goalIdFromTaskId(id);
    return tasks.has(id) || (goalId !== null && goal(goalId));
  };
  const thread = (id: string | null | undefined) => {
    if (!id) return false;
    if (threads.has(id) || isPrivateScoutThread(id, goal)) return true;
    const itemId = directorItemIdOfThread(id);
    if (itemId !== null) return items.has(itemId);
    // Strip the fire time and trigger from the right because goal IDs can contain colons.
    const taskId = /^director-worker:wake:(.+):[0-9]+:(?:scheduled|manual)$/.exec(id)?.[1];
    return taskId !== undefined && task(taskId);
  };
  // A goal's former home or run thread can survive a change of primary conversation.
  const bindings = yield* sql<{
    task_id: string;
    thread_id: string | null;
    run_thread_id: string | null;
  }>`SELECT task_id, thread_id, run_thread_id FROM scheduled_tasks
      WHERE thread_id IS NOT NULL OR run_thread_id IS NOT NULL`;
  for (const binding of bindings) {
    if (task(binding.task_id)) {
      if (binding.thread_id) threads.add(binding.thread_id);
      if (binding.run_thread_id) threads.add(binding.run_thread_id);
    }
    if (thread(binding.thread_id) || thread(binding.run_thread_id)) tasks.add(binding.task_id);
  }
  if (director)
    for (const entry of [...director.responsibilities, ...director.runs]) {
      if (
        task(entry.taskId) ||
        thread(entry.workerThreadId) ||
        (goalIdFromTaskId(entry.taskId) === null && isClaudeOnlyLane(director.config.agentId))
      ) {
        tasks.add(entry.taskId);
        threads.add(entry.workerThreadId);
      }
    }
  // A fork can precede its parent in the snapshot. Propagate privacy regardless of order.
  const children = new Map<string, string[]>();
  for (const shell of shells) {
    for (const parent of [
      shell.lineage.rootThreadId,
      shell.lineage.parentThreadId,
      shell.activeRunRequestedBy?.threadId,
      shell.forkedFrom?.type === "run" ? shell.forkedFrom.threadId : null,
    ]) {
      if (!parent || parent === shell.id) continue;
      const bucket = children.get(parent) ?? [];
      bucket.push(shell.id);
      children.set(parent, bucket);
    }
  }
  const queue = [...children.keys()].filter(thread);
  for (const parent of queue) {
    for (const child of children.get(parent) ?? []) {
      if (threads.has(child)) continue;
      threads.add(child);
      queue.push(child);
    }
  }
  return { thread, goal, task };
});

const listedThreads = (agents: readonly WorkspaceAgent[]) => {
  const ids = new Set<string>();
  for (const agent of agents) {
    if (agent.archivedAt) continue;
    for (const id of [agent.primaryThreadId, ...(agent.threadIds ?? [])]) {
      if (id) ids.add(id);
    }
  }
  return ids;
};

const pendingCheckIns = (sql: SqlClient.SqlClient, limit: number) =>
  sql<{ id: string; agent_id: string; goal_id: string; thread_id: string }>`
    SELECT id, agent_id, goal_id, thread_id FROM workbench_agent_checkins
    WHERE status = 'pending'
      AND needs_from_owner IS NOT NULL AND TRIM(needs_from_owner) <> ''
    ORDER BY created_at DESC LIMIT ${limit}
  `;

// The owner's alert includes private work, but needs only counts and event keys.
export const collectOwnerHeadlineTasks = Effect.fn("collectOwnerHeadlineTasks")(function* (
  { threads, agents, director, sql }: Services,
  nowMs: number,
) {
  const { threads: shells } = yield* threads.getShellSnapshot({ location: "active" });
  const all = yield* agents.list.pipe(Effect.orElseSucceed(() => []));
  const checkIns = yield* pendingCheckIns(sql, 50).pipe(Effect.orElseSucceed(() => []));
  const runs = yield* director.snapshot.pipe(
    Effect.map((snapshot) => snapshot.runs),
    Effect.orElseSucceed(() => []),
  );
  return headlineTasks(
    {
      shells,
      agentThreadIds: listedThreads(all),
      checkIns,
      uncertainRuns: runs.filter((run) => run.status === "uncertain"),
    },
    nowMs,
  );
});

// A failed ownership lookup must reach the scheduler's no-facts fallback.
export const collectBriefFacts = Effect.fn("collectBriefFacts")(function* ({
  threads,
  agents,
  director,
  sql,
}: Services) {
  const { threads: shells } = yield* threads.getShellSnapshot({ location: "active" });
  const all = yield* agents.list;
  const snapshot = yield* director.snapshot;
  const hidden = yield* privateSources(sql, all, snapshot, shells);
  const live = all.filter((agent) => !agent.archivedAt && !isClaudeOnlyLane(agent.profile.id));
  const goalTitles = new Map(
    live.flatMap((agent) => (agent.goals ?? []).map((goal) => [goal.id, goal.title] as const)),
  );
  // Apply the cap after checking ownership. Only fetch text for the selected rows.
  const pending = yield* pendingCheckIns(sql, -1);
  const ids = pending
    .filter(
      (row) =>
        !isClaudeOnlyLane(row.agent_id) &&
        !hidden.goal(row.goal_id) &&
        !hidden.thread(row.thread_id),
    )
    .slice(0, 50)
    .map((row) => row.id);
  const rows =
    ids.length === 0
      ? []
      : yield* sql<{
          id: string;
          goal_id: string;
          summary: string;
          needs_from_owner: string;
        }>`
          SELECT id, goal_id, summary, needs_from_owner FROM workbench_agent_checkins
          WHERE id IN ${sql.in(ids)} AND status = 'pending'
          ORDER BY created_at DESC
        `;
  return {
    shells: shells.filter((shell) => !hidden.thread(shell.id)),
    agentThreadIds: new Set([...listedThreads(live)].filter((id) => !hidden.thread(id))),
    checkIns: rows.map((row) => ({
      id: row.id,
      title: goalTitles.get(row.goal_id) ?? "Check-in",
      detail: oneLine(row.needs_from_owner) ?? oneLine(row.summary),
    })),
    uncertainRuns: snapshot.runs
      .filter(
        (run) =>
          run.status === "uncertain" &&
          !hidden.task(run.taskId) &&
          !hidden.thread(run.workerThreadId),
      )
      .map((run) => ({ id: run.id, title: "Director run" })),
    includeSchedule: (task) =>
      !hidden.task(task.id) && !hidden.thread(task.threadId) && !hidden.thread(task.runThreadId),
  } satisfies BriefFacts;
});
