import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderUpdateError,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";

import { makeProviderMaintenanceCapabilities } from "./providerMaintenance.ts";
import {
  ProviderAutoUpdateBusyReadError,
  providerUpdateKey,
  readBusyInstanceIdsFromProjections,
  runProviderAutoUpdatePass,
  scheduleProviderAutoUpdates,
  selectProviderAutoUpdates,
  type ProviderAutoUpdatePassDeps,
} from "./providerAutoUpdate.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");

function provider(
  instanceId: string,
  driver: ProviderDriverKind,
  overrides: Partial<ServerProvider> & {
    readonly behind?: boolean;
    readonly canUpdate?: boolean;
  } = {},
): ServerProvider {
  const { behind = true, canUpdate = true, ...rest } = overrides;
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-10T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: behind ? "behind_latest" : "current",
      currentVersion: "1.0.0",
      latestVersion: behind ? "1.1.0" : "1.0.0",
      updateCommand: canUpdate ? `${driver} update` : null,
      canUpdate,
      checkedAt: "2026-11-10T00:00:00.000Z",
      message: null,
    },
    ...rest,
  };
}

const keyFor = (driver: ProviderDriverKind) =>
  providerUpdateKey(
    driver,
    makeProviderMaintenanceCapabilities({
      provider: driver,
      packageName: null,
      updateExecutable: `/usr/local/bin/${driver}`,
      updateArgs: ["update"],
      updateLockKey: `${driver}-native`,
    }),
  )!;

const noVerdict = () => undefined;

describe("providerUpdateKey", () => {
  it("is the same for two instances on one binary and differs by install home", () => {
    const base = {
      provider: CODEX,
      packageName: null,
      updateExecutable: "/usr/local/bin/codex",
      updateArgs: ["update"],
      updateLockKey: "codex-native",
    };
    const a = providerUpdateKey(CODEX, makeProviderMaintenanceCapabilities(base));
    const b = providerUpdateKey(CODEX, makeProviderMaintenanceCapabilities(base));
    const otherHome = providerUpdateKey(
      CODEX,
      makeProviderMaintenanceCapabilities({ ...base, env: { CODEX_HOME: "/tmp/other" } }),
    );
    assert.strictEqual(a, b);
    assert.notStrictEqual(a, otherHome);
    assert.isNull(
      providerUpdateKey(
        CODEX,
        makeProviderMaintenanceCapabilities({ ...base, updateExecutable: null }),
      ),
    );
  });
});

