import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2SettledCountsByProject,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { subscribeDynamic } from "../rpc/client.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { applyShellStreamEvent, mergeShellSnapshotProjects } from "./shellReducer.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { followStreamInEnvironment } from "./runtime.ts";

export type EnvironmentShellStatus = "empty" | "cached" | "synchronizing" | "live";

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot>;
  readonly status: EnvironmentShellStatus;
  readonly error: Option.Option<string>;
  /** True once this environment holds a full (non-unsettledOnly) authoritative snapshot. */
  readonly snapshotHasSettled?: boolean;
}

const EMPTY_SHELL_STATE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "empty",
  error: Option.none(),
};

function shellStatusForSnapshot(
  snapshot: Option.Option<OrchestrationV2ShellSnapshot>,
): EnvironmentShellStatus {
  return Option.isSome(snapshot) ? "cached" : "empty";
}

/**
 * Clients that provide this load settled threads only once they show them: the
 * shell starts without them and reloads in full when `includeSettled` turns on
 * (the Settled shelf opens, or a search starts). Without it every thread loads.
 */
export class SettledThreadsOnDemand extends Context.Service<
  SettledThreadsOnDemand,
  { readonly includeSettled: SubscriptionRef.SubscriptionRef<boolean> }
>()("@t3tools/client-runtime/state/shell/SettledThreadsOnDemand") {
  static readonly layer = Layer.effect(
    SettledThreadsOnDemand,
    Effect.map(SubscriptionRef.make(false), (includeSettled) =>
      SettledThreadsOnDemand.of({ includeSettled }),
    ),
  );
}

const SHELL_SYNCHRONIZATION_ERROR_MESSAGE = "Could not synchronize environment data.";
interface ShellRefreshOptions {
  /** Give the visible thread a head start after a successful socket probe. */
  readonly wakeDelayMs?: number;
}

