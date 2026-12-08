import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { computerThreadTitle, signInHolds } from "./ComputerHolds.ts";

const on = Effect.succeed(true);
const off = Effect.succeed(false);

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const add = (id: string, computer: string | null, status: string, createdAt: string) =>
    sql`INSERT INTO workbench_sign_in_requests
      (id, agent_id, thread_id, url, host, tab_id, computer_agent_id, wall, status, created_at, resolved_at)
      VALUES (${id}, 'agent', 'thread', 'https://x.example', 'x.example', NULL, ${computer},
        'login', ${status}, ${createdAt}, NULL)`;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* add("waiting", "secret-thread:a", "pending", now);
  yield* add("in-a-tab", null, "pending", now);
  yield* add("answered", "secret-thread:b", "done", now);
  yield* add("stale", "secret-thread:c", "pending", "2000-01-01T00:00:00.000Z");
  return sql;
});

it.live("a waiting card holds its own computer, and an answered or stale one holds none", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const held = yield* signInHolds(sql, { computers: on, shared: off });
    assert.deepEqual([...held], ["secret-thread:a"]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.live("with the shared browser on, any waiting card holds it and nothing else", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    const held = yield* signInHolds(sql, { computers: on, shared: on });
    assert.deepEqual([...held], ["shared-browser"]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.live("holds nothing with both switches off, or when nothing is waiting", () =>
  Effect.gen(function* () {
    const sql = yield* seed;
    assert.equal((yield* signInHolds(sql, { computers: off, shared: off })).size, 0);
    yield* sql`DELETE FROM workbench_sign_in_requests`;
    assert.equal((yield* signInHolds(sql, { computers: on, shared: on })).size, 0);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.live("a failed read holds nothing rather than stopping the idle sweep", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE workbench_sign_in_requests`;
    assert.equal((yield* signInHolds(sql, { computers: on, shared: on })).size, 0);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.live("finds a thread's title, and none for a saved agent or a missing thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
        updated_at, payload_json)
      VALUES ('t1', 'p', '  SOCIAL GROWTH ', 'claude', 'full-access', 'default', '', '', '{}')`;
    const title = computerThreadTitle(sql);
    assert.equal(yield* title("secret-thread:t1"), "SOCIAL GROWTH");
    assert.isUndefined(yield* title("secret-thread:missing"));
    assert.isUndefined(yield* title("grok-bot:abc"));
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
