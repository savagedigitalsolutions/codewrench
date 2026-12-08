import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const TestLayer = TurnItemPositionStore.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory));

it.layer(TestLayer)("TurnItemPositionStore", (it) => {
  it.effect("allocates monotonic ordinals per run range and preserves existing ordinals", () =>
    Effect.gen(function* () {
      const store = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:pos:1");
      const runId = RunId.make("run:pos:2");

      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id,
          thread_id,
          ordinal,
          provider,
          provider_instance_id,
          provider_thread_id,
          status,
          requested_at,
          completed_at,
          payload_json
        )
        VALUES (
          ${runId},
          ${threadId},
          2,
          'codex',
          'codex',
          NULL,
          'running',
          '2026-11-30T00:00:00.000Z',
          NULL,
          '{}'
        )
      `;

      // New item without runOrdinal looks up orchestration_v2_projection_runs.
      const first = yield* store.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:1"),
        runId,
      });
      assert.equal(first, 2_000_001);

      // New item with supplied runOrdinal uses the supplied ordinal directly.
      const second = yield* store.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:2"),
        runId,
        runOrdinal: 2,
      });
      assert.equal(second, 2_000_002);

      // Re-allocating an existing item returns its persisted ordinal even if a different runOrdinal is passed.
      const repeated = yield* store.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:1"),
        runId,
        runOrdinal: 9,
      });
      assert.equal(repeated, 2_000_001);

      // Unscoped items (runId: null) allocate in the 1..999_999 range.
      const unscoped = yield* store.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:unscoped"),
        runId: null,
      });
      assert.equal(unscoped, 1);
    }),
  );

  it.effect("short-circuits existing items on the primary-key lookup without writing", () =>
    Effect.gen(function* () {
      const store = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:pos:fastpath");
      const turnItemId = TurnItemId.make("item:fastpath");
      const runId = RunId.make("run:pos:fastpath");

      const first = yield* store.allocate({
        threadId,
        turnItemId,
        runId,
        runOrdinal: 3,
      });
      assert.equal(first, 3_000_001);

      const beforeTotalChanges = (yield* sql<{ readonly changes: number }>`
        SELECT total_changes() AS changes
      `)[0]!.changes;

      const second = yield* store.allocate({
        threadId,
        turnItemId,
        runId,
        runOrdinal: 3,
      });
      assert.equal(second, 3_000_001);

      const afterTotalChanges = (yield* sql<{ readonly changes: number }>`
        SELECT total_changes() AS changes
      `)[0]!.changes;
      assert.equal(afterTotalChanges, beforeTotalChanges);
    }),
  );
});
