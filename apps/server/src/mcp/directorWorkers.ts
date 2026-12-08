import {
  isDirectorWakeThread,
  isDirectorWorkerThread,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

/**
 * Tools a Director worker may not call. A worker does one item; each of these would start work
 * somewhere else (a new conversation, agent, schedule, goal, or a message that wakes another
 * agent), which is the Director's job and is what its fan-out and budget caps count.
 */
export const DIRECTOR_WORKER_DENIED_TOOLS = [
  "t3_thread_launch",
  "t3_thread_fork",
  "t3_thread_send",
  "create_threads",
  "delegate_task",
  "executor_step",
  "agent_create",
  "agent_send",
  "schedule_task",
  "update_scheduled_task",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "goal_set",
] as const;
export type DirectorWorkerDeniedTool = (typeof DIRECTOR_WORKER_DENIED_TOOLS)[number];

/**
 * What a goal wake may still use: a quick question to another agent. Everything else that starts
 * work goes through the board, where the per-wake and per-requester limits count it.
 */
const WAKE_ALLOWED_TOOLS: ReadonlySet<DirectorWorkerDeniedTool> = new Set(["agent_send"]);

/** Fails a call from a Director worker conversation; anything else passes. */
export const refuseDirectorWorker = (scope: McpInvocationScope, tool: DirectorWorkerDeniedTool) =>
  isDirectorWorkerThread(scope.threadId) &&
  !(isDirectorWakeThread(scope.threadId) && WAKE_ALLOWED_TOOLS.has(tool))
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: isDirectorWakeThread(scope.threadId)
            ? `A goal wake cannot use ${tool}. File the work as an item on the Director board (item_create); agent_send is for a quick question.`
            : `Director workers do one item and cannot use ${tool}. If the item needs more work, say so in evidence_submit and the Director will plan it.`,
        }),
      )
    : Effect.void;
