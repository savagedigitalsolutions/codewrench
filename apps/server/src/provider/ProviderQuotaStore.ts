import * as NodeCrypto from "node:crypto";
import {
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { claudeUsesCustomEndpoint, isCustomOnlyClaudeModelList } from "./ClaudeEndpointScope.ts";
import { mergeProviderInstanceEnvironment } from "./ProviderInstanceEnvironment.ts";

const Record = Schema.Struct({
  reportedAt: Schema.Number,
  resetAt: Schema.NullOr(Schema.String),
  released: Schema.optionalKey(Schema.Boolean),
  releaseVersion: Schema.optionalKey(Schema.Number),
  /** Distinguishes explicit owner release / fresh lift from unknown-reset-only retry. */
  releaseReason: Schema.optionalKey(
    Schema.Literals(["release", "refreshed", "expired", "retry_unknown"]),
  ),
  /** Set when only these models' own allowances are used up; absent for the whole account. */
  scope: Schema.optionalKey(Schema.Array(Schema.String)),
});
const codec = Schema.fromJsonString(Record);
const decodeRecord = Schema.decodeEffect(codec);
const encodeRecord = Schema.encodeEffect(codec);
const decodeHistoricalFailure = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      updatedAt: Schema.String,
      failure: Schema.Struct({
        resetAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
        limitScope: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
      }),
    }),
  ),
);
export class ProviderQuotaError extends Schema.TaggedError<ProviderQuotaError>()(
  "ProviderQuotaError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Provider quota state could not be read or saved.";
  }
}
export interface QuotaEligibility {
  readonly blocked: boolean;
  readonly resetAt: string | null;
  /**
   * The models the block is limited to, as name fragments (`fable`), when only a model's own
   * weekly allowance is used up. Absent when the whole account is blocked.
   */
  readonly scope?: ReadonlyArray<string>;
}
const ANTIGRAVITY_3P_SCOPE = "antigravity:3p";
/**
 * When a provider denied a turn with a known future reset, summary telemetry can still report
 * 99% used (e.g. Antigravity's `remainingFraction: 0.01`) instead of 100%. Require windows to drop
 * below this threshold before lifting a known-future-reset hold early.
 */
const FUTURE_RESET_REFRESH_MAX_USED_PERCENT = 95;
/**
 * Finite cooldown ceiling applied when a custom-endpoint / self-hosted instance with no
 * usage-window telemetry hits a usage-limit denial with no reset timestamp. Without a real
 * usage-window probe, an unbounded `resetAt: null` hold would otherwise lock out the instance
 * indefinitely.
 */
export const CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS = 2 * 60_000;

const hasUsageWindowTelemetry = (provider: ServerProvider | undefined): boolean => {
  const limits = provider?.usageLimits;
  return limits !== undefined && !limits.unavailable && limits.windows.length > 0;
};

const isTelemetrylessCustomEndpoint = (
  provider: ServerProvider | undefined,
  instance: ProviderInstanceConfig | undefined,
): boolean => {
  if (hasUsageWindowTelemetry(provider)) return false;
  const driver = provider?.driver ?? instance?.driver;
  if (driver === "claudeAgent") {
    const environment = mergeProviderInstanceEnvironment(instance?.environment, {});
    if (claudeUsesCustomEndpoint(environment)) return true;
    if (provider !== undefined && isCustomOnlyClaudeModelList(provider.driver, provider.models)) {
      return true;
    }
  }
  return false;
};

export const modelInScope = (model: string, scope: string) => {
  const normalized = model.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  if (scope === ANTIGRAVITY_3P_SCOPE) return !normalized.includes("gemini");
  return normalized.includes(scope);
};
/** Whether a block stops this model: always for a whole account, else only the models it names. */
export const blocksModel = (eligibility: QuotaEligibility, model: string) =>
  eligibility.blocked &&
  (eligibility.scope === undefined ||
    eligibility.scope.some((scope) => modelInScope(model, scope)));
/**
 * Whether a block stops every model listed on this provider (either a whole-account block, or
 * model-scoped blocks that cover all listed models such as `"gemini"` on a Gemini-only account).
 */
