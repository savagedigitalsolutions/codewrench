import * as NodeCrypto from "node:crypto";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as ServerSettings from "../serverSettings.ts";
import * as Quota from "./ProviderQuotaStore.ts";
import { grokUsageResponseToLimits } from "./Layers/grokUsageLimits.ts";

const provider = (instanceId = "grok", usageLimits?: ServerProvider["usageLimits"]) =>
  ({ instanceId, usageLimits }) as ServerProvider;
const testLayer = Quota.layer.pipe(Layer.provide(KeyValueStore.layerMemory));
it.effect("unknown reset survives time, isolates accounts and requires explicit retry", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    yield* store.record("grok");
    yield* TestClock.adjust("30 days");
    assert.isTrue((yield* store.inspect(provider())).blocked);
    assert.isFalse((yield* store.inspect(provider("sonnet"))).blocked);
    yield* store.retryUnknown("sonnet");
    assert.isTrue((yield* store.inspect(provider())).blocked);
    yield* store.retryUnknown("grok");
    assert.isFalse((yield* store.inspect(provider())).blocked);
  }).pipe(Effect.provide(testLayer)),
);
it.effect("known reset remains blocked through explicit retry, then recovers at reset", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    yield* store.record("grok", "1970-01-01T00:01:00.000Z");
    yield* store.retryUnknown("grok");
    assert.isTrue((yield* store.inspect(provider())).blocked);
    yield* TestClock.adjust("1 minute");
    assert.isFalse((yield* store.inspect(provider())).blocked);
  }).pipe(Effect.provide(testLayer)),
);
it.effect("only a newer successful quota measurement releases exhaustion", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    yield* store.record("grok");
    yield* TestClock.adjust("1 second");
    const checkedAt = "1970-01-01T00:00:01.000Z";
    for (const limits of [
      undefined,
      { checkedAt, windows: [] },
      grokUsageResponseToLimits(
        { config: { currentPeriod: { end: "1970-01-08T00:00:00Z" } } },
        checkedAt,
      ),
      { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } },
      { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
    ])
      assert.isTrue((yield* store.inspect(provider("grok", limits))).blocked);
    const windows = [{ id: "daily", label: "Daily", kind: "other" as const, usedPercent: 10 }];
    assert.isTrue(
      (yield* store.inspect(provider("grok", { checkedAt: "1970-01-01T00:00:00.000Z", windows })))
        .blocked,
    );
    assert.isFalse((yield* store.inspect(provider("grok", { checkedAt, windows }))).blocked);
    assert.isFalse((yield* store.inspect(provider())).blocked);
  }).pipe(Effect.provide(testLayer)),
);
it.effect("stale exhausted telemetry blocks until its reset", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const exhausted = provider("grok", {
      checkedAt: "1970-01-01T00:00:00.000Z",
      windows: [
        {
          id: "daily",
          label: "Daily",
          kind: "other",
          usedPercent: 100,
          resetsAt: "1970-01-01T01:00:00.000Z",
        },
      ],
    });
    yield* TestClock.adjust("10 minutes");
    assert.isTrue((yield* store.inspect(exhausted)).blocked);
    yield* TestClock.adjust("50 minutes");
    assert.isFalse((yield* store.inspect(exhausted)).blocked);
  }).pipe(Effect.provide(testLayer)),
);
it.layer(NodeServices.layer)("durable provider quota", (it) => {
  it.effect("survives service restart using the same filesystem store", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "provider-quota-test-" });
      const storage = KeyValueStore.layerFileSystem(directory);
      const first = yield* Quota.ProviderQuotaStore.pipe(
        Effect.provide(Quota.layer.pipe(Layer.provide(storage))),
      );
      yield* first.record("grok");
      const restarted = yield* Quota.ProviderQuotaStore.pipe(
        Effect.provide(Layer.fresh(Quota.layer.pipe(Layer.provide(storage)))),
      );
      assert.isTrue((yield* restarted.inspect(provider())).blocked);
      assert.isFalse((yield* restarted.inspect(provider("grok-other-account"))).blocked);
    }),
  );
});