export const makeEnvironmentShellState = Effect.fn("EnvironmentShellState.make")(function* (
  options?: ShellRefreshOptions,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ShellSnapshotLoader.ShellSnapshotLoader;
  const settledOnDemand = yield* Effect.serviceOption(SettledThreadsOnDemand);
  const environmentId = supervisor.target.environmentId;
  const cachedSnapshot = yield* cache.loadShell(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not load cached environment shell.").pipe(
        Effect.annotateLogs({
          environmentId,
          ...safeErrorLogAttributes(error),
        }),
        Effect.as(Option.none<OrchestrationV2ShellSnapshot>()),
      ),
    ),
  );
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    snapshot: cachedSnapshot,
    status: shellStatusForSnapshot(cachedSnapshot),
    error: Option.none(),
  });
  const awaitingCompletion = yield* Ref.make(false);
  // Set once this process holds a snapshot the server sent (over HTTP or the
  // socket). The disk cache never counts: it may come from an older build.
  const hasAuthoritativeSnapshot = yield* Ref.make(false);
  // Whether the subscription asked for settled threads, and whether the held
  // snapshot has them. A trimmed snapshot cannot be resumed into a full one.
  const includeSettled = Option.match(settledOnDemand, {
    onNone: () => Effect.succeed(true),
    onSome: (service) => SubscriptionRef.get(service.includeSettled),
  });
  const requestedSettled = yield* Ref.make(true);
  const snapshotHasSettled = yield* Ref.make(false);
  const latestLiveSnapshot = yield* Ref.make<Option.Option<OrchestrationV2ShellSnapshot>>(
    Option.none(),
  );
  const persistence = yield* Queue.sliding<OrchestrationV2ShellSnapshot>(1);

  const persistenceLock = yield* Semaphore.make(1);
  let lastPersisted: OrchestrationV2ShellSnapshot | undefined;
  const persistLatest = Effect.fn("EnvironmentShellState.persistLatest")(function* (
    flush: boolean,
  ) {
    while (true) {
      const latest = yield* Ref.get(latestLiveSnapshot);
      if (Option.isNone(latest) || latest.value === lastPersisted) return;
      const snapshot = latest.value;
      const saved = yield* cache.saveShell(environmentId, snapshot).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist environment shell cache.").pipe(
            Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
            Effect.as(false),
          ),
        ),
      );
      if (!saved) return;
      lastPersisted = snapshot;
      // Only lifecycle flushes chase updates that arrived during an in-flight save.
      // The regular worker leaves those updates for the next write window.
      if (!flush) return;
    }
  }, persistenceLock.withPermit);
  const persist = () => persistLatest(false);
  const flushLiveShellSnapshot = persistLatest(true);

  // Register before scoped worker fibers so reverse finalizer order interrupts
  // those fibers first and this flush sees a stable latestLiveSnapshot.
  yield* Effect.addFinalizer(() => flushLiveShellSnapshot);

  yield* runCachePersistence(persistence, persist).pipe(Effect.forkScoped);

  const setDisconnected = Ref.set(awaitingCompletion, false).pipe(
    Effect.andThen(
      SubscriptionRef.update(state, (current) => ({
        ...current,
        status: shellStatusForSnapshot(current.snapshot),
      })),
    ),
    Effect.andThen(flushLiveShellSnapshot.pipe(Effect.forkScoped)),
    Effect.asVoid,
  );
  const setSynchronizing = SubscriptionRef.update(state, (current) => ({
    ...current,
    status: "synchronizing" as const,
    error: Option.none(),
  }));
  const setReady = SubscriptionRef.update(state, (current) =>
    current.status === "live"
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setStreamError = (error: unknown) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(Effect.logWarning("Could not synchronize the environment shell.")),
      Effect.annotateLogs({
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status: shellStatusForSnapshot(current.snapshot),
          error: Option.some(SHELL_SYNCHRONIZATION_ERROR_MESSAGE),
        })),
      ),
    );

  // Apply each received batch with one state write. The RPC client's bounded
  // buffer can split a server chunk, so a bulk action can still need several
  // writes, but each write includes every event in that batch.
  const applyItems = Effect.fn("EnvironmentShellState.applyItems")(function* (
    items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
  ) {
    const initial = yield* SubscriptionRef.get(state);
    let waiting = yield* Ref.get(awaitingCompletion);
    let next = initial;
    const currentRequestedSettled = yield* Ref.get(requestedSettled);
    const priorSnapshotHasSettled = yield* Ref.get(snapshotHasSettled);
    let receivedSnapshot = false;
    let receivedAuthoritativeSnapshot = false;
    for (const item of items) {
      if (item.kind === "synchronized") {
        waiting = false;
        if (Option.isSome(next.snapshot)) {
          next = { ...next, status: "live", error: Option.none() };
        }
        continue;
      }
      const nextSnapshot =
        item.kind === "snapshot"
          ? mergeShellSnapshotProjects(
              Option.getOrNull(next.snapshot),
              item.snapshot,
              item.resolvedRepositoryIdentityRoots === undefined
                ? undefined
                : {
                    resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots,
                  },
            )
          : Option.match(next.snapshot, {
              onNone: () => null,
              onSome: (snapshot) =>
                item.sequence > snapshot.snapshotSequence
                  ? applyShellStreamEvent(snapshot, item)
                  : snapshot,
            });
      if (nextSnapshot === null) continue;
      receivedSnapshot ||= item.kind === "snapshot";
      receivedAuthoritativeSnapshot ||=
        item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined;
      next = {
        snapshot: Option.some(nextSnapshot),
        status: waiting ? "synchronizing" : "live",
        error: Option.none(),
        snapshotHasSettled: receivedAuthoritativeSnapshot
          ? currentRequestedSettled
          : (next.snapshotHasSettled ?? priorSnapshotHasSettled),
      };
    }
    yield* Ref.set(awaitingCompletion, waiting);
    if (next === initial) return;
    if (Option.isSome(next.snapshot)) {
      yield* Ref.set(latestLiveSnapshot, next.snapshot);
    }
    if (receivedSnapshot) {
      yield* Ref.set(hasAuthoritativeSnapshot, true);
      if (receivedAuthoritativeSnapshot) {
        yield* Ref.set(snapshotHasSettled, currentRequestedSettled);
      }
    }
    yield* SubscriptionRef.set(state, next);
    if (next.snapshot !== initial.snapshot && Option.isSome(next.snapshot)) {
      yield* Queue.offer(persistence, next.snapshot.value);
    }
  });

  // After the open thread's own refresh, so a returning user sees that first.
  const foregroundResubscriptions = supervisor.wakeConfirmed.pipe(
    Stream.mapEffect(() => Effect.sleep(options?.wakeDelayMs ?? 1000)),
  );
  const settledRequests = Option.match(settledOnDemand, {
    onNone: () => Stream.empty,
    onSome: (service) =>
      SubscriptionRef.changes(service.includeSettled).pipe(
        Stream.filter((include) => include),
        Stream.filterEffect(() => Ref.get(snapshotHasSettled).pipe(Effect.map((has) => !has))),
      ),
  });

  yield* setSynchronizing;
  yield* Effect.forkScoped(
    subscribeDynamic(
      ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      Effect.fn("EnvironmentShellState.makeSubscribeInput")(function* (session) {
        const supportsCompletionMarker = yield* session.initialConfig.pipe(
          Effect.map((config) => config.shellResumeCompletionMarker === true),
          Effect.orElseSucceed(() => false),
        );
        yield* Ref.set(awaitingCompletion, supportsCompletionMarker);
        yield* setSynchronizing;
        const wantSettled = yield* includeSettled;
        yield* Ref.set(requestedSettled, wantSettled);
        const scope = wantSettled ? {} : { unsettledOnly: true as const };

        // Once this process holds a server snapshot, every resubscription,
        // including one on a new socket after a drop, resumes from its cursor.
        // The server replays the gap, or sends a full snapshot when the cursor
        // is too old. Only a disk-cached list loads the HTTP snapshot first, so
        // a valid cursor cannot preserve incomplete cached data. Reloading the
        // whole list on every reconnect kept a weak phone link from recovering.
        let canResume =
          (yield* Ref.get(hasAuthoritativeSnapshot)) &&
          (!wantSettled || (yield* Ref.get(snapshotHasSettled)));
        let current = yield* SubscriptionRef.get(state);
        if (!canResume || Option.isNone(current.snapshot)) {
          const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  SubscriptionRef.changes(supervisor.prepared).pipe(
                    Stream.filter(Option.isSome),
                    Stream.map((value) => value.value),
                    Stream.runHead,
                    Effect.map(Option.getOrThrow),
                  ),
              }),
            ),
          );
          const httpSnapshot = yield* snapshotLoader.load(prepared, scope);
          if (Option.isSome(httpSnapshot)) {
            yield* applyItems([{ kind: "snapshot", snapshot: httpSnapshot.value }]);
            canResume = true;
            current = yield* SubscriptionRef.get(state);
          }
        }

        // If the authoritative refresh failed, omit the cached cursor so the
        // socket fallback sends a complete snapshot for this new session.
        if (!canResume || Option.isNone(current.snapshot)) {
          return supportsCompletionMarker
            ? { requestCompletionMarker: true as const, ...scope }
            : scope;
        }
        if (!supportsCompletionMarker) {
          // Without a completion marker there is no synchronized signal for a
          // resumed subscription, so report live immediately, like threads.
          yield* SubscriptionRef.update(state, (value) => ({
            ...value,
            status: "live" as const,
            error: Option.none(),
          }));
        }
        return {
          afterSequence: current.snapshot.value.snapshotSequence,
          ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
          ...scope,
        };
      }),
      {
        onExpectedFailure: (cause) => setStreamError(Cause.squash(cause)),
        retryExpectedFailureAfter: "250 millis",
        resubscribe: Stream.merge(foregroundResubscriptions, settledRequests),
      },
    ).pipe(Stream.runForEachArray(applyItems)),
  );
  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return setSynchronizing;
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );

  return state;
});

