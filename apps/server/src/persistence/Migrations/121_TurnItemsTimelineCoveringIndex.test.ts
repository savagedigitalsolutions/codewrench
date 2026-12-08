import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";

it.layer(SqlitePersistenceMemory)("121_TurnItemsTimelineCoveringIndex", (it) => {
  it.effect(
    "replaces thread_ordinal_idx with timeline covering index and queued user message partial index",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'orchestration_v2_projection_turn_items_thread_ordinal_idx',
              'orchestration_v2_projection_turn_items_timeline_covering_idx',
              'orchestration_v2_projection_turn_items_queued_user_msg_idx'
            )
          ORDER BY name ASC
        `;
        assert.deepEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_turn_items_queued_user_msg_idx",
            "orchestration_v2_projection_turn_items_timeline_covering_idx",
          ],
        );

        const timelinePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT turn_item_id, run_id, node_id, type
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = 'thread-1'
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        const timelineDetails = timelinePlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          timelineDetails.includes(
            "COVERING INDEX orchestration_v2_projection_turn_items_timeline_covering_idx",
          ),
          `Expected readTimelineIndex scan to use covering index, got: ${timelineDetails}`,
        );

        const queuedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT turn_item_id
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = 'thread-1'
            AND type = 'user_message'
            AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'
        `;
        const queuedDetails = queuedPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          queuedDetails.includes("orchestration_v2_projection_turn_items_queued_user_msg_idx"),
          `Expected queued user_message lookup to use queued_user_msg_idx, got: ${queuedDetails}`,
        );
      }),
  );
});