it.effect("credential changes isolate quotas and changing back retains the original limit", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const first = {
      ...provider(),
      driver: "grok",
      auth: { status: "authenticated", profileId: "account-one" },
    } as ServerProvider;
    const second = {
      ...first,
      auth: { status: "authenticated", profileId: "account-two" },
    } as ServerProvider;
    yield* store.record("grok", null, first);
    assert.isTrue((yield* store.inspect(first)).blocked);
    assert.isFalse((yield* store.inspect(second)).blocked);
    yield* store.retryUnknown("grok", second);
    assert.isTrue((yield* store.inspect(first)).blocked);
    yield* store.retryUnknown("grok", first);
    assert.isFalse((yield* store.inspect(first)).blocked);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "bootstraps a historical limit once and keeps explicit retry released after restart",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
      VALUES ('historical', 'thread', 1, 'grok', 'failed', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', '{"rootNodeId":null}', 'grok')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('failure', 'thread', 'historical', 1, 'error', 'failed', '1970-01-01T00:00:00.000Z',
      '{"updatedAt":"1970-01-01T00:00:00.000Z","failure":{"class":"usage_limit"}}')`;
      const first = yield* Quota.ProviderQuotaStore.pipe(Effect.provide(Quota.layer));
      assert.isTrue((yield* first.inspect(provider())).blocked);
      yield* first.retryUnknown("grok");
      const restarted = yield* Quota.ProviderQuotaStore.pipe(
        Effect.provide(Layer.fresh(Quota.layer)),
      );
      assert.isFalse((yield* restarted.inspect(provider())).blocked);
      // @effect-diagnostics-next-line multipleEffectProvide:off - predates the integration line; kept as is.
    }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each([
  "app_only",
  "metadata_compaction",
  "native_success",
  "other_account",
  "failed_turn",
] as const)("bootstrap only releases historical denial for native provider success: %s", (kind) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
      VALUES ('historical', 'thread', 1, 'grok', 'failed', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', '{"rootNodeId":null}', 'grok')`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('failure', 'thread', 'historical', 1, 'error', 'failed', '1970-01-01T00:00:00.000Z',
      '{"updatedAt":"1970-01-01T00:00:00.000Z","failure":{"class":"usage_limit"}}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
      VALUES ('success', 'thread', 2, 'grok', 'completed', '1970-01-01T00:01:00.000Z', '1970-01-01T00:01:01.000Z', '{"rootNodeId":"root"}', 'grok')`;
    if (kind === "app_only") {
      // App-only runs must not push the last real denial out of the bounded import.
      yield* sql`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 65)
        INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
        SELECT 'clear-' || i, 'thread', i + 2, 'grok', 'completed',
          '1970-01-01T00:02:00.000Z', '1970-01-01T00:02:00.000Z', '{}', 'grok' FROM n`;
    }
    if (kind !== "app_only") {
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json, provider_instance_id)
        VALUES ('attempt', 'thread', 'success', 1, 'root', 'grok', 'native-thread', 'turn', 'completed', '{}', ${kind === "other_account" ? "other" : "grok"})`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
        VALUES ('turn', 'thread', 'native-thread', 'root', 'attempt', 1, ${kind === "failed_turn" ? "failed" : "completed"},
          '1970-01-01T00:01:00.000Z', '1970-01-01T00:01:01.000Z',
          ${kind === "metadata_compaction" ? '{"nativeTurnRef":null}' : '{"nativeTurnRef":{"id":"native-turn"}}'})`;
    }
    const store = yield* Quota.ProviderQuotaStore.pipe(Effect.provide(Quota.layer));
    assert.equal((yield* store.inspect(provider())).blocked, kind !== "native_success");
    // @effect-diagnostics-next-line multipleEffectProvide:off - predates the integration line; kept as is.
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each([true, false])(
  "explicit retry releases telemetry-only unknown reset (previously inspected: %s)",
  (inspectFirst) =>
    Effect.gen(function* () {
      const snapshot = provider("grok", {
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [{ id: "daily", label: "Daily", kind: "other", usedPercent: 100 }],
      });
      const store = yield* Quota.ProviderQuotaStore.pipe(Effect.provide(Quota.layer));
      if (inspectFirst) {
        assert.isTrue((yield* store.inspect(snapshot)).blocked);
        // Losing the volatile snapshot cannot lose the durable denial.
        assert.isTrue((yield* store.inspect(provider())).blocked);
      }
      yield* store.retryUnknown("grok", snapshot);
      const restarted = yield* Quota.ProviderQuotaStore.pipe(
        Effect.provide(Layer.fresh(Quota.layer)),
      );
      assert.isFalse((yield* restarted.inspect(snapshot)).blocked);
      yield* TestClock.adjust("1 second");
      assert.isTrue(
        (yield* restarted.inspect(
          provider("grok", {
            ...snapshot.usageLimits!,
            checkedAt: "1970-01-01T00:00:01.000Z",
          }),
        )).blocked,
      );
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
);

it.effect("explicit unknown-reset retry cannot release a simultaneous known future reset", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const snapshot = provider("grok", {
      checkedAt: "1970-01-01T00:00:00.000Z",
      windows: [
        { id: "unknown", label: "Unknown", kind: "other", usedPercent: 100 },
        {
          id: "known",
          label: "Known",
          kind: "other",
          usedPercent: 100,
          resetsAt: "1970-01-01T01:00:00.000Z",
        },
      ],
    });
    yield* store.retryUnknown("grok", snapshot);
    assert.deepEqual(yield* store.inspect(snapshot), {
      blocked: true,
      resetAt: "1970-01-01T01:00:00.000Z",
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  "legacy_release",
  "legacy_scoped",
  "cached_zero",
  "native_success",
  "explicit_retry",
  "other_account",
] as const)("repairs legacy Grok releases from native history once: %s", (kind) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(60000);
    const sql = yield* SqlClient.SqlClient;
    const backing = yield* KeyValueStore.KeyValueStore;
    const account = {
      ...provider(),
      driver: "grok",
      ...(kind === "cached_zero"
        ? {
            usageLimits: {
              checkedAt: "1970-01-01T00:00:30.000Z",
              windows: [{ id: "subscription", kind: "weekly", label: "Weekly", usedPercent: 0 }],
            },
          }
        : {}),
      ...(kind === "legacy_scoped"
        ? { auth: { status: "authenticated", profileId: "account-one" } }
        : {}),
    } as ServerProvider;
    const storageKey =
      kind === "legacy_scoped"
        ? `instance:grok:account:${NodeCrypto.createHash("sha256").update("grok:account-one").digest("hex")}`
        : "instance:grok";
    yield* backing.set(
      storageKey,
      kind === "explicit_retry"
        ? '{"reportedAt":60000,"resetAt":null,"released":true,"releaseVersion":1}'
        : '{"reportedAt":60000,"resetAt":null,"released":true}',
    );
    yield* backing.set("bootstrapped:grok", "1");
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
      VALUES ('denial', 'thread', 1, 'grok', 'failed', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z', '{"rootNodeId":null}', 'grok')`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('failure', 'thread', 'denial', 1, 'error', 'failed', '1970-01-01T00:00:00.000Z',
      '{"updatedAt":"1970-01-01T00:00:00.000Z","failure":{"class":"usage_limit"}}')`;
    if (kind === "native_success") {
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
        VALUES ('success', 'thread', 2, 'grok', 'completed', '1970-01-01T00:01:00.000Z', '1970-01-01T00:01:01.000Z', '{"rootNodeId":"root"}', 'grok')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json, provider_instance_id)
        VALUES ('attempt', 'thread', 'success', 1, 'root', 'grok', 'native-thread', 'turn', 'completed', '{}', 'grok')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
        VALUES ('turn', 'thread', 'native-thread', 'root', 'attempt', 1, 'completed', '1970-01-01T00:01:00.000Z', '1970-01-01T00:01:01.000Z', '{"nativeTurnRef":{"id":"native-turn"}}')`;
    }
    const inspected =
      kind === "other_account"
        ? ({
            ...account,
            auth: { status: "authenticated", profileId: "new-account" },
          } as ServerProvider)
        : account;
    const first = yield* Quota.ProviderQuotaStore.pipe(Effect.provide(Quota.layer));
    assert.equal(
      (yield* first.inspect(inspected)).blocked,
      kind === "legacy_release" || kind === "legacy_scoped" || kind === "cached_zero",
    );
    const restarted = yield* Quota.ProviderQuotaStore.pipe(
      Effect.provide(Layer.fresh(Quota.layer)),
    );
    assert.equal(
      (yield* restarted.inspect(inspected)).blocked,
      kind === "legacy_release" || kind === "legacy_scoped" || kind === "cached_zero",
    );
    yield* restarted.retryUnknown("grok", inspected);
    const retried = yield* Quota.ProviderQuotaStore.pipe(Effect.provide(Layer.fresh(Quota.layer)));
    assert.isFalse((yield* retried.inspect(inspected)).blocked);
    // @effect-diagnostics-next-line multipleEffectProvide:off - predates the integration line; kept as is.
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.provide(SqlitePersistenceMemory)),
);
it.effect("release clears a known-reset block once the owner says the account works again", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    yield* store.record("claude", "1970-01-03T05:00:00.000Z");
    assert.isTrue((yield* store.inspect(provider("claude"))).blocked);
    yield* store.release("claude");
    assert.isFalse((yield* store.inspect(provider("claude"))).blocked);
    assert.isFalse((yield* store.inspect(provider("claude"))).blocked);
  }).pipe(Effect.provide(testLayer)),
);