describe("selectProviderAutoUpdates", () => {
  it("updates a behind, idle, self-updating instance", () => {
    const claude = provider("claudeAgent", CLAUDE);
    const selection = selectProviderAutoUpdates({
      providers: [claude],
      updateKeys: new Map([[claude.instanceId, keyFor(CLAUDE)]]),
      busyInstanceIds: new Set(),
      compatibilityStatus: noVerdict,
    });
    assert.deepStrictEqual(
      selection.targets.map((target) => target.instanceId),
      [claude.instanceId],
    );
    assert.strictEqual(selection.targets[0]!.latestVersion, "1.1.0");
  });

  it("skips an instance with a running turn, and the other accounts on its binary", () => {
    const personal = provider("claudeAgent", CLAUDE);
    const work = provider("claude-work", CLAUDE, { behind: false });
    const codex = provider("codex", CODEX);
    const selection = selectProviderAutoUpdates({
      providers: [personal, work, codex],
      updateKeys: new Map([
        [personal.instanceId, keyFor(CLAUDE)],
        [work.instanceId, keyFor(CLAUDE)],
        [codex.instanceId, keyFor(CODEX)],
      ]),
      // The work account is mid-turn; it shares the binary the personal one would update.
      busyInstanceIds: new Set([work.instanceId]),
      compatibilityStatus: noVerdict,
    });
    assert.deepStrictEqual(
      selection.targets.map((target) => target.instanceId),
      [codex.instanceId],
    );
    assert.deepInclude(selection.skipped, {
      instanceId: personal.instanceId,
      driver: CLAUDE,
      reason: "busy",
    });
  });

  it("skips instances that cannot update themselves without blocking the others", () => {
    const claude = provider("claudeAgent", CLAUDE);
    const wrapper = provider("anthropic-api", CLAUDE, { canUpdate: false });
    const selection = selectProviderAutoUpdates({
      providers: [wrapper, claude],
      updateKeys: new Map([[claude.instanceId, keyFor(CLAUDE)]]),
      busyInstanceIds: new Set(),
      compatibilityStatus: noVerdict,
    });
    assert.deepStrictEqual(
      selection.targets.map((target) => target.instanceId),
      [claude.instanceId],
    );
    assert.deepInclude(selection.skipped, {
      instanceId: wrapper.instanceId,
      driver: CLAUDE,
      reason: "cannot_update",
    });
  });

  it("updates a shared binary once", () => {
    const personal = provider("claudeAgent", CLAUDE);
    const work = provider("claude-work", CLAUDE);
    const selection = selectProviderAutoUpdates({
      providers: [personal, work],
      updateKeys: new Map([
        [personal.instanceId, keyFor(CLAUDE)],
        [work.instanceId, keyFor(CLAUDE)],
      ]),
      busyInstanceIds: new Set(),
      compatibilityStatus: noVerdict,
    });
    assert.strictEqual(selection.targets.length, 1);
    assert.deepStrictEqual(selection.targets[0]!.instanceIds, [
      personal.instanceId,
      work.instanceId,
    ]);
    assert.deepInclude(selection.skipped, {
      instanceId: work.instanceId,
      driver: CLAUDE,
      reason: "shared_install",
    });
  });

  it("does not install a latest version the manifest marks broken or unsupported", () => {
    const claude = provider("claudeAgent", CLAUDE);
    const codex = provider("codex", CODEX);
    const selection = selectProviderAutoUpdates({
      providers: [claude, codex],
      updateKeys: new Map([
        [claude.instanceId, keyFor(CLAUDE)],
        [codex.instanceId, keyFor(CODEX)],
      ]),
      busyInstanceIds: new Set(),
      compatibilityStatus: (driver, version) =>
        driver === CLAUDE && version === "1.1.0"
          ? "broken"
          : driver === CODEX
            ? "unsupported"
            : undefined,
    });
    assert.strictEqual(selection.targets.length, 0);
    assert.deepStrictEqual(
      selection.skipped.map((skip) => skip.reason),
      ["incompatible_latest", "incompatible_latest"],
    );
  });

  it("leaves disabled, uninstalled, current and already-updating instances alone", () => {
    const disabled = provider("disabled", CLAUDE, { enabled: false });
    const missing = provider("missing", CODEX, { installed: false });
    const current = provider("current", CODEX, { behind: false });
    const updating = provider("updating", CLAUDE, {
      updateState: {
        status: "running",
        startedAt: null,
        finishedAt: null,
        message: null,
        output: null,
      },
    });
    const selection = selectProviderAutoUpdates({
      providers: [disabled, missing, current, updating],
      updateKeys: new Map(
        [disabled, missing, current, updating].map((entry) => [
          entry.instanceId,
          keyFor(entry.driver),
        ]),
      ),
      busyInstanceIds: new Set(),
      compatibilityStatus: noVerdict,
    });
    assert.strictEqual(selection.targets.length, 0);
    assert.deepStrictEqual(
      selection.skipped.map((skip) => skip.reason),
      ["disabled", "not_installed", "not_behind", "update_in_progress"],
    );
  });
});

function makeDeps(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly providerAutoUpdate?: boolean;
  readonly enableProviderUpdateChecks?: boolean;
  readonly busy?: ReadonlyArray<ReadonlySet<string>>;
  readonly busyFails?: boolean;
  readonly updateFails?: boolean;
}) {
  const calls: Array<string> = [];
  let busyReads = 0;
  const deps: ProviderAutoUpdatePassDeps = {
    readSettings: Effect.succeed({
      providerAutoUpdate: input.providerAutoUpdate ?? true,
      enableProviderUpdateChecks: input.enableProviderUpdateChecks ?? true,
    }),
    getProviders: Effect.succeed(input.providers),
    getUpdateKey: (entry) =>
      Effect.succeed(entry.versionAdvisory?.canUpdate ? keyFor(entry.driver) : null),
    readBusyInstanceIds: input.busyFails
      ? Effect.fail(new ProviderAutoUpdateBusyReadError({ cause: "locked" }))
      : Effect.sync(() => {
          const sets = input.busy ?? [];
          const set = sets[Math.min(busyReads, sets.length - 1)] ?? new Set<string>();
          busyReads += 1;
          return set;
        }),
    compatibilityStatus: Effect.succeed(noVerdict),
    updateProvider: ({ instanceId }) =>
      Effect.gen(function* () {
        calls.push(instanceId);
        if (input.updateFails) {
          return yield* new ServerProviderUpdateError({
            provider: CLAUDE,
            reason: "An update is already running for this provider.",
          });
        }
        return {
          providers: input.providers.map((entry) =>
            entry.instanceId === instanceId
              ? {
                  ...entry,
                  updateState: {
                    status: "succeeded" as const,
                    startedAt: null,
                    finishedAt: null,
                    message: "Provider updated.",
                    output: null,
                  },
                }
              : entry,
          ),
        };
      }),
  };
  return { deps, calls };
}

