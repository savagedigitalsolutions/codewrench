/**
 * Keeps the server's provider CLIs (Claude, Codex, ...) on their latest
 * version without anyone pressing Update.
 *
 * Once a day it looks at the version advisories the provider registry already
 * computes and, for every enabled instance that is behind and can update
 * itself, runs the same `updateProvider` path the Update button uses (install
 * re-check, manifest refusal, per-installer lock, verification). Instances with
 * a turn starting or running are left for a retry an hour later, and instances
 * that share one install (two Claude accounts on one `claude` binary) update
 * once.
 *
 * @module providerAutoUpdate
 */
import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderCompatibilityAdvisory,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { resolveProviderCompatibility } from "./providerCompatibility.ts";
import type { ProviderMaintenanceCapabilities } from "./providerMaintenance.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./Services/ProviderRegistry.ts";

/** Give provider probes time to settle after a restart before the first pass. */
const PROVIDER_AUTO_UPDATE_INITIAL_DELAY = Duration.minutes(10);
const PROVIDER_AUTO_UPDATE_INTERVAL = Duration.hours(24);
/** An instance skipped because a turn was running is tried again this soon. */
const PROVIDER_AUTO_UPDATE_BUSY_RETRY = Duration.hours(1);

export type ProviderAutoUpdateSkipReason =
  | "disabled"
  | "not_installed"
  | "not_behind"
  | "cannot_update"
  | "update_in_progress"
  | "incompatible_latest"
  | "busy"
  | "shared_install";

export interface ProviderAutoUpdateTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
  /** Instances sharing this key share one install; the target updates them all. */
  readonly updateKey: string;
  /** Every behind instance on this install, the target included. */
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
}

export interface ProviderAutoUpdateSkip {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly reason: ProviderAutoUpdateSkipReason;
}

export interface ProviderAutoUpdateSelection {
  readonly targets: ReadonlyArray<ProviderAutoUpdateTarget>;
  readonly skipped: ReadonlyArray<ProviderAutoUpdateSkip>;
}

/** The running-turn projections could not be read, so busy state is unknown. */
export class ProviderAutoUpdateBusyReadError extends Data.TaggedError(
  "ProviderAutoUpdateBusyReadError",
)<{ readonly cause: unknown }> {}

type CompatibilityStatus = ServerProviderCompatibilityAdvisory["status"] | undefined;

/**
 * Identity of the install an update command changes. Two instances with the
 * same installer lock, command and environment update the same files.
 */
export function providerUpdateKey(
  driver: ProviderDriverKind,
  capabilities: Pick<ProviderMaintenanceCapabilities, "update">,
): string | null {
  const update = capabilities.update;
  if (!update) return null;
  const env = update.env
    ? Object.entries(update.env)
        .filter(([, value]) => value !== undefined)
        .toSorted(([left], [right]) => left.localeCompare(right))
    : [];
  return JSON.stringify([driver, update.lockKey, update.command, env]);
}

/**
 * Pick which instances to update this pass. Pure so the rules can be tested
 * without a registry: `updateKeys` holds the install key for every instance
 * that can update itself, `busyInstanceIds` the instances with a starting or
 * running turn, and `compatibilityStatus` the manifest's verdict on a version.
 */
export function selectProviderAutoUpdates(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly updateKeys: ReadonlyMap<ProviderInstanceId, string>;
  readonly busyInstanceIds: ReadonlySet<string>;
  readonly compatibilityStatus: (
    driver: ProviderDriverKind,
    version: string | null,
  ) => CompatibilityStatus;
}): ProviderAutoUpdateSelection {
  const skipped: Array<ProviderAutoUpdateSkip> = [];
  const skip = (provider: ServerProvider, reason: ProviderAutoUpdateSkipReason) => {
    skipped.push({ instanceId: provider.instanceId, driver: provider.driver, reason });
  };
  const groups = new Map<string, Array<ServerProvider>>();

  for (const provider of input.providers) {
    if (!provider.enabled || provider.availability === "unavailable") {
      skip(provider, "disabled");
      continue;
    }
    if (!provider.installed) {
      skip(provider, "not_installed");
      continue;
    }
    const advisory = provider.versionAdvisory;
    if (advisory?.status !== "behind_latest") {
      skip(provider, "not_behind");
      continue;
    }
    const updateKey = input.updateKeys.get(provider.instanceId);
    if (!advisory.canUpdate || updateKey === undefined) {
      skip(provider, "cannot_update");
      continue;
    }
    const updateStatus = provider.updateState?.status;
    if (updateStatus === "queued" || updateStatus === "running") {
      skip(provider, "update_in_progress");
      continue;
    }
    const verdict = input.compatibilityStatus(provider.driver, advisory.latestVersion);
    if (verdict === "broken" || verdict === "unsupported") {
      skip(provider, "incompatible_latest");
      continue;
    }
    const group = groups.get(updateKey) ?? [];
    group.push(provider);
    groups.set(updateKey, group);
  }

  // A turn on any instance of an install holds the whole install, including
  // instances that are not behind themselves (they run the same binary).
  const busyKeys = new Set<string>();
  for (const provider of input.providers) {
    const key = input.updateKeys.get(provider.instanceId);
    if (key !== undefined && input.busyInstanceIds.has(provider.instanceId)) busyKeys.add(key);
  }

  const targets: Array<ProviderAutoUpdateTarget> = [];
  for (const [updateKey, members] of groups) {
    if (busyKeys.has(updateKey)) {
      for (const member of members) skip(member, "busy");
      continue;
    }
    const [first, ...rest] = members;
    if (!first) continue;
    targets.push({
      instanceId: first.instanceId,
      driver: first.driver,
      currentVersion: first.versionAdvisory?.currentVersion ?? first.version,
      latestVersion: first.versionAdvisory?.latestVersion ?? null,
      updateKey,
      instanceIds: members.map((member) => member.instanceId),
    });
    for (const member of rest) skip(member, "shared_install");
  }
  return { targets, skipped };
}