const claude = (usageLimits: ServerProvider["usageLimits"]) =>
  ({
    instanceId: "claude",
    driver: "claudeAgent",
    models: [{ slug: "claude-fable-5-2" }, { slug: "claude-opus-5-5" }],
    usageLimits,
  }) as unknown as ServerProvider;
const weekly = (id: string, usedPercent: number) => ({
  id,
  label: id,
  kind: "weekly" as const,
  usedPercent,
  resetsAt: "1970-01-03T00:00:00.000Z",
});
it.effect("a used-up model allowance blocks that model and leaves the account's others", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const checkedAt = "1970-01-01T00:00:00.000Z";
    const fableOut = claude({
      checkedAt,
      windows: [weekly("seven_day", 40), weekly("seven_day_fable", 100)],
    });
    // Asked twice: the second read comes from the stored record and must keep the scope.
    for (const _ of [1, 2]) {
      const eligibility = yield* store.inspect(fableOut);
      assert.deepStrictEqual(eligibility.scope, ["fable"]);
      assert.isTrue(Quota.blocksModel(eligibility, "claude-fable-5-2"));
      assert.isFalse(Quota.blocksModel(eligibility, "claude-opus-5-5"));
    }
    const allOut = yield* store.inspect(
      claude({ checkedAt, windows: [weekly("seven_day", 100), weekly("seven_day_fable", 100)] }),
    );
    assert.isUndefined(allOut.scope);
    assert.isTrue(Quota.blocksModel(allOut, "claude-opus-5-5"));
  }).pipe(Effect.provide(testLayer)),
);
it.effect("a window no listed model answers to blocks the whole account", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const eligibility = yield* store.inspect(
      claude({
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [weekly("seven_day", 40), weekly("seven_day_overage_included", 100)],
      }),
    );
    assert.isUndefined(eligibility.scope);
    assert.isTrue(Quota.blocksModel(eligibility, "claude-opus-5-5"));
  }).pipe(Effect.provide(testLayer)),
);
it.effect("a provider denial narrows to the model once a newer measurement shows which", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const windows = [weekly("seven_day", 40), weekly("seven_day_fable", 100)];
    yield* TestClock.adjust("1 second");
    const stale = claude({ checkedAt: "1970-01-01T00:00:00.000Z", windows });
    yield* store.record("claude", "1970-01-03T00:00:00.000Z", stale);
    assert.isTrue(Quota.blocksModel(yield* store.inspect(stale), "claude-opus-5-5"));
    yield* TestClock.adjust("1 second");
    const fresh = claude({ checkedAt: "1970-01-01T00:00:02.000Z", windows });
    const eligibility = yield* store.inspect(fresh);
    assert.isTrue(Quota.blocksModel(eligibility, "claude-fable-5-2"));
    assert.isFalse(Quota.blocksModel(eligibility, "claude-opus-5-5"));
  }).pipe(Effect.provide(testLayer)),
);
// 2026-11-23: Claude 1 refused a Fable turn (`seven_day_overage_included` rejected, the account's
// `seven_day` at 85%). The denial was stored for the whole account, so an Opus board item on that
// account was refused at dispatch and parked until Fable's reset four days later.
it.effect("a denial of a model whose own allowance is used up holds only that model", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    yield* TestClock.adjust("1 second");
    const snapshot = claude({
      checkedAt: "1970-01-01T00:00:01.000Z",
      windows: [weekly("seven_day", 85), weekly("seven_day_fable", 100)],
    });
    yield* store.record("claude", "1970-01-03T00:00:00.000Z", snapshot, "claude-fable-5-2");
    // Read before any newer measurement: the stored record alone must already be Fable's.
    const eligibility = yield* store.inspect(snapshot);
    assert.deepStrictEqual(eligibility.scope, ["fable"]);
    assert.equal(eligibility.resetAt, "1970-01-03T00:00:00.000Z");
    assert.isTrue(Quota.blocksModel(eligibility, "claude-fable-5-2"));
    assert.isFalse(Quota.blocksModel(eligibility, "claude-opus-5-5"));
  }).pipe(Effect.provide(testLayer)),
);
it.effect("a denial the snapshot does not explain holds the whole account", () =>
  Effect.gen(function* () {
    const now = 60 * 60_000;
    const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(now - offsetMs));
    const fableOut = [weekly("seven_day", 85), weekly("seven_day_fable", 100)];
    // Opus was refused while only Fable's allowance shows used up: the reason is unknown.
    assert.isUndefined(
      Quota.denialScope(claude({ checkedAt: at(0), windows: fableOut }), "claude-opus-5-5", now),
    );
    // The account-wide week is used up too.
    assert.isUndefined(
      Quota.denialScope(
        claude({
          checkedAt: at(0),
          windows: [weekly("seven_day", 100), weekly("seven_day_fable", 100)],
        }),
        "claude-fable-5-2",
        now,
      ),
    );
    // No model, no snapshot, an unavailable or an old snapshot.
    assert.isUndefined(
      Quota.denialScope(claude({ checkedAt: at(0), windows: fableOut }), undefined, now),
    );
    assert.isUndefined(Quota.denialScope(claude(undefined), "claude-fable-5-2", now));
    assert.isUndefined(
      Quota.denialScope(
        claude({ checkedAt: at(0), windows: fableOut, unavailable: { reason: "probeFailed" } }),
        "claude-fable-5-2",
        now + 6 * 60 * 60_000,
      ),
    );
    assert.isUndefined(
      Quota.denialScope(
        claude({ checkedAt: at(0), windows: fableOut }),
        "claude-fable-5-2",
        now + 6 * 60 * 60_000,
      ),
    );
    assert.deepStrictEqual(
      Quota.denialScope(claude({ checkedAt: at(0), windows: fableOut }), "claude-fable-5-2", now),
      ["fable"],
    );
    const store = yield* Quota.ProviderQuotaStore;
    yield* TestClock.adjust("1 second");
    yield* store.record(
      "claude",
      "1970-01-03T00:00:00.000Z",
      claude({ checkedAt: "1970-01-01T00:00:01.000Z", windows: fableOut }),
      "claude-opus-5-5",
    );
    const eligibility = yield* store.inspect(
      claude({ checkedAt: "1970-01-01T00:00:01.000Z", windows: fableOut }),
    );
    assert.isUndefined(eligibility.scope);
    assert.isTrue(Quota.blocksModel(eligibility, "claude-opus-5-5"));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("scopes Antigravity Gemini and 3P quota exhaustion to their own model groups", () =>
  Effect.gen(function* () {
    const store = yield* Quota.ProviderQuotaStore;
    const antigravity = (instanceId: string, usageLimits: ServerProvider["usageLimits"]) =>
      ({
        instanceId,
        driver: "antigravity",
        models: [{ slug: "gemini-3.1-pro" }, { slug: "claude-sonnet-4-6" }],
        usageLimits,
      }) as unknown as ServerProvider;
    const checkedAt = "1970-01-01T00:00:00.000Z";
    const geminiExhausted = yield* store.inspect(
      antigravity("antigravity-gemini", {
        checkedAt,
        windows: [weekly("gemini-5h", 100), weekly("3p-5h", 10)],
      }),
    );
    assert.deepStrictEqual(geminiExhausted.scope, ["gemini"]);
    assert.isTrue(Quota.blocksModel(geminiExhausted, "gemini-3.1-pro"));
    assert.isFalse(Quota.blocksModel(geminiExhausted, "claude-sonnet-4-6"));

    const thirdPartyExhausted = yield* store.inspect(
      antigravity("antigravity-3p", {
        checkedAt,
        windows: [weekly("gemini-5h", 20), weekly("3p-weekly", 100)],
      }),
    );
    assert.deepStrictEqual(thirdPartyExhausted.scope, ["antigravity:3p"]);
    assert.isFalse(Quota.blocksModel(thirdPartyExhausted, "gemini-3.1-pro"));
    assert.isTrue(Quota.blocksModel(thirdPartyExhausted, "claude-sonnet-4-6"));
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "ignores unused Antigravity 3P buckets on Gemini-only accounts and keeps known-future-reset holds at 99% used",
  () =>
    Effect.gen(function* () {
      const store = yield* Quota.ProviderQuotaStore;
      const geminiOnly = (usageLimits: ServerProvider["usageLimits"]) =>
        ({
          instanceId: "antigravity",
          driver: "antigravity",
          models: [{ slug: "gemini-3.8-flash" }, { slug: "gemini-4-neon" }],
          usageLimits,
        }) as unknown as ServerProvider;
      const sample = geminiOnly({
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [
          weekly("3p-5h", 0),
          weekly("3p-weekly", 0),
          weekly("gemini-5h", 99),
          weekly("gemini-weekly", 26),
        ],
      });
      assert.equal(Quota.windowScope(sample, "3p-5h"), "antigravity:3p");
      assert.isFalse(Quota.windowAppliesToModels(sample, "3p-5h"));
      assert.isTrue(Quota.windowAppliesToModels(sample, "gemini-5h"));
      assert.isTrue(Quota.windowCoversAllModels(sample, "gemini-5h"));
      assert.isFalse(Quota.windowCoversAllModels(sample, "3p-5h"));

      // Denial with a known future reset must NOT be lifted by 0%-used 3P buckets or 99%-used Gemini.
      yield* store.record("antigravity", "1970-01-01T01:00:00.000Z", sample, "gemini-4-neon");
      yield* TestClock.adjust("5 minutes");
      const stillNearLimit = geminiOnly({
        checkedAt: "1970-01-01T00:05:00.000Z",
        windows: [
          weekly("3p-5h", 0),
          weekly("3p-weekly", 0),
          weekly("gemini-5h", 99),
          weekly("gemini-weekly", 26),
        ],
      });
      const held = yield* store.inspect(stillNearLimit);
      assert.isTrue(held.blocked);
      assert.isTrue(Quota.blocksAllModels(held, stillNearLimit));

      // Genuine Gemini recovery (< 95% used) releases the hold.
      yield* TestClock.adjust("5 minutes");
      const recovered = geminiOnly({
        checkedAt: "1970-01-01T00:10:00.000Z",
        windows: [
          weekly("3p-5h", 0),
          weekly("3p-weekly", 0),
          weekly("gemini-5h", 10),
          weekly("gemini-weekly", 26),
        ],
      });
      assert.isFalse((yield* store.inspect(recovered)).blocked);

      // Exhausted 3P buckets alone never block a Gemini-only account, while exhausted Gemini does.
      const only3pOut = geminiOnly({
        checkedAt: "1970-01-01T00:10:00.000Z",
        windows: [weekly("3p-5h", 100), weekly("gemini-5h", 10)],
      });
      assert.isFalse((yield* store.inspect(only3pOut)).blocked);

      const geminiOut = geminiOnly({
        checkedAt: "1970-01-01T00:10:00.000Z",
        windows: [weekly("3p-5h", 0), weekly("gemini-5h", 100)],
      });
      const geminiBlocked = yield* store.inspect(geminiOut);
      assert.isTrue(geminiBlocked.blocked);
      assert.isTrue(Quota.blocksAllModels(geminiBlocked, geminiOut));
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "explicit release clears stale 100% future-reset telemetry until a strictly newer probe arrives",
  () =>
    Effect.gen(function* () {
      const store = yield* Quota.ProviderQuotaStore;
      const staleExhausted = provider("claude-2", {
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "1970-01-01T06:00:00.000Z",
          },
        ],
      });
      yield* store.record("claude-2", "1970-01-01T06:00:00.000Z", staleExhausted);
      assert.isTrue((yield* store.inspect(staleExhausted)).blocked);
      assert.isFalse(yield* store.hasEarlyClear(staleExhausted));

      yield* TestClock.adjust("5 seconds");
      // Owner redeems a reset credit or clicks Check again while the cached snapshot is still 100%.
      yield* store.release("claude-2", staleExhausted);
      assert.deepEqual(yield* store.inspect(staleExhausted), { blocked: false, resetAt: null });
      assert.isTrue(yield* store.hasEarlyClear(staleExhausted));
      assert.isTrue(yield* store.isClearedSince(staleExhausted, "claude-fable-5-2", 0));

      // A strictly newer probe showing 100% re-blocks the account.
      yield* TestClock.adjust("5 seconds");
      const newerExhausted = provider("claude-2", {
        checkedAt: "1970-01-01T00:00:10.000Z",
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "1970-01-01T06:00:00.000Z",
          },
        ],
      });
      assert.isTrue((yield* store.inspect(newerExhausted)).blocked);
      assert.isFalse(yield* store.hasEarlyClear(newerExhausted));
      assert.isFalse(yield* store.isClearedSince(newerExhausted, "claude-fable-5-2", 0));
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "explicit model-scoped refusal keeps Opus unblocked even when usageLimits omits the Fable window",
  () =>
    Effect.gen(function* () {
      const store = yield* Quota.ProviderQuotaStore;
      const weekly = (id: string, usedPercent: number) => ({
        id,
        kind: "weekly" as const,
        label: id,
        usedPercent,
        resetsAt: "1970-01-01T06:00:00.000Z",
      });
      const claude = (usageLimits: ServerProvider["usageLimits"]): ServerProvider =>
        ({
          ...provider("claude-2", usageLimits),
          driver: "claudeAgent",
          models: [
            { slug: "claude-fable-5-2", name: "Fable", isCustom: false },
            { slug: "claude-opus-5-5", name: "Opus", isCustom: false },
          ],
        }) as unknown as ServerProvider;

      // Only the account-wide Weekly window (63% used = 37% left) is in usageLimits;
      // Claude refused Fable via seven_day_overage_included and supplied explicit limitScope.
      const onlyWeekly = claude({
        checkedAt: "1970-01-01T00:00:00.000Z",
        windows: [weekly("seven_day", 63)],
      });
      yield* store.record("claude-2", "1970-01-01T06:00:00.000Z", onlyWeekly, "claude-fable-5-2", [
        "fable",
      ]);
      const held = yield* store.inspect(onlyWeekly);
      assert.isTrue(held.blocked);
      assert.deepEqual(held.scope, ["fable"]);
      assert.isTrue(Quota.blocksModel(held, "claude-fable-5-2"));
      assert.isFalse(Quota.blocksModel(held, "claude-opus-5-5"));

      // A later background probe that still omits seven_day_fable must NOT lift Fable's hold.
      yield* TestClock.adjust("5 minutes");
      const laterOnlyWeekly = claude({
        checkedAt: "1970-01-01T00:05:00.000Z",
        windows: [weekly("seven_day", 63)],
      });
      const stillHeld = yield* store.inspect(laterOnlyWeekly);
      assert.isTrue(Quota.blocksModel(stillHeld, "claude-fable-5-2"));
      assert.isFalse(Quota.blocksModel(stillHeld, "claude-opus-5-5"));
      assert.isFalse(yield* store.hasEarlyClear(laterOnlyWeekly));

      // A fresh probe that actually measures seven_day_fable below the ceiling lifts Fable's hold.
      yield* TestClock.adjust("5 minutes");
      const freshFableReset = claude({
        checkedAt: "1970-01-01T00:10:00.000Z",
        windows: [weekly("seven_day", 0), weekly("seven_day_fable", 0)],
      });
      assert.isTrue(yield* store.hasEarlyClear(freshFableReset));
      assert.isTrue(yield* store.isClearedSince(freshFableReset, "claude-fable-5-2", 0));
      assert.isFalse((yield* store.inspect(freshFableReset)).blocked);

      // Account-wide exhaustion still wins over an explicit model scope.
      const wholeAccountOut = claude({
        checkedAt: "1970-01-01T00:10:00.000Z",
        windows: [weekly("seven_day", 100)],
      });
      yield* store.record(
        "claude-2",
        "1970-01-01T06:00:00.000Z",
        wholeAccountOut,
        "claude-fable-5-2",
        ["fable"],
      );
      const wide = yield* store.inspect(wholeAccountOut);
      assert.isTrue(Quota.blocksModel(wide, "claude-fable-5-2"));
      assert.isTrue(Quota.blocksModel(wide, "claude-opus-5-5"));
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "bounds unknown-reset holds on telemetry-less custom-endpoint instances and self-recovers after cooldown",
  () =>
    Effect.gen(function* () {
      const store = yield* Quota.ProviderQuotaStore;
      const localProvider = {
        instanceId: "local",
        driver: "claudeAgent",
        models: [{ slug: "qwen3-coder-next", name: "Qwen3 Coder Next", isCustom: true }],
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" as const },
        },
      } as unknown as ServerProvider;

      yield* store.record("local", null, localProvider);
      const duringCooldown = yield* store.inspect(localProvider);
      assert.isTrue(duringCooldown.blocked);
      assert.equal(
        duringCooldown.resetAt,
        DateTime.formatIso(DateTime.makeUnsafe(Quota.CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS)),
      );

      yield* TestClock.adjust(`${Quota.CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS} millis`);
      assert.deepEqual(yield* store.inspect(localProvider), { blocked: false, resetAt: null });
    }).pipe(
      Effect.provide(
        Quota.layer.pipe(
          Layer.provide(KeyValueStore.layerMemory),
          Layer.provide(
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("local")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  displayName: "Local LiteLLM",
                  environment: [
                    {
                      name: "ANTHROPIC_BASE_URL",
                      value: "http://127.0.0.1:4017",
                      sensitive: false,
                    },
                  ],
                },
              },
            }),
          ),
        ),
      ),
    ),
);

it.effect(
  "self-heals an already-persisted resetAt=null record on a custom-endpoint instance without manual release",
  () =>
    Effect.gen(function* () {
      const backing = yield* KeyValueStore.KeyValueStore;
      const store = yield* Quota.ProviderQuotaStore;
      // Simulate the pre-fix persisted file: {"reportedAt":0,"resetAt":null}
      yield* backing.set("instance:local", `{"reportedAt":0,"resetAt":null}`);
      yield* backing.set("bootstrapped:local", "1");

      const localProvider = {
        instanceId: "local",
        driver: "claudeAgent",
        // Even if models look built-in, ServerSettings ANTHROPIC_BASE_URL identifies the custom endpoint.
        models: [{ slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false }],
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported" as const },
        },
      } as unknown as ServerProvider;

      // Before the cooldown ceiling elapses, the hold exposes a finite resetAt instead of null.
      yield* TestClock.adjust("30 seconds");
      const bounded = yield* store.inspect(localProvider);
      assert.isTrue(bounded.blocked);
      assert.equal(
        bounded.resetAt,
        DateTime.formatIso(DateTime.makeUnsafe(Quota.CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS)),
      );

      // After the cooldown ceiling elapses, the pre-existing resetAt=null hold lifts automatically.
      yield* TestClock.adjust(`${Quota.CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS} millis`);
      assert.deepEqual(yield* store.inspect(localProvider), { blocked: false, resetAt: null });
    }).pipe(
      Effect.provide(
        Quota.layer.pipe(
          Layer.provideMerge(KeyValueStore.layerMemory),
          Layer.provide(
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("local")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  displayName: "Local LiteLLM",
                  environment: [
                    {
                      name: "ANTHROPIC_BASE_URL",
                      value: "http://127.0.0.1:4017",
                      sensitive: false,
                    },
                  ],
                },
              },
            }),
          ),
        ),
      ),
    ),
);

