import type {
  EnvironmentId,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  Project,
  ThreadId,
} from "@t3tools/contracts";
import {
  RELAY_SUMMARY_BODY_MAX_CHARS,
  RELAY_SUMMARY_TITLE_MAX_CHARS,
  RelayApi,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityState,
  type RelaySummaryAlertRequest,
} from "@t3tools/contracts/relay";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { quietWhilePutAway } from "../push/threadPutAway.ts";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { truncateAtWord } from "@t3tools/shared/String";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  normalizeRelayIssuer,
  RELAY_ACTIVITY_PUBLISH_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientError from "effect/unstable/http/HttpClientError";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpApiClient from "effect/unstable/httpapi/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { getOrCreateEnvironmentKeyPairFromSecretStore } from "../cloud/environmentKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    /** Retries a pending catch-up publish now. Call after this process links or enables publishing. */
    readonly requestCatchUp: () => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Sends an alert about the agents as a whole (the morning brief, the headline) through the
     * relay to every linked phone with notifications on. Resolves with the ids of the devices the
     * relay took it for, so the direct path can skip them. Never fails: an unlinked environment,
     * a relay too old to take summaries, or a relay error all resolve with none.
     */
    readonly sendSummary: (alert: RelaySummaryAlertRequest) => Effect.Effect<ReadonlySet<string>>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

const NO_DEVICES: ReadonlySet<string> = new Set();
const RELAY_SUMMARY_TIMEOUT = "10 seconds";

/** A relay from before summary alerts answers their route with 404. */
function isMissingRelayEndpoint(error: unknown): boolean {
  return HttpClientError.isHttpClientError(error) && error.response?.status === 404;
}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

// The filter takes loosely typed events; a turn-item payload carries both fields.
function isTurnItemPayload(
  payload: unknown,
): payload is Pick<OrchestrationV2TurnItem, "type" | "status"> {
  return (
    typeof payload === "object" && payload !== null && "type" in payload && "status" in payload
  );
}

export function shouldPublishAgentAwarenessEvent(
  event: Pick<OrchestrationV2DomainEvent, "type"> & { readonly payload?: unknown },
): boolean {
  if (
    event.type === "thread.created" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "historyOrigin" in event.payload &&
    event.payload.historyOrigin === "v1_import"
  ) {
    return false;
  }
  // projectThreadAwarenessV2 reads thread metadata, run status, pending requests,
  // and pending background work (a finished subagent, a cleared roster, or an
  // ended background item can release a held completion). Message bodies and
  // tool progress cannot change the published activity.
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    // Putting a thread away (or taking it back) changes whether phones hear about it.
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.visited":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
    case "turn-item.updated":
      return isTurnItemPayload(event.payload) && turnItemUpdateCanEndBackgroundWork(event.payload);
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

export const makeAgentAwarenessPublishWorker = Effect.fnUntraced(function* <R>(
  publish: (threadId: ThreadId) => Effect.Effect<void, never, R>,
) {
  const queued = new Set<ThreadId>();
  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(Effect.andThen(publish(threadId))),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      // Removing the ID when processing starts allows one new queue entry
      // for updates received while the current snapshot is being published.
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);
  return { enqueue, drain: worker.drain };
});

const TOMBSTONE_PUBLISH_IDENTITY = "null";

function agentAwarenessPublishIdentity(state: RelayAgentActivityState | null): string {
  if (state === null) {
    return TOMBSTONE_PUBLISH_IDENTITY;
  }
  const { updatedAt: _updatedAt, ...meaningfulState } = state;
  return JSON.stringify(meaningfulState);
}

// A thread whose last run ended longer ago than this cannot still have a live
// card on the relay that only a tombstone would clear.
const RELAY_AGENT_ACTIVITY_TOMBSTONE_WINDOW_MS = 24 * 60 * 60 * 1_000;

