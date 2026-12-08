import {
  CommandId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/**
 * How long a run may sit in `starting` with no provider turn and no live start
 * job before it is settled as failed. A start job is acknowledged within 180
 * seconds and its retries back off by at most 30 seconds, so ten minutes after
 * the job last changed it can no longer be in flight. A run held for a free
 * slot keeps its start job pending and is never selected.
 */
export const STUCK_STARTING_RUN_AFTER_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 60_000;

export const STUCK_STARTING_RUN_NOTICE =
  "This turn never started: its start request was lost, for example when the server restarted. It was stopped so the next queued message can run. Send it again if it is still needed.";

const START_EFFECT_TYPES = ["provider-turn.start", "provider-turn.restart"] as const;

/**
 * Settles runs left in `starting` whose start job is gone: cancelled by
 * process-loss recovery, failed, or never enqueued. Each settled run fails
 * with a visible notice, then the thread's queue advances.
 */
export const makeSettleStuckStartingRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;

  const settleRun = Effect.fn("orchestration-v2.stuck-starting-run.settle")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const projection = yield* threads.getThreadRecords(
      threadId,
      ["runs", "attempts", "nodes", "providerTurns", "turnItems"],
      { runIds: [runId], nodeRunIds: [runId], turnItemRunId: runId },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run === undefined || run.status !== "starting" || run.activeAttemptId === null)
      return false;
    const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
    const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
    if (attempt === undefined || rootNode === undefined) return false;
    if (projection.providerTurns.some((turn) => turn.runAttemptId === attempt.id)) return false;

    const now = yield* DateTime.now;
    const item: OrchestrationV2TurnItem = {
      id: ids.derive.runSignalTurnItem({ runId, signal: "stuck-starting" }),
      threadId,
      runId,
      nodeId: rootNode.id,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal:
        Math.max(
          0,
          ...projection.turnItems
            .filter((candidate) => candidate.runId === runId)
            .map((candidate) => candidate.ordinal),
        ) + 1,
      status: "completed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "system_notice",
      title: "Turn did not start",
      message: STUCK_STARTING_RUN_NOTICE,
    };
    const payloads = [
      { type: "turn-item.updated", payload: item },
      { type: "run.updated", payload: { ...run, status: "failed", completedAt: now } },
      { type: "run-attempt.updated", payload: { ...attempt, status: "failed", completedAt: now } },
      { type: "node.updated", payload: { ...rootNode, status: "failed", completedAt: now } },
    ] as const;
    const events = yield* Effect.forEach(payloads, (event) =>
      Effect.gen(function* () {
        return {
          ...event,
          id: yield* ids.allocate.event({ threadId }),
          threadId,
          runId,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        } satisfies OrchestrationV2DomainEvent;
      }),
    );
    const { committed } = yield* eventSink.writeIfRunCurrent({
      commandId: CommandId.make(`command:stuck-starting-run:${runId}`),
      threadId,
      runId,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      events,
    });
    if (!committed) return false;
    yield* Effect.logWarning("orchestration-v2.stuck-starting-run.settled", { threadId, runId });
    // The run.updated listener also advances the queue; starting it here makes
    // the hand-off immediate, and a second start finds the new run blocking.
    yield* threads.startQueuedRuns(threadId);
    return true;
  });

  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const cutoff = DateTime.formatIso(
      DateTime.subtract(now, { milliseconds: STUCK_STARTING_RUN_AFTER_MS }),
    );
    const rows = yield* sql<{ readonly thread_id: string; readonly run_id: string }>`
      SELECT r.thread_id, r.run_id
      FROM orchestration_v2_projection_runs r
      WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND r.status = 'starting'
        AND r.requested_at < ${cutoff}
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = r.thread_id
            AND e.effect_type IN ${sql.in(START_EFFECT_TYPES)}
            AND json_extract(e.payload_json, '$.runId') = r.run_id
            AND (e.status IN ('pending', 'running') OR e.updated_at >= ${cutoff})
        )
    `;
    let settled = 0;
    for (const row of rows) {
      const threadId = ThreadId.make(row.thread_id);
      const runId = RunId.make(row.run_id);
      const done = yield* settleRun(threadId, runId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.stuck-starting-run.settle-failed", {
            threadId,
            runId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (done) settled += 1;
    }
    return settled;
  });
});

// Registered with the shared scheduler, which opens only after startup
// recovery, so a run recovery is about to settle is never raced.
export const workerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const settleStuckStartingRuns = yield* makeSettleStuckStartingRuns;
    const scheduler = yield* Scheduler.Scheduler;
    const lastSweepMs = yield* Ref.make<number | null>(null);
    yield* scheduler.register(
      "stuck-starting-runs",
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const last = yield* Ref.get(lastSweepMs);
        if (last !== null && nowMs - last < SWEEP_EVERY_MS) return;
        yield* Ref.set(lastSweepMs, nowMs);
        yield* settleStuckStartingRuns;
      }),
    );
  }),
);