describe("runProviderAutoUpdatePass", () => {
  const claude = provider("claudeAgent", CLAUDE);
  const work = provider("claude-work", CLAUDE);
  const codex = provider("codex", CODEX);

  it.effect("updates each install once, one at a time, and logs the outcome", () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps({ providers: [claude, work, codex] });
      const result = yield* runProviderAutoUpdatePass(deps);
      assert.deepStrictEqual(calls, [claude.instanceId, codex.instanceId]);
      assert.deepStrictEqual(
        result.outcomes.map((outcome) => outcome.status),
        ["succeeded", "succeeded"],
      );
      assert.isFalse(result.retrySoon);
    }),
  );

  it.effect("does nothing when auto-update or update checks are off", () =>
    Effect.gen(function* () {
      for (const settings of [
        { providerAutoUpdate: false },
        { enableProviderUpdateChecks: false },
      ]) {
        const { deps, calls } = makeDeps({ providers: [claude], ...settings });
        const result = yield* runProviderAutoUpdatePass(deps);
        assert.isFalse(result.ran);
        assert.deepStrictEqual(calls, []);
      }
    }),
  );

  it.effect("skips a busy install and asks for a retry soon", () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps({
        providers: [claude, codex],
        busy: [new Set([claude.instanceId])],
      });
      const result = yield* runProviderAutoUpdatePass(deps);
      assert.deepStrictEqual(calls, [codex.instanceId]);
      assert.isTrue(result.retrySoon);
    }),
  );

  it.effect("re-checks for a turn that started during an earlier update", () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps({
        providers: [claude, codex],
        // Selection read, check before claude, check before codex (now busy).
        busy: [new Set(), new Set(), new Set([codex.instanceId])],
      });
      const result = yield* runProviderAutoUpdatePass(deps);
      assert.deepStrictEqual(calls, [claude.instanceId]);
      assert.deepStrictEqual(
        result.outcomes.map((outcome) => outcome.status),
        ["succeeded", "skipped_busy"],
      );
      assert.isTrue(result.retrySoon);
    }),
  );

  it.effect("updates nothing when running turns cannot be read", () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps({ providers: [claude], busyFails: true });
      const result = yield* runProviderAutoUpdatePass(deps);
      assert.deepStrictEqual(calls, []);
      assert.isTrue(result.retrySoon);
    }),
  );

  it.effect("records a failed update and moves on", () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps({ providers: [claude, codex], updateFails: true });
      const result = yield* runProviderAutoUpdatePass(deps);
      assert.deepStrictEqual(calls, [claude.instanceId, codex.instanceId]);
      assert.deepStrictEqual(
        result.outcomes.map((outcome) => outcome.status),
        ["failed", "failed"],
      );
    }),
  );
});