function shellStateChanges(environmentId: EnvironmentId, options?: ShellRefreshOptions) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(makeEnvironmentShellState(options).pipe(Effect.map(SubscriptionRef.changes))),
  );
}

export interface EnvironmentShellSummary {
  readonly hasSnapshot: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly hasCachedShell: boolean;
  readonly hasLiveShell: boolean;
  readonly firstError: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  hasSnapshot: false,
  hasSynchronizingShell: false,
  hasCachedShell: false,
  hasLiveShell: false,
  firstError: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.hasSnapshot === right.hasSnapshot &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.hasCachedShell === right.hasCachedShell &&
    left.hasLiveShell === right.hasLiveShell &&
    left.firstError === right.firstError
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    let hasSnapshot = false;
    let hasSynchronizingShell = false;
    let hasCachedShell = false;
    let hasLiveShell = false;
    let firstError: string | null = null;

    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(input.shellStateValueAtom(environmentId));
      hasSynchronizingShell ||= state.status === "synchronizing";
      hasCachedShell ||= state.status === "cached";
      hasLiveShell ||= state.status === "live";
      if (firstError === null) {
        firstError = Option.getOrNull(state.error);
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
    }

    const next: EnvironmentShellSummary = {
      hasSnapshot,
      hasSynchronizingShell,
      hasCachedShell,
      hasLiveShell,
      firstError,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | ShellSnapshotLoader.ShellSnapshotLoader
    | R,
    E
  >,
  options?: ShellRefreshOptions,
) {
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(shellStateChanges(environmentId, options), {
      initialValue: EMPTY_SHELL_STATE,
    }),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrElse(AsyncResult.value(get(stateAtom(environmentId))), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  const settledCountsByEnvironmentAtom = Atom.family(
    (catalogValueAtom: Atom.Atom<EnvironmentCatalogState>) =>
      createEnvironmentSettledCountsAtom({
        catalogValueAtom,
        shellStateValueAtom: stateValueAtom,
      }),
  );

  return {
    stateAtom,
    stateValueAtom,
    settledCountsByEnvironmentAtom,
  };
}

const EMPTY_SETTLED_COUNTS_BY_PROJECT: OrchestrationV2SettledCountsByProject = {};

function settledCountsRecordsEqual(
  left: OrchestrationV2SettledCountsByProject | null,
  right: OrchestrationV2SettledCountsByProject | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const leftEntry = left[key as keyof typeof left];
    const rightEntry = right[key as keyof typeof right];
    if (
      leftEntry === undefined ||
      rightEntry === undefined ||
      leftEntry.total !== rightEntry.total ||
      leftEntry.automation !== rightEntry.automation
    ) {
      return false;
    }
  }
  return true;
}

function settledCountsMapsEqual(
  left: ReadonlyMap<EnvironmentId, OrchestrationV2SettledCountsByProject | null>,
  right: ReadonlyMap<EnvironmentId, OrchestrationV2SettledCountsByProject | null>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, leftValue] of left) {
    if (!right.has(environmentId)) return false;
    if (!settledCountsRecordsEqual(leftValue, right.get(environmentId) ?? null)) {
      return false;
    }
  }
  return true;
}

