import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.effect("creates an audit table that refuses edits and deletions", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 96 });
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 97 }), [
      [97, "HostControlEvents"],
    ]);
    yield* sql`INSERT INTO host_control_events ${sql.insert({
      id: "line-1",
      occurred_at: "2026-10-30T12:00:00.000Z",
      received_at: "2026-10-30T12:00:00.100Z",
      environment_id: "environment-1",
      device_id: "device-1",
      device_name: "Studio Mac",
      device_os: "mac",
      kind: "session_approved",
    })}`;
    // The trigger's own words come back as the reason the statement failed.
    const update = yield* Effect.flip(sql`UPDATE host_control_events SET kind = 'action'`);
    assert.include(String(update.reason.cause), "append-only");
    const remove = yield* Effect.flip(sql`DELETE FROM host_control_events`);
    assert.include(String(remove.reason.cause), "append-only");
    const rows = yield* sql<{ readonly kind: string }>`SELECT kind FROM host_control_events`;
    assert.deepEqual(rows, [{ kind: "session_approved" }]);
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 97 }), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
