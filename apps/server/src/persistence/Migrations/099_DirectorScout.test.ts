import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.effect("keeps one scout finding per source key", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const insert = sql`INSERT INTO director_scout_findings
        (source_key, source, scope, fingerprint, title, priority, first_seen_at, last_seen_at, updated_at)
        VALUES ('schedule:a', 'health', 'health:schedules', 'f', 'A failed', 'normal',
          '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z')`;
    yield* insert;
    const duplicate = yield* Effect.exit(insert);
    assert.strictEqual(duplicate._tag, "Failure");
    const rows = yield* sql<{ seen_scans: number; opened_count: number }>`
      SELECT seen_scans, opened_count FROM director_scout_findings`;
    assert.deepStrictEqual(rows, [{ seen_scans: 1, opened_count: 0 }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
