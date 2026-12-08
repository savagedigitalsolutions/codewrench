import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

it.effect("adds the ask columns and seeds open questions as asked once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 125 });
    const base = {
      title: "Draft",
      spec: "draft",
      priority: "normal",
      origin: "director",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-02T00:00:00.000Z",
    };
    yield* sql`INSERT INTO director_items ${sql.insert({ ...base, id: "asked", state: "needs_owner", question: "Which list?", question_kind: "run_again" })}`;
    yield* sql`INSERT INTO director_items ${sql.insert({ ...base, id: "queued", state: "queued" })}`;
    yield* runMigrations();
    const rows = yield* sql<{
      id: string;
      asked_question: string | null;
      question_times_asked: number;
      question_first_asked_at: string | null;
      stop_second_read_json: string | null;
      questions_hold: number;
    }>`SELECT id, asked_question, question_times_asked, question_first_asked_at, stop_second_read_json, questions_hold
        FROM director_items ORDER BY id`;
    assert.deepEqual(rows, [
      {
        id: "asked",
        asked_question: "Which list?",
        question_times_asked: 1,
        question_first_asked_at: "2026-12-02T00:00:00.000Z",
        stop_second_read_json: null,
        questions_hold: 0,
      },
      {
        id: "queued",
        asked_question: null,
        question_times_asked: 0,
        question_first_asked_at: null,
        stop_second_read_json: null,
        questions_hold: 0,
      },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
