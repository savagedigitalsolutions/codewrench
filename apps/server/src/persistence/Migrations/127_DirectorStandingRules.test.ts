import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

it.effect("creates director_standing_rules with scope constraints and defaults", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 126 });
    yield* runMigrations();

    const now = "2026-12-04T00:00:00.000Z";
    yield* sql`INSERT INTO director_standing_rules ${sql.insert({
      id: "rule-board-1",
      scope: "board",
      lane_agent_id: null,
      category: "communication",
      rule_text: "Internal team chat updates to Dana do not need approval.",
      source_item_id: null,
      source_question: null,
      created_at: now,
      updated_at: now,
    })}`;
    yield* sql`INSERT INTO director_standing_rules ${sql.insert({
      id: "rule-lane-1",
      scope: "lane",
      lane_agent_id: "code-owner",
      category: "ops",
      rule_text: "Local test fixture cleanup is always allowed.",
      source_item_id: "item-1",
      source_question: "Allow deleting temp fixtures?",
      created_by: "director",
      active: 1,
      created_at: now,
      updated_at: now,
    })}`;

    const rows = yield* sql<{
      id: string;
      scope: string;
      lane_agent_id: string | null;
      category: string | null;
      rule_text: string;
      source_item_id: string | null;
      source_question: string | null;
      created_by: string;
      active: number;
    }>`SELECT id, scope, lane_agent_id, category, rule_text, source_item_id, source_question, created_by, active
       FROM director_standing_rules ORDER BY id`;

    assert.deepEqual(rows, [
      {
        id: "rule-board-1",
        scope: "board",
        lane_agent_id: null,
        category: "communication",
        rule_text: "Internal team chat updates to Dana do not need approval.",
        source_item_id: null,
        source_question: null,
        created_by: "owner",
        active: 1,
      },
      {
        id: "rule-lane-1",
        scope: "lane",
        lane_agent_id: "code-owner",
        category: "ops",
        rule_text: "Local test fixture cleanup is always allowed.",
        source_item_id: "item-1",
        source_question: "Allow deleting temp fixtures?",
        created_by: "director",
        active: 1,
      },
    ]);

    const badScope = yield* Effect.exit(
      sql`INSERT INTO director_standing_rules ${sql.insert({
        id: "rule-bad",
        scope: "invalid",
        lane_agent_id: null,
        category: null,
        rule_text: "Bad scope",
        source_item_id: null,
        source_question: null,
        created_at: now,
        updated_at: now,
      })}`,
    );
    assert.isTrue(badScope._tag === "Failure");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