/**
 * Per-environment map of omitted settled thread counts for clients that load
 * settled threads on demand. Maps each loaded environment to:
 * - `OrchestrationV2SettledCountsByProject` when `unsettledOnly` omitted counts are known
 *   (or `{}` once the full snapshot including settled threads has loaded),
 * - `null` when an environment holds a trimmed snapshot from an older server
 *   that did not report `settledCountsByProject`.
 * Environments without a loaded snapshot are omitted from the map.
 */
export function createEnvironmentSettledCountsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}): Atom.Atom<ReadonlyMap<EnvironmentId, OrchestrationV2SettledCountsByProject | null>> {
  let previous: ReadonlyMap<EnvironmentId, OrchestrationV2SettledCountsByProject | null> =
    new Map();
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, OrchestrationV2SettledCountsByProject | null>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(input.shellStateValueAtom(environmentId));
      if (Option.isNone(state.snapshot)) continue;
      if (state.snapshot.value.settledCountsByProject !== undefined) {
        next.set(environmentId, state.snapshot.value.settledCountsByProject);
      } else if (state.snapshotHasSettled === true) {
        next.set(environmentId, EMPTY_SETTLED_COUNTS_BY_PROJECT);
      } else {
        next.set(environmentId, null);
      }
    }
    if (settledCountsMapsEqual(previous, next)) {
      return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel("environment-settled-counts"));
}

export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
export * from "./snapshots.ts";
export { createSessionRefresh } from "./sessionRefresh.ts";