export interface ProviderAutoUpdatePassDeps {
  readonly readSettings: Effect.Effect<{
    readonly providerAutoUpdate: boolean;
    readonly enableProviderUpdateChecks: boolean;
  }>;
  readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly getUpdateKey: (provider: ServerProvider) => Effect.Effect<string | null>;
  /** Instance ids with a starting or running turn or session. Fails when unknown. */
  readonly readBusyInstanceIds: Effect.Effect<ReadonlySet<string>, ProviderAutoUpdateBusyReadError>;
  readonly compatibilityStatus: Effect.Effect<
    (driver: ProviderDriverKind, version: string | null) => CompatibilityStatus
  >;
  readonly updateProvider: (input: {
    readonly provider: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
}

export interface ProviderAutoUpdateOutcome {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly status: "succeeded" | "unchanged" | "failed" | "skipped_busy";
  readonly message: string | null;
}

export interface ProviderAutoUpdatePassResult {
  readonly ran: boolean;
  readonly outcomes: ReadonlyArray<ProviderAutoUpdateOutcome>;
  readonly skipped: ReadonlyArray<ProviderAutoUpdateSkip>;
  /** Something was left because it was busy (or busy state was unknown); try again soon. */
  readonly retrySoon: boolean;
}

/** One pass: choose instances, then update them one at a time. */
export const runProviderAutoUpdatePass = Effect.fn("ProviderAutoUpdate.runPass")(function* (
  deps: ProviderAutoUpdatePassDeps,
) {
  const settings = yield* deps.readSettings;
  if (!settings.providerAutoUpdate || !settings.enableProviderUpdateChecks) {
    return {
      ran: false,
      outcomes: [],
      skipped: [],
      retrySoon: false,
    } satisfies ProviderAutoUpdatePassResult;
  }

  const busyOrUnknown = yield* deps.readBusyInstanceIds.pipe(
    Effect.map((ids): ReadonlySet<string> | null => ids),
    Effect.catchCause((cause) =>
      Effect.logWarning("Provider auto-update could not read running turns; will retry", {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(null)),
    ),
  );
  if (busyOrUnknown === null) {
    return {
      ran: true,
      outcomes: [],
      skipped: [],
      retrySoon: true,
    } satisfies ProviderAutoUpdatePassResult;
  }

  const providers = yield* deps.getProviders;
  const updateKeys = new Map<ProviderInstanceId, string>();
  for (const provider of providers) {
    if (!provider.enabled || !provider.installed || !provider.versionAdvisory?.canUpdate) continue;
    const key = yield* deps.getUpdateKey(provider);
    if (key !== null) updateKeys.set(provider.instanceId, key);
  }
  const compatibilityStatus = yield* deps.compatibilityStatus;
  const selection = selectProviderAutoUpdates({
    providers,
    updateKeys,
    busyInstanceIds: busyOrUnknown,
    compatibilityStatus,
  });

  const outcomes: Array<ProviderAutoUpdateOutcome> = [];
  for (const target of selection.targets) {
    // A turn may have started while an earlier update ran.
    const busyNow = yield* deps.readBusyInstanceIds.pipe(
      Effect.map((ids) =>
        [...updateKeys].some(
          ([instanceId, key]) => key === target.updateKey && ids.has(instanceId),
        ),
      ),
      Effect.orElseSucceed(() => true),
    );
    if (busyNow) {
      outcomes.push({
        instanceId: target.instanceId,
        driver: target.driver,
        status: "skipped_busy",
        message: null,
      });
      continue;
    }
    yield* Effect.logInfo("Provider auto-update starting", {
      instanceId: target.instanceId,
      driver: target.driver,
      from: target.currentVersion,
      to: target.latestVersion,
      sharedWith: target.instanceIds.filter((id) => id !== target.instanceId),
    });
    const outcome = yield* deps
      .updateProvider({ provider: target.driver, instanceId: target.instanceId })
      .pipe(
        Effect.map((payload): ProviderAutoUpdateOutcome => {
          const state = payload.providers.find(
            (provider) => provider.instanceId === target.instanceId,
          )?.updateState;
          return {
            instanceId: target.instanceId,
            driver: target.driver,
            status:
              state?.status === "succeeded"
                ? "succeeded"
                : state?.status === "unchanged"
                  ? "unchanged"
                  : "failed",
            message: state?.message ?? null,
          };
        }),
        Effect.catchCause((cause) =>
          Effect.succeed<ProviderAutoUpdateOutcome>({
            instanceId: target.instanceId,
            driver: target.driver,
            status: "failed",
            message: Cause.pretty(cause),
          }),
        ),
      );
    outcomes.push(outcome);
    const fields = {
      instanceId: outcome.instanceId,
      driver: outcome.driver,
      status: outcome.status,
      message: outcome.message,
    };
    yield* outcome.status === "failed"
      ? Effect.logWarning("Provider auto-update finished", fields)
      : Effect.logInfo("Provider auto-update finished", fields);
  }

  for (const skipped of selection.skipped) {
    if (skipped.reason === "busy" || skipped.reason === "incompatible_latest") {
      yield* Effect.logInfo("Provider auto-update skipped", skipped);
    }
  }

  return {
    ran: true,
    outcomes,
    skipped: selection.skipped,
    retrySoon:
      selection.skipped.some((skipped) => skipped.reason === "busy") ||
      outcomes.some((outcome) => outcome.status === "skipped_busy"),
  } satisfies ProviderAutoUpdatePassResult;
});

/**
 * First pass some minutes after start, then once a day; an hour later instead
 * when something was skipped because a turn was running.
 */
export const scheduleProviderAutoUpdates = <E, R>(
  runPass: Effect.Effect<Pick<ProviderAutoUpdatePassResult, "retrySoon">, E, R>,
): Effect.Effect<never, E, R> =>
  Effect.gen(function* () {
    yield* Effect.sleep(PROVIDER_AUTO_UPDATE_INITIAL_DELAY);
    while (true) {
      const result = yield* runPass;
      yield* Effect.sleep(
        result.retrySoon ? PROVIDER_AUTO_UPDATE_BUSY_RETRY : PROVIDER_AUTO_UPDATE_INTERVAL,
      );
    }
  });

export const readBusyInstanceIdsFromProjections = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ readonly instance_id: string | null }>`
      SELECT provider_instance_id AS instance_id
      FROM orchestration_v2_projection_runs
      WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND status IN ('starting', 'running')
      UNION
      SELECT provider_instance_id AS instance_id
      FROM orchestration_v2_projection_provider_sessions
      WHERE status IN ('starting', 'running')
        AND provider_instance_id IS NOT NULL
      UNION
      SELECT CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.providerInstanceId')
      END AS instance_id
      FROM orchestration_v2_projection_provider_sessions
      WHERE status IN ('starting', 'running')
        AND provider_instance_id IS NULL
    `;
    return new Set(rows.flatMap((row) => (row.instance_id ? [row.instance_id] : [])));
  }).pipe(Effect.mapError((cause) => new ProviderAutoUpdateBusyReadError({ cause })));

