import { siblingPullRequestUrl } from "@t3tools/shared/changeRequestUrl";
import {
  CommandId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestSummary,
  type ThreadPullRequestKey,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
  type ThreadPullRequestStack,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import {
  threadPullRequestKeyOf,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";

import * as ServerConfig from "../config.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const SLOW_SYNC_INTERVAL_MS = 15 * 60 * 1_000;
/** A failing key waits one sweep, then doubles: about 75 s, 2.5, 5 and 10 min at the sweep's pace. */
const RETRY_BASE_MS = 60 * 1_000;
/** Consecutive failures after which a key is left alone until its link changes or a refresh asks. */
const MAX_CONSECUTIVE_FAILURES = 5;
/**
 * When a transient error exhausts `MAX_CONSECUTIVE_FAILURES`, keep it backed off for an hour
 * across restarts so a rebooting server does not immediately re-hammer a failing endpoint while
 * still allowing recovery after a transient host outage.
 */
const TRANSIENT_GIVE_UP_COOLDOWN_MS = 60 * 60 * 1_000;
const PERSISTED_FAILURES_KEY = "failures";

const PersistedFailureEntry = Schema.Struct({
  count: Schema.Int,
  /** `null` when permanently terminal (until relinked or explicitly refreshed). */
  retryAtMs: Schema.NullOr(Schema.Finite),
  permanent: Schema.Boolean,
  fingerprint: Schema.String,
  reason: Schema.String,
});
type PersistedFailureEntry = typeof PersistedFailureEntry.Type;

const persistedFailureMapCodec = Schema.fromJsonString(
  Schema.Record(Schema.String, PersistedFailureEntry),
);

type SnapshotFields = Omit<ThreadPullRequestSnapshot, "syncedAt">;

interface LinkEntry {
  readonly thread: ProjectionStore.ProjectionThreadPullRequests;
  readonly link: ThreadPullRequestLink;
}

function snapshotFieldsOf(summary: PullRequestSummary): SnapshotFields {
  return {
    state: summary.state,
    title: summary.title,
    headBranch: summary.headBranch,
    baseBranch: summary.baseBranch,
    isDraft: summary.isDraft ?? false,
    updatedAt: summary.updatedAt,
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    ...(summary.author === undefined ? {} : { author: summary.author }),
    ...(summary.additions === undefined ? {} : { additions: summary.additions }),
    ...(summary.deletions === undefined ? {} : { deletions: summary.deletions }),
    ...(summary.changedFiles === undefined ? {} : { changedFiles: summary.changedFiles }),
    ...(summary.reviewDecision === undefined ? {} : { reviewDecision: summary.reviewDecision }),
    ...(summary.checksState === undefined ? {} : { checksState: summary.checksState }),
    ...(summary.mergeability === undefined ? {} : { mergeability: summary.mergeability }),
  };
}

function snapshotFieldsEqual(left: SnapshotFields, right: SnapshotFields): boolean {
  return (
    left.state === right.state &&
    left.title === right.title &&
    left.headBranch === right.headBranch &&
    left.baseBranch === right.baseBranch &&
    left.isDraft === right.isDraft &&
    left.updatedAt === right.updatedAt &&
    (left.closedAt ?? null) === (right.closedAt ?? null) &&
    (left.mergedAt ?? null) === (right.mergedAt ?? null) &&
    (left.author?.login ?? null) === (right.author?.login ?? null) &&
    (left.author?.avatarUrl ?? null) === (right.author?.avatarUrl ?? null) &&
    left.additions === right.additions &&
    left.deletions === right.deletions &&
    left.changedFiles === right.changedFiles &&
    (left.reviewDecision ?? null) === (right.reviewDecision ?? null) &&
    (left.checksState ?? null) === (right.checksState ?? null) &&
    left.mergeability === right.mergeability
  );
}

/**
 * The host's summary comes from more than one read path, and they do not report the
 * same optional fields: one gives `checksState` and the GitHub avatar URL, another
 * omits checks and gives `github.com/<login>.png`. Treating each flip as a change
 * rewrote the whole thread (128 KB, with 150 links) on every sweep. A field the
 * summary leaves out keeps its stored value, and the same login keeps its avatar.
 */
function withKnownSnapshotFields(
  previous: ThreadPullRequestSnapshot | null,
  fields: SnapshotFields,
): SnapshotFields {
  if (previous === null) return fields;
  const keep = <K extends keyof SnapshotFields>(key: K) =>
    fields[key] === undefined && previous[key] !== undefined ? { [key]: previous[key] } : {};
  return {
    ...fields,
    ...keep("additions"),
    ...keep("deletions"),
    ...keep("changedFiles"),
    ...keep("reviewDecision"),
    ...keep("checksState"),
    ...keep("mergeability"),
    ...(fields.author === undefined
      ? keep("author")
      : previous.author != null &&
          fields.author != null &&
          previous.author.login === fields.author.login
        ? { author: previous.author }
        : {}),
  };
}

function stacksEqual(
  left: ThreadPullRequestStack | null,
  right: ThreadPullRequestStack | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    left.number === right.number &&
    left.url === right.url &&
    left.base === right.base &&
    left.layers.length === right.layers.length &&
    left.layers.every((layer, index) => {
      const other = right.layers[index]!;
      return (
        layer.number === other.number &&
        layer.headBranch === other.headBranch &&
        layer.state === other.state
      );
    })
  );
}

/** Who links the pull request and how; a relink or a new thread changes it. */
function linkFingerprintOf(entries: ReadonlyArray<LinkEntry>): string {
  return entries
    .map((entry) => `${entry.thread.id} ${entry.link.url} ${entry.link.linkedAt}`)
    .toSorted()
    .join("\n");
}

const isUnavailableError = Schema.is(PullRequestUnavailableError);
const isOperationError = Schema.is(PullRequestOperationError);

/**
 * Matches permanent repository / pull-request NOT_FOUND errors across supported hosts
 * (GitHub GraphQL & REST/CLI, GitLab, Forgejo, Azure DevOps, Bitbucket) without catching
 * transient network, auth, or rate-limit errors.
 */
const PERMANENT_NOT_FOUND_PATTERNS: ReadonlyArray<RegExp> = [
  /could not resolve to an? (?:repository|pullrequest|pull request|issue or pullrequest)/i,
  /pull request(?:\s+#?\d+)?\s+(?:not found|was not found|does not exist)/i,
  /merge request(?:\s+!?\d+)?\s+(?:not found|was not found|does not exist)/i,
  /repository(?:\s+or\s+pull request)?\s+(?:not found|was not found|does not exist)/i,
  /project(?:\s+\S+)?\s+(?:not found|was not found)/i,
  /\bno pull requests? found\b/i,
  /\bcould not find (?:a )?pull request\b/i,
  /\bHTTP\s*404\b/i,
  /\bGET\s+404\b/i,
  /\b404\s+(?:project\s+|repository\s+|merge request\s+|pull request\s+)?not found\b/i,
];

function hasNotFoundCause(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== "object" || error === null) return false;
  const record = error as {
    readonly _tag?: unknown;
    readonly httpStatus?: unknown;
    readonly status?: unknown;
    readonly cause?: unknown;
  };
  if (record._tag === "GitHubPullRequestNotFoundError") return true;
  if (record.httpStatus === 404 || record.status === 404) return true;
  return record.cause !== undefined ? hasNotFoundCause(record.cause, depth + 1) : false;
}

function isPermanentNotFoundFailure(error: unknown): boolean {
  if (isUnavailableError(error)) return false;
  if (hasNotFoundCause(error)) return true;
  const text = isOperationError(error) ? error.detail : failureReasonOf(error);
  return PERMANENT_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * A failure that will not start working on a retry: an unsupported host/project with no provider,
 * or a repository / pull request the host reports as permanently not found (deleted, renamed,
 * or non-existent).
 */
export function isPermanentFailure(
  error: unknown,
  options?: { readonly allowNotFound?: boolean },
): boolean {
  if (isUnavailableError(error) && error.reason === "provider-unsupported") return true;
  if (options?.allowNotFound === false) return false;
  return isPermanentNotFoundFailure(error);
}

function failureReasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface FailureState {
  readonly count: number;
  /** `Infinity` once the key is given up for the current process. */
  readonly retryAtMs: number;
  /** Backoff timestamp persisted to disk (`null` when permanently terminal). */
  readonly persistedRetryAtMs: number | null;
  readonly permanent: boolean;
  readonly fingerprint: string;
  readonly reason: string;
}

function isUnsettled(thread: ProjectionStore.ProjectionThreadPullRequests): boolean {
  return thread.settledOverride !== "settled" && thread.settledAt === null;
}

/**
 * Keeps every thread ↔ pull request link's host snapshot current. One sweep a minute reads
 * only the active threads that have links, groups visible links by pull request so the host
 * is asked once per PR no matter how many threads share it, and writes back only what
 * changed. Native stacks the host reports are auto-linked to the thread as `source: "stack"`.
 */
export class PullRequestSyncReactor extends Context.Service<
  PullRequestSyncReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
    /**
     * Force the next sweep to re-read this pull request, even when its snapshot is terminal or
     * repeated failures had backed it off or given it up.
     */
    readonly requestSync: (key: ThreadPullRequestKey) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PullRequestSyncReactor") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const crypto = yield* Crypto.Crypto;
  const failureStore = Option.getOrUndefined(
    yield* Effect.serviceOption(KeyValueStore.KeyValueStore),
  );
  const failureStoreLock = yield* Semaphore.make(1);

  const lastSyncedAt = new Map<string, number>();
  const requested = new Map<string, number>();
  let requestGeneration = 0;
  // Requested keys wait in `requested` for one queued sweep, so a burst of links (an agent
  // linking dozens of pull requests) is read together and shares the summary batches.
  let requestedSweepQueued = false;
  const retryStacks = new Set<string>();
  // A pull request the host cannot read (a deleted/renamed repository, a missing PR, a project
  // with no remote) used to be asked for on every sweep and after every restart forever.
  // Permanent NOT_FOUND failures are marked terminal immediately and persisted across restarts;
  // transient failures back off exponentially.
  const failures = new Map<string, FailureState>();

  if (failureStore !== undefined) {
    const raw = yield* failureStore.get(PERSISTED_FAILURES_KEY).pipe(
      Effect.catch((error) =>
        Effect.logWarning("pull request sync failure state read failed", {
          reason: failureReasonOf(error),
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (raw !== undefined) {
      const decoded = yield* Schema.decodeEffect(persistedFailureMapCodec)(raw).pipe(
        Effect.catch((error) =>
          Effect.logWarning("pull request sync failure state decode failed", {
            reason: failureReasonOf(error),
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (decoded !== undefined) {
        for (const [key, entry] of Object.entries(decoded)) {
          failures.set(key, {
            count: entry.count,
            retryAtMs: entry.permanent
              ? Number.POSITIVE_INFINITY
              : (entry.retryAtMs ?? Number.POSITIVE_INFINITY),
            persistedRetryAtMs: entry.permanent ? null : entry.retryAtMs,
            permanent: entry.permanent,
            fingerprint: entry.fingerprint,
            reason: entry.reason,
          });
        }
      }
    }
  }

  const persistFailures: Effect.Effect<void> =
    failureStore === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const payload: Record<string, PersistedFailureEntry> = {};
          for (const [key, state] of failures) {
            payload[key] = {
              count: state.count,
              retryAtMs: state.permanent ? null : state.persistedRetryAtMs,
              permanent: state.permanent,
              fingerprint: state.fingerprint,
              reason: state.reason,
            };
          }
          const encoded = yield* Schema.encodeEffect(persistedFailureMapCodec)(payload);
          yield* failureStore.set(PERSISTED_FAILURES_KEY, encoded);
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("pull request sync failure state write failed", {
              reason: failureReasonOf(error),
            }),
          ),
          failureStoreLock.withPermits(1),
        );

  const isDue = (key: string, entries: ReadonlyArray<LinkEntry>, nowMs: number): boolean => {
    if (requested.has(key) || retryStacks.has(key)) return true;
    if (entries.some((entry) => entry.link.snapshot === null)) return true;
    if (entries.every((entry) => entry.link.snapshot?.state === "merged")) return false;
    if (entries.some((entry) => entry.link.snapshot?.state === "open" && isUnsettled(entry.thread)))
      return true;
    // Closed requests can reopen on the host, including after the thread settles.
    const last = lastSyncedAt.get(key);
    return last === undefined || nowMs - last >= SLOW_SYNC_INTERVAL_MS;
  };

  const isBackedOff = (
    key: string,
    entries: ReadonlyArray<LinkEntry>,
    nowMs: number,
    onMutate: () => void,
  ): boolean => {
    const failure = failures.get(key);
    if (failure === undefined) return false;
    if (failure.fingerprint !== linkFingerprintOf(entries)) {
      failures.delete(key);
      onMutate();
      return false;
    }
    return nowMs < failure.retryAtMs;
  };

  const recordFailure = (
    key: string,
    entries: ReadonlyArray<LinkEntry>,
    nowMs: number,
    error: unknown,
    onMutate: () => void,
    fields: Record<string, unknown> = {},
    options: { readonly allowPermanentNotFound?: boolean } = {},
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const count = (failures.get(key)?.count ?? 0) + 1;
      const fingerprint = linkFingerprintOf(entries);
      const reason = failureReasonOf(error);
      const permanent = isPermanentFailure(error, {
        allowNotFound: options.allowPermanentNotFound ?? false,
      });
      onMutate();
      if (permanent || count >= MAX_CONSECUTIVE_FAILURES) {
        failures.set(key, {
          count,
          retryAtMs: Number.POSITIVE_INFINITY,
          persistedRetryAtMs: permanent ? null : nowMs + TRANSIENT_GIVE_UP_COOLDOWN_MS,
          permanent,
          fingerprint,
          reason,
        });
        return Effect.logWarning("pull request sync gave up", {
          ...fields,
          key,
          failures: count,
          permanent,
          reason,
        });
      }
      const retryAtMs = nowMs + RETRY_BASE_MS * 2 ** (count - 1);
      failures.set(key, {
        count,
        retryAtMs,
        persistedRetryAtMs: retryAtMs,
        permanent: false,
        fingerprint,
        reason,
      });
      return Effect.logWarning("pull request sync skipped", {
        ...fields,
        key,
        failures: count,
        reason,
        retryAt: DateTime.formatIso(DateTime.makeUnsafe(retryAtMs)),
      });
    });

  const logSkipped =
    (message: string, fields: Record<string, unknown>) =>
    <E>(cause: Cause.Cause<E>): Effect.Effect<void, E> =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logWarning(message, fields);

  /** `requested` reads only keys asked for through `requestSync`; `all` is the periodic pass. */
  const sweep = Effect.fn("PullRequestSyncReactor.sweep")(function* (scope: "all" | "requested") {
    const threads = yield* projections.getThreadsWithPullRequests();
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const nowIso = DateTime.formatIso(now);

    const groups = new Map<string, Array<LinkEntry>>();
    for (const thread of threads) {
      for (const link of visibleThreadPullRequests(thread.pullRequests ?? [])) {
        const key = threadPullRequestKeyOf(link);
        const entries = groups.get(key) ?? [];
        entries.push({ thread, link });
        groups.set(key, entries);
      }
    }

    let failuresChanged = false;
    const markFailuresDirty = () => {
      failuresChanged = true;
    };

    for (const key of lastSyncedAt.keys()) if (!groups.has(key)) lastSyncedAt.delete(key);
    for (const key of retryStacks) if (!groups.has(key)) retryStacks.delete(key);
    for (const key of requested.keys()) if (!groups.has(key)) requested.delete(key);
    for (const key of failures.keys()) {
      if (!groups.has(key)) {
        failures.delete(key);
        markFailuresDirty();
      }
    }

    // Layers auto-linked this sweep, so two links of one thread that share a
    // stack do not both try to add the same sibling.
    const linkedThisSweep = new Set<string>();
    const persistence = yield* Semaphore.make(1);

    const syncEntry = Effect.fn("PullRequestSyncReactor.syncEntry")(function* (
      entry: LinkEntry,
      fields: SnapshotFields,
      fetchedStack: { readonly stack: ThreadPullRequestStack | null } | null,
    ) {
      const { thread, link } = entry;
      const known = withKnownSnapshotFields(link.snapshot, fields);
      const nextStack = fetchedStack === null ? link.stack : fetchedStack.stack;
      const changed =
        link.snapshot === null ||
        !snapshotFieldsEqual(link.snapshot, known) ||
        !stacksEqual(link.stack, nextStack);
      // Persist discovered siblings before a terminal snapshot can trigger settlement.
      for (const layer of fetchedStack?.stack?.layers ?? []) {
        const layerKey = {
          host: normalizeThreadPullRequestKey(link).host,
          repository: link.repository,
          number: layer.number,
        };
        const dedupeKey = `${thread.id}:${threadPullRequestKeyOf(layerKey)}`;
        if (linkedThisSweep.has(dedupeKey)) continue;
        // Tombstones count as present: a dismissed layer is never re-added.
        if (
          (thread.pullRequests ?? []).some((existing) =>
            threadPullRequestKeysEqual(existing, layerKey),
          )
        ) {
          continue;
        }
        const url = siblingPullRequestUrl(link.url, layer.number);
        if (url === null) continue;
        const uuid = yield* crypto.randomUUIDv4;
        yield* engine.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`server:pr-stack-link:${thread.id}:${uuid}`),
          threadId: thread.id,
          ...layerKey,
          url,
          source: "stack",
        });
        linkedThisSweep.add(dedupeKey);
      }
      if (changed) {
        const uuid = yield* crypto.randomUUIDv4;
        yield* engine.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`server:pr-sync:${thread.id}:${uuid}`),
          threadId: thread.id,
          host: normalizeThreadPullRequestKey(link).host,
          repository: link.repository,
          number: link.number,
          snapshot: { ...known, syncedAt: nowIso },
          stack: nextStack,
        });
      }
    });

    const syncGroup = Effect.fn("PullRequestSyncReactor.syncGroup")(function* (
      key: string,
      entries: ReadonlyArray<LinkEntry>,
    ) {
      const first = entries[0]!;
      const ref = {
        projectId: first.thread.projectId,
        host: normalizeThreadPullRequestKey(first.link).host,
        repository: first.link.repository,
        number: first.link.number,
      };
      const generation = requested.get(key);
      if (generation !== undefined) yield* pullRequests.invalidate({ reference: ref });
      const summary = yield* pullRequests.summary(ref, { recoverTransientFailure: false });
      const fields = snapshotFieldsOf(summary);
      const needsStack =
        generation !== undefined ||
        retryStacks.has(key) ||
        entries.some(
          (entry) =>
            entry.link.snapshot === null ||
            !snapshotFieldsEqual(
              entry.link.snapshot,
              withKnownSnapshotFields(entry.link.snapshot, fields),
            ) ||
            (summary.stack !== undefined &&
              (entry.link.stack?.number ?? null) !== (summary.stack?.number ?? null)),
        );
      // A summary that says the pull request is in no stack, for links that hold none, already
      // answers what the stack read would.
      const knownUnstacked =
        summary.stack === null && entries.every((entry) => entry.link.stack === null);
      let stackError: unknown;
      const fetchedStack = !needsStack
        ? null
        : knownUnstacked
          ? { stack: null }
          : yield* pullRequests.stack(ref, { includeDetails: false }).pipe(
              Effect.map((stack) => ({
                stack: stack === null ? null : ({ kind: "native", ...stack } as const),
              })),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => {
                  stackError = Cause.squash(cause);
                  return Effect.succeed(null);
                },
              ),
            );
      if (needsStack) {
        if (fetchedStack === null) {
          retryStacks.add(key);
          return yield* recordFailure(key, entries, nowMs, stackError, markFailuresDirty, {
            read: "stack",
          });
        }
        retryStacks.delete(key);
      }
      // The host answered, so the cadence clock ticks even if a dispatch below is rejected.
      lastSyncedAt.set(key, nowMs);
      // A refresh requested while the host read was in flight belongs to the next sweep.
      if (requested.get(key) === generation) requested.delete(key);
      let entryFailure: { readonly threadId: string; readonly error: unknown } | undefined;
      yield* Effect.forEach(
        entries,
        (entry) =>
          syncEntry(entry, fields, fetchedStack).pipe(
            persistence.withPermits(1),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.sync(() => {
                  retryStacks.add(key);
                  entryFailure ??= { threadId: entry.thread.id, error: Cause.squash(cause) };
                }),
            ),
          ),
        { discard: true },
      );
      if (entryFailure === undefined) {
        if (failures.delete(key)) markFailuresDirty();
      } else {
        yield* recordFailure(key, entries, nowMs, entryFailure.error, markFailuresDirty, {
          threadId: entryFailure.threadId,
        });
      }
    });

    yield* Effect.forEach(
      groups,
      ([key, entries]) =>
        (scope === "all" || requested.has(key)) &&
        !isBackedOff(key, entries, nowMs, markFailuresDirty) &&
        isDue(key, entries, nowMs)
          ? syncGroup(key, entries).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  recordFailure(
                    key,
                    entries,
                    nowMs,
                    Cause.squash(cause),
                    markFailuresDirty,
                    {},
                    { allowPermanentNotFound: true },
                  ),
              ),
            )
          : Effect.void,
      // As wide as one batched summary read, so the sweep's reads on a host arrive together and
      // GitHub answers them in one request rather than one `gh pr view` apiece.
      { concurrency: 25, discard: true },
    );

    if (failuresChanged) yield* persistFailures;
  });

  const worker = yield* makeDrainableWorker((scope: "all" | "requested") =>
    Effect.suspend(() => {
      // Requests from here on queue another sweep; the ones already recorded are read by this.
      if (scope === "requested") requestedSweepQueued = false;
      return sweep(scope);
    }).pipe(Effect.catchCause(logSkipped("pull request sync sweep failed", {}))),
  );

  const start: PullRequestSyncReactor["Service"]["start"] = Effect.fn(
    "PullRequestSyncReactor.start",
  )(function* () {
    const events = engine.streamDomainEvents;
    yield* forkParked(
      Stream.runForEach(events, (event) =>
        event.type === "thread.pull-request-synced"
          ? Effect.forEach(
              visibleThreadPullRequests(event.payload.pullRequests ?? []).filter(
                (link) => link.snapshot === null,
              ),
              request,
              { discard: true },
            )
          : Effect.void,
      ).pipe(Effect.catchCause(logSkipped("pull request sync event stream failed", {}))),
    );
    yield* forkParked(
      Effect.gen(function* () {
        yield* worker.enqueue("all");
        yield* worker.drain;
      }).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid),
    );
  });

  // Link events re-request unsynced links on every write to their thread, so they must not
  // undo a give-up; only an explicit refresh (`requestSync`) does.
  const request = (key: ThreadPullRequestKey): Effect.Effect<void> =>
    Effect.suspend(() => {
      requested.set(threadPullRequestKeyOf(key), ++requestGeneration);
      if (requestedSweepQueued) return Effect.void;
      requestedSweepQueued = true;
      return worker.enqueue("requested");
    });

  const requestSync: PullRequestSyncReactor["Service"]["requestSync"] = (key) =>
    Effect.gen(function* () {
      if (failures.delete(threadPullRequestKeyOf(key))) yield* persistFailures;
      yield* request(key);
    });

  return { start, drain: worker.drain, requestSync } satisfies PullRequestSyncReactor["Service"];
});

export const layer = Layer.effect(PullRequestSyncReactor, make);

export const live = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layer.pipe(
      Layer.provide(
        KeyValueStore.layerFileSystem(path.join(config.stateDir, "pull-request-sync")).pipe(
          Layer.catch(() =>
            Layer.effectDiscard(
              Effect.logWarning(
                "pull request sync state directory unavailable; using memory store",
              ),
            ).pipe(Layer.provideMerge(KeyValueStore.layerMemory)),
          ),
        ),
      ),
    );
  }),
);
