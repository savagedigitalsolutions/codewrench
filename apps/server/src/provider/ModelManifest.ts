/**
 * ModelManifest — remote provider-model metadata with a bundled offline
 * fallback.
 *
 * Provider catalogs and legacy classification live in `model-manifest.json`.
 * The bundled copy ships with every release; at runtime the service refreshes
 * it from the same file on `main`. Preference order is remote, then the last
 * successful on-disk copy, then the bundle. A failed fetch never fails a
 * provider check.
 *
 * Providers with authoritative discovery can use only the classification
 * overlay. Providers with static catalogs can resolve presentation and
 * capabilities from `providers`, then decode their own allowlisted adapter
 * payload separately.
 */
import {
  DEFAULT_MODEL_BY_PROVIDER,
  ModelCapabilities,
  TrimmedNonEmptyString,
  type ProviderDriverKind,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { codexModelFamily } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { hasValidClaudeManifestAdapters } from "./ClaudeModelManifest.ts";
import bundledManifestJson from "./model-manifest.json" with { type: "json" };
import { ProviderCompatibilityPolicy } from "./providerCompatibility.ts";
import type { ServerProviderDraft } from "./providerSnapshot.ts";

const MODEL_MANIFEST_URL =
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json";

/** How long a fetched manifest stays fresh before the next probe re-fetches. */
const MANIFEST_TTL_MS = 60 * 60 * 1000;

/** Minimum gap between fetch attempts after a failure, so an offline server
 * does not pay a network timeout on every provider check. */
const MANIFEST_RETRY_MS = 5 * 60 * 1000;

const FETCH_TIMEOUT_MS = 10_000;

const ManifestModelStatus = Schema.Literals(["current", "legacy"]);

const ManifestModelProfile = Schema.Struct({
  capabilities: Schema.optional(ModelCapabilities),
  adapter: Schema.optional(Schema.Unknown),
});

const ManifestProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  aliases: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  status: ManifestModelStatus,
  pinned: Schema.optional(Schema.Boolean),
  badge: Schema.optional(Schema.Literal("new")),
  profile: Schema.optional(TrimmedNonEmptyString),
  adapter: Schema.optional(Schema.Unknown),
});

