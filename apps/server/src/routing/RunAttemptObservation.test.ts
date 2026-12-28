import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderDriverKind,
  RunAttemptId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Settings from "../serverSettings.ts";
import * as Providers from "../provider/Services/ProviderRegistry.ts";
import * as Sqlite from "../persistence/Layers/Sqlite.ts";
import * as Observation from "./RunAttemptObservation.ts";
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const now = Date.parse("2026-10-03T11:20:00Z");
const id = ProviderInstanceId.make("account-a");
const provider: ServerProvider = {
  instanceId: id,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  version: "1",
  auth: { status: "authenticated", profileId: "private-account", email: "private@example.test" },
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  models: [{ slug: "m", name: "Model", isCustom: false, capabilities: null }],
  skills: [],
  slashCommands: [],
};
const input = {
  attemptId: RunAttemptId.make("attempt-a"),
  runId: RunId.make("run-a"),
  threadId: ThreadId.make("thread-a"),
  selection: { instanceId: id, model: "m" },
};
const settings = Settings.layerTest();
const makeLayer = (snapshots: Effect.Effect<readonly ServerProvider[]>, settingsLayer = settings) =>
  Observation.observerLive.pipe(
    Layer.provide(Layer.mock(Providers.ProviderRegistry)({ getProviders: snapshots })),
    Layer.provide(settingsLayer),
  );