it.effect(
  "preserves indefinite unknown-reset holds for standard Claude SaaS subscription accounts",
  () =>
    Effect.gen(function* () {
      const store = yield* Quota.ProviderQuotaStore;
      const saasClaude = {
        instanceId: "claude",
        driver: "claudeAgent",
        models: [{ slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false }],
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" as const },
        },
      } as unknown as ServerProvider;

      yield* store.record("claude", null, saasClaude);
      yield* TestClock.adjust("30 days");
      const held = yield* store.inspect(saasClaude);
      assert.isTrue(held.blocked);
      assert.isNull(held.resetAt);

      // Fresh SaaS usage-window telemetry releases the hold as usual.
      const recovered = {
        ...saasClaude,
        usageLimits: {
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(30 * 24 * 60 * 60_000)),
          windows: [
            {
              id: "five_hour",
              kind: "session" as const,
              label: "5h",
              usedPercent: 12,
              resetsAt: null,
            },
          ],
        },
      } as unknown as ServerProvider;
      assert.deepEqual(yield* store.inspect(recovered), { blocked: false, resetAt: null });
    }).pipe(
      Effect.provide(
        Quota.layer.pipe(
          Layer.provide(KeyValueStore.layerMemory),
          Layer.provide(
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("claude")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  displayName: "Claude SaaS",
                  environment: [],
                },
              },
            }),
          ),
        ),
      ),
    ),
);
