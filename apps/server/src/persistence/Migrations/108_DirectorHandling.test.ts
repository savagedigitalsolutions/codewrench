import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect(
  "withdraws only the kernel's automatic retry questions and preserves the last error",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 107 });
      const plain = '"Draft" failed 3 times. Run it again, or cancel it?';
      const base = {
        title: "Draft",
        spec: "draft",
        state: "needs_owner",
        priority: "normal",
        origin: "director",
        attempts: 3,
        question_kind: "run_again",
        last_error: "grep: missing",
        planner_requested_at: "yesterday",
        created_at: "a",
        updated_at: "b",
      };
      for (const [id, question, error] of [
        ["old", plain, "grep: missing"],
        [
          "tail",
          '"Draft" failed 3 times. Last problem: grep: missing. Run it again, or cancel it?',
          "grep: missing",
        ],
        [
          "dep",
          '"Draft" depends on work that did not finish. Run it anyway, or cancel it?',
          "Dependency x is missing.",
        ],
        ["worker", plain, null],
        ["money", "This job reached its $5 limit. Allow more?", "Item budget reached."],
        ["stop", plain, "Hard stop: pricing."],
      ] as const) {
        yield* sql`INSERT INTO director_items ${sql.insert({ ...base, id, question, question_kind: id === "stop" ? "allow" : "run_again" })}`;
        yield* sql`INSERT INTO director_events (at, kind, actor, item_id, summary, detail_json)
          VALUES ('b','item.escalate','kernel',${id},'',json_object('question', ${question}, 'error', ${error}))`;
      }
      yield* runMigrations();
      const rows =
        yield* sql`SELECT id, handling_reason, question, planner_requested_at, last_error, state FROM director_items ORDER BY id`;
      assert.deepEqual(
        rows.map((r) => [r.id, r.handling_reason]),
        [
          ["dep", "dependency_failed"],
          ["money", null],
          ["old", "final_failure"],
          ["stop", null],
          ["tail", "final_failure"],
          ["worker", null],
        ],
      );
      for (const row of rows) {
        if (row.handling_reason) {
          assert.equal(row.state, "queued");
          assert.isNull(row.question);
          assert.isNull(row.planner_requested_at);
          assert.equal(row.last_error, "grep: missing");
        } else assert.equal(row.state, "needs_owner");
      }
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