/**
 * Whether a thread this process has never published may still have a live
 * state on the relay, left by an earlier server process. Subagent threads never
 * project a state, and threads idle for longer than the window are long gone
 * from every card, so neither needs a tombstone.
 */
function agentAwarenessThreadMayHoldRelayState(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "createdAt" | "latestRunRequestedAt" | "latestRunStartedAt" | "latestRunCompletedAt"
  >,
  nowMs: number,
): boolean {
  if (thread.lineage.relationshipToParent === "subagent") return false;
  // updatedAt also moves for housekeeping (PR sync, start-up recovery), so the
  // run timestamps are the measure of when the agent last did anything.
  const lastActivityAt =
    thread.latestRunCompletedAt ??
    thread.latestRunStartedAt ??
    thread.latestRunRequestedAt ??
    thread.createdAt;
  return nowMs - DateTime.toEpochMillis(lastActivityAt) < RELAY_AGENT_ACTIVITY_TOMBSTONE_WINDOW_MS;
}

function resolveAgentActivityPublishingStartupState(input: {
  readonly relayConfigured: boolean;
  readonly publishEnabled: boolean;
}): "waiting-for-link" | "disabled" | "enabled" {
  if (!input.relayConfigured) {
    return "waiting-for-link";
  }
  return input.publishEnabled ? "enabled" : "disabled";
}

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  return detail ? { ...rest, detail } : rest;
}

function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}

function deliveryStats(
  deliveries: ReadonlyArray<{
    readonly ok: boolean;
    readonly queued?: boolean | undefined;
    readonly kind: string;
    readonly apnsStatus?: number | null;
    readonly apnsReason?: string | null;
  }>,
) {
  let queued = 0;
  let successful = 0;
  let failed = 0;
  const failedReasons: string[] = [];
  const kinds = new Set<string>();

  for (const delivery of deliveries) {
    kinds.add(delivery.kind);
    if (delivery.queued) {
      queued += 1;
      continue;
    }
    if (delivery.ok) {
      successful += 1;
      continue;
    }
    failed += 1;
    failedReasons.push(`${delivery.apnsStatus ?? "transport"}:${delivery.apnsReason ?? "unknown"}`);
  }

  return {
    total: deliveries.length,
    queued,
    successful,
    failed,
    kinds: [...kinds],
    failedReasons,
  };
}

function signRelayAgentActivityPublishProof(input: {
  readonly privateKey: string;
  readonly payload: RelayAgentActivityPublishProofPayload;
}) {
  return signRelayJwt({
    privateKey: input.privateKey,
    typ: RELAY_ACTIVITY_PUBLISH_TYP,
    payload: input.payload,
  });
}

const makePublishProof = Effect.fn("makePublishProof")(function* (input: {
  readonly privateKey: string;
  readonly relayIssuer: string;
  readonly environmentId: string;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    environmentId: input.environmentId as RelayAgentActivityPublishProofPayload["environmentId"],
    threadId: input.threadId,
    state: input.state,
  } satisfies RelayAgentActivityPublishProofPayload;
  return yield* signRelayAgentActivityPublishProof({ privateKey: input.privateKey, payload });
});

// Compact, log-safe view of the fields the awareness phase ladder reads.
function describeThreadShellForAwareness(
  thread: Option.Option<OrchestrationV2ThreadShell>,
): Record<string, unknown> {
  if (Option.isNone(thread)) {
    return { found: false };
  }
  const shell = thread.value;
  return {
    found: true,
    status: shell.status,
    activityRunStatus: shell.activityRunStatus ?? null,
    activeRunId: shell.activeRunId ?? null,
    latestRunId: shell.latestRunId ?? null,
    pendingRuntimeRequestKind: shell.pendingRuntimeRequest?.kind ?? null,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
  };
}