export const blocksAllModels = (eligibility: QuotaEligibility, provider: ServerProvider): boolean =>
  eligibility.blocked &&
  (eligibility.scope === undefined ||
    (provider.models !== undefined &&
      provider.models.length > 0 &&
      provider.models.every((model) => blocksModel(eligibility, model.slug))));
/**
 * The model group a scoped usage window belongs to (`seven_day_fable` is Fable's own allowance;
 * Antigravity's `gemini-*` and `3p-*` buckets govern Gemini vs third-party models), or null for a
 * window that covers the whole account. For Claude, a `seven_day_*` scope no listed model answers
 * to is read as the whole account so an unrecognised window can never let an exhausted account
 * through. For Antigravity, `gemini-*` and `3p-*` are explicitly family-scoped even when a
 * provider instance only lists Gemini models, so unused `3p-*` windows never masquerade as
 * account-wide capacity.
 */
export const windowScope = (provider: ServerProvider, windowId: string): string | null => {
  if (provider.driver === "antigravity") {
    const lowerId = windowId.toLowerCase();
    if (lowerId.startsWith("gemini-")) return "gemini";
    if (lowerId.startsWith("3p-")) return ANTIGRAVITY_3P_SCOPE;
    return null;
  }
  if (provider.driver !== "claudeAgent" || !windowId.startsWith("seven_day_")) return null;
  const scope = windowId.slice("seven_day_".length);
  return provider.models?.some((model) => modelInScope(model.slug, scope)) ? scope : null;
};
/**
 * Whether a quota window applies to at least one model listed on this provider (or is
 * account-wide). Filters out dead-scope buckets like Antigravity's `3p-*` on Gemini-only accounts.
 */
export const windowAppliesToModels = (provider: ServerProvider, windowId: string): boolean => {
  const scope = windowScope(provider, windowId);
  if (scope === null || !provider.models || provider.models.length === 0) return true;
  return provider.models.some((model) => modelInScope(model.slug, scope));
};
/**
 * Whether a quota window governs every model listed on this provider (account-wide, or a single
 * scoped family that covers the provider's entire model list).
 */
export const windowCoversAllModels = (provider: ServerProvider, windowId: string): boolean => {
  const scope = windowScope(provider, windowId);
  if (scope === null) return true;
  return (
    provider.models !== undefined &&
    provider.models.length > 0 &&
    provider.models.every((model) => modelInScope(model.slug, scope))
  );
};
/**
 * A measurement older than one session window says nothing about why a turn was just refused.
 * A window already at 100% is not re-stamped by a repeat event, so the bound is not shorter.
 */
const DENIAL_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 60_000;
/**
 * The models a usage denial just reported for `model` is limited to, or undefined for the whole
 * account. The provider's refusal names no window, but Claude streams the rejected window just
 * before it (`seven_day_overage_included`, Fable's own allowance), and that lands on the usage
 * snapshot. Only a fresh snapshot in which a window of the refused model's own is used up and
 * every account-wide window still has room narrows the denial; anything else stays whole-account.
 */
