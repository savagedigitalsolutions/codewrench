import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ScheduledTaskRuns from "./ScheduledTaskRuns.ts";

const layer = ScheduledTaskRuns.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory));

const message = (
  id: string,
  threadId: string,
  runId: string | null,
  taskId: string | null,
  at: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = taskId ? `{"id":"${id}","scheduledTaskId":"${taskId}"}` : `{"id":"${id}"}`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id}, ${threadId}, ${runId}, NULL, 'user', 0, ${at}, ${at}, ${payload})`;
  });

const run = (
  runId: string,
  threadId: string,
  ordinal: number,
  status: string,
  requested: string,
  completed: string | null,
  payloadJson = "{}",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${threadId}, ${ordinal}, 'codex', NULL, ${status}, ${requested}, ${completed}, ${payloadJson})`;
  });

const turnItem = (
  turnItemId: string,
  threadId: string,
  runId: string,
  nodeId: string,
  ordinal: number,
  type: string,
  status: string,
  payloadJson = "{}",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${turnItemId}, ${threadId}, ${runId}, ${nodeId}, NULL, ${ordinal}, ${type}, ${status}, '2026-10-21T08:00:10.000Z', ${payloadJson})`;
  });

it.effect("lists a schedule's runs newest first with status, time and duration", () =>
  Effect.gen(function* () {
    yield* message("m1", "t1", "r1", "task-1", "2026-10-20T08:00:00.000Z");
    yield* run("r1", "t1", 1, "completed", "2026-10-20T08:00:01.000Z", "2026-10-20T08:03:21.000Z");
    yield* message("m2", "t1", "r2", "task-1", "2026-10-21T08:00:00.000Z");
    yield* run("r2", "t1", 2, "failed", "2026-10-21T08:00:01.000Z", "2026-10-21T08:00:31.000Z");
    yield* message("m3", "t2", null, "task-1", "2026-10-22T08:00:00.000Z");
    // Another schedule's run and an ordinary message are not listed.
    yield* message("m4", "t1", "r3", "task-2", "2026-10-22T09:00:00.000Z");
    yield* message("m5", "t1", null, null, "2026-10-22T10:00:00.000Z");

    const runs = yield* ScheduledTaskRuns.ScheduledTaskRuns;
    const { runs: listed } = yield* runs.list({ taskId: "task-1" });
    assert.deepEqual(
      listed.map((entry) => [entry.id, entry.status, entry.durationMs]),
      [
        ["m3", "queued", null],
        ["m2", "failed", 30_000],
        ["m1", "completed", 200_000],
      ],
    );
    assert.equal(listed[1]?.threadId, "t1");
    assert.deepEqual((yield* runs.list({ taskId: "nothing" })).runs, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("prioritizes reconcileMessageId and active runs while tracking tool activity", () =>
  Effect.gen(function* () {
    yield* message("m-old-target", "t1", "r1", "task-rec", "2026-10-20T08:00:00.000Z");
    yield* run(
      "r1",
      "t1",
      1,
      "completed",
      "2026-10-20T08:00:01.000Z",
      "2026-10-20T08:01:01.000Z",
      '{"rootNodeId":"n1"}',
    );
    yield* turnItem(
      "turn-item:provider:codex:native-item:workspace-preparation:r1",
      "t1",
      "r1",
      "n1",
      1,
      "command_execution",
      "completed",
    );

    yield* message("m-running", "t1", "r2", "task-rec", "2026-10-21T08:00:00.000Z");
    yield* run("r2", "t1", 2, "running", "2026-10-21T08:00:01.000Z", null, '{"rootNodeId":"n2"}');
    yield* turnItem("ti-tool", "t1", "r2", "n2", 1, "dynamic_tool", "completed");

    yield* message("m-newest-done", "t1", "r3", "task-rec", "2026-10-22T08:00:00.000Z");
    yield* run(
      "r3",
      "t1",
      3,
      "completed",
      "2026-10-22T08:00:01.000Z",
      "2026-10-22T08:00:31.000Z",
      '{"rootNodeId":"n3"}',
    );

    const runs = yield* ScheduledTaskRuns.ScheduledTaskRuns;
    const { runs: listed } = yield* runs.list({
      taskId: "task-rec",
      reconcileMessageId: "m-old-target",
    });
    assert.deepEqual(
      listed.map((entry) => [entry.id, entry.status, entry.hasToolActivity]),
      [
        ["m-running", "running", true],
        ["m-old-target", "completed", false],
        ["m-newest-done", "completed", false],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("follows limit-move and limit-resume chains without prefix collisions", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES ('t1', 'p1', 'Sched', 'codex', 'full-access', 'default', '2026-10-20T08:00:00.000Z', '2026-10-20T08:00:00.000Z', NULL, NULL,
        '{"limitRecovery":{"runId":"run:t1:ordinal:3","autoResume":true}}')`;

    yield* message("m-origin", "t1", "run:t1:ordinal:1", "task-lim", "2026-10-20T08:00:00.000Z");
    yield* run(
      "run:t1:ordinal:1",
      "t1",
      1,
      "failed",
      "2026-10-20T08:00:01.000Z",
      "2026-10-20T08:00:02.000Z",
    );

    // Distractor for ordinal:10 must not match prefix of ordinal:1:
    yield* message(
      "limit-resume:t1:run:t1:ordinal:10:reset:req",
      "t1",
      "run:t1:ordinal:99",
      null,
      "2026-10-20T09:00:00.000Z",
    );
    yield* run(
      "run:t1:ordinal:99",
      "t1",
      99,
      "completed",
      "2026-10-20T09:00:01.000Z",
      "2026-10-20T09:00:02.000Z",
    );

    // Genuine hop 1 (limit-move) -> hop 2 (limit-resume)
    yield* message(
      "limit-move:t1:run:t1:ordinal:1",
      "t1",
      "run:t1:ordinal:2",
      null,
      "2026-10-20T08:05:00.000Z",
    );
    yield* run(
      "run:t1:ordinal:2",
      "t1",
      2,
      "failed",
      "2026-10-20T08:05:01.000Z",
      "2026-10-20T08:05:02.000Z",
    );
    yield* message(
      "limit-resume:t1:run:t1:ordinal:2:2026-10-20T08:10:00Z:req1",
      "t1",
      "run:t1:ordinal:3",
      null,
      "2026-10-20T08:10:00.000Z",
    );
    yield* run(
      "run:t1:ordinal:3",
      "t1",
      3,
      "running",
      "2026-10-20T08:10:01.000Z",
      null,
      '{"rootNodeId":"n3"}',
    );
    yield* turnItem("ti-3", "t1", "run:t1:ordinal:3", "n3", 1, "file_change", "completed");

    const runs = yield* ScheduledTaskRuns.ScheduledTaskRuns;
    const result = yield* runs.limitResume("m-origin");
    assert.deepEqual(result, {
      armed: true,
      lastRunId: "run:t1:ordinal:3",
      latest: {
        status: "running",
        hasToolActivity: true,
        failureClass: null,
      },
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "uses indexed plans without temp B-tree sort for standard list and PK seeks for limitResume",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const listPlan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN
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
          AND json_extract(m.payload_json, '$.scheduledTaskId') = 'task-1'
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT 20
      )
      SELECT tr.message_id,
        EXISTS(SELECT 1 FROM orchestration_v2_projection_turn_items i INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE i.thread_id = tr.run_thread_id AND i.run_id = tr.run_id
            AND i.type IN ('dynamic_tool', 'command_execution', 'file_change', 'approval_request', 'user_input_request', 'subagent')) AS has_tool_activity
      FROM top_runs tr
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = tr.thread_id
    `;
      const listDetails = listPlan.map((row) => row.detail).join(" | ");
      assert.isTrue(
        listDetails.includes("orchestration_v2_projection_messages_scheduled_task_idx"),
        `Expected list query to use scheduled_task_idx, got: ${listDetails}`,
      );
      assert.isFalse(
        listDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
        `Expected standard list query to avoid temp B-tree sort, got: ${listDetails}`,
      );
      assert.isTrue(
        listDetails.includes("orchestration_v2_projection_turn_items_thread_run_idx"),
        `Expected has_tool_activity to use turn_items_thread_run_idx, got: ${listDetails}`,
      );

      const limitPlan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN
      SELECT message_id, created_at FROM (
        SELECT m.message_id, m.created_at
        FROM orchestration_v2_projection_messages m
        WHERE m.message_id = 'limit-move:t1:r1'
          AND +m.thread_id = 't1'
          AND m.role = 'user'
        UNION ALL
        SELECT m.message_id, m.created_at
        FROM orchestration_v2_projection_messages m
        WHERE m.message_id >= 'limit-resume:t1:r1:'
          AND m.message_id < 'limit-resume:t1:r1;'
          AND +m.thread_id = 't1'
          AND m.role = 'user'
      )
      ORDER BY created_at DESC, message_id DESC
      LIMIT 1
    `;
      const limitDetails = limitPlan.map((row) => row.detail).join(" | ");
      assert.isTrue(
        limitDetails.includes(
          "sqlite_autoindex_orchestration_v2_projection_messages_1 (message_id>? AND message_id<?)",
        ),
        `Expected limitResume prefix lookup to use PK range seek, got: ${limitDetails}`,
      );
    }).pipe(Effect.provide(layer)),
);