function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly thread: Option.Option<OrchestrationV2ThreadShell>;
  readonly project: Option.Option<Pick<Project, "title">>;
  readonly projectIsScratch?: boolean;
  /** Omitted in tests that do not exercise put-away threads. */
  readonly nowMs?: number;
}): {
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState | null;
  readonly reason: "snapshot" | "thread-not-found" | "project-not-found" | "put-away";
} {
  if (Option.isNone(input.thread)) {
    return {
      projectId: null,
      state: null,
      reason: "thread-not-found",
    };
  }
  if (Option.isNone(input.project)) {
    return {
      projectId: input.thread.value.projectId,
      state: null,
      reason: "project-not-found",
    };
  }
  const state = sanitizeRelayAgentActivityState(
    projectThreadAwarenessV2({
      environmentId: input.environmentId,
      project: input.project.value,
      thread: input.thread.value,
      ...(input.projectIsScratch === undefined ? {} : { projectIsScratch: input.projectIsScratch }),
    }),
  );
  // A settled or snoozed thread leaves the relay (no alerts, off the Live Activity) until it
  // asks something or is taken back; a later publish restores it.
  if (
    state !== null &&
    input.nowMs !== undefined &&
    quietWhilePutAway(input.thread.value, state.phase, input.nowMs)
  ) {
    return { projectId: input.thread.value.projectId, state: null, reason: "put-away" };
  }
  return { projectId: input.thread.value.projectId, state, reason: "snapshot" };
}

function terminalWorkSinceStart(thread: OrchestrationV2ThreadShell, startedAt: number): boolean {
  return (
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) > startedAt
  );
}