export const denialScope = (
  provider: ServerProvider | undefined,
  model: string | undefined,
  now: number,
  explicitScope?: ReadonlyArray<string> | null,
): ReadonlyArray<string> | undefined => {
  const limits = provider?.usageLimits;
  const checkedAt = limits === undefined ? Number.NaN : Date.parse(limits.checkedAt);
  const freshLimits =
    provider !== undefined &&
    limits !== undefined &&
    !limits.unavailable &&
    Number.isFinite(checkedAt) &&
    checkedAt <= now &&
    now - checkedAt <= DENIAL_SNAPSHOT_MAX_AGE_MS;
  const scopes: string[] = [];
  if (freshLimits) {
    for (const window of limits.windows) {
      if (!windowAppliesToModels(provider, window.id)) continue;
      const scope = windowScope(provider, window.id);
      if (scope === null) {
        if (window.usedPercent >= 100) return undefined;
        continue;
      }
      const reset = Date.parse(window.resetsAt ?? "");
      if (
        model !== undefined &&
        window.usedPercent >= 100 &&
        modelInScope(model, scope) &&
        (!Number.isFinite(reset) || reset > now)
      )
        scopes.push(scope);
    }
  }
  if (explicitScope && explicitScope.length > 0) {
    const normalized = [
      ...new Set(
        explicitScope.map((item) => item.trim().toLowerCase()).filter((item) => item.length > 0),
      ),
    ];
    const valid =
      normalized.length > 0 &&
      (model === undefined || normalized.some((item) => modelInScope(model, item))) &&
      (!provider?.models ||
        provider.models.length === 0 ||
        normalized.every((item) =>
          provider.models!.some((candidate) => modelInScope(candidate.slug, item)),
        ));
    if (valid) scopes.push(...normalized);
  }
  return scopes.length > 0 ? [...new Set(scopes)] : undefined;
};
export class ProviderQuotaStore extends Context.Service<
  ProviderQuotaStore,
  {
    /**
     * A provider refused a turn for usage. `model` is the model it refused; with a fresh usage
     * snapshot or explicit provider-reported `limitScope`, it narrows the record to that model's
     * own allowance (see `denialScope`).
     */
    readonly record: (
      instanceId: string,
      resetAt?: string | null,
      provider?: ServerProvider,
      model?: string,
      explicitScope?: ReadonlyArray<string> | null,
    ) => Effect.Effect<void, ProviderQuotaError>;
    readonly inspect: (
      provider: ServerProvider,
    ) => Effect.Effect<QuotaEligibility, ProviderQuotaError>;
    /**
     * Whether this provider currently has an early-cleared quota hold (explicitly released via
     * `release()` or lifted early by a fresh usage measurement). Evaluates fresh snapshots first
     * so external resets are detected immediately.
     */
    readonly hasEarlyClear: (
      provider: ServerProvider,
    ) => Effect.Effect<boolean, ProviderQuotaError>;
    /**
     * Whether a provider+model whose turn failed with a usage limit at `failedAtMs` has since
     * been cleared early (explicit `release()` or fresh usage lift after `failedAtMs`) and is
     * currently not blocked for `model`.
     */
    readonly isClearedSince: (
      provider: ServerProvider,
      model: string,
      failedAtMs: number,
    ) => Effect.Effect<boolean, ProviderQuotaError>;
    /**
     * The owner says the account works again (signed in again, plan reset): release its
     * stored limit whatever its reset time. Fresh usage numbers still block it if it is full.
     */
    readonly release: (
      instanceId: string,
      provider?: ServerProvider,
    ) => Effect.Effect<void, ProviderQuotaError>;
    /** Only an explicit user retry may release a provider limit with no known reset. */
    readonly retryUnknown: (
      instanceId: string,
      provider?: ServerProvider,
    ) => Effect.Effect<void, ProviderQuotaError>;
  }
>()("t3/provider/ProviderQuotaStore") {}