describe("readBusyInstanceIdsFromProjections", () => {
  it.effect("reads instances with a starting or running run or session", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const run = (id: string, instance: string, status: string, ordinal: number) => sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
          status, requested_at, completed_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', ${ordinal}, ${instance}, ${instance}, NULL,
          ${status}, '2026-11-10T00:00:00.000Z', NULL, '{}'
        )
      `;
      yield* run("run-1", "claudeAgent", "running", 1);
      yield* run("run-2", "codex", "completed", 2);
      yield* run("run-3", "cursor", "starting", 3);
      const session = (id: string, instance: string, status: string) => sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id, thread_id, provider, status, model, updated_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', ${instance}, ${status}, NULL, '2026-11-10T00:00:00.000Z',
          ${JSON.stringify({ providerInstanceId: instance })}
        )
      `;
      yield* session("session-1", "claude-work", "running");
      yield* session("session-2", "opencode", "ready");
      // Populated provider_instance_id (covering partial index path) + malformed JSON with NULL fallback.
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions (
          provider_session_id, thread_id, provider, driver, provider_instance_id,
          status, model, updated_at, payload_json
        ) VALUES
          ('session-3', 'thread-1', 'gemini', 'gemini', 'gemini-pro', 'starting', NULL, '2026-11-10T00:00:00.000Z', '{not-json'),
          ('session-4', 'thread-1', 'broken', 'broken', NULL, 'running', NULL, '2026-11-10T00:00:00.000Z', '{not-json')
      `;
      const busy = yield* readBusyInstanceIdsFromProjections(sql);
      assert.deepStrictEqual([...busy].toSorted(), [
        "claude-work",
        "claudeAgent",
        "cursor",
        "gemini-pro",
      ]);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.effect(
    "uses the covering partial index on provider_sessions with zero table scans pre- and post-ANALYZE",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 100; i += 1) {
              const status = i % 2 === 0 ? "stopped" : "ready";
              yield* sql`
                INSERT INTO orchestration_v2_projection_provider_sessions (
                  provider_session_id, thread_id, provider, driver, provider_instance_id,
                  status, model, updated_at, payload_json
                ) VALUES (
                  ${`sess-idle-${i}`}, 'thread-1', 'codex', 'codex', 'codex',
                  ${status}, NULL, '2026-11-10T00:00:00.000Z', '{"providerInstanceId":"codex"}'
                )
              `;
            }
            yield* sql`
              INSERT INTO orchestration_v2_projection_provider_sessions (
                provider_session_id, thread_id, provider, driver, provider_instance_id,
                status, model, updated_at, payload_json
              ) VALUES
                ('sess-busy-1', 'thread-1', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'running', NULL, '2026-11-10T00:01:00.000Z', '{"providerInstanceId":"claudeAgent"}'),
                ('sess-busy-2', 'thread-1', 'claude-work', 'claudeAgent', NULL, 'starting', NULL, '2026-11-10T00:01:00.000Z', '{"providerInstanceId":"claude-work"}')
            `;
            for (let i = 0; i < 80; i += 1) {
              yield* sql`
                INSERT INTO orchestration_v2_projection_runs (
                  run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
                  status, requested_at, completed_at, payload_json
                ) VALUES (
                  ${`run-done-${i}`}, 'thread-1', ${i + 1}, 'codex', 'codex', NULL,
                  'completed', '2026-11-10T00:00:00.000Z', '2026-11-10T00:01:00.000Z', '{}'
                )
              `;
            }
            yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
                status, requested_at, completed_at, payload_json
              ) VALUES (
                'run-busy-1', 'thread-1', 1000, 'cursor', 'cursor', NULL,
                'running', '2026-11-10T00:02:00.000Z', NULL, '{}'
              )
            `;
          }),
        );

        const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const record: Statement.Transformer = (statement) =>
          Effect.sync(() => {
            queries.push(statement.compile());
            return statement;
          });

        const busy = yield* readBusyInstanceIdsFromProjections(sql).pipe(
          Effect.provideService(Statement.CurrentTransformer, record),
        );
        assert.deepStrictEqual([...busy].toSorted(), ["claude-work", "claudeAgent", "cursor"]);

        const busyQuery = queries.find(([query]) =>
          query.includes("FROM orchestration_v2_projection_provider_sessions"),
        );
        assert.isDefined(busyQuery);

        const assertIndexedPlan = (phase: "pre-ANALYZE" | "post-ANALYZE") =>
          Effect.gen(function* () {
            const plan = yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${busyQuery![0]}`,
              busyQuery![1],
            );
            const details = plan.map((row) => row.detail).join("\n");
            assert.isTrue(
              details.includes(
                "USING COVERING INDEX orchestration_v2_projection_provider_sessions_busy_idx",
              ),
              `[${phase}] Expected covering partial index on provider_sessions, got:\n${details}`,
            );
            assert.isFalse(
              plan.some((row) =>
                row.detail.startsWith("SCAN orchestration_v2_projection_provider_sessions"),
              ),
              `[${phase}] Unexpected full table scan on provider_sessions:\n${details}`,
            );
            assert.isFalse(
              plan.some((row) => row.detail.startsWith("SCAN orchestration_v2_projection_runs")),
              `[${phase}] Unexpected full table scan on runs:\n${details}`,
            );
          });

        yield* assertIndexedPlan("pre-ANALYZE");
        yield* sql`ANALYZE`;
        yield* assertIndexedPlan("post-ANALYZE");
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );
});

describe("scheduleProviderAutoUpdates", () => {
  it.effect("waits ten minutes, then runs daily, or hourly while something is busy", () =>
    Effect.gen(function* () {
      const results = [true, false, false];
      let runs = 0;
      const fiber = yield* scheduleProviderAutoUpdates(
        Effect.sync(() => ({ retrySoon: results[runs++] ?? false })),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 minutes");
      assert.strictEqual(runs, 0);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(runs, 1);
      // The first pass was busy: retry an hour later.
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(runs, 2);
      // The second was not: the next is a day away.
      yield* TestClock.adjust("23 hours");
      assert.strictEqual(runs, 2);
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(runs, 3);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
