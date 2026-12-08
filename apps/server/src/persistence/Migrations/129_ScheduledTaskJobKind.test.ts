import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

it.effect("adds nullable job_kind column to scheduled_tasks without disturbing existing rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 128 });

    const now = "2026-12-05T00:00:00.000Z";
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count
      ) VALUES (
        ${"task-legacy"},
        ${"Legacy task"},
        ${"Run check"},
        1,
        ${'{"type":"interval","everyMs":60000}'},
        ${"project-1"},
        NULL,
        ${'{"type":"root"}'},
        ${'{"instanceId":"claude-1","model":"claude-sonnet-4-6"}'},
        ${"full-access"},
        ${"default"},
        ${"user"},
        ${"web"},
        ${now},
        ${now},
        ${now},
        NULL,
        ${"never"},
        NULL,
        0
      )
    `;

    yield* runMigrations();

    const legacyRows = yield* sql<{ readonly task_id: string; readonly job_kind: string | null }>`
      SELECT task_id, job_kind FROM scheduled_tasks WHERE task_id = ${"task-legacy"}
    `;
    assert.deepEqual(legacyRows, [{ task_id: "task-legacy", job_kind: null }]);

    yield* sql`
      UPDATE scheduled_tasks SET job_kind = ${"review"} WHERE task_id = ${"task-legacy"}
    `;
    const updatedRows = yield* sql<{ readonly task_id: string; readonly job_kind: string | null }>`
      SELECT task_id, job_kind FROM scheduled_tasks WHERE task_id = ${"task-legacy"}
    `;
    assert.deepEqual(updatedRows, [{ task_id: "task-legacy", job_kind: "review" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