const make = Effect.gen(function* () {
  const backing = yield* KeyValueStore.KeyValueStore;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const lock = yield* Semaphore.make(1);
  const instanceConfigFor = (id: string): Effect.Effect<ProviderInstanceConfig | undefined> =>
    Option.isSome(settings)
      ? settings.value.getSettings.pipe(
          Effect.map((current) => current.providerInstances[ProviderInstanceId.make(id)]),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.succeed(undefined as ProviderInstanceConfig | undefined);
  // The fingerprint/profile identifies the credential, not the editable display name.
  // Hash identity so emails and account IDs are never written in file names.
  const key = (id: string, provider?: ServerProvider) => {
    const identity =
      provider?.usageLimits?.credentialFingerprint ??
      provider?.auth?.profileId ??
      provider?.auth?.email?.trim().toLowerCase();
    return `instance:${id}${identity ? `:account:${NodeCrypto.createHash("sha256").update(`${provider?.driver}:${identity}`).digest("hex")}` : ""}`;
  };
  const read = (storageKey: string) =>
    backing
      .get(storageKey)
      .pipe(
        Effect.flatMap((value) =>
          value !== undefined ? decodeRecord(value) : Effect.succeed(null),
        ),
      );
  const write = (storageKey: string, record: typeof Record.Type) =>
    encodeRecord(record).pipe(Effect.flatMap((encoded) => backing.set(storageKey, encoded)));
  const bootstrap = Effect.fn("ProviderQuotaStore.bootstrap")(function* (
    id: string,
    provider?: ServerProvider,
  ) {
    const marker = `bootstrapped:${id}`;
    const storageKey = key(id, provider);
    const stored = yield* read(storageKey);
    const repairMarker = `grok-release-repaired:${storageKey}`;
    // Older builds released Grok on a different provider's continuation and on
    // fabricated 0% billing snapshots. Replay only the matching legacy scope;
    // an unscoped release cannot identify a newly signed-in account.
    const repair =
      provider?.driver === "grok" &&
      stored?.released === true &&
      stored.releaseVersion !== 1 &&
      !(yield* backing.get(repairMarker));
    if ((yield* backing.get(marker)) && !repair) return;
    if (Option.isSome(sql) && (stored === null || repair)) {
      // App-only completions (/clear, metadata compaction) do not prove capacity. Only
      // a completed native provider turn belonging to this account can supersede a denial.
      // Other failures (auth/context/transient) neither establish nor clear exhaustion.
      const rows = yield* sql.value<{
        status: string;
        completed_at: string | null;
        failure: string | null;
      }>`
        WITH recent AS (
          SELECT run_id, status, completed_at, payload_json, requested_at
          FROM orchestration_v2_projection_runs run
          WHERE provider_instance_id = ${id} AND (
            status = 'failed' OR (status = 'completed' AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
              JOIN orchestration_v2_projection_provider_turns turn
                ON turn.provider_turn_id = attempt.provider_turn_id
              WHERE attempt.run_id = run.run_id
                AND attempt.provider_instance_id = ${id}
                AND attempt.root_node_id IS json_extract(run.payload_json, '$.rootNodeId')
                AND attempt.status = 'completed' AND turn.status = 'completed'
                AND turn.started_at IS NOT NULL AND turn.completed_at IS NOT NULL
                AND json_extract(turn.payload_json, '$.nativeTurnRef') IS NOT NULL
            ))
          )
          ORDER BY requested_at DESC LIMIT 64
        ), outcomes AS (
          SELECT status, completed_at, requested_at,
            (SELECT item.payload_json FROM orchestration_v2_projection_turn_items item
              WHERE item.run_id = recent.run_id AND item.type = 'error'
                AND item.node_id IS json_extract(recent.payload_json, '$.rootNodeId')
                AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
              ORDER BY item.updated_at DESC LIMIT 1) AS failure
          FROM recent
        ) SELECT status, completed_at, failure FROM outcomes
          WHERE status = 'completed' OR failure IS NOT NULL
          ORDER BY requested_at DESC LIMIT 1`;
      const latest = rows[0];
      if (latest?.status === "failed" && latest.failure) {
        const failure = yield* decodeHistoricalFailure(latest.failure);
        const reportedAt = Date.parse(failure.updatedAt);
        if (Number.isFinite(reportedAt)) {
          const scope =
            failure.failure.limitScope && failure.failure.limitScope.length > 0
              ? failure.failure.limitScope
              : undefined;
          yield* write(key(id, provider), {
            // Cached snapshots may still contain the old fabricated zero. Require
            // capacity measured after this repair before releasing it again.
            reportedAt: repair ? yield* Clock.currentTimeMillis : reportedAt,
            resetAt:
              failure.failure.resetAt && Number.isFinite(Date.parse(failure.failure.resetAt))
                ? failure.failure.resetAt
                : null,
            ...(scope === undefined ? {} : { scope }),
          });
        }
      }
    }
    if (repair && Option.isSome(sql)) yield* backing.set(repairMarker, "1");
    yield* backing.set(marker, "1");
  });
  const protect = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      lock.withPermits(1),
      Effect.mapError((cause) => new ProviderQuotaError({ cause })),
    );
  const inspectInternal = (provider: ServerProvider) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* bootstrap(provider.instanceId, provider);
      const identityKey = key(provider.instanceId, provider);
      const scoped = yield* read(identityKey);
      const recordKey = scoped !== null ? identityKey : key(provider.instanceId);
      let stored = scoped ?? (yield* read(recordKey));
      const record = stored?.released ? null : stored;
      const effectiveResetAt =
        record === null
          ? null
          : record.resetAt !== null
            ? record.resetAt
            : isTelemetrylessCustomEndpoint(provider, yield* instanceConfigFor(provider.instanceId))
              ? DateTime.formatIso(
                  DateTime.makeUnsafe(record.reportedAt + CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS),
                )
              : null;
      const limits = provider.usageLimits;
      const rawWindows = limits?.windows ?? [];
      const applicable = rawWindows.filter((w) => windowAppliesToModels(provider, w.id));
      const activeWindows = applicable.length > 0 ? applicable : rawWindows;
      // A status/auth probe is not evidence that an account has quota. Only a newer,
      // successful capacity measurement can release a provider-reported limit.
      const measured =
        record !== null &&
        limits !== undefined &&
        !limits.unavailable &&
        Date.parse(limits.checkedAt) > record.reportedAt &&
        Date.parse(limits.checkedAt) <= now &&
        activeWindows.length > 0;
      const hasFutureReset =
        record !== null && effectiveResetAt !== null && Date.parse(effectiveResetAt) > now;
      const refreshCeiling = hasFutureReset ? FUTURE_RESET_REFRESH_MAX_USED_PERCENT : 100;
      // A model-scoped hold is only proven lifted by telemetry when every held scope actually
      // appears in the fresh snapshot; an account-wide window alone does not measure Fable.
      const scopesMeasured =
        record === null ||
        record.scope === undefined ||
        record.scope.every((scope) =>
          activeWindows.some((w) => windowScope(provider, w.id) === scope),
        );
      const refreshed =
        measured && scopesMeasured && activeWindows.every((w) => w.usedPercent < refreshCeiling);
      // The provider's denial names no model. A newer measurement with room in every
      // account-wide window says it was one model's own allowance, which is read below.
      const wide = measured
        ? activeWindows.filter((w) => windowScope(provider, w.id) === null)
        : [];
      const narrowed =
        measured &&
        record.scope === undefined &&
        wide.length > 0 &&
        wide.every((w) => w.usedPercent < 100);
      const lifted =
        record !== null &&
        (refreshed ||
          narrowed ||
          (effectiveResetAt !== null && Date.parse(effectiveResetAt) <= now));
      if (record && lifted) {
        stored = {
          reportedAt: now,
          resetAt: null,
          released: true,
          releaseVersion: 1,
          releaseReason: refreshed || narrowed ? "refreshed" : "expired",
        };
        yield* write(recordKey, stored);
      } else if (record && record.scope === undefined) {
        return {
          eligibility: { blocked: true, resetAt: effectiveResetAt } satisfies QuotaEligibility,
          stored,
        };
      }
      // A model's stored limit still holds; the account's other models are read below.
      const held =
        record?.scope !== undefined && !lifted ? { ...record, resetAt: effectiveResetAt } : null;
      // Stale exhaustion remains authoritative until its reset unless the owner explicitly
      // released the hold (reset credit, Check again, re-auth), in which case stale pre-release
      // telemetry is ignored until a strictly newer measurement arrives.
      const releasedTelemetry =
        stored?.released === true && (!limits || Date.parse(limits.checkedAt) <= stored.reportedAt);
      const releasedAllTelemetry = releasedTelemetry && stored?.releaseReason === "release";
      const exhausted = activeWindows.filter((w) => {
        if (w.usedPercent < 100) return false;
        if (releasedAllTelemetry) return false;
        const reset = Date.parse(w.resetsAt ?? "");
        return Number.isFinite(reset) ? reset > now : !releasedTelemetry;
      });
      const scopes = exhausted.map((w) => windowScope(provider, w.id));
      const scope = scopes.includes(null)
        ? undefined
        : [...new Set([...(held?.scope ?? []), ...scopes.filter((item) => item !== null)])];
      const eligibility: QuotaEligibility = {
        blocked: exhausted.length > 0 || held !== null,
        resetAt:
          exhausted.length === 0
            ? (held?.resetAt ?? null)
            : exhausted.some((w) => !w.resetsAt || !Number.isFinite(Date.parse(w.resetsAt)))
              ? null
              : (exhausted
                  .map((w) => w.resetsAt!)
                  .sort()
                  .at(-1) ?? null),
        ...(scope === undefined || scope.length === 0 ? {} : { scope }),
      };
      if (exhausted.length > 0) {
        const checkedAt = Date.parse(limits?.checkedAt ?? "");
        stored = {
          reportedAt: Number.isFinite(checkedAt) && checkedAt <= now ? checkedAt : now,
          resetAt: eligibility.resetAt,
          ...(eligibility.scope === undefined ? {} : { scope: eligibility.scope }),
        };
        yield* write(identityKey, stored);
      }
      return { eligibility, stored };
    });

  const isEarlyClearedRecord = (stored: typeof Record.Type | null) =>
    stored?.released === true &&
    (stored.releaseReason === "release" || stored.releaseReason === "refreshed");

  return ProviderQuotaStore.of({
    record: (id, resetAt, provider, model, explicitScope) =>
      protect(
        Effect.gen(function* () {
          const reportedAt = yield* Clock.currentTimeMillis;
          const scope = denialScope(provider, model, reportedAt, explicitScope);
          const parsedResetAt = resetAt && Number.isFinite(Date.parse(resetAt)) ? resetAt : null;
          const boundedResetAt =
            parsedResetAt ??
            (isTelemetrylessCustomEndpoint(provider, yield* instanceConfigFor(id))
              ? DateTime.formatIso(
                  DateTime.makeUnsafe(reportedAt + CUSTOM_ENDPOINT_UNKNOWN_RESET_TTL_MS),
                )
              : null);
          const encoded = yield* encodeRecord({
            reportedAt,
            resetAt: boundedResetAt,
            ...(scope === undefined ? {} : { scope }),
          });
          yield* backing.set(key(id, provider), encoded);
          yield* backing.set(`bootstrapped:${id}`, "1");
        }),
      ),
    inspect: (provider) =>
      protect(inspectInternal(provider).pipe(Effect.map((r) => r.eligibility))),
    hasEarlyClear: (provider) =>
      protect(
        inspectInternal(provider).pipe(
          Effect.map(
            ({ eligibility, stored }) => !eligibility.blocked && isEarlyClearedRecord(stored),
          ),
        ),
      ),
    isClearedSince: (provider, model, failedAtMs) =>
      protect(
        inspectInternal(provider).pipe(
          Effect.map(({ eligibility, stored }) => {
            if (!Number.isFinite(failedAtMs)) return false;
            if (blocksModel(eligibility, model)) return false;
            return (
              isEarlyClearedRecord(stored) && stored !== null && stored.reportedAt >= failedAtMs
            );
          }),
        ),
      ),
    release: (id, provider) =>
      protect(
        Effect.gen(function* () {
          yield* bootstrap(id, provider);
          const now = yield* Clock.currentTimeMillis;
          const primaryKey = key(id, provider);
          for (const storageKey of new Set([primaryKey, key(id)])) {
            const record = yield* read(storageKey);
            if (storageKey === primaryKey || (record !== null && !record.released))
              yield* write(storageKey, {
                reportedAt: now,
                resetAt: null,
                released: true,
                releaseVersion: 1,
                releaseReason: "release",
              });
          }
        }),
      ),
    retryUnknown: (id, provider) =>
      protect(
        Effect.gen(function* () {
          yield* bootstrap(id, provider);
          for (const storageKey of new Set([key(id, provider), key(id)])) {
            const record = yield* read(storageKey);
            const unknownTelemetry =
              storageKey === key(id, provider) &&
              provider?.usageLimits?.windows.some(
                (w) =>
                  windowAppliesToModels(provider, w.id) &&
                  w.usedPercent >= 100 &&
                  !Number.isFinite(Date.parse(w.resetsAt ?? "")),
              );
            if (record?.resetAt === null || (record === null && unknownTelemetry))
              yield* write(storageKey, {
                reportedAt: yield* Clock.currentTimeMillis,
                resetAt: null,
                released: true,
                releaseVersion: 1,
                releaseReason: "retry_unknown",
              });
          }
        }),
      ),
  });
});

export const layer = Layer.effect(ProviderQuotaStore, make);
export const live = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layer.pipe(
      Layer.provide(KeyValueStore.layerFileSystem(path.join(config.stateDir, "provider-quota"))),
    );
  }),
);
