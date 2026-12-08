import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect(
  "upgrades existing paused schedules without changing IDs, bindings, prompts or cadence",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 91 });
      yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
        task_id: "existing-email-schedule",
        title: "Inbox",
        prompt: "Keep existing authorizations",
        enabled: 0,
        schedule_json: '{"type":"interval","everyMs":3600000}',
        project_id: "project",
        thread_id: "existing-thread",
        workspace_strategy_json: '{"type":"root"}',
        model_selection_json: '{"instanceId":"claude","model":"sonnet"}',
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_by: "agent",
        creation_source: "mcp",
        created_at: "2026-10-25T00:00:00.000Z",
        updated_at: "2026-10-25T00:00:00.000Z",
        next_run_at: null,
        last_run_at: null,
        last_run_status: "never",
        last_run_error: null,
        run_count: 0,
      })}`;
      const before = (yield* sql`SELECT * FROM scheduled_tasks`)[0];
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 92 }), [
        [92, "ScheduledTaskExecution"],
      ]);
      const after =
        (yield* sql`SELECT scheduled_tasks.*, precheck_json, execution_json FROM scheduled_tasks`)[0];
      assert.deepEqual(after, { ...before, precheck_json: null, execution_json: null });
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 92 }), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
