import {
  SCHEDULED_TASK_RUNS_LIMIT,
  RESTART_CONTINUATION_MESSAGE_ID_PREFIX,
  OrchestrationV2ProviderFailure,
  ScheduledTaskRunsError,
  type ScheduledTaskRunRecordStatus,
  type ScheduledTaskRunsInput,
  type ScheduledTaskRunsResult,
} from "@t3tools/contracts";
import { isUnstartedScheduleStop } from "./unstartedScheduleRun.ts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * The last runs of a schedule or goal. Each run sends one message tagged with the scheduled task's
 * id (a fresh conversation's first message, a bound conversation's queued one, or a Director
 * worker's), and the provider run that answered it says how it went. Read-only.
 */
export class ScheduledTaskRuns extends Context.Service<
  ScheduledTaskRuns,
  {
    readonly list: (
      input: ScheduledTaskRunsInput & { readonly reconcileMessageId?: string | null },
    ) => Effect.Effect<ScheduledTaskRunsResult, ScheduledTaskRunsError>;
    readonly unstartedStop: (messageId: string) => Effect.Effect<boolean, ScheduledTaskRunsError>;
    /**
     * What the conversation's usage-limit recovery did with the run that answered a schedule's
     * message: the newest run in the chain of "Continue where you left off." messages it sent
     * (`limit-move:` or `limit-resume:`), and whether it is armed to resume the chain's last run.
     */
    readonly limitResume: (
      messageId: string,
    ) => Effect.Effect<ScheduledTaskLimitResume, ScheduledTaskRunsError>;
  }
>()("t3/scheduledTasks/ScheduledTaskRuns") {}

export interface ScheduledTaskLimitResume {
  /**
   * The thread will resume the chain's last refused run itself: auto-resume is armed for that run
   * and the thread is neither archived, deleted nor settled (the recovery skips those).
   */
  readonly armed: boolean;
  /** The chain's last run: the refused run itself, or the newest resume of it. */
  readonly lastRunId: string | null;
  /** The newest resume run, or null when the recovery has not sent one yet. */
  readonly latest: {
    readonly status: ScheduledTaskRunRecordStatus;
    readonly hasToolActivity: boolean;
    readonly failureClass: string | null;
  } | null;
}

interface LimitResumeRow {
  readonly run_id: string | null;
  readonly run_status: string | null;
  readonly failure_json: string | null;
  readonly has_tool_activity: number;
}

/** A resume chain is short; the cap only guards against a malformed history. */
const LIMIT_RESUME_CHAIN_MAX = 20;

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderFailure),
);

/**
 * CodeWrench's own "Preparing workspace" step (and its failure note) is stored as a
 * `command_execution` item before the provider is asked anything (Orchestrator, nativeItemId
 * `workspace-preparation:<run>` and `workspace-preparation-failure:<run>`). It is not the agent
 * using a tool: a run the provider refused right after it was never started. Counting it made
 * every refused schedule run look unsafe to repeat and switched the schedule off (2026-11-25).
 */
const WORKSPACE_PREPARATION_ITEM = "turn-item:provider:%:native-item:workspace-preparation%";