export function resolveAgentAwarenessRelayActiveThreadIds(input: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
}): ReadonlyArray<ThreadId> {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  return input.threads
    .filter((thread) => {
      const project = projectById.get(thread.projectId);
      if (!project) {
        return false;
      }
      const state = projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project,
        thread,
      });
      return (
        state !== null &&
        (state.phase !== "completed" && state.phase !== "failed"
          ? true
          : terminalWorkSinceStart(thread, input.startedAt))
      );
    })
    .map((thread) => thread.id);
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const crypto = yield* Crypto.Crypto;
  const fetch = yield* FetchHttpClient.Fetch;
  const scope = yield* Effect.scope;
  const cloudLinkKeyPair = yield* getOrCreateEnvironmentKeyPairFromSecretStore(secrets);
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const activeSnapshotPublishedRef = yield* Ref.make(false);
  // Holds at most one pending wake, so a burst of requests costs one retry.
  const catchUpRequests = yield* Queue.dropping<void>(1);
  const publishedStateByThreadRef = yield* Ref.make(new Map<ThreadId, string>());

  const readSecretString = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );

  const readRelayConfig = Effect.gen(function* () {
    const [url, issuer, environmentCredential] = yield* Effect.all([
      readSecretString(RELAY_URL_SECRET),
      readSecretString(RELAY_ISSUER_SECRET),
      readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    ]);
    return url && environmentCredential
      ? { url, issuer: issuer ?? url, environmentCredential }
      : null;
  });

  const readPublishAgentActivityEnabled = readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET).pipe(
    Effect.map(isAgentActivityPublishingEnabledValue),
  );

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.make(RelayApi, {
      baseUrl: relayConfig.url,
      transformClient: relayEnvironmentClient(relayConfig.environmentCredential),
    }).pipe(Effect.provide(FetchHttpClient.layer));

  let cachedRelayClient: Effect.Success<ReturnType<typeof makeRelayClient>> | undefined;
  let publishedRelayConfig: NonNullable<Effect.Success<typeof readRelayConfig>> | undefined;

  // Deadlines for publishes that need confirmation (tombstones and
  // first-state completions). The confirming publish is re-enqueued through
  // the same drainable worker as every other publish, so a confirmed
  // tombstone can never race an in-flight live update; a recovered state
  // clears the deadline. Assigned after the worker exists.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  let schedulePublishConfirm: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const publishRetries = new Map<
    ThreadId,
    { readonly attempts: number; timer: Fiber.Fiber<void> | undefined }
  >();
  const cancelPublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    publishRetries.delete(threadId);
    if (retry?.timer !== undefined) yield* Fiber.interrupt(retry.timer);
  });
  const cancelPublishRetries = Effect.suspend(() =>
    Effect.forEach([...publishRetries.keys()], cancelPublishRetry, { discard: true }),
  );
  let schedulePublishRetry: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const resetPublishedConnection = Effect.gen(function* () {
    publishedRelayConfig = undefined;
    cachedRelayClient = undefined;
    publishConfirmDeadlines.clear();
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  const publishThreadUnsafe = Effect.fn("publishThreadUnsafe")(function* (threadId: ThreadId) {
    const publishAgentActivity = yield* readPublishAgentActivityEnabled;
    if (!publishAgentActivity) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; publication disabled", {
        threadId,
      });
      return;
    }
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; relay link credentials unavailable", {
        threadId,
      });
      return;
    }
    if (
      publishedRelayConfig?.url !== relayConfig.url ||
      publishedRelayConfig.issuer !== relayConfig.issuer ||
      publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
    ) {
      yield* resetPublishedConnection;
      publishedRelayConfig = relayConfig;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    const publishState = (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly reason: string;
    }) =>
      Effect.gen(function* () {
        if (cachedRelayClient === undefined) {
          cachedRelayClient = yield* makeRelayClient(relayConfig);
        }
        const relayClient = cachedRelayClient;
        const proof = yield* makePublishProof({
          privateKey: cloudLinkKeyPair.privateKey,
          relayIssuer: relayConfig.issuer,
          environmentId,
          threadId,
          state: input.state,
          jti: yield* crypto.randomUUIDv4,
        });

        yield* Effect.logDebug("publishing agent activity for thread", {
          environmentId,
          threadId,
          projectId: input.projectId,
          statePhase: input.state?.phase ?? null,
          hasState: input.state !== null,
          reason: input.reason,
        });

        const response = yield* relayClient.server.publishAgentActivity({
          params: {
            environmentId,
            threadId,
          },
          payload: {
            state: input.state,
            proof,
          },
        });

        yield* Effect.logDebug("agent activity publish completed", {
          environmentId,
          threadId,
          ok: response.ok,
          deliveries: deliveryStats(response.deliveries),
        });
      });

    // Per-thread shell read: this publish runs for every activity-relevant
    // domain event, so materializing the full shell here would make the cost
    // of one thread's activity proportional to how many threads exist.
    const threadShell = yield* threads.getThreadShell(threadId);
    const thread =
      threadShell === null || threadShell.archivedAt !== null
        ? Option.none<OrchestrationV2ThreadShell>()
        : Option.some(threadShell);
    const lastPublishedIdentity = (yield* Ref.get(publishedStateByThreadRef)).get(threadId);
    // A remembered tombstone counts as no live publication: the relay holds
    // nothing for the thread, exactly as if it had never been published.
    const hasLivePublication =
      lastPublishedIdentity !== undefined && lastPublishedIdentity !== TOMBSTONE_PUBLISH_IDENTITY;
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    // Phase depends solely on the thread shell; avoid looking up the project
    // shell or checking scratch workspace paths when this thread will stay quiet.
    if (Option.isSome(thread) && !hasLivePublication) {
      const preState = projectThreadAwarenessV2({
        environmentId,
        project: { title: "" },
        thread: thread.value,
      });
      if (preState !== null && quietWhilePutAway(thread.value, preState.phase, nowMs)) {
        return;
      }
      if (
        (preState?.phase === "completed" || preState?.phase === "failed") &&
        !terminalWorkSinceStart(thread.value, startedAt)
      ) {
        return;
      }
      if (
        preState === null &&
        lastPublishedIdentity === undefined &&
        !agentAwarenessThreadMayHoldRelayState(thread.value, nowMs)
      ) {
        publishConfirmDeadlines.delete(threadId);
        yield* Effect.logDebug("agent activity publish skipped; thread has nothing on the relay", {
          environmentId,
          threadId,
          reason: "snapshot",
        });
        return;
      }
    }
    const project = Option.isSome(thread)
      ? yield* projects.getShell(thread.value.projectId)
      : Option.none<Pick<Project, "title" | "workspaceRoot">>();
    const projectIsScratch = Option.isSome(project)
      ? yield* managedFolders.isScratchWorkspace(project.value.workspaceRoot)
      : false;
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      threadId,
      thread,
      project,
      projectIsScratch,
      nowMs,
    });
    const publishIdentity = agentAwarenessPublishIdentity(snapshot.state);
    // The relay holds nothing for this put-away thread; there is nothing to take back.
    // Settling many old threads at once must not send a tombstone for each.
    if (snapshot.reason === "put-away" && !hasLivePublication) return;
    if (
      (snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed") &&
      !hasLivePublication
    ) {
      // Startup has no publish history. Only work from this server process may
      // produce an initial terminal alert; historical threads remain quiet.
      if (Option.isNone(thread) || !terminalWorkSinceStart(thread.value, startedAt)) return;
    }
    if (lastPublishedIdentity === publishIdentity) {
      // The projection is back at (or never left) the last published state, so
      // any pending deferred confirmation is moot. Leaving the deadline in
      // place would let a much later transient null find it already expired
      // and publish a tombstone immediately, skipping the deferral window.
      publishConfirmDeadlines.delete(threadId);
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return;
    }
    if (
      snapshot.state === null &&
      lastPublishedIdentity === undefined &&
      threadShell !== null &&
      !agentAwarenessThreadMayHoldRelayState(threadShell, nowMs)
    ) {
      // Finished helper threads and long-idle threads still see housekeeping
      // events (PR sync, recovery). Tombstoning them on each one only spends
      // relay requests, and retries, on cards that do not exist.
      publishConfirmDeadlines.delete(threadId);
      yield* Effect.logDebug("agent activity publish skipped; thread has nothing on the relay", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return;
    }

    // Two projections need confirmation before publishing, because both can
    // appear transiently while the projector is mid-write and publishing them
    // immediately is destructive or noisy:
    // - null (tombstone) while the previous published state was live: deletes
    //   the thread from every armed card mid-conversation.
    // - completed as the thread's FIRST published state: sessions boot at
    //   "ready" before their first turn, which projects as completed for an
    //   instant and sends a spurious Done notification at thread birth.
    // Defer, schedule a re-publish through the ordinary worker queue, and
    // only publish if the projection still holds when it drains.
    const requiresConfirmation =
      snapshot.state === null || (snapshot.state.phase === "completed" && !hasLivePublication);
    if (requiresConfirmation) {
      const deadline = publishConfirmDeadlines.get(threadId);
      if (deadline === undefined) {
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Effect.logDebug("agent activity publish deferred pending confirmation", {
          environmentId,
          threadId,
          reason: snapshot.reason,
          statePhase: snapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
        yield* schedulePublishConfirm(threadId);
        return;
      }
      if (nowMs < deadline) {
        return;
      }
      yield* Effect.logDebug("agent activity deferred publish confirmed", {
        environmentId,
        threadId,
        reason: snapshot.reason,
        statePhase: snapshot.state?.phase ?? null,
        shell: describeThreadShellForAwareness(thread),
      });
    } else {
      publishConfirmDeadlines.delete(threadId);
    }

    if (snapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (snapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: snapshot.projectId,
      });
    }

    yield* publishState({
      projectId: snapshot.projectId,
      state: snapshot.state,
      reason: snapshot.reason,
    });
    publishConfirmDeadlines.delete(threadId);
    // Tombstones are remembered too, so a thread that stays idle is not
    // tombstoned again on every later event.
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
      new Map(publishedStates).set(threadId, publishIdentity),
    );
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    yield* publishThreadUnsafe(threadId).pipe(
      Effect.tap(() => cancelPublishRetry(threadId)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return Effect.logWarning("agent activity publish failed", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(schedulePublishRetry(threadId)));
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread"),
      withRelayClientTracing,
    );
  });

  const worker = yield* makeAgentAwarenessPublishWorker(processThreadPublish);
  const enqueueThreadPublish = (threadId: ThreadId) =>
    cancelPublishRetry(threadId).pipe(Effect.andThen(worker.enqueue(threadId)));
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    enqueueThreadPublish(threadId).pipe(Effect.andThen(worker.drain));

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const delayMs = RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts];
    if (delayMs === undefined) {
      // Keep the exhausted budget until fresh activity or a successful publish
      // clears it; an old confirmation timer must not start another retry series.
      yield* Effect.logWarning("agent activity publish retry budget exhausted", { threadId });
      return;
    }
    const retry = {
      attempts: attempts + 1,
      timer: undefined as Fiber.Fiber<void> | undefined,
    };
    publishRetries.set(threadId, retry);
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (publishRetries.get(threadId) !== retry) return Effect.void;
          retry.timer = undefined;
          return worker.enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (publishRetries.get(threadId) !== retry) {
      yield* Fiber.interrupt(timer);
    } else {
      retry.timer = timer;
    }
  });

  // Publishes the active threads once. Returns why it did not, so the retry
  // knows whether it is waiting on a link or on the publish setting.
  const publishActiveThreadsUnsafe = Effect.gen(function* () {
    // One secret read settles the common never-linked case; the full link
    // config is read only once publishing is on.
    const relayUrl = yield* readSecretString(RELAY_URL_SECRET).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!relayUrl) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const publishAgentActivity = yield* readPublishAgentActivityEnabled.pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!publishAgentActivity) {
      yield* Effect.logDebug("agent activity snapshot skipped; publication disabled");
      return "disabled" as const;
    }
    const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
    if (!relayConfig) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const [projectShells, shellSnapshot] = yield* Effect.all([
      projects.listShells(),
      threads.getShellSnapshot({ location: "active" }),
    ]);
    const activeThreadIds = resolveAgentAwarenessRelayActiveThreadIds({
      environmentId,
      startedAt,
      projects: projectShells,
      threads: shellSnapshot.threads,
    });
    if (activeThreadIds.length === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: activeThreadIds.length,
    });
    yield* Effect.forEach(activeThreadIds, enqueueThreadPublish, { discard: true });
    yield* worker.drain;
    return "published" as const;
  });

  // Publishes the catch-up snapshot of active threads once the environment is
  // linked and publishing is enabled. Many environments never link, so while
  // unlinked the retry backs off from 5 s to 60 s. Only this process writes
  // the link, and it calls `requestCatchUp`, which ends the wait early. A
  // linked environment keeps the 5 s retry, because `t3 connect publish` can
  // turn publishing on from another process.
  const publishActiveThreadsOnceWhenConfigured = (logEnabledWhenReady: boolean) =>
    Effect.gen(function* () {
      let unlinkedRetryDelayMs = 5_000;
      while (!(yield* Ref.get(activeSnapshotPublishedRef))) {
        const result = yield* publishActiveThreadsUnsafe.pipe(
          Effect.orElseSucceed(() => "failed" as const),
        );
        if (result === "published") {
          yield* Ref.set(activeSnapshotPublishedRef, true);
          if (logEnabledWhenReady) {
            const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
            yield* Effect.logInfo("agent activity publishing enabled after link reconciliation", {
              relayUrl: relayConfig?.url,
            });
          }
          return;
        }
        const retryDelayMs = result === "unlinked" ? unlinkedRetryDelayMs : 5_000;
        yield* Effect.race(Effect.sleep(retryDelayMs), Queue.take(catchUpRequests));
        if (result === "unlinked") {
          unlinkedRetryDelayMs = Math.min(unlinkedRetryDelayMs * 2, 60_000);
        }
      }
    });

  schedulePublishConfirm = (threadId) =>
    Effect.forkIn(
      Effect.sleep("5 seconds").pipe(
        Effect.andThen(worker.enqueue(threadId)),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);

  const start: AgentAwarenessRelay["Service"]["start"] = Effect.fn("AgentAwarenessRelay.start")(
    function* () {
      const [relayConfig, publishEnabled] = yield* Effect.all([
        readRelayConfig.pipe(Effect.orElseSucceed(() => null)),
        readPublishAgentActivityEnabled.pipe(Effect.orElseSucceed(() => false)),
      ]);
      const startupState = resolveAgentActivityPublishingStartupState({
        relayConfigured: relayConfig !== null,
        publishEnabled,
      });
      switch (startupState) {
        case "waiting-for-link":
          yield* Effect.logInfo(
            "agent activity publishing standby; waiting for CodeWrench Connect link reconciliation",
          );
          break;
        case "disabled":
          yield* Effect.logInfo(
            "agent activity publishing disabled by CodeWrench Connect configuration",
          );
          break;
        case "enabled":
          yield* Effect.logInfo("agent activity publishing enabled", {
            relayUrl: relayConfig?.url,
          });
          break;
      }
      yield* forkParked(
        Effect.sleep("1 second").pipe(
          Effect.andThen(publishActiveThreadsOnceWhenConfigured(startupState !== "enabled")),
        ),
      );
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, (event) => {
          const threadId = eventThreadId(event);
          if (!shouldPublishAgentAwarenessEvent(event)) {
            return Effect.void;
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
    },
  );

  // Rare (a brief a day, a headline now and then), so each send makes its own client rather
  // than sharing the publish worker's cached one and its reset rules.
  const sendSummary: AgentAwarenessRelay["Service"]["sendSummary"] = (alert) =>
    Effect.gen(function* () {
      // The same switch that keeps thread activity on this machine keeps summaries here too.
      if (!(yield* readPublishAgentActivityEnabled)) return NO_DEVICES;
      const relayConfig = yield* readRelayConfig;
      if (!relayConfig) return NO_DEVICES;
      const environmentId = yield* serverEnvironment.getEnvironmentId;
      const relayClient = yield* makeRelayClient(relayConfig);
      const response = yield* relayClient.server
        .publishSummaryAlert({
          params: { environmentId },
          // A long brief goes out shortened rather than rejected by the relay's limits.
          payload: {
            ...alert,
            title: truncateAtWord(alert.title, RELAY_SUMMARY_TITLE_MAX_CHARS),
            body: truncateAtWord(alert.body, RELAY_SUMMARY_BODY_MAX_CHARS),
          },
        })
        .pipe(
          Effect.timeout(RELAY_SUMMARY_TIMEOUT),
          // This runs on the caller's fiber, not the publish worker's: keep this service's fetch.
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
      yield* Effect.logDebug("summary alert sent through the relay", {
        environmentId,
        collapseId: alert.collapseId,
        deliveries: deliveryStats(response.deliveries),
      });
      const reached: ReadonlySet<string> = new Set(
        response.deliveries.filter((delivery) => delivery.ok).map((delivery) => delivery.deviceId),
      );
      return reached;
    }).pipe(
      Effect.orDie,
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        const log = isMissingRelayEndpoint(Cause.squash(cause))
          ? Effect.logDebug("summary alert skipped; this relay does not take summary alerts yet")
          : Effect.logWarning("summary alert could not be sent through the relay", {
              cause: Cause.pretty(cause),
            });
        return log.pipe(Effect.as(NO_DEVICES));
      }),
      Effect.withSpan("AgentAwarenessRelay.sendSummary"),
      withRelayClientTracing,
    );

  return AgentAwarenessRelay.of({
    publishThread,
    drain: worker.drain,
    requestCatchUp: () => Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid),
    start,
    sendSummary,
  });
});

export const layer = Layer.effect(AgentAwarenessRelay, make);