const rows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    binding: string | null;
    state: string;
    conflicted: number;
    observed_at: number;
    selection_json: string;
  }>`SELECT * FROM workbench_run_observations ORDER BY attempt_id`;
});
it.effect("records private attempt provenance without promoting a qualification", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const observer = yield* Observation.RunAttemptObserver;
    yield* observer.capture(input);
    const [row] = yield* rows;
    expect(row?.state).toBe("snapshot_only");
    expect(row?.binding).toMatch(/^[a-f0-9]{64}$/);
    expect(yield* encodeJson(row)).not.toContain("private-account");
    expect(yield* encodeJson(row)).not.toContain("private@example.test");
    const sql = yield* SqlClient.SqlClient;
    expect(yield* sql`SELECT * FROM workbench_route_qualifications`).toHaveLength(0);
  }).pipe(
    Effect.provide(
      makeLayer(Effect.succeed([provider])).pipe(
        Layer.provideMerge(Sqlite.SqlitePersistenceMemory),
      ),
    ),
  ),
);
it.effect("preserves first binding, detects replay under another account and stays poisoned", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const snapshot = yield* Ref.make<readonly ServerProvider[]>([provider]);
    yield* Effect.gen(function* () {
      const observer = yield* Observation.RunAttemptObserver;
      yield* observer.capture(input);
      const initial = (yield* rows)[0]!;
      yield* observer.capture(input);
      expect((yield* rows)[0]?.conflicted).toBe(0);
      yield* Ref.set(snapshot, [
        { ...provider, auth: { status: "authenticated", profileId: "different-account" } },
      ]);
      yield* observer.capture(input);
      const changed = (yield* rows)[0]!;
      expect(changed.conflicted).toBe(1);
      expect(changed.binding).toBe(initial.binding);
      expect(changed.observed_at).toBe(initial.observed_at);
      yield* Ref.set(snapshot, [provider]);
      yield* observer.capture(input);
      expect((yield* rows)[0]?.conflicted).toBe(1);
      yield* observer.capture({ ...input, attemptId: RunAttemptId.make("attempt-b") });
      expect(yield* rows).toHaveLength(2);
    }).pipe(Effect.provide(makeLayer(Ref.get(snapshot))));
  }).pipe(Effect.provide(Sqlite.SqlitePersistenceMemory)),
);
it.effect("keeps stale, future and missing account observations unverified", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const snapshots = [
      { ...provider, checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 300001)) },
      { ...provider, checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now + 1)) },
      { ...provider, auth: { status: "unknown" as const } },
    ];
    for (const [index, snapshot] of snapshots.entries()) {
      yield* Effect.gen(function* () {
        yield* (yield* Observation.RunAttemptObserver).capture({
          ...input,
          attemptId: RunAttemptId.make(`attempt-${index}`),
        });
      }).pipe(Effect.provide(makeLayer(Effect.succeed([snapshot]))));
    }
    expect((yield* rows).map((row) => [row.binding, row.state])).toEqual([
      [null, "snapshot_stale"],
      [null, "snapshot_stale"],
      [null, "identity_unverified"],
    ]);
  }).pipe(Effect.provide(Sqlite.SqlitePersistenceMemory)),
);
it.effect("does not silently rewrite model options on the same attempt", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const observer = yield* Observation.RunAttemptObserver;
    yield* observer.capture(input);
    yield* observer.capture({
      ...input,
      selection: { ...input.selection, options: [{ id: "effort", value: "high" }] },
    });
    const [row] = yield* rows;
    expect(row?.conflicted).toBe(1);
    expect(row?.selection_json).not.toContain("high");
  }).pipe(
    Effect.provide(
      makeLayer(Effect.succeed([provider])).pipe(
        Layer.provideMerge(Sqlite.SqlitePersistenceMemory),
      ),
    ),
  ),
);
it.effect("observation failures do not fail manual execution or create evidence", () =>
  Effect.gen(function* () {
    yield* (yield* Observation.RunAttemptObserver).capture(input);
    expect(yield* rows).toHaveLength(0);
  }).pipe(
    Effect.provide(
      makeLayer(Effect.die("private-credential-must-not-be-logged")).pipe(
        Layer.provideMerge(Sqlite.SqlitePersistenceMemory),
      ),
    ),
  ),
);
it.effect("recovers the original attempt binding after a database reopen", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-run-observation-" });
    const db = Sqlite.makeSqlitePersistenceLive(`${dir}/state.sqlite`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* (yield* Observation.RunAttemptObserver).capture(input);
      }).pipe(Effect.provide(makeLayer(Effect.succeed([provider])).pipe(Layer.provideMerge(db)))),
    );
    const restored = yield* Effect.scoped(rows.pipe(Effect.provide(db)));
    expect(restored[0]?.state).toBe("snapshot_only");
    expect(restored[0]?.binding).toMatch(/^[a-f0-9]{64}$/);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects a configuration changing across the snapshot read", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const base = yield* Effect.gen(function* () {
      return yield* (yield* Settings.ServerSettingsService).getSettings;
    }).pipe(Effect.provide(settings));
    const count = yield* Ref.make(0);
    const changing = Layer.mock(Settings.ServerSettingsService)({
      getSettings: Ref.modify(
        count,
        (n) =>
          [
            n === 0
              ? base
              : {
                  ...base,
                  providerInstances: {
                    [id]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
                  },
                },
            n + 1,
          ] as const,
      ),
    });
    yield* Effect.gen(function* () {
      yield* (yield* Observation.RunAttemptObserver).capture(input);
    }).pipe(Effect.provide(makeLayer(Effect.succeed([provider]), changing)));
    const [row] = yield* rows;
    expect(row?.state).toBe("configuration_changed");
    expect(row?.binding).toBeNull();
  }).pipe(Effect.provide(Sqlite.SqlitePersistenceMemory)),
);
it.effect("bounds a stuck observation without delaying manual dispatch indefinitely", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const snapshots = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
    const fiber = yield* Effect.gen(function* () {
      yield* (yield* Observation.RunAttemptObserver).capture(input);
    }).pipe(Effect.provide(makeLayer(snapshots)), Effect.forkChild);
    yield* Deferred.await(entered);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(fiber);
    expect(yield* rows).toHaveLength(0);
  }).pipe(Effect.provide(Sqlite.SqlitePersistenceMemory)),
);
it.effect("does not execute SELECT count(*) on every attempt insert", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const sql = yield* SqlClient.SqlClient;
    const queries: Array<string> = [];
    const spyingSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        if (Array.isArray(args[0])) {
          queries.push((args[0] as ReadonlyArray<string>).join("?"));
        }
        return Reflect.apply(target as unknown as (...a: unknown[]) => unknown, thisArg, args);
      },
    });
    const snapshot = yield* Ref.make<readonly ServerProvider[]>([provider]);
    const spyLayer = makeLayer(Ref.get(snapshot)).pipe(
      Layer.provide(Layer.succeed(SqlClient.SqlClient, spyingSql)),
    );
    yield* Effect.gen(function* () {
      const observer = yield* Observation.RunAttemptObserver;
      // 5 distinct inserts + 1 identical replay + 1 conflicting replay
      for (let i = 0; i < 5; i += 1) {
        yield* observer.capture({
          ...input,
          attemptId: RunAttemptId.make(`attempt-${i}`),
        });
      }
      yield* observer.capture({ ...input, attemptId: RunAttemptId.make("attempt-0") });
      yield* Ref.set(snapshot, [
        { ...provider, auth: { status: "authenticated", profileId: "other-account" } },
      ]);
      yield* observer.capture({ ...input, attemptId: RunAttemptId.make("attempt-0") });
    }).pipe(Effect.provide(spyLayer));

    const countQueries = queries.filter((q) => /select\s+count\(\*\)/i.test(q));
    expect(countQueries).toHaveLength(1);
    const allRows = yield* rows;
    expect(allRows).toHaveLength(5);
    expect(allRows[0]?.conflicted).toBe(1);
    expect(allRows.slice(1).every((row) => row.conflicted === 0)).toBe(true);
  }).pipe(Effect.provide(Sqlite.SqlitePersistenceMemory)),
);
it.effect("enforces the 100,000-row cap while still poisoning conflicting replays at the cap", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const sql = yield* SqlClient.SqlClient;
    // Seed 99,999 rows so the very next fresh capture reaches the exact 100,000 cap.
    yield* sql`
      WITH RECURSIVE seq(n) AS (
        SELECT 1
        UNION ALL
        SELECT n + 1 FROM seq WHERE n < 99999
      )
      INSERT INTO workbench_run_observations
        (attempt_id, run_id, thread_id, instance_id, selection_json, observed_at, snapshot_checked_at, binding, state, conflicted)
      SELECT
        'seed-' || n, 'run-seed', 'thread-seed', ${id}, '{}', 1, NULL, NULL, 'snapshot_only', 0
      FROM seq
    `;

    const snapshot = yield* Ref.make<readonly ServerProvider[]>([provider]);
    yield* Effect.gen(function* () {
      const observer = yield* Observation.RunAttemptObserver;

      // 100,000th row is accepted.
      yield* observer.capture(input);
      const [countAtCap] = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM workbench_run_observations`;
      expect(countAtCap?.count).toBe(100_000);
      const [initial] = yield* sql<{
        binding: string | null;
        observed_at: number;
        conflicted: number;
      }>`SELECT binding, observed_at, conflicted FROM workbench_run_observations WHERE attempt_id = ${input.attemptId}`;
      expect(initial?.conflicted).toBe(0);
      expect(initial?.binding).toMatch(/^[a-f0-9]{64}$/);

      // A new attempt beyond the 100,000-row cap is dropped.
      const overflowId = RunAttemptId.make("attempt-overflow");
      yield* observer.capture({ ...input, attemptId: overflowId });
      const [countAfterOverflow] = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM workbench_run_observations`;
      expect(countAfterOverflow?.count).toBe(100_000);
      const overflowRows = yield* sql`
        SELECT 1 FROM workbench_run_observations WHERE attempt_id = ${overflowId}`;
      expect(overflowRows).toHaveLength(0);

      // Identical replay at cap leaves conflicted = 0.
      yield* observer.capture(input);
      const [sameReplay] = yield* sql<{ readonly conflicted: number }>`
        SELECT conflicted FROM workbench_run_observations WHERE attempt_id = ${input.attemptId}`;
      expect(sameReplay?.conflicted).toBe(0);

      // Conflicting replay of an existing attempt at cap still sets conflicted = 1
      // without overwriting its original binding or observed_at.
      yield* Ref.set(snapshot, [
        { ...provider, auth: { status: "authenticated", profileId: "different-account" } },
      ]);
      yield* observer.capture(input);
      const [poisoned] = yield* sql<{
        binding: string | null;
        observed_at: number;
        conflicted: number;
      }>`SELECT binding, observed_at, conflicted FROM workbench_run_observations WHERE attempt_id = ${input.attemptId}`;
      expect(poisoned?.conflicted).toBe(1);
      expect(poisoned?.binding).toBe(initial?.binding);
      expect(poisoned?.observed_at).toBe(initial?.observed_at);

      // Replaying with the original account keeps it poisoned at conflicted = 1.
      yield* Ref.set(snapshot, [provider]);
      yield* observer.capture(input);
      const [stillPoisoned] = yield* sql<{ readonly conflicted: number }>`
        SELECT conflicted FROM workbench_run_observations WHERE attempt_id = ${input.attemptId}`;
      expect(stillPoisoned?.conflicted).toBe(1);

      // Conflicting replay of a pre-existing seeded row at cap also sets conflicted = 1.
      yield* observer.capture({ ...input, attemptId: RunAttemptId.make("seed-1") });
      const [seededPoisoned] = yield* sql<{ readonly conflicted: number }>`
        SELECT conflicted FROM workbench_run_observations WHERE attempt_id = 'seed-1'`;
      expect(seededPoisoned?.conflicted).toBe(1);
    }).pipe(Effect.provide(makeLayer(Ref.get(snapshot))));
  }).pipe(Effect.provide(Sqlite.SqlitePersistenceMemory)),
);