const statusOf = (runStatus: string | null): ScheduledTaskRunRecordStatus => {
  switch (runStatus) {
    case null:
    case "preparing":
    case "queued":
      return "queued";
    case "starting":
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    default:
      return "failed";
  }
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return ScheduledTaskRuns.of({
    list: (input) => {
      const topRunsOrder =
        input.reconcileMessageId === undefined
          ? sql`ORDER BY m.created_at DESC, m.message_id DESC`
          : sql`ORDER BY CASE WHEN m.message_id IS ${input.reconcileMessageId}
              OR r.status IS NULL OR r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              THEN 0 ELSE 1 END, m.created_at DESC, m.message_id DESC`;
      return sql<{
        readonly message_id: string;
        readonly thread_id: string;
        readonly message_created_at: string;
        readonly run_status: string | null;
        readonly requested_at: string | null;
        readonly completed_at: string | null;
        readonly thread_title: string | null;
        readonly provider_instance_id: string | null;
        readonly failure_json: string | null;
        readonly has_tool_activity: number;
      }>`
        WITH top_runs AS (
          SELECT m.message_id, m.thread_id, m.created_at AS message_created_at,
            r.run_id, r.thread_id AS run_thread_id, r.status AS run_status,
            r.requested_at, r.completed_at, r.provider, r.payload_json AS run_payload_json
          FROM orchestration_v2_projection_messages m
          LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = COALESCE(m.run_id, (
            SELECT run.run_id FROM orchestration_v2_projection_runs run
            WHERE run.thread_id = m.thread_id
              AND json_extract(run.payload_json, '$.userMessageId') = m.message_id
            LIMIT 1
          ))
          WHERE m.role = 'user'
            AND json_extract(m.payload_json, '$.scheduledTaskId') = ${input.taskId}
          ${topRunsOrder}
          LIMIT ${SCHEDULED_TASK_RUNS_LIMIT}
        )
        SELECT tr.message_id, tr.thread_id, tr.message_created_at,
          tr.run_status, tr.requested_at, tr.completed_at,
          t.title AS thread_title,
          COALESCE(json_extract(tr.run_payload_json, '$.providerInstanceId'), tr.provider) AS provider_instance_id,
          (SELECT json_extract(i.payload_json, '$.failure')
            FROM orchestration_v2_projection_turn_items i
            WHERE i.run_id = tr.run_id AND i.type = 'error'
              AND i.node_id IS json_extract(tr.run_payload_json, '$.rootNodeId')
            ORDER BY i.ordinal DESC LIMIT 1) AS failure_json,
          EXISTS(SELECT 1 FROM orchestration_v2_projection_turn_items i INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
            WHERE i.thread_id = tr.run_thread_id AND i.run_id = tr.run_id
              AND i.type IN ('dynamic_tool', 'command_execution', 'file_change', 'approval_request', 'user_input_request', 'subagent')
              AND NOT (i.type = 'command_execution'
                AND i.turn_item_id LIKE ${WORKSPACE_PREPARATION_ITEM})) AS has_tool_activity
        FROM top_runs tr
        LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = tr.thread_id
      `.pipe(
        Effect.map((rows) => ({
          runs: rows.map((row) => {
            const startedAt = row.requested_at ?? row.message_created_at;
            const status = statusOf(row.run_status);
            const durationMs =
              row.completed_at === null || status === "queued" || status === "running"
                ? null
                : Math.max(0, Date.parse(row.completed_at) - Date.parse(startedAt));
            return {
              providerInstanceId: row.provider_instance_id,
              failure:
                row.failure_json === null
                  ? null
                  : Option.getOrNull(decodeFailure(row.failure_json)),
              hasToolActivity: row.has_tool_activity === 1,
              id: row.message_id,
              threadId: row.thread_id,
              threadTitle: row.thread_title,
              status,
              startedAt,
              completedAt: row.completed_at,
              durationMs: Number.isFinite(durationMs) ? durationMs : null,
            };
          }),
        })),
        Effect.mapError(() => new ScheduledTaskRunsError({ reason: "storage" })),
        Effect.withSpan("ScheduledTaskRuns.list"),
      );
    },
    unstartedStop: (messageId) =>
      sql<{
        run_status: string;
        item_type: string | null;
        item_id: string;
        release_interrupt: number;
      }>`
        SELECT r.status AS run_status, i.type AS item_type, i.turn_item_id AS item_id,
          json_extract(i.payload_json, '$.forServerRestart') AS release_interrupt
        FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs r ON r.run_id = COALESCE(m.run_id, (
          SELECT run.run_id FROM orchestration_v2_projection_runs run
          WHERE run.thread_id = m.thread_id AND json_extract(run.payload_json, '$.userMessageId') = m.message_id
          LIMIT 1))
        LEFT JOIN orchestration_v2_projection_turn_items i ON i.thread_id = r.thread_id AND i.run_id = r.run_id
        WHERE m.message_id = ${messageId} AND r.status IN ('cancelled', 'interrupted')
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages a
            WHERE a.thread_id = r.thread_id AND a.run_id = r.run_id AND a.role = 'assistant')
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages c
            WHERE c.message_id = ${RESTART_CONTINUATION_MESSAGE_ID_PREFIX} || r.run_id)
      `.pipe(
        Effect.map((rows) => {
          const run = rows[0];
          if (run === undefined) return false;
          const items = rows
            .filter((r) => r.item_type !== null)
            .map((r) => ({
              type: r.item_type!,
              id: r.item_id,
              forServerRestart: r.release_interrupt === 1,
            }));
          return isUnstartedScheduleStop(run.run_status, items);
        }),
        Effect.mapError(() => new ScheduledTaskRunsError({ reason: "storage" })),
      ),
    limitResume: Effect.fn("ScheduledTaskRuns.limitResume")(
      function* (messageId: string) {
        const origin = yield* sql<{ readonly thread_id: string; readonly run_id: string | null }>`
          SELECT m.thread_id, COALESCE(m.run_id, (
            SELECT run.run_id FROM orchestration_v2_projection_runs run
            WHERE run.thread_id = m.thread_id
              AND json_extract(run.payload_json, '$.userMessageId') = m.message_id
            LIMIT 1
          )) AS run_id
          FROM orchestration_v2_projection_messages m
          WHERE m.message_id = ${messageId}
        `;
        const threadId = origin[0]?.thread_id;
        const first: string | null = origin[0]?.run_id ?? null;
        if (threadId === undefined || first === null) {
          return { armed: false, lastRunId: null, latest: null };
        }
        let runId: string = first;
        let latest: ScheduledTaskLimitResume["latest"] = null;
        // Follow the chain: a resume refused again is resumed again, each message naming the
        // run it continues (UsageLimitRecoveryWorker: `limit-move:<thread>:<run>` and
        // `limit-resume:<thread>:<run>:<reset>:<request>`). Exact match and a ':'-terminated
        // prefix, so run ordinal 1 never matches ordinal 10.
        for (let hop = 0; hop < LIMIT_RESUME_CHAIN_MAX; hop++) {
          const move: string = `limit-move:${threadId}:${runId}`;
          const resume: string = `limit-resume:${threadId}:${runId}:`;
          // ASCII ';' immediately follows ':' so [resume, resumeUpper) matches the exact prefix via PK seek.
          const resumeUpper: string = `limit-resume:${threadId}:${runId};`;
          const next: ReadonlyArray<LimitResumeRow> = yield* sql<LimitResumeRow>`
            WITH matched AS (
              SELECT message_id, thread_id, run_id, created_at FROM (
                SELECT m.message_id, m.thread_id, m.run_id, m.created_at
                FROM orchestration_v2_projection_messages m
                WHERE m.message_id = ${move}
                  AND +m.thread_id = ${threadId}
                  AND m.role = 'user'
                UNION ALL
                SELECT m.message_id, m.thread_id, m.run_id, m.created_at
                FROM orchestration_v2_projection_messages m
                WHERE m.message_id >= ${resume}
                  AND m.message_id < ${resumeUpper}
                  AND +m.thread_id = ${threadId}
                  AND m.role = 'user'
              )
              ORDER BY created_at DESC, message_id DESC
              LIMIT 1
            )
            SELECT r.run_id, r.status AS run_status,
              (SELECT json_extract(i.payload_json, '$.failure')
                FROM orchestration_v2_projection_turn_items i
                WHERE i.run_id = r.run_id AND i.type = 'error'
                  AND i.node_id IS json_extract(r.payload_json, '$.rootNodeId')
                ORDER BY i.ordinal DESC LIMIT 1) AS failure_json,
              EXISTS(SELECT 1 FROM orchestration_v2_projection_turn_items i INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                WHERE i.thread_id = r.thread_id AND i.run_id = r.run_id
                  AND i.type IN ('dynamic_tool', 'command_execution', 'file_change', 'approval_request', 'user_input_request', 'subagent')
                  AND NOT (i.type = 'command_execution'
                    AND i.turn_item_id LIKE ${WORKSPACE_PREPARATION_ITEM})) AS has_tool_activity
            FROM matched m
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = COALESCE(m.run_id, (
              SELECT run.run_id FROM orchestration_v2_projection_runs run
              WHERE run.thread_id = m.thread_id
                AND json_extract(run.payload_json, '$.userMessageId') = m.message_id
              LIMIT 1
            ))
          `;
          const row: LimitResumeRow | undefined = next[0];
          if (row === undefined) break;
          latest = {
            status: statusOf(row.run_status),
            hasToolActivity: row.has_tool_activity === 1,
            failureClass:
              row.failure_json === null
                ? null
                : (Option.getOrNull(decodeFailure(row.failure_json))?.class ?? null),
          };
          if (row.run_id === null) break;
          runId = row.run_id;
        }
        const armed = yield* sql<{ readonly armed: number }>`
          SELECT json_extract(payload_json, '$.limitRecovery.runId') IS ${runId}
            AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1
            AND deleted_at IS NULL AND archived_at IS NULL
            AND json_extract(payload_json, '$.archivedAt') IS NULL
            AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled' AS armed
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        `;
        return { armed: armed[0]?.armed === 1, lastRunId: runId, latest };
      },
      Effect.mapError(() => new ScheduledTaskRunsError({ reason: "storage" })),
    ),
  });
});

export const layer = Layer.effect(ScheduledTaskRuns, make);