const ManifestProviderCatalog = Schema.Struct({
  defaults: Schema.optional(
    Schema.Struct({
      chat: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  profiles: Schema.Record(Schema.String, ManifestModelProfile),
  models: Schema.Array(ManifestProviderModel),
});

/**
 * `version` gates breaking schema changes. Provider catalogs are additive so
 * clients that only understand `currentModels` keep accepting this v1 file.
 */
const ModelManifestEnvelopeSchema = Schema.Struct({
  version: Schema.Literal(1),
  /**
   * ISO date of the last edit. A release bundles its manifest, and a disk
   * cache of an older edit must not outrank it. Optional so older remote
   * files still decode; they count as older than any dated bundle.
   */
  updatedAt: Schema.optional(Schema.String),
  compatibility: Schema.optional(Schema.Array(ProviderCompatibilityPolicy)),
  currentModels: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  providers: Schema.optional(Schema.Record(Schema.String, ManifestProviderCatalog)),
});

const hasValidProviderCatalogReferences = (
  manifest: typeof ModelManifestEnvelopeSchema.Type,
): boolean =>
  Object.values(manifest.providers ?? {}).every((catalog) => {
    const slugs = new Set<string>();
    const modelsAreValid = catalog.models.every((model) => {
      if (slugs.has(model.slug)) return false;
      slugs.add(model.slug);
      return model.profile === undefined || catalog.profiles[model.profile] !== undefined;
    });
    return (
      modelsAreValid && (catalog.defaults?.chat === undefined || slugs.has(catalog.defaults.chat))
    );
  });

const ModelManifestSchema = ModelManifestEnvelopeSchema.pipe(
  Schema.check(
    Schema.makeFilter(hasValidProviderCatalogReferences, {
      expected: "unique model slugs and existing model and profile references",
    }),
    Schema.makeFilter(hasValidClaudeManifestAdapters, {
      expected: "valid Claude adapter metadata",
    }),
  ),
);
export type ModelManifestData = typeof ModelManifestSchema.Type;

export interface ResolvedManifestModel {
  readonly model: ServerProviderModel;
  readonly adapter: unknown;
  readonly profileAdapter: unknown;
}

export interface ResolvedProviderCatalog {
  readonly models: ReadonlyArray<ResolvedManifestModel>;
  readonly defaults: {
    readonly chat: string | undefined;
  };
}

const decodeManifest = Schema.decodeUnknownEffect(ModelManifestSchema);

export const BUNDLED_MODEL_MANIFEST: ModelManifestData =
  Schema.decodeUnknownSync(ModelManifestSchema)(bundledManifestJson);

/**
 * Merges a remote (or cached remote) manifest with the bundled manifest.
 *
 * When remote has a strictly newer `version` or `updatedAt` and publishes data
 * for a driver, unpinned bundled `"current"` models dropped by remote stay
 * dropped so upstream retirements are not silently re-injected. Bundled-only
 * `"current"` models marked `pinned: true`, drivers absent from remote, and
 * bundled-newer/equal fallbacks are still preserved.
 *
 * Remote entries always win whenever remote explicitly lists a model slug
 * (including marking a shared or pinned model `"status": "legacy"`), and remote
 * compatibility policies win for any driver present in remote.
 */
export function mergeManifestWithBundled(
  remote: ModelManifestData,
  bundled: ModelManifestData,
): ModelManifestData {
  if (remote === bundled) return remote;

  const remoteIsNewer =
    remote.version > bundled.version ||
    (remote.version === bundled.version &&
      manifestUpdatedAtMs(remote) > manifestUpdatedAtMs(bundled));

  const pinnedCurrentSlugsFor = (driver: string): ReadonlySet<string> =>
    new Set(
      (bundled.providers?.[driver]?.models ?? [])
        .filter((entry) => entry.status === "current" && entry.pinned === true)
        .map((entry) => entry.slug),
    );

  // 1. Preserve bundled `currentModels` entries that remote did not explicitly
  //    classify as legacy. When remote is strictly newer and covers `driver`,
  //    only carry over explicitly pinned bundled models so upstream drops stay
  //    retired.
  const mergedCurrentModels: Record<string, ReadonlyArray<string>> = {
    ...remote.currentModels,
  };
  let currentModelsChanged = false;
  for (const [driver, bundledSlugs] of Object.entries(bundled.currentModels)) {
    const remoteCatalogModels = remote.providers?.[driver]?.models;
    const remoteLegacySlugs = new Set(
      (remoteCatalogModels ?? [])
        .filter((entry) => entry.status === "legacy")
        .map((entry) => entry.slug),
    );
    const remoteSlugs = remote.currentModels[driver];
    const existingSlugs = remoteSlugs ?? [];
    const remoteMentionsDriver = remoteSlugs !== undefined || remoteCatalogModels !== undefined;
    const preserveUnpinned = !remoteIsNewer || !remoteMentionsDriver;
    const pinnedCurrentSlugs = preserveUnpinned ? null : pinnedCurrentSlugsFor(driver);
    const missingSlugs = bundledSlugs.filter(
      (slug) =>
        !existingSlugs.includes(slug) &&
        !remoteLegacySlugs.has(slug) &&
        (preserveUnpinned || pinnedCurrentSlugs!.has(slug)),
    );
    if (missingSlugs.length > 0) {
      mergedCurrentModels[driver] = [...existingSlugs, ...missingSlugs];
      currentModelsChanged = true;
    }
  }

  // 2. Preserve bundled provider catalogs and eligible bundled-only
  //    `status: "current"` models (plus any referenced profiles) absent from
  //    remote. When remote is strictly newer, only explicitly pinned bundled
  //    current models are re-injected into remote catalogs.
  let mergedProviders = remote.providers;
  if (bundled.providers !== undefined) {
    let nextProviders: Record<string, typeof ManifestProviderCatalog.Type> | null = null;
    const ensureNextProviders = () => {
      if (nextProviders === null) {
        nextProviders = { ...remote.providers };
      }
      return nextProviders;
    };

    for (const [driver, bundledCatalog] of Object.entries(bundled.providers)) {
      const remoteCatalog = remote.providers?.[driver];
      if (!remoteCatalog) {
        const remoteSlugs = remote.currentModels[driver];
        if (!remoteIsNewer || remoteSlugs === undefined) {
          ensureNextProviders()[driver] = bundledCatalog;
          continue;
        }
        const remoteCurrentSet = new Set(remoteSlugs);
        let catalogChanged = false;
        const adjustedModels = bundledCatalog.models.map((entry) => {
          if (
            entry.status === "current" &&
            entry.pinned !== true &&
            !remoteCurrentSet.has(entry.slug)
          ) {
            catalogChanged = true;
            return { ...entry, status: "legacy" as const };
          }
          return entry;
        });
        ensureNextProviders()[driver] = catalogChanged
          ? { ...bundledCatalog, models: adjustedModels }
          : bundledCatalog;
        continue;
      }

      const remoteSlugs = new Set(remoteCatalog.models.map((entry) => entry.slug));
      const missingCurrentModels = bundledCatalog.models.filter(
        (entry) =>
          entry.status === "current" &&
          !remoteSlugs.has(entry.slug) &&
          (!remoteIsNewer || entry.pinned === true),
      );
      if (missingCurrentModels.length === 0) continue;

      let mergedProfiles: Record<string, typeof ManifestModelProfile.Type> | null = null;
      for (const entry of missingCurrentModels) {
        if (
          entry.profile !== undefined &&
          (mergedProfiles ?? remoteCatalog.profiles)[entry.profile] === undefined
        ) {
          const bundledProfile = bundledCatalog.profiles[entry.profile];
          if (bundledProfile !== undefined) {
            if (mergedProfiles === null) {
              mergedProfiles = { ...remoteCatalog.profiles };
            }
            mergedProfiles[entry.profile] = bundledProfile;
          }
        }
      }

      ensureNextProviders()[driver] = {
        ...remoteCatalog,
        profiles: mergedProfiles ?? remoteCatalog.profiles,
        models: [...missingCurrentModels, ...remoteCatalog.models],
      };
    }

    if (nextProviders !== null) {
      mergedProviders = nextProviders;
    }
  }

  // 3. Preserve bundled compatibility policies for drivers absent from remote.
  let mergedCompatibility = remote.compatibility;
  if (bundled.compatibility !== undefined) {
    if (remote.compatibility === undefined) {
      mergedCompatibility = bundled.compatibility;
    } else {
      const remoteDrivers = new Set(remote.compatibility.map((policy) => policy.driver));
      const missingPolicies = bundled.compatibility.filter(
        (policy) => !remoteDrivers.has(policy.driver),
      );
      if (missingPolicies.length > 0) {
        mergedCompatibility = [...remote.compatibility, ...missingPolicies];
      }
    }
  }

  if (
    !currentModelsChanged &&
    mergedProviders === remote.providers &&
    mergedCompatibility === remote.compatibility
  ) {
    return remote;
  }

  return {
    ...remote,
    currentModels: currentModelsChanged ? mergedCurrentModels : remote.currentModels,
    ...(mergedProviders !== undefined ? { providers: mergedProviders } : {}),
    ...(mergedCompatibility !== undefined ? { compatibility: mergedCompatibility } : {}),
  };
}

/** Epoch millis of the manifest's `updatedAt`, or 0 when absent or unparsable. */
function manifestUpdatedAtMs(manifest: ModelManifestData): number {
  if (manifest.updatedAt === undefined) return 0;
  const parsed = Date.parse(manifest.updatedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Resolve provider-neutral model presentation and capability data. */
export function resolveProviderCatalog(
  manifest: ModelManifestData,
  driverKind: ProviderDriverKind,
): ResolvedProviderCatalog | null {
  const catalog = manifest.providers?.[driverKind];
  if (!catalog) return null;

  const seen = new Set<string>();
  const models: Array<ResolvedManifestModel> = [];
  for (const entry of catalog.models) {
    if (seen.has(entry.slug)) return null;
    seen.add(entry.slug);

    const profile = entry.profile ? catalog.profiles[entry.profile] : undefined;
    if (entry.profile && !profile) return null;

    models.push({
      model: {
        slug: entry.slug,
        name: entry.name,
        ...(entry.shortName ? { shortName: entry.shortName } : {}),
        ...(entry.subProvider ? { subProvider: entry.subProvider } : {}),
        ...(entry.aliases ? { aliases: entry.aliases } : {}),
        ...(entry.badge ? { badge: entry.badge } : {}),
        isCustom: false,
        ...(catalog.defaults?.chat === entry.slug ? { isDefault: true } : {}),
        ...(entry.status === "legacy" ? { isLegacy: true } : {}),
        capabilities: profile?.capabilities ?? null,
      },
      adapter: entry.adapter,
      profileAdapter: profile?.adapter,
    });
  }

  if (catalog.defaults?.chat !== undefined && !seen.has(catalog.defaults.chat)) return null;

  return {
    models,
    defaults: {
      chat: catalog.defaults?.chat,
    },
  };
}

/** On-disk shape of the last successfully fetched manifest. */
const ManifestCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  manifest: ModelManifestSchema,
});
const decodeManifestCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    ManifestCacheFile as unknown as Schema.Codec<typeof ManifestCacheFile.Type>,
  ),
);
/** Exported for tests that seed the disk cache. */
export const encodeManifestCache = Schema.encodeEffect(
  Schema.fromJsonString(
    ManifestCacheFile as unknown as Schema.Codec<typeof ManifestCacheFile.Type>,
  ),
);

/** True when the manifest classifies `slug` (or any non-default alias) as legacy for `driverKind`. */
function isLegacyModel(
  manifest: ModelManifestData,
  driverKind: ProviderDriverKind,
  slug: string,
  aliases?: ReadonlyArray<string>,
): boolean {
  const providerDefaultAlias = DEFAULT_MODEL_BY_PROVIDER[driverKind];
  const candidateAliases = (aliases ?? []).filter((alias) => alias !== providerDefaultAlias);
  const family = driverKind === "codex" ? codexModelFamily(slug) : slug;
  const catalog = manifest.providers?.[driverKind]?.models;
  const catalogModel =
    catalog?.find((model) => model.slug === slug) ??
    catalog?.find((model) => model.slug === family) ??
    catalog?.find((model) => candidateAliases.includes(model.slug));
  if (catalogModel) return catalogModel.status === "legacy";
  const currentModels = manifest.currentModels[driverKind];
  if (!currentModels) return false;
  return (
    !currentModels.includes(slug) &&
    !currentModels.includes(family) &&
    !candidateAliases.some((alias) => currentModels.includes(alias))
  );
}

/**
 * Reclassifies every built-in model on a snapshot draft against the manifest.
 * Custom models are user-defined and never reclassified.
 */
export function applyModelManifest(
  draft: ServerProviderDraft,
  manifest: ModelManifestData,
  driverKind: ProviderDriverKind,
): ServerProviderDraft {
  return {
    ...draft,
    models: applyManifestDefault(
      classifyModels(draft.models, manifest, driverKind),
      manifest,
      driverKind,
    ),
  };
}

/** The manifest's chat default for `driverKind`, when it names one. */
export function manifestDefaultModel(
  manifest: ModelManifestData,
  driverKind: ProviderDriverKind,
): string | undefined {
  return manifest.providers?.[driverKind]?.defaults?.chat;
}

/**
 * Moves `isDefault` to the manifest's chat default when the catalog carries
 * it. Providers that learn their default from the runtime (Antigravity takes
 * Google's current model) can be overridden here without a release. Aliases
 * that pointed at the old default move with the flag so the shared
 * "provider default" alias keeps resolving.
 */
export function applyManifestDefault(
  models: ReadonlyArray<ServerProviderModel>,
  manifest: ModelManifestData,
  driverKind: ProviderDriverKind,
): ReadonlyArray<ServerProviderModel> {
  const requestedSlug = manifestDefaultModel(manifest, driverKind);
  if (requestedSlug === undefined) return models;
  const slug =
    models.find((model) => model.slug === requestedSlug)?.slug ??
    models.find((model) => !model.isCustom && model.aliases?.includes(requestedSlug))?.slug ??
    (driverKind === "codex"
      ? models.find(
          (model) =>
            !model.isCustom && codexModelFamily(model.slug) === codexModelFamily(requestedSlug),
        )?.slug
      : undefined);
  if (slug === undefined) return models;
  const previous = models.find((model) => model.isDefault && model.slug !== slug);
  if (!previous) return models;
  const providerDefaultAlias = DEFAULT_MODEL_BY_PROVIDER[driverKind];
  const previousAliases = previous.aliases ?? [];
  const movedAliases = previousAliases.filter((alias) => alias === providerDefaultAlias);
  const retainedAliases = previousAliases.filter((alias) => alias !== providerDefaultAlias);
  return models.map((model) => {
    if (model.slug === previous.slug) {
      const { isDefault: _isDefault, aliases: _aliases, ...rest } = model;
      return retainedAliases.length > 0 ? { ...rest, aliases: retainedAliases } : rest;
    }
    if (model.slug === slug) {
      const aliases = [...new Set([...(model.aliases ?? []), ...movedAliases])];
      return { ...model, isDefault: true, ...(aliases.length > 0 ? { aliases } : {}) };
    }
    return model;
  });
}

/** Model-level half of `applyModelManifest`, exported for focused tests. */
export function classifyModels(
  models: ReadonlyArray<ServerProviderModel>,
  manifest: ModelManifestData,
  driverKind: ProviderDriverKind,
): ReadonlyArray<ServerProviderModel> {
  return models.map((model) => {
    if (model.isCustom) return model;
    if (isLegacyModel(manifest, driverKind, model.slug, model.aliases)) {
      return model.isLegacy ? model : { ...model, isLegacy: true };
    }
    if (!model.isLegacy) return model;
    const { isLegacy: _isLegacy, ...rest } = model;
    return rest;
  });
}

export class ModelManifest extends Context.Service<
  ModelManifest,
  {
    /** Manifest already in memory (disk cache or bundle); never fetches.
     * Snapshot classification reads this, so it never waits on the network. */
    readonly current: Effect.Effect<ModelManifestData>;
    /** Manifest after a TTL-gated remote refresh; never fails. */
    readonly refresh: Effect.Effect<ModelManifestData>;
    /** Explicit refresh bypasses freshness and retry timers, retaining last-good data. */
    readonly forceRefresh: Effect.Effect<ModelManifestData>;
    /** Forks `refresh` into the service's own scope. Drivers call this from
     * provider checks: the fetch is process-shared state, so it must survive
     * the teardown of whichever instance happened to trigger it. */
    readonly refreshInBackground: Effect.Effect<void>;
  }
>()("t3/provider/ModelManifest") {}

/** Constant service backing the bundled-data test layer. */
const BundledOnlyModelManifest: ModelManifest["Service"] = {
  current: Effect.succeed(BUNDLED_MODEL_MANIFEST),
  refresh: Effect.succeed(BUNDLED_MODEL_MANIFEST),
  forceRefresh: Effect.succeed(BUNDLED_MODEL_MANIFEST),
  refreshInBackground: Effect.void,
};

export const layerTest = Layer.succeed(ModelManifest, BundledOnlyModelManifest);

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const serviceScope = yield* Effect.scope;

  const cachePath = path.join(config.stateDir, "model-manifest.json");
  let rawManifest = BUNDLED_MODEL_MANIFEST;
  let manifest = BUNDLED_MODEL_MANIFEST;
  let fetchedAtMs: number | null = null;
  let lastAttemptMs: number | null = null;
  const refreshSemaphore = yield* Semaphore.make(1);

  // `Effect.cached` makes concurrent first readers await the same disk load
  // rather than racing a "loaded" flag. Only `refreshed` takes the fetch
  // semaphore; `current` must never wait behind an in-flight network refresh.
  const ensureDiskCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const fromDisk = yield* fileSystem.readFileString(cachePath).pipe(
        Effect.flatMap((raw) => decodeManifestCache(raw)),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (fromDisk === null) return;
      // The disk copy is the last-seen remote manifest, so it outranks the
      // bundle even when stale, unless the bundle's own edit date is newer
      // than the cached manifest's. Then the release carries data the cache
      // has not seen and the cache is dropped so the next refresh replaces
      // it. Comparing edit dates, not fetch time, keeps this independent of
      // when the cache was written relative to the release.
      if (manifestUpdatedAtMs(BUNDLED_MODEL_MANIFEST) > manifestUpdatedAtMs(fromDisk.manifest)) {
        return;
      }
      rawManifest = fromDisk.manifest;
      manifest = mergeManifestWithBundled(fromDisk.manifest, BUNDLED_MODEL_MANIFEST);
      fetchedAtMs = fromDisk.fetchedAtMs;
    }),
  );

  const refresh = Effect.fn("ModelManifest.refresh")(function* (force = false) {
    yield* ensureDiskCacheLoaded;
    const now = yield* Clock.currentTimeMillis;
    // A timestamp in the future means the wall clock moved backwards (the
    // disk cache crosses restarts, so monotonic time cannot cover it). Treat
    // it as expired: the refetch rewrites both timestamps and self-heals.
    const isWithin = (sinceMs: number | null, windowMs: number) =>
      sinceMs !== null && now >= sinceMs && now - sinceMs < windowMs;
    if (!force && isWithin(fetchedAtMs, MANIFEST_TTL_MS)) return manifest;
    if (!force && isWithin(lastAttemptMs, MANIFEST_RETRY_MS)) return manifest;

    // The same switch that gates provider CLI update checks. It stops network
    // fetches only: a manifest already cached on disk from an earlier fetch
    // stays in effect, since the setting is about phoning home, not about
    // discarding data the server already holds.
    const settings = yield* settingsService.getSettings.pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (settings !== null && !settings.enableProviderUpdateChecks) return manifest;

    lastAttemptMs = now;
    const fetched = yield* httpClient.get(MODEL_MANIFEST_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap((json) => decodeManifest(json)),
      Effect.timeout(FETCH_TIMEOUT_MS),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    // A CDN can still serve an earlier edit after a release. Apply the same
    // freshness rule as the disk cache so it cannot undo bundled version gates.
    if (fetched === null || manifestUpdatedAtMs(fetched) < manifestUpdatedAtMs(rawManifest)) {
      return manifest;
    }

    rawManifest = fetched;
    manifest = mergeManifestWithBundled(fetched, BUNDLED_MODEL_MANIFEST);
    fetchedAtMs = now;
    yield* encodeManifestCache({ fetchedAtMs: now, manifest: fetched }).pipe(
      Effect.flatMap((serialized) => fileSystem.writeFileString(cachePath, serialized)),
      Effect.ignoreCause,
    );
    return manifest;
  });

  const guardedRefresh = refreshSemaphore.withPermits(1)(refresh());

  return ModelManifest.of({
    current: ensureDiskCacheLoaded.pipe(Effect.map(() => manifest)),
    refresh: guardedRefresh,
    forceRefresh: refreshSemaphore.withPermits(1)(refresh(true)),
    refreshInBackground: Effect.forkIn(guardedRefresh, serviceScope).pipe(Effect.asVoid),
  });
});

export const layer = Layer.effect(ModelManifest, make);