/** Build the daily job from the live server services. Call `start` in a scope. */
export const make = Effect.gen(function* () {
  const settingsService = yield* Settings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const manifestService = yield* ModelManifest.ModelManifest;
  const sql = yield* SqlClient.SqlClient;

  const deps: ProviderAutoUpdatePassDeps = {
    readSettings: settingsService.getSettings.pipe(
      Effect.map((settings) => ({
        providerAutoUpdate: settings.providerAutoUpdate,
        enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
      })),
      // Unreadable settings: do nothing rather than guess.
      Effect.orElseSucceed(() => ({
        providerAutoUpdate: false,
        enableProviderUpdateChecks: false,
      })),
    ),
    getProviders: providerRegistry.getProviders,
    getUpdateKey: (provider) =>
      providerRegistry
        .getProviderMaintenanceCapabilitiesForInstance(provider.instanceId, provider.driver)
        .pipe(Effect.map((capabilities) => providerUpdateKey(provider.driver, capabilities))),
    readBusyInstanceIds: readBusyInstanceIdsFromProjections(sql),
    compatibilityStatus: manifestService.current.pipe(
      Effect.map(
        (manifest) => (driver: ProviderDriverKind, version: string | null) =>
          (
            resolveProviderCompatibility(manifest.compatibility, driver, version) ??
            resolveProviderCompatibility(
              ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
              driver,
              version,
            )
          )?.status,
      ),
    ),
    updateProvider: (input) => runner.updateProvider(input),
  };

  const runPass = runProviderAutoUpdatePass(deps).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Provider auto-update pass failed", {
          cause: Cause.pretty(cause),
        }).pipe(
          Effect.as<ProviderAutoUpdatePassResult>({
            ran: true,
            outcomes: [],
            skipped: [],
            retrySoon: false,
          }),
        ),
    ),
  );

  const start = Effect.fn("ProviderAutoUpdate.start")(function* () {
    yield* forkParked(scheduleProviderAutoUpdates(runPass));
  });

  return { start, runPass };
});
