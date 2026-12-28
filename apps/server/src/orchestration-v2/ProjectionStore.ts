import {
  agentGoalTaskId,
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  resolveMessagePresentation,
  type OrchestrationV2MessagePresentation,
} from "@t3tools/contracts";
import { isAutomationThread } from "@t3tools/shared/threadOrigin";
import { hydrateContextHandoffFromPrior } from "./EventPayloadBounds.ts";
import {
  latestRootProviderFailure,
  latestUnheldRun,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "@t3tools/shared/threadPullRequests";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2RemovedSettledShellSummary,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  PlanId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import {
  AGENT_REPLY_MESSAGE_ID_PREFIX,
  OrchestrationV2AppThreadJson as OrchestrationV2AppThreadJsonSchema,
  OrchestrationV2CheckpointJson as OrchestrationV2CheckpointJsonSchema,
  OrchestrationV2CheckpointScopeJson as OrchestrationV2CheckpointScopeJsonSchema,
  OrchestrationV2ContextHandoffJson as OrchestrationV2ContextHandoffJsonSchema,
  OrchestrationV2ContextTransferJson as OrchestrationV2ContextTransferJsonSchema,
  OrchestrationV2ConversationMessageJson as OrchestrationV2ConversationMessageJsonSchema,
  OrchestrationV2ExecutionNodeJson as OrchestrationV2ExecutionNodeJsonSchema,
  OrchestrationV2PlanArtifact as OrchestrationV2PlanArtifactSchema,
  OrchestrationV2ProviderSessionJson as OrchestrationV2ProviderSessionJsonSchema,
  OrchestrationV2ProviderThreadJson as OrchestrationV2ProviderThreadJsonSchema,
  OrchestrationV2ProviderTurnJson as OrchestrationV2ProviderTurnJsonSchema,
  OrchestrationV2RunAttemptJson as OrchestrationV2RunAttemptJsonSchema,
  OrchestrationV2RunJson as OrchestrationV2RunJsonSchema,
  OrchestrationV2RuntimeRequestJson as OrchestrationV2RuntimeRequestJsonSchema,
  OrchestrationV2SubagentJson as OrchestrationV2SubagentJsonSchema,
  OrchestrationV2TurnItemJson as OrchestrationV2TurnItemJsonSchema,
  MessageId,
  RunId,
  CheckpointScopeId,
  ThreadId,
  TurnItemId,
  NodeId,
} from "@t3tools/contracts";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2SupersededInterrupt,
  isOrchestrationV2TurnItemVisible,
} from "@t3tools/shared/orchestrationV2Timeline";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

import { REPLY_FOLD_LOOKAHEAD_RUNS, resolveReplyLabels, type ReplyRun } from "./ReplySurfacing.ts";
import { withoutInheritedPullRequests } from "./SubagentProjection.ts";
import {
  isThreadHistoryUserTurn,
  isThreadHistoryTurnStart,
  THREAD_HISTORY_MAX_RAW_TURNS,
} from "./threadHistoryPaging.ts";

export class ProjectionStoreApplyEventError extends Schema.TaggedError<ProjectionStoreApplyEventError>()(
  "ProjectionStoreApplyEventError",
  {
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to apply orchestration projection event ${this.eventType}.`;
  }
}

export class ProjectionStoreSetupError extends Schema.TaggedError<ProjectionStoreSetupError>()(
  "ProjectionStoreSetupError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to initialize orchestration projection store.";
  }
}

export class ProjectionStoreThreadNotFoundError extends Schema.TaggedError<ProjectionStoreThreadNotFoundError>()(
  "ProjectionStoreThreadNotFoundError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `No orchestration projection exists for thread ${this.threadId}.`;
  }
}

export class ProjectionStoreReadError extends Schema.TaggedError<ProjectionStoreReadError>()(
  "ProjectionStoreReadError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read orchestration projection for thread ${this.threadId}.`;
  }
}

export const ProjectionStoreV2Error = Schema.Union([
  ProjectionStoreSetupError,
  ProjectionStoreApplyEventError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
]);
export type ProjectionStoreV2Error = typeof ProjectionStoreV2Error.Type;

export type ProjectionRecoveryKind =
  | "queued-runs"
  /** Threads whose latest started run a release owner stopped for a server restart. */
  | "restart-stopped"
  | "runtime"
  /** Runtime recovery for startup/shutdown reconciliation: active work plus one representative thread per non-stopped provider session. */
  | "runtime-reconcile"
  /** Active runtime work only (excludes idle threads bound solely to a non-stopped shared provider session). */
  | "runtime-active"
  | "subagent-results"
  | "delegated-completions";

/** Persisted state needed for limit recovery, without transcript or fork history. */
export type ProjectionLimitRecoveryCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "status"
  | "lastErrorClass"
  | "latestRunId"
  | "usageLimitResetAt"
  | "archivedAt"
  | "settledOverride"
  | "pendingRuntimeRequest"
  | "latestRunCompletedAt"
  | "updatedAt"
  | "limitRecovery"
  | "snoozedUntil"
  | "modelSelection"
> &
  Partial<Pick<OrchestrationV2ThreadShell, "lineage" | "origin" | "createdBy" | "creationSource">>;

/** The thread fields pull request sync reads, for a thread with at least one link. */
export type ProjectionThreadPullRequests = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "settledOverride" | "settledAt" | "pullRequests"
>;

/** Thread activity needed by settlement, without transcript or fork history. */
export type ProjectionSettlementCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "branch"
  | "worktreePath"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "createdAt"
  | "updatedAt"
  | "archivedAt"
  | "settledOverride"
  | "pinnedAt"
  | "autoSettleDisabledAt"
  | "snoozedUntil"
  | "snoozedAt"
  | "latestRunId"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestUserMessageAt"
  | "status"
  | "activityRunStartedAt"
  | "activityRunStatus"
  | "activityRunHoldReason"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "origin"
>;

/** A settled thread the automatic archive rule may put away. */
export type ProjectionArchiveCandidate = ProjectionSettlementCandidate &
  Pick<OrchestrationV2ThreadShell, "settledAt">;

const ProjectionCheckpointContext = Schema.Struct({
  runs: Schema.Array(
    OrchestrationV2RunJsonSchema.mapFields(({ id, ordinal, status }) => ({ id, ordinal, status })),
  ),
  checkpointScopes: Schema.Array(
    OrchestrationV2CheckpointScopeJsonSchema.mapFields(({ id, runId, kind, cwd }) => ({
      id,
      runId,
      kind,
      cwd,
    })),
  ),
  checkpoints: Schema.Array(
    OrchestrationV2CheckpointJsonSchema.mapFields(
      ({ scopeId, runId, appRunOrdinal, status, ref }) => ({
        scopeId,
        runId,
        appRunOrdinal,
        status,
        ref,
      }),
    ),
  ),
});
export type ProjectionCheckpointContext = typeof ProjectionCheckpointContext.Type;
const decodeCheckpointContext = Schema.decodeUnknownEffect(ProjectionCheckpointContext);

/** Durable capture targets, without transcript or checkpoint file payloads. */
export interface ProjectionCheckpointCaptureContext {
  readonly run: OrchestrationV2Run | undefined;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  readonly readyCheckpointOrdinals: ReadonlyArray<number>;
}

/** Exact durable targets used by interrupt, restart, and steering effects. */
export interface ProjectionProviderControlContext {
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] | undefined;
  readonly providerTurn: OrchestrationV2ProviderTurn | undefined;
  readonly attempt: OrchestrationV2ThreadProjection["attempts"][number] | undefined;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  readonly run: OrchestrationV2Run | undefined;
}

export interface ProjectionProviderControlTarget {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId?: RunAttemptId;
  readonly messageId?: MessageId;
}

export type ProjectionRuntimeRecoveryState = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "attempts"
  | "nodes"
  | "subagents"
  | "providerSessions"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "messages"
  | "turnItems"
>;

export type ProjectionPendingUserInputs = Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "nodes" | "turnItems"
>;

export type ProjectionThreadProviderContext = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerSessions" | "providerThreads"
>;
export interface ProjectionOtherThreadWorkspacePaths {
  readonly paths: ReadonlyArray<string>;
  readonly rootProjectIds: ReadonlyArray<ProjectId>;
}

export interface ProjectionRuntimeResponseContext {
  readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined;
  readonly node: OrchestrationV2ThreadProjection["nodes"][number] | undefined;
  readonly item: OrchestrationV2ThreadProjection["turnItems"][number] | undefined;
  readonly session: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
}

export interface ProjectionRecordFilter {
  readonly messageRoles?: ReadonlyArray<OrchestrationV2ConversationMessage["role"]>;
  readonly turnItemRunId?: RunId;
  readonly messageIds?: ReadonlyArray<MessageId>;
  readonly messageRunIds?: ReadonlyArray<RunId>;
  readonly messageTailLimit?: number;
  readonly messageUserTailLimit?: number;
  readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
  readonly runIds?: ReadonlyArray<RunId>;
  readonly nodeIds?: ReadonlyArray<NodeId>;
  readonly nodeRunIds?: ReadonlyArray<RunId>;
  readonly nodeStatuses?: ReadonlyArray<OrchestrationV2ExecutionNode["status"]>;
  readonly turnItemTypes?: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly turnItemStatuses?: ReadonlyArray<OrchestrationV2TurnItem["status"]>;
}
export type ProjectionRecordField = Exclude<
  keyof OrchestrationV2ThreadProjection,
  "thread" | "updatedAt" | "visibleTurnItems"
>;
export type ProjectionRecords<K extends ProjectionRecordField> = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | K
>;

export interface ProjectionTimelinePageOptions {
  readonly afterPosition?: number;
  readonly itemId?: TurnItemId;
  readonly view?: "messages" | "activity";
  readonly limit: number;
  /** Check each fork source before including its history in counts, positions and page payloads. */
  readonly canReadSource?: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Return the last `limit` matching items instead of the first. */
  readonly latest?: boolean;
}
export interface ProjectionTimelinePage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly totalItems: number;
  readonly hasMore: boolean;
}

export interface ProjectionStoreV2Shape {
  readonly getThreadAttachmentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionStoreV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, ProjectionStoreV2Error>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getNextTurnItemOrdinal: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ProjectionStoreV2Error>;

  readonly apply: (
    event: OrchestrationV2DomainEvent,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  /**
   * `unsettledOnly` skips settled threads. Background sweeps use it, and so do
   * clients that load settled threads only when they show them (the phone).
   */
  readonly getShellSnapshot: (options?: {
    readonly location?: "active" | "archive";
    readonly unsettledOnly?: boolean;
    readonly projectId?: ProjectId;
  }) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>;
  /** Count non-deleted threads directly without building or warming the shell cache. */
  readonly countThreads: () => Effect.Effect<number, ProjectionStoreV2Error>;
  /** List non-deleted thread IDs (active + archived) belonging to one project. */
  readonly listProjectThreadIds: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, ProjectionStoreV2Error>;
  readonly getThreadShells: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, OrchestrationV2ThreadShell | null>,
    ProjectionStoreV2Error
  >;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>;
  readonly getLimitRecoveryCandidates: (options: {
    readonly now: DateTime.Utc;
    readonly autoResume: boolean;
    readonly snooze: boolean;
    /** Also return threads already waiting for their reset, so a later sweep can still move them. */
    readonly failover?: boolean;
    /**
     * Provider instances whose quota cleared early (e.g. reset credit redeemed or fresh usage
     * measurement lifted the hold), so armed threads waiting on them can resume before `resetAt`.
     */
    readonly clearedInstanceIds?: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<ProjectionLimitRecoveryCandidate>, ProjectionStoreV2Error>;
  /** Active (`preparing`, `starting`, `running`) run counts grouped by provider instance id. */
  readonly getActiveRunCountsByProviderInstanceId: () => Effect.Effect<
    ReadonlyMap<string, number>,
    ProjectionStoreV2Error
  >;
  /** Every candidate, or only `threadId` when a sweep checks one thread. */
  readonly getSettlementCandidates: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionSettlementCandidate>, ProjectionStoreV2Error>;
  /**
   * Settled, unpinned threads an agent or the server created that have no run,
   * request or queued message left and are not a schedule's thread.
   */
  readonly getArchiveCandidates: (
    settledBefore?: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<ProjectionArchiveCandidate>, ProjectionStoreV2Error>;
  /**
   * Unarchived descendants of `threadId` still carrying a copy of the pin it
   * had at `pinnedAt`. Children used to copy their parent's pin.
   */
  readonly getInheritedPinThreadIds: (
    threadId: ThreadId,
    pinnedAt: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /**
   * Active (not deleted, not archived) threads with at least one pull request
   * link, in shell snapshot order. Skips run, message and item reads.
   */
  readonly getThreadsWithPullRequests: () => Effect.Effect<
    ReadonlyArray<ProjectionThreadPullRequests>,
    ProjectionStoreV2Error
  >;
  readonly getTurnStartContext: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "messages"
      | "checkpointScopes"
      | "contextHandoffs"
      | "contextTransfers"
      | "turnItems"
    > & { readonly hasConversation: boolean },
    ProjectionStoreV2Error
  >;
  readonly getTurnStartHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly getRuntimeRecoveryProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRuntimeRecoveryState, ProjectionStoreV2Error>;
  readonly getPendingNativeUserInputs: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<ProjectionPendingUserInputs, ProjectionStoreV2Error>;
  readonly getPlan: (
    threadId: ThreadId,
    planId: PlanId,
  ) => Effect.Effect<OrchestrationV2PlanArtifact | undefined, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest: (
    threadId: ThreadId,
    requestId: TurnItemId,
    resultId: TurnItemId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getRuntimeRequest: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<
    OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined,
    ProjectionStoreV2Error
  >;
  readonly getProviderControlContext: (
    threadId: ThreadId,
    target: ProjectionProviderControlTarget,
  ) => Effect.Effect<ProjectionProviderControlContext, ProjectionStoreV2Error>;
  readonly getRunningTurnContext: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<ProjectionProviderControlContext, "run" | "providerThread" | "providerTurn">,
    ProjectionStoreV2Error
  >;
  readonly getThreadProviderContext: (
    threadId: ThreadId,
    targetInstanceId?: ProviderInstanceId,
  ) => Effect.Effect<ProjectionThreadProviderContext, ProjectionStoreV2Error>;
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, ProjectionStoreV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, ProjectionStoreV2Error>;
  readonly listOtherThreadWorkspacePaths?: (
    excludeThreadId: ThreadId,
  ) => Effect.Effect<ProjectionOtherThreadWorkspacePaths, ProjectionStoreV2Error>;
  readonly getCheckpointCaptureContext: (
    threadId: ThreadId,
    target: { readonly runId: RunId; readonly scopeId: CheckpointScopeId },
  ) => Effect.Effect<ProjectionCheckpointCaptureContext, ProjectionStoreV2Error>;
  readonly getRunPresentation: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2MessagePresentation, ProjectionStoreV2Error>;
  /** Labels for the last reply of each ended run; empty on subagent threads. */
  readonly getReplyLabels: (
    threadId: ThreadId,
    runIds: ReadonlyArray<RunId>,
  ) => Effect.Effect<
    ReadonlyMap<string, OrchestrationV2MessagePresentation>,
    ProjectionStoreV2Error
  >;
  readonly getRunMessage: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, ProjectionStoreV2Error>;
  readonly canStartQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getRecoveryThreadIds: (
    kind: ProjectionRecoveryKind,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly getUnreadableThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: {
      /** Row fallback for histories without turn starts. */
      readonly rowLimit: number;
      /** User-turn window, with extra anchors for the inclusive cursor and has-more check. */
      readonly userTurnLimit?: number | undefined;
      readonly anchorItemId?: TurnItemId | undefined;
      readonly anchorThreadId?: ThreadId | undefined;
      readonly requiredRunId?: RunId | undefined;
      /**
       * Stored-byte cap on the newest rows, set by cold opens and history pages.
       * The newest row is always admitted; one proof row past the cap tells the
       * selector that older history exists.
       */
      readonly byteBudget?: number | undefined;
    },
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
      /** True when `byteBudget` cut the window; the oldest visible row is then the proof row. */
      readonly windowTruncated: boolean;
    },
    ProjectionStoreV2Error
  >;
}

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "t3/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

function needsRecovery(
  projection: OrchestrationV2ThreadProjection,
  kind: ProjectionRecoveryKind,
): boolean {
  if (projection.thread.deletedAt !== null) return false;
  switch (kind) {
    case "queued-runs":
      return (
        projection.thread.archivedAt === null &&
        projection.runs.some((run) => run.status === "queued") &&
        !projection.runs.some((run) =>
          ["preparing", "starting", "running", "waiting"].includes(run.status),
        )
      );
    case "restart-stopped": {
      if (projection.thread.archivedAt !== null) return false;
      const latest = projection.runs
        .filter((run) => run.status !== "queued")
        .reduce<OrchestrationV2ThreadProjection["runs"][number] | undefined>(
          (found, run) => (found === undefined || run.ordinal > found.ordinal ? run : found),
          undefined,
        );
      return (
        latest?.status === "interrupted" &&
        projection.turnItems.some(
          (item) =>
            item.runId === latest.id &&
            item.type === "run_interrupt_request" &&
            item.forServerRestart === true,
        )
      );
    }
    case "delegated-completions":
      return projection.runs.some(
        (run) =>
          run.delegatedCompletion?.delivery != null ||
          (run.delegatedCompletion?.pendingFollowups?.length ?? 0) > 0,
      );
    case "subagent-results": {
      const parentThreadId = projection.thread.lineage.parentThreadId;
      return (
        projection.thread.lineage.relationshipToParent === "subagent" &&
        parentThreadId !== null &&
        projection.thread.forkedFrom?.type === "node" &&
        ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
          projection.runs.at(-1)?.status ?? "idle",
        ) &&
        (!projection.contextTransfers.some(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourceThreadId === projection.thread.id &&
            transfer.targetThreadId === parentThreadId,
        ) ||
          projection.messages.some(
            (message) =>
              message.delegatedFollowup !== undefined &&
              projection.runs.some(
                (run) =>
                  run.id === message.runId &&
                  ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
                    run.status,
                  ),
              ) &&
              !projection.contextTransfers.some(
                (transfer) =>
                  transfer.type === "subagent_result" &&
                  transfer.sourceThreadId === projection.thread.id &&
                  transfer.sourcePoint.runId === message.runId,
              ),
          ))
      );
    }
    case "runtime":
    case "runtime-reconcile":
    case "runtime-active":
      return (
        projection.runs.some((run) =>
          ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
        ) ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        (kind !== "runtime-active" &&
          projection.providerSessions.some(
            (session) => session.status !== "stopped" && session.status !== "error",
          )) ||
        projection.providerThreads.some(
          (thread) =>
            thread.status === "active" || (thread.pendingBackgroundTasks?.length ?? 0) > 0,
        ) ||
        projection.turnItems.some(
          (item) =>
            ["command_execution", "dynamic_tool", "subagent"].includes(item.type) &&
            ["pending", "running", "waiting"].includes(item.status) &&
            !projection.runs.some((run) => run.id === item.runId && run.status === "rolled_back"),
        )
      );
  }
}

function upsertById<T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }

  const updated = [...items];
  updated[index] = next;
  return updated;
}

export function upsertProviderTurn(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): Array<OrchestrationV2ProviderTurn> {
  const current = turns.find((turn) => turn.id === next.id);
  const answeringModel = next.answeringModel ?? current?.answeringModel;
  return upsertById(turns, {
    ...next,
    ...((next.tokenUsage ?? current?.tokenUsage) === undefined
      ? {}
      : { tokenUsage: next.tokenUsage ?? current?.tokenUsage }),
    // Later updates of the turn (completion) do not repeat the model, so keep the last one seen.
    ...(answeringModel === undefined ? {} : { answeringModel }),
  });
}

/**
 * The model the provider reported answering a run: the newest report on a root provider turn of
 * the run's attempts. Null when the adapter reports none. Mirrors the SQL in selectShellThreadRows.
 */
function latestAnsweringModelOfRun(
  runId: RunId,
  attempts: OrchestrationV2ThreadProjection["attempts"],
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
): string | undefined {
  const attemptOrdinalById = new Map(
    attempts
      .filter((attempt) => attempt.runId === runId)
      .map((attempt) => [attempt.id, attempt] as const),
  );
  let best: { readonly key: readonly [number, number]; readonly model: string } | undefined;
  for (const turn of providerTurns) {
    const attempt =
      turn.runAttemptId === null ? undefined : attemptOrdinalById.get(turn.runAttemptId);
    if (attempt === undefined || turn.nodeId !== attempt.rootNodeId) continue;
    if (turn.answeringModel === undefined) continue;
    const key = [attempt.attemptOrdinal, turn.ordinal] as const;
    if (
      best === undefined ||
      key[0] > best.key[0] ||
      (key[0] === best.key[0] && key[1] > best.key[1])
    ) {
      best = { key, model: turn.answeringModel };
    }
  }
  return best?.model;
}

/** A stale run snapshot must not erase fields that other events recorded on the run. */
function preserveRunRecordedFields(
  current: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): OrchestrationV2Run {
  if (current === undefined) return next;
  return {
    ...next,
    ...(next.delegatedCompletion === undefined && current.delegatedCompletion !== undefined
      ? { delegatedCompletion: current.delegatedCompletion }
      : {}),
    ...(next.restartCancelledBackgroundWork === undefined &&
    current.restartCancelledBackgroundWork !== undefined
      ? { restartCancelledBackgroundWork: current.restartCancelledBackgroundWork }
      : {}),
  };
}

function preserveCompletionDelivery(
  current: OrchestrationV2Subagent | undefined,
  next: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (next.completionDelivery !== undefined || current?.completionDelivery === undefined) {
    return next;
  }
  return { ...next, completionDelivery: current.completionDelivery };
}

export function emptyProjection(
  event: Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
): OrchestrationV2ThreadProjection {
  return {
    thread: event.payload,
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: event.occurredAt,
  };
}

// A future queued provider has a reserved thread record but is not active until delivery.
function isQueuedProviderThreadPlaceholder(providerThread: OrchestrationV2ProviderThread): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

export function applyToProjection(
  projection: OrchestrationV2ThreadProjection,
  event: OrchestrationV2DomainEvent,
): OrchestrationV2ThreadProjection {
  const base = {
    ...projection,
    thread: {
      ...projection.thread,
      updatedAt: event.occurredAt,
    },
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return {
        ...base,
        thread: event.payload,
      };
    // Arranging the active list and background pull request syncs are not
    // activity: the decider keeps the thread's updatedAt, and so does the
    // projection. A user linking or unlinking a pull request moves both.
    case "thread.active-reordered":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
      return {
        ...projection,
        thread: event.payload,
        updatedAt:
          DateTime.toEpochMillis(event.payload.updatedAt) ===
          DateTime.toEpochMillis(projection.thread.updatedAt)
            ? projection.updatedAt
            : event.occurredAt,
      };
    // Visited tracking is read state, not activity: skip the updatedAt bump so
    // viewing a thread does not surface it as recently active.
    case "thread.visited":
    case "thread.marked-unread":
      return {
        ...projection,
        thread: event.payload,
      };
    case "run.created":
    case "run.updated":
      return withLocalVisibleTurnItems({
        ...base,
        runs: upsertById(
          base.runs,
          preserveRunRecordedFields(
            base.runs.find((run) => run.id === event.payload.id),
            event.payload,
          ),
        ),
      });
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated":
      return withLocalVisibleTurnItems({
        ...base,
        attempts: upsertById(base.attempts, event.payload),
      });
    case "node.updated":
      return {
        ...base,
        nodes: upsertById(base.nodes, event.payload),
      };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertById(
          base.subagents,
          preserveCompletionDelivery(
            base.subagents.find((task) => task.id === event.payload.id),
            event.payload,
          ),
        ),
      };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertById(base.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...base,
        providerSessions: base.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? {
                ...base.thread,
                activeProviderThreadId: event.payload.id,
              }
            : base.thread,
        providerThreads: upsertById(base.providerThreads, event.payload),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertProviderTurn(base.providerTurns, event.payload),
      };
    case "runtime-request.updated":
      return {
        ...base,
        runtimeRequests: upsertById(base.runtimeRequests, event.payload),
      };
    case "message.updated":
      return {
        ...base,
        messages: upsertById(base.messages, event.payload),
      };
    case "turn-item.updated":
      return withLocalVisibleTurnItems({
        ...base,
        turnItems: upsertById(base.turnItems, event.payload),
      });
    case "plan.updated":
      return {
        ...base,
        plans: upsertById(base.plans, event.payload),
      };
    case "checkpoint-scope.created":
      return {
        ...base,
        checkpointScopes: upsertById(base.checkpointScopes, event.payload),
      };
    case "checkpoint.captured":
      return {
        ...base,
        checkpoints: upsertById(base.checkpoints, event.payload),
      };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated": {
      const existing = base.contextHandoffs.find((handoff) => handoff.id === event.payload.id);
      return {
        ...base,
        contextHandoffs: upsertById(
          base.contextHandoffs,
          hydrateContextHandoffFromPrior(event.payload, existing),
        ),
      };
    }
    case "context-transfer.created":
    case "context-transfer.updated":
      return {
        ...base,
        contextTransfers: upsertById(base.contextTransfers, event.payload),
      };
  }
}

/**
 * Replay state for entities whose persisted projection is shared across thread bindings.
 *
 * Provider sessions are process-scoped: one session row can be bound to several app
 * threads. Updating that row changes what every bound thread reads, even though the
 * application event itself belongs to one thread stream. Keeping the binding index here
 * makes in-memory replay match the normalized SQL projection without scanning every
 * thread for every session event.
 */
export interface ProjectionReplayState {
  readonly projections: Map<ThreadId, OrchestrationV2ThreadProjection>;
  readonly providerSessionThreadIds: Map<ProviderSessionId, ReadonlySet<ThreadId>>;
}

function makeProjectionReplayState(): ProjectionReplayState {
  return {
    projections: new Map(),
    providerSessionThreadIds: new Map(),
  };
}

function applyToProjectionReplayState(
  state: ProjectionReplayState,
  event: OrchestrationV2DomainEvent,
): boolean {
  if (event.type === "thread.created" && !state.projections.has(event.threadId)) {
    state.projections.set(event.threadId, emptyProjection(event));
    return true;
  }

  const current = state.projections.get(event.threadId);
  if (current === undefined) {
    return false;
  }

  let next = applyToProjection(current, event);
  if (event.type === "provider-session.updated") {
    const boundThreadIds = state.providerSessionThreadIds.get(event.payload.id);
    if (boundThreadIds?.has(event.threadId) !== true) {
      // The SQL projection updates the global session row but does not implicitly
      // create a thread binding for an update event.
      next = { ...next, providerSessions: current.providerSessions };
    }
  }
  state.projections.set(event.threadId, next);

  switch (event.type) {
    case "provider-session.attached": {
      const boundThreadIds = new Set(state.providerSessionThreadIds.get(event.payload.id) ?? []);
      boundThreadIds.add(event.threadId);
      state.providerSessionThreadIds.set(event.payload.id, boundThreadIds);
      for (const threadId of boundThreadIds) {
        if (threadId === event.threadId) continue;
        const projection = state.projections.get(threadId);
        if (projection === undefined) continue;
        state.projections.set(threadId, {
          ...projection,
          providerSessions: upsertById(projection.providerSessions, event.payload),
        });
      }
      break;
    }
    case "provider-session.updated": {
      const boundThreadIds = state.providerSessionThreadIds.get(event.payload.id) ?? [];
      for (const threadId of boundThreadIds) {
        if (threadId === event.threadId) continue;
        const projection = state.projections.get(threadId);
        if (projection === undefined) continue;
        state.projections.set(threadId, {
          ...projection,
          providerSessions: upsertById(projection.providerSessions, event.payload),
        });
      }
      break;
    }
    case "provider-session.detached": {
      const boundThreadIds = new Set(
        state.providerSessionThreadIds.get(event.payload.providerSessionId) ?? [],
      );
      boundThreadIds.delete(event.threadId);
      if (boundThreadIds.size === 0) {
        state.providerSessionThreadIds.delete(event.payload.providerSessionId);
      } else {
        state.providerSessionThreadIds.set(event.payload.providerSessionId, boundThreadIds);
      }
      break;
    }
    case "context-transfer.created":
    case "context-transfer.updated": {
      for (const relatedThreadId of [event.payload.sourceThreadId, event.payload.targetThreadId]) {
        if (relatedThreadId === event.threadId) continue;
        const projection = state.projections.get(relatedThreadId);
        if (projection === undefined) continue;
        state.projections.set(relatedThreadId, {
          ...projection,
          contextTransfers: upsertById(projection.contextTransfers, event.payload),
        });
      }
      break;
    }
  }

  return true;
}

type PayloadRow = {
  readonly payload_json: string;
};

/**
 * Timeline window for a bounded snapshot read. `byteBudget` caps the stored
 * bytes of the newest rows (the newest non-anchor row is always admitted) and
 * adds one proof row past the cap; `onTruncated` fires when that proof row
 * exists so callers can tell "cut by bytes" from "reached the first row".
 */
type SnapshotWindow = {
  readonly rowLimit: number;
  readonly userTurnLimit?: number | undefined;
  readonly anchorItemId?: TurnItemId | undefined;
  readonly requiredRunId?: RunId | undefined;
  readonly suppressLocal?: boolean | undefined;
  readonly byteBudget?: number | undefined;
  readonly onTruncated?: (() => void) | undefined;
};

type ShellThreadRow = {
  readonly thread_id: string;
  readonly payload_json: string;
  readonly forked_from_run_source_thread_id: string | null;
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly latest_run_requested_at: string | null;
  readonly latest_run_started_at: string | null;
  readonly latest_run_completed_at: string | null;
  readonly latest_run_stopped_by_restart: number | null;
  readonly latest_run_answering_model: string | null;
  readonly latest_run_requested_by_thread_id: string | null;
  readonly active_run_id: string | null;
  readonly activity_run_status: string | null;
  readonly activity_run_started_at: string | null;
  readonly activity_run_hold_reason: string | null;
  readonly last_error: string | null;
  readonly terminal_failure_payload_json: string | null;
  readonly blocking_run_id: string | null;
  readonly blocking_run_requested_at: string | null;
  readonly blocking_run_started_at: string | null;
  readonly blocking_run_completed_at: string | null;
  readonly blocking_run_answering_model: string | null;
  readonly blocking_failure_payload_json: string | null;
  readonly pending_request_payload_json: string | null;
  readonly latest_assistant_message_json: string | null;
  readonly latest_user_message_at: string | null;
  readonly has_actionable_proposed_plan: number;
  readonly item_count: number;
  readonly runless_item_count: number;
};

type ShellRunRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
};

type SettlementThreadRow = Pick<
  ShellThreadRow,
  | "thread_id"
  | "payload_json"
  | "latest_run_id"
  | "latest_run_status"
  | "latest_run_requested_at"
  | "latest_run_started_at"
  | "latest_run_completed_at"
  | "latest_user_message_at"
>;

type ShellRunItemCountRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly item_count: number;
};

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const encodeThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
const encodeRunPayload = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2RunJsonSchema));
const encodeRestartCancelledBackgroundWork = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.restartCancelledBackgroundWork),
);
const encodeRunAttemptPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const encodeNodePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
const encodeSubagentPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const encodeProviderSessionPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
const encodeProviderThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
const encodeProviderTurnPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
const encodeRuntimeRequestPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
const encodeMessagePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
const encodePlanPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2PlanArtifactSchema),
);
const encodeTurnItemPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const encodeCheckpointScopePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
const encodeCheckpointPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointJsonSchema),
);
const encodeContextHandoffPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
const encodeContextTransferPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const decodeStoredThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
const decodeThreadPayload = (payloadJson: string) =>
  decodeStoredThreadPayload(payloadJson).pipe(Effect.map(withoutInheritedPullRequests));
const decodeRunPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema),
);
const decodeRunAttemptPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
const decodeNodePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
const decodeSubagentPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
const decodeProviderSessionPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
const decodeProviderThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
const decodeProviderTurnPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
const decodeRuntimeRequestPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
const decodeMessagePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
const decodePlanArtifact = Schema.decodeUnknownEffect(OrchestrationV2PlanArtifactSchema);
const decodePlanPayload = (json: string) => decodePlanArtifact(parseEncodedPayload(json));
const decodeTurnItemPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
const decodeCheckpointScopePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
const decodeCheckpointPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointJsonSchema),
);
const decodeContextHandoffPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
const decodeContextTransferPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);

function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

function formatIsoTimestamp(value: DateTime.DateTime | string): string {
  return DateTime.isDateTime(value) ? DateTime.formatIso(value) : value;
}

function formatNullableIsoTimestamp(value: DateTime.DateTime | string | null): string | null {
  return value === null ? null : formatIsoTimestamp(value);
}

function nullableStringField(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

function booleanInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

const decodeRows =
  <A, E>(decode: (json: string) => Effect.Effect<A, E>, threadId: ThreadId) =>
  (rows: ReadonlyArray<PayloadRow>): Effect.Effect<Array<A>, ProjectionStoreReadError> =>
    Effect.forEach(rows, (row) => decode(row.payload_json)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectionStoreReadError({
            threadId,
            cause,
          }),
      ),
    );

function messageIdForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.messageId;
    default:
      return null;
  }
}

function sortMessagesByTurnItemOrder(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  messageOrdinals = new Map<string, number>(),
): Array<OrchestrationV2ConversationMessage> {
  for (const turnItem of turnItems) {
    const messageId = messageIdForTurnItem(turnItem);
    if (messageId === null) {
      continue;
    }
    const existing = messageOrdinals.get(messageId);
    if (existing === undefined || turnItem.ordinal < existing) {
      messageOrdinals.set(messageId, turnItem.ordinal);
    }
  }

  return messages.toSorted((left, right) => {
    const leftOrdinal = messageOrdinals.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrdinal = messageOrdinals.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) {
      return leftOrdinal - rightOrdinal;
    }

    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }

    return left.id.localeCompare(right.id);
  });
}

function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return projection.turnItems
    .filter((item) =>
      isOrchestrationV2TurnItemVisible({
        item,
        runs: projection.runs,
        attempts: projection.attempts,
        items: projection.turnItems,
      }),
    )
    .map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    }));
}

function localVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return activeLocalTurnItems(projection);
}

function inheritedVisibleTurnItemsFromLocalItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  return items.map((item) => ({
    visibility: "inherited" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

function withLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    visibleTurnItems: localVisibleTurnItems(projection),
  };
}

function renumberVisibleTurnItems(
  rows: ReadonlyArray<Omit<OrchestrationV2ProjectedTurnItem, "position">>,
): Array<OrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => ({ ...row, position }));
}

function makeForkMarkerTurnItem(input: {
  readonly targetProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Extract<OrchestrationV2TurnItem, { type: "fork" }> {
  const createdAt = input.targetProjection.thread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetProjection.thread.id}`),
    threadId: input.targetProjection.thread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetProjection.thread.id,
  };
}

export function isTurnItemAtOrBeforeRun(input: {
  readonly historyOrigin: OrchestrationV2ThreadProjection["thread"]["historyOrigin"];
  readonly itemRunId: OrchestrationV2TurnItem["runId"];
  readonly runOrdinalById: ReadonlyMap<NonNullable<OrchestrationV2TurnItem["runId"]>, number>;
  readonly sourceRunOrdinal: number;
}): boolean {
  if (input.itemRunId === null) {
    return input.historyOrigin === "v1_import";
  }
  const ordinal = input.runOrdinalById.get(input.itemRunId);
  return ordinal !== undefined && ordinal <= input.sourceRunOrdinal;
}

function visibleTurnItemsThroughRun(input: {
  readonly sourceProjection: OrchestrationV2ThreadProjection;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  const sourceRun = input.sourceProjection.runs.find((run) => run.id === input.sourceRunId);
  if (sourceRun === undefined) {
    return [];
  }

  const runOrdinalById = new Map(input.sourceProjection.runs.map((run) => [run.id, run.ordinal]));
  const inheritedPrefix = input.sourceProjection.visibleTurnItems
    .filter(
      (row) => row.item.threadId !== input.sourceProjection.thread.id || row.item.type === "fork",
    )
    .map((row) => ({
      visibility: "inherited" as const,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: row.item,
    }));
  const localPrefix = inheritedVisibleTurnItemsFromLocalItems(
    input.sourceProjection.turnItems.filter((item) => {
      if (
        isOrchestrationV2SupersededInterrupt({
          item,
          attempts: input.sourceProjection.attempts,
          items: input.sourceProjection.turnItems,
        })
      ) {
        return false;
      }
      return isTurnItemAtOrBeforeRun({
        historyOrigin: input.sourceProjection.thread.historyOrigin,
        itemRunId: item.runId,
        runOrdinalById,
        sourceRunOrdinal: sourceRun.ordinal,
      });
    }),
  );

  return [...inheritedPrefix, ...localPrefix];
}

function buildVisibleTurnItems(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sourceProjection: OrchestrationV2ThreadProjection | null;
}): Array<OrchestrationV2ProjectedTurnItem> {
  const forkedFrom = input.projection.thread.forkedFrom;
  if (forkedFrom?.type !== "run" || input.sourceProjection === null) {
    return localVisibleTurnItems(input.projection);
  }

  const inherited = visibleTurnItemsThroughRun({
    sourceProjection: input.sourceProjection,
    sourceRunId: forkedFrom.runId,
  });
  const markerItem = makeForkMarkerTurnItem({
    targetProjection: input.projection,
    sourceThreadId: forkedFrom.threadId,
    sourceRunId: forkedFrom.runId,
  });
  const local = activeLocalTurnItems(input.projection).map((row) => ({
    visibility: "local" as const,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    item: row.item,
  }));

  return renumberVisibleTurnItems([
    ...inherited,
    {
      visibility: "synthetic",
      sourceThreadId: forkedFrom.threadId,
      sourceItemId: markerItem.id,
      item: markerItem,
    },
    ...local,
  ]);
}

/**
 * Longest message text a shell row carries. Shells stream to every client, so
 * the text is a bounded excerpt for notifications; thread detail owns the full
 * message. Keep in step with the substr() in selectShellThreadRows.
 */
export const SHELL_MESSAGE_EXCERPT_LIMIT = 240;

function capShellMessageText(text: string): string {
  if (text.length <= SHELL_MESSAGE_EXCERPT_LIMIT) return text;
  const cut = text.slice(0, SHELL_MESSAGE_EXCERPT_LIMIT);
  // Do not leave half of a surrogate pair at the cut.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * The assistant's last finished message of the latest run, only once that run
 * is settled (completed or failed) or waiting on a runtime request. While a run
 * streams the shell stays free of message text, so streaming chunks never ride
 * the shell stream.
 */
function shellMessageSummary(input: {
  readonly run: { readonly id: RunId; readonly status: string } | null;
  readonly hasPendingRequest: boolean;
  readonly messages: OrchestrationV2ThreadProjection["messages"];
}): OrchestrationV2ThreadShell["latestVisibleMessage"] {
  const { run } = input;
  if (run === null) return null;
  if (!input.hasPendingRequest && run.status !== "completed" && run.status !== "failed") {
    return null;
  }
  let latest: OrchestrationV2ThreadProjection["messages"][number] | undefined;
  for (const message of input.messages) {
    if (
      message.role !== "assistant" ||
      message.streaming ||
      message.runId !== run.id ||
      message.text.trim() === ""
    ) {
      continue;
    }
    const newer =
      latest === undefined ||
      DateTime.toEpochMillis(message.updatedAt) > DateTime.toEpochMillis(latest.updatedAt) ||
      (DateTime.toEpochMillis(message.updatedAt) === DateTime.toEpochMillis(latest.updatedAt) &&
        message.id > latest.id);
    if (newer) latest = message;
  }
  return latest === undefined
    ? null
    : {
        id: latest.id,
        role: "assistant",
        text: capShellMessageText(latest.text),
        updatedAt: latest.updatedAt,
      };
}

/** The agent conversation whose message started the run, when one did; mirrors the shell SQL. */
function agentRequesterOfRun(
  run: OrchestrationV2ThreadProjection["runs"][number],
  messages: OrchestrationV2ThreadProjection["messages"],
): OrchestrationV2ThreadShell["activeRunRequestedBy"] {
  const starter = messages.find((message) => message.id === run.userMessageId);
  if (
    starter === undefined ||
    starter.createdBy !== "agent" ||
    starter.senderThreadId === undefined ||
    starter.id.startsWith(AGENT_REPLY_MESSAGE_ID_PREFIX)
  ) {
    return undefined;
  }
  return { threadId: starter.senderThreadId };
}

/**
 * Why the cap on runs at once holds this run, or null. The reason is read only
 * while the run is `starting`, so one that was cancelled, finished or cut off
 * by a restart while held never keeps showing it.
 */
function runAdmissionHoldReason(
  run: Pick<OrchestrationV2Run, "status" | "admissionHoldReason"> | null | undefined,
): string | null {
  return run?.status === "starting" ? (run.admissionHoldReason ?? null) : null;
}

export function threadShellFromProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadShell {
  const providerSession =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  const usageLimitRun = usageLimitRunPresentedAsLatest(
    projection.runs,
    projection.turnItems,
    providerSession?.lastError ?? null,
  );
  const latestRun = usageLimitRun ?? latestUnheldRun(projection.runs);
  const activeRun =
    projection.runs
      .filter(isInterruptibleRunForShell)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const activityRun =
    projection.runs
      .filter(isActivityRunForShell)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const pendingRuntimeRequest =
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .toSorted(
        (left, right) =>
          Number(right.responseCapability.type !== "message") -
            Number(left.responseCapability.type !== "message") ||
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
      )[0] ?? null;
  const latestUserMessage =
    projection.messages
      .filter((message) => message.role === "user")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  const latestRunAnsweringModel =
    latestRun === null
      ? undefined
      : latestAnsweringModelOfRun(latestRun.id, projection.attempts, projection.providerTurns);
  const requestedBy =
    latestRun === null ? undefined : agentRequesterOfRun(latestRun, projection.messages);
  const pendingBackgroundTasks = derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs: projection.runs,
  });
  return {
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    pullRequests: threadPullRequestsOf(projection.thread),
    ...(projection.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: projection.thread.linkedPullRequest }),
    ...(projection.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: projection.thread.branchPullRequest }),
    ...(projection.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: projection.thread.activeOrderKey }),
    lineage: projection.thread.lineage,
    forkedFrom: projection.thread.forkedFrom,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    ...(projection.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: projection.thread.historyOrigin }),
    ...(projection.thread.origin === undefined ? {} : { origin: projection.thread.origin }),
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    ...(latestRunAnsweringModel === undefined ? {} : { latestRunAnsweringModel }),
    ...(requestedBy === undefined ? {} : { activeRunRequestedBy: requestedBy }),
    activeRunId: activeRun?.id ?? null,
    activityRunStatus: activityRun?.status ?? null,
    activityRunStartedAt: activityRun?.startedAt ?? activityRun?.requestedAt ?? null,
    activityRunHoldReason: runAdmissionHoldReason(activityRun),
    status: latestRun?.status ?? "idle",
    ...(latestRun?.status === "cancelled" && latestRun.stoppedByRestart === true
      ? { stoppedByRestart: true }
      : {}),
    ...threadErrorSummary(
      latestRootProviderFailure(latestRun, projection.turnItems),
      providerSession?.lastError ?? null,
    ),
    pendingRuntimeRequest:
      pendingRuntimeRequest === null
        ? null
        : {
            id: pendingRuntimeRequest.id,
            executionBlocked: pendingRuntimeRequest.responseCapability.type !== "message",
            kind: pendingRuntimeRequest.kind,
            createdAt: pendingRuntimeRequest.createdAt,
          },
    latestVisibleMessage:
      usageLimitRun === null
        ? shellMessageSummary({
            run: latestRun,
            hasPendingRequest: pendingRuntimeRequest !== null,
            messages: projection.messages,
          })
        : null,
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    pendingBackgroundTasks: [...pendingBackgroundTasks],
    providerInstanceHistory: providerInstanceHistoryForShell({
      threadId: projection.thread.id,
      providerThreads: projection.providerThreads,
    }),
    itemCount: activeLocalTurnItems(projection).length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: projection.thread.createdAt,
    updatedAt: projection.updatedAt,
    archivedAt: projection.thread.archivedAt,
    settledOverride: projection.thread.settledOverride,
    settledAt: projection.thread.settledAt,
    unsettledAt: projection.thread.unsettledAt ?? null,
    snoozedUntil: projection.thread.snoozedUntil ?? null,
    snoozedAt: projection.thread.snoozedAt ?? null,
    pinnedAt: projection.thread.pinnedAt ?? null,

    autoSettleDisabledAt: projection.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: projection.thread.pinOrderKey ?? null,
    lastVisitedAt: projection.thread.lastVisitedAt,
    manualUnreadAt: projection.thread.manualUnreadAt ?? null,
    titleRegeneration: projection.thread.titleRegeneration ?? null,
    limitRecovery: projection.thread.limitRecovery ?? null,
    deletedAt: projection.thread.deletedAt,
  };
}

/**
 * Provider instances that have owned this thread's root conversation, oldest
 * first. Subagent provider threads carry an owner node and are excluded so a
 * delegated Codex child does not make a Claude thread look handed off.
 */
function providerInstanceHistoryForShell(input: {
  readonly threadId: ThreadId;
  readonly providerThreads: ReadonlyArray<
    OrchestrationV2ThreadProjection["providerThreads"][number]
  >;
}): ReadonlyArray<ProviderInstanceId> {
  const history: Array<ProviderInstanceId> = [];
  for (const providerThread of input.providerThreads
    .filter((thread) => thread.appThreadId === input.threadId && thread.ownerNodeId === null)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
        left.id.localeCompare(right.id),
    )) {
    if (!history.includes(providerThread.providerInstanceId)) {
      history.push(providerThread.providerInstanceId);
    }
  }
  return history;
}

function isInterruptibleRunForShell(run: OrchestrationV2ThreadProjection["runs"][number]): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

type ShellActivityRunStatus = "preparing" | "running" | "starting" | "waiting";

/**
 * A copied pin carries its source's timestamp, and only an unbroken chain of
 * copies reaches a descendant. A thread someone pinned later has its own time.
 */
function inheritedPinThreadIds(input: {
  readonly threadId: ThreadId;
  readonly pinnedAtMs: number;
  readonly threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly parentThreadId: string | null;
    readonly pinnedAtMs: number;
    readonly archived: boolean;
  }>;
}): ReadonlyArray<ThreadId> {
  const childrenByParent = Map.groupBy(
    input.threads.filter((thread) => thread.pinnedAtMs === input.pinnedAtMs),
    (thread) => thread.parentThreadId,
  );
  const inherited: Array<ThreadId> = [];
  const pending: Array<string> = [input.threadId];
  const seen = new Set<string>(pending);
  for (let parentId = pending.pop(); parentId !== undefined; parentId = pending.pop()) {
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      pending.push(child.id);
      // Pins cannot change on an archived thread; its own children still can.
      if (!child.archived) inherited.push(child.id);
    }
  }
  return inherited;
}

function isActivityRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
): run is OrchestrationV2ThreadProjection["runs"][number] & {
  readonly status: ShellActivityRunStatus;
} {
  return isInterruptibleRunForShell(run) || run.status === "waiting";
}

const ShellMessageExcerptRow = Schema.Struct({
  id: MessageId,
  updatedAt: Schema.DateTimeUtcFromString,
  text: Schema.String,
});
const decodeShellMessageExcerptJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ShellMessageExcerptRow),
);

function decodeShellMessageExcerpt(json: string) {
  return decodeShellMessageExcerptJson(json).pipe(
    Effect.map((message): OrchestrationV2ThreadShell["latestVisibleMessage"] => ({
      id: message.id,
      role: "assistant",
      text: message.text,
      updatedAt: message.updatedAt,
    })),
  );
}

type ShellThreadState = {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly latestRunId: RunId | null;
  readonly latestRunStatus: OrchestrationV2ShellThreadStatus;
  readonly latestRunRequestedAt: DateTime.Utc | null;
  readonly latestRunStartedAt: DateTime.Utc | null;
  readonly latestRunCompletedAt: DateTime.Utc | null;
  readonly latestRunStoppedByRestart: boolean;
  readonly latestRunAnsweringModel: string | undefined;
  readonly latestRunRequestedByThreadId: ThreadId | undefined;
  readonly activeRunId: RunId | null;
  readonly activityRunStatus: ShellActivityRunStatus | null;
  readonly activityRunStartedAt: DateTime.Utc | null;
  readonly activityRunHoldReason: string | null;
  readonly lastError: string | null;
  readonly lastErrorClass: OrchestrationV2ThreadShell["lastErrorClass"];
  readonly usageLimitResetAt: OrchestrationV2ThreadShell["usageLimitResetAt"];
  readonly pendingRuntimeRequest: OrchestrationV2ThreadProjection["runtimeRequests"][number] | null;
  readonly latestVisibleMessage: OrchestrationV2ThreadShell["latestVisibleMessage"];
  readonly latestUserMessageAt: DateTime.Utc | null;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  readonly providerInstanceHistory: OrchestrationV2ThreadShell["providerInstanceHistory"];
  readonly itemCount: number;
  readonly runlessItemCount: number;
  readonly updatedAt: OrchestrationV2ThreadProjection["updatedAt"];
  readonly runOrdinalById: ReadonlyMap<RunId, number>;
  readonly itemCountByRunId: ReadonlyMap<RunId, number>;
};

function shellStatusFromStoredRunStatus(status: string | null): OrchestrationV2ShellThreadStatus {
  switch (status) {
    case null:
      return "idle";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "interrupted":
    case "failed":
    case "cancelled":
    case "rolled_back":
      return status;
    default:
      return "failed";
  }
}

function itemCountThroughRun(input: {
  readonly state: ShellThreadState;
  readonly runId: RunId;
}): number {
  const runOrdinal = input.state.runOrdinalById.get(input.runId);
  if (runOrdinal === undefined) {
    return 0;
  }

  let count = input.state.thread.historyOrigin === "v1_import" ? input.state.runlessItemCount : 0;
  for (const [runId, itemCount] of input.state.itemCountByRunId) {
    const itemRunOrdinal = input.state.runOrdinalById.get(runId);
    if (itemRunOrdinal !== undefined && itemRunOrdinal <= runOrdinal) {
      count += itemCount;
    }
  }
  return count;
}

function visibleItemCountForShell(input: {
  readonly threadId: ThreadId;
  readonly statesByThreadId: ReadonlyMap<ThreadId, ShellThreadState>;
  readonly seenThreadIds?: ReadonlySet<ThreadId>;
}): number {
  const state = input.statesByThreadId.get(input.threadId);
  if (state === undefined) {
    return 0;
  }

  const forkedFrom = state.thread.forkedFrom;
  if (forkedFrom?.type !== "run") {
    return state.itemCount;
  }

  const seenThreadIds = input.seenThreadIds ?? new Set<ThreadId>();
  if (seenThreadIds.has(state.thread.id)) {
    return state.itemCount;
  }

  const sourceState = input.statesByThreadId.get(forkedFrom.threadId);
  if (sourceState === undefined) {
    return state.itemCount;
  }

  const sourceForkedFrom = sourceState.thread.forkedFrom;
  const inheritedPrefixCount =
    sourceForkedFrom?.type === "run"
      ? visibleItemCountForShell({
          threadId: sourceState.thread.id,
          statesByThreadId: input.statesByThreadId,
          seenThreadIds: new Set([...seenThreadIds, state.thread.id]),
        }) - sourceState.itemCount
      : 0;

  return (
    inheritedPrefixCount +
    itemCountThroughRun({ state: sourceState, runId: forkedFrom.runId }) +
    1 +
    state.itemCount
  );
}

function shellFromState(input: {
  readonly state: ShellThreadState;
  readonly visibleItemCount: number;
}): OrchestrationV2ThreadShell {
  return {
    createdBy: input.state.thread.createdBy,
    creationSource: input.state.thread.creationSource,
    id: input.state.thread.id,
    projectId: input.state.thread.projectId,
    title: input.state.thread.title,
    providerInstanceId: input.state.thread.providerInstanceId,
    modelSelection: input.state.thread.modelSelection,
    runtimeMode: input.state.thread.runtimeMode,
    interactionMode: input.state.thread.interactionMode,
    branch: input.state.thread.branch,
    worktreePath: input.state.thread.worktreePath,
    pullRequests: threadPullRequestsOf(input.state.thread),
    ...(input.state.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: input.state.thread.linkedPullRequest }),
    ...(input.state.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: input.state.thread.branchPullRequest }),
    ...(input.state.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: input.state.thread.activeOrderKey }),
    lineage: input.state.thread.lineage,
    forkedFrom: input.state.thread.forkedFrom,
    activeProviderThreadId: input.state.thread.activeProviderThreadId,
    ...(input.state.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: input.state.thread.historyOrigin }),
    ...(input.state.thread.origin === undefined ? {} : { origin: input.state.thread.origin }),
    latestRunId: input.state.latestRunId,
    latestRunRequestedAt: input.state.latestRunRequestedAt,
    latestRunStartedAt: input.state.latestRunStartedAt,
    latestRunCompletedAt: input.state.latestRunCompletedAt,
    ...(input.state.latestRunAnsweringModel === undefined
      ? {}
      : { latestRunAnsweringModel: input.state.latestRunAnsweringModel }),
    ...(input.state.latestRunRequestedByThreadId === undefined
      ? {}
      : { activeRunRequestedBy: { threadId: input.state.latestRunRequestedByThreadId } }),
    activeRunId: input.state.activeRunId,
    activityRunStatus: input.state.activityRunStatus,
    activityRunStartedAt: input.state.activityRunStartedAt,
    activityRunHoldReason: input.state.activityRunHoldReason,
    status: input.state.latestRunStatus,
    ...(input.state.latestRunStatus === "cancelled" && input.state.latestRunStoppedByRestart
      ? { stoppedByRestart: true }
      : {}),
    lastError: input.state.lastError,
    lastErrorClass: input.state.lastErrorClass,
    usageLimitResetAt: input.state.usageLimitResetAt,
    pendingRuntimeRequest:
      input.state.pendingRuntimeRequest === null
        ? null
        : {
            id: input.state.pendingRuntimeRequest.id,
            executionBlocked:
              input.state.pendingRuntimeRequest.responseCapability.type !== "message",
            kind: input.state.pendingRuntimeRequest.kind,
            createdAt: input.state.pendingRuntimeRequest.createdAt,
          },
    latestVisibleMessage: input.state.latestVisibleMessage,
    latestUserMessageAt: input.state.latestUserMessageAt,
    hasActionableProposedPlan: input.state.hasActionableProposedPlan,
    pendingBackgroundTasks: input.state.pendingBackgroundTasks,
    providerInstanceHistory: input.state.providerInstanceHistory,
    itemCount: input.state.itemCount,
    visibleItemCount: input.visibleItemCount,
    createdAt: input.state.thread.createdAt,
    updatedAt: input.state.updatedAt,
    archivedAt: input.state.thread.archivedAt,
    settledOverride: input.state.thread.settledOverride,
    settledAt: input.state.thread.settledAt,
    unsettledAt: input.state.thread.unsettledAt ?? null,
    snoozedUntil: input.state.thread.snoozedUntil ?? null,
    snoozedAt: input.state.thread.snoozedAt ?? null,
    pinnedAt: input.state.thread.pinnedAt ?? null,

    autoSettleDisabledAt: input.state.thread.autoSettleDisabledAt ?? null,
    pinOrderKey: input.state.thread.pinOrderKey ?? null,
    lastVisitedAt: input.state.thread.lastVisitedAt,
    manualUnreadAt: input.state.thread.manualUnreadAt ?? null,
    titleRegeneration: input.state.thread.titleRegeneration ?? null,
    limitRecovery: input.state.thread.limitRecovery ?? null,
    deletedAt: input.state.thread.deletedAt,
  };
}

const ACTIVE_UNSETTLED_RUNTIME_STATUSES = new Set<string>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * Matches client-side `isThreadShelvedAsSettled` + running rescue semantics so
 * `unsettledOnly: true` snapshots keep unsettled threads as well as settled
 * threads that are pinned, actively running, or still need user attention
 * (pending request, actionable plan in plan mode, or unreviewed failure).
 */
function isTopLevelListVisibleThreadRecord(
  thread: Pick<OrchestrationV2AppThread, "id" | "archivedAt" | "deletedAt" | "lineage">,
): boolean {
  return (
    thread.archivedAt == null &&
    thread.deletedAt == null &&
    thread.lineage?.relationshipToParent !== "subagent" &&
    !isDirectorWorkerThread(thread.id) &&
    !isDirectorPlannerThread(thread.id)
  );
}

export function classifyOmittedSettledShell(
  shell: OrchestrationV2ThreadShell,
): OrchestrationV2RemovedSettledShellSummary | null {
  if (!isTopLevelListVisibleThreadRecord(shell) || includeShellInUnsettledSnapshot(shell)) {
    return null;
  }
  return {
    projectId: shell.projectId,
    isAutomation: isAutomationThread({
      id: shell.id,
      origin: shell.origin,
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      lineage: shell.lineage,
    }),
  };
}

export function classifyOmittedSettledAppThread(
  thread: OrchestrationV2AppThread,
  options?: { readonly ignoreDeletedAt?: boolean; readonly ignoreArchivedAt?: boolean },
): OrchestrationV2RemovedSettledShellSummary | null {
  const candidate = {
    ...thread,
    ...(options?.ignoreDeletedAt === true ? { deletedAt: null } : {}),
    ...(options?.ignoreArchivedAt === true ? { archivedAt: null } : {}),
  };
  if (!isTopLevelListVisibleThreadRecord(candidate)) {
    return null;
  }
  if (candidate.pinnedAt != null) {
    return null;
  }
  const isSettled =
    candidate.settledOverride === "settled" ||
    (candidate.settledAt != null && candidate.settledOverride !== "active");
  if (!isSettled) {
    return null;
  }
  return {
    projectId: candidate.projectId,
    isAutomation: isAutomationThread({
      id: candidate.id,
      origin: candidate.origin,
      createdBy: candidate.createdBy,
      creationSource: candidate.creationSource,
      lineage: candidate.lineage,
    }),
  };
}

function accumulateOmittedSettledShellCount(
  countsByProject: Record<ProjectId, { total: number; automation: number }>,
  shell: OrchestrationV2ThreadShell,
): void {
  const summary = classifyOmittedSettledShell(shell);
  if (summary === null) {
    return;
  }
  const automationIncrement = summary.isAutomation ? 1 : 0;
  const existing = countsByProject[summary.projectId];
  if (existing === undefined) {
    countsByProject[summary.projectId] = {
      total: 1,
      automation: automationIncrement,
    };
  } else {
    existing.total += 1;
    existing.automation += automationIncrement;
  }
}

function includeShellInUnsettledSnapshot(shell: OrchestrationV2ThreadShell): boolean {
  if (shell.settledOverride === "active") return true;
  if (shell.settledAt == null && shell.settledOverride !== "settled") return true;
  if (shell.pinnedAt != null) return true;
  if (shell.pendingRuntimeRequest != null && shell.pendingRuntimeRequest.kind !== "auth_refresh") {
    return true;
  }
  if (shell.pendingAccessRequest != null) {
    return true;
  }
  if (shell.interactionMode === "plan" && shell.hasActionableProposedPlan === true) {
    return true;
  }
  const parkAtIdle = (shell.pendingBackgroundTasks?.length ?? 0) > 0 && shell.status !== "failed";
  const runtimeStatus =
    shell.latestRunId === null && shell.activeProviderThreadId === null
      ? null
      : parkAtIdle
        ? "idle"
        : (shell.activityRunStatus ?? shell.status);
  if (
    shell.activeRunId !== null ||
    (runtimeStatus !== null && ACTIVE_UNSETTLED_RUNTIME_STATUSES.has(runtimeStatus))
  ) {
    return true;
  }
  if (runtimeStatus === "failed") {
    if (shell.manualUnreadAt != null || shell.lastVisitedAt == null) return true;
    const latestRunCompletedAt =
      shell.latestRunId === null
        ? null
        : shell.latestRunCompletedAt === undefined
          ? shell.updatedAt
          : shell.latestRunCompletedAt;
    const latestRunAt =
      shell.latestRunId !== null
        ? (latestRunCompletedAt ?? shell.latestRunRequestedAt ?? null)
        : null;
    const reviewAt = latestRunAt ?? shell.latestUserMessageAt ?? shell.createdAt;
    if (DateTime.toEpochMillis(reviewAt) > DateTime.toEpochMillis(shell.lastVisitedAt)) {
      return true;
    }
  }
  return false;
}

// Cap the orchestration_events range scan for incremental shell cache refreshes,
// fall back to a full rebuild once too many distinct threads changed, and rebuild
// periodically as a safety net for projection repairs that write without events.
const SHELL_CACHE_MAX_EVENT_SCAN = 20_000;
const SHELL_CACHE_MAX_DIRTY_THREADS = 250;
const SHELL_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const layer: Layer.Layer<ProjectionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runPresentations = new Map<string, OrchestrationV2MessagePresentation>();
    let presentationRevision = 0;
    const invalidatePresentation = (event: OrchestrationV2DomainEvent) => {
      if (event.type === "message.updated" && event.payload.role === "user") {
        presentationRevision++;
        runPresentations.delete(`${event.threadId}:${event.payload.runId}`);
      }
    };

    // For run upserts: a snapshot without `path` keeps the value another event recorded there.
    const keepRecordedRunField = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(excluded.payload_json, ${path}) IS NULL
          AND json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          json_extract(orchestration_v2_projection_runs.payload_json, ${path})
        )
        ELSE ${payload}
      END
    `;

    // Threads whose projection rows this process wrote since the shell cache last
    // refreshed. See shellCache below.
    const dirtyShellThreads = new Set<ThreadId>();
    const apply: ProjectionStoreV2Shape["apply"] = (event) =>
      Effect.gen(function* () {
        invalidatePresentation(event);
        dirtyShellThreads.add(event.threadId);
        switch (event.type) {
          case "thread.created":
          case "thread.archived":
          case "thread.unarchived":
          case "thread.deleted":
          case "thread.settled":
          case "thread.unsettled":
          case "thread.snoozed":
          case "thread.unsnoozed":
          case "thread.auto-settle-set":
          case "thread.pinned":
          case "thread.unpinned":
          case "thread.pin-reordered":
          case "thread.active-reordered":
          case "thread.visited":
          case "thread.marked-unread":
          case "thread.metadata-updated":
          case "thread.pull-request-synced":
          case "thread.runtime-mode-updated":
          case "thread.interaction-mode-updated":
          case "thread.model-selection-updated":
          case "thread.provider-switched": {
            const previousProjectId =
              event.type === "thread.metadata-updated"
                ? (yield* sql<{ readonly project_id: string }>`
                      SELECT project_id
                      FROM orchestration_v2_projection_threads
                      WHERE thread_id = ${event.payload.id}
                      LIMIT 1
                    `)[0]?.project_id
                : undefined;
            const payloadJson = yield* encodeThreadPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id,
                project_id,
                title,
                default_provider,
                provider_instance_id,
                runtime_mode,
                interaction_mode,
                active_provider_thread_id,
                created_at,
                updated_at,
                archived_at,
                deleted_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.projectId},
                ${event.payload.title},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.runtimeMode},
                ${event.payload.interactionMode},
                ${event.payload.activeProviderThreadId},
                ${formatIsoTimestamp(event.payload.createdAt)},
                ${formatIsoTimestamp(event.payload.updatedAt)},
                ${formatNullableIsoTimestamp(event.payload.archivedAt)},
                ${formatNullableIsoTimestamp(event.payload.deletedAt)},
                ${payloadJson}
              )
              ON CONFLICT(thread_id)
              DO UPDATE SET
                project_id = excluded.project_id,
                title = excluded.title,
                default_provider = excluded.default_provider,
                provider_instance_id = excluded.provider_instance_id,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                active_provider_thread_id = excluded.active_provider_thread_id,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at,
                deleted_at = excluded.deleted_at,
                payload_json = excluded.payload_json
            `;
            if (
              event.type === "thread.metadata-updated" &&
              previousProjectId !== undefined &&
              previousProjectId !== event.payload.projectId &&
              event.payload.archivedAt === null &&
              event.payload.deletedAt === null
            ) {
              // Keep bound scheduled tasks aligned with their thread's project as soon
              // as the move commits, including paused/blocked/waiting rows. Mirrors
              // #597's boundaries: fresh/reused schedules (thread_id IS NULL), goal
              // wakes, Director-managed responsibilities, and archived/deleted moves
              // keep their existing project. Leaves updated_at untouched so in-flight
              // scheduled runs fenced on updated_at can still settle cleanly.
              const goalTaskGlob = `${agentGoalTaskId("")}?*`;
              yield* sql`
                UPDATE scheduled_tasks
                SET project_id = ${event.payload.projectId}
                WHERE thread_id = ${event.payload.id}
                  AND project_id <> ${event.payload.projectId}
                  AND task_id NOT GLOB ${goalTaskGlob}
                  AND NOT EXISTS (
                    SELECT 1
                    FROM agent_director_responsibilities r
                    WHERE r.task_id = scheduled_tasks.task_id
                  )
              `;
            }
            break;
          }
          case "run.created":
          case "run.updated": {
            const payloadJson = yield* encodeRunPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id,
                thread_id,
                ordinal,
                provider,
                provider_instance_id,
                provider_thread_id,
                status,
                requested_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.ordinal},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.status},
                ${formatIsoTimestamp(event.payload.requestedAt)},
                ${formatNullableIsoTimestamp(event.payload.completedAt)},
                ${payloadJson}
              )
              ON CONFLICT(run_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                ordinal = excluded.ordinal,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                status = excluded.status,
                requested_at = excluded.requested_at,
                completed_at = excluded.completed_at,
                payload_json = ${keepRecordedRunField(
                  keepRecordedRunField(sql`excluded.payload_json`, "$.delegatedCompletion"),
                  "$.restartCancelledBackgroundWork",
                )}
            `;
            break;
          }
          case "run.background-work-cancelled": {
            // Only this field changes, so a concurrent lifecycle write is never regressed.
            const workJson = yield* encodeRestartCancelledBackgroundWork(
              event.payload.restartCancelledBackgroundWork,
            );
            yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.restartCancelledBackgroundWork',
                json(${workJson})
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "run-attempt.created":
          case "run-attempt.updated": {
            const payloadJson = yield* encodeRunAttemptPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_run_attempts (
                attempt_id,
                thread_id,
                run_id,
                attempt_ordinal,
                root_node_id,
                provider,
                provider_instance_id,
                provider_thread_id,
                provider_turn_id,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.runId},
                ${event.payload.attemptOrdinal},
                ${event.payload.rootNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.status},
                ${payloadJson}
              )
              ON CONFLICT(attempt_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                attempt_ordinal = excluded.attempt_ordinal,
                root_node_id = excluded.root_node_id,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                status = excluded.status,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "node.updated": {
            const payloadJson = yield* encodeNodePayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_nodes (
                node_id,
                thread_id,
                run_id,
                parent_node_id,
                root_node_id,
                kind,
                status,
                provider_thread_id,
                provider_turn_id,
                runtime_request_id,
                checkpoint_scope_id,
                started_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.rootNodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.runtimeRequestId},
                ${event.payload.checkpointScopeId},
                ${formatNullableIsoTimestamp(event.payload.startedAt)},
                ${formatNullableIsoTimestamp(event.payload.completedAt)},
                ${payloadJson}
              )
              ON CONFLICT(node_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                parent_node_id = excluded.parent_node_id,
                root_node_id = excluded.root_node_id,
                kind = excluded.kind,
                status = excluded.status,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                runtime_request_id = excluded.runtime_request_id,
                checkpoint_scope_id = excluded.checkpoint_scope_id,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "subagent.updated": {
            const payloadJson = yield* encodeSubagentPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_subagents (
                subagent_id,
                thread_id,
                run_id,
                parent_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_thread_id,
                child_thread_id,
                origin,
                status,
                started_at,
                completed_at,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.childThreadId},
                ${event.payload.origin},
                ${event.payload.status},
                ${formatNullableIsoTimestamp(event.payload.startedAt)},
                ${formatNullableIsoTimestamp(event.payload.completedAt)},
                ${formatIsoTimestamp(event.payload.updatedAt)},
                ${payloadJson}
              )
              ON CONFLICT(subagent_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                parent_node_id = excluded.parent_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                child_thread_id = excluded.child_thread_id,
                origin = excluded.origin,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                updated_at = excluded.updated_at,
                payload_json = CASE
                  WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                    AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS NOT NULL
                  THEN json_set(
                    excluded.payload_json,
                    '$.completionDelivery',
                    json_extract(
                      orchestration_v2_projection_subagents.payload_json,
                      '$.completionDelivery'
                    )
                  )
                  ELSE excluded.payload_json
                END
            `;
            break;
          }
          case "provider-session.attached":
          case "provider-session.updated": {
            const payloadJson = yield* encodeProviderSessionPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_provider_sessions (
                provider_session_id,
                thread_id,
                provider,
                driver,
                provider_instance_id,
                status,
                model,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.status},
                ${event.payload.model},
                ${formatIsoTimestamp(event.payload.updatedAt)},
                ${payloadJson}
              )
              ON CONFLICT(provider_session_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                status = excluded.status,
                model = excluded.model,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            if (event.type === "provider-session.attached") {
              yield* sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
                  provider_session_id,
                  thread_id
                )
                VALUES (${event.payload.id}, ${event.threadId})
              `;
            }
            break;
          }
          case "provider-session.detached": {
            yield* sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${event.payload.providerSessionId}
                AND thread_id = ${event.threadId}
            `;
            break;
          }
          case "provider-thread.updated": {
            const payloadJson = yield* encodeProviderThreadPayload(event.payload);
            const updatedAt = formatIsoTimestamp(event.payload.updatedAt);
            yield* sql`
              INSERT INTO orchestration_v2_projection_provider_threads (
                provider_thread_id,
                thread_id,
                owner_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_session_id,
                status,
                first_run_ordinal,
                last_run_ordinal,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.appThreadId},
                ${event.payload.ownerNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerSessionId},
                ${event.payload.status},
                ${event.payload.firstRunOrdinal},
                ${event.payload.lastRunOrdinal},
                ${updatedAt},
                ${payloadJson}
              )
              ON CONFLICT(provider_thread_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                owner_node_id = excluded.owner_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_session_id = excluded.provider_session_id,
                status = excluded.status,
                first_run_ordinal = excluded.first_run_ordinal,
                last_run_ordinal = excluded.last_run_ordinal,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            if (
              event.payload.appThreadId !== null &&
              !isQueuedProviderThreadPlaceholder(event.payload)
            ) {
              yield* sql`
                UPDATE orchestration_v2_projection_threads
                SET
                  active_provider_thread_id = ${event.payload.id},
                  updated_at = ${updatedAt},
                  payload_json = json_set(
                    payload_json,
                    '$.activeProviderThreadId',
                    ${event.payload.id},
                    '$.updatedAt',
                    ${updatedAt}
                  )
                WHERE thread_id = ${event.payload.appThreadId}
              `;
            }
            break;
          }
          case "provider-turn.updated": {
            const existingRows =
              event.payload.tokenUsage === undefined || event.payload.answeringModel === undefined
                ? yield* sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_turns
                    WHERE provider_turn_id = ${event.payload.id}
                    LIMIT 1
                  `
                : [];
            const existing = existingRows[0];
            const providerTurn =
              existing === undefined
                ? event.payload
                : upsertProviderTurn(
                    [yield* decodeProviderTurnPayload(existing.payload_json)],
                    event.payload,
                  )[0]!;
            const payloadJson = yield* encodeProviderTurnPayload(providerTurn);
            yield* sql`
              INSERT INTO orchestration_v2_projection_provider_turns (
                provider_turn_id,
                thread_id,
                provider_thread_id,
                node_id,
                run_attempt_id,
                ordinal,
                status,
                started_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${providerTurn.providerThreadId},
                ${providerTurn.nodeId},
                ${providerTurn.runAttemptId},
                ${providerTurn.ordinal},
                ${providerTurn.status},
                ${formatNullableIsoTimestamp(providerTurn.startedAt)},
                ${formatNullableIsoTimestamp(providerTurn.completedAt)},
                ${payloadJson}
              )
              ON CONFLICT(provider_turn_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider_thread_id = excluded.provider_thread_id,
                node_id = excluded.node_id,
                run_attempt_id = excluded.run_attempt_id,
                ordinal = excluded.ordinal,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "runtime-request.updated": {
            const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_runtime_requests (
                runtime_request_id,
                thread_id,
                node_id,
                provider_turn_id,
                kind,
                status,
                created_at,
                resolved_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.nodeId},
                ${event.payload.providerTurnId},
                ${event.payload.kind},
                ${event.payload.status},
                ${formatIsoTimestamp(event.payload.createdAt)},
                ${formatNullableIsoTimestamp(event.payload.resolvedAt)},
                ${payloadJson}
              )
              ON CONFLICT(runtime_request_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                node_id = excluded.node_id,
                provider_turn_id = excluded.provider_turn_id,
                kind = excluded.kind,
                status = excluded.status,
                created_at = excluded.created_at,
                resolved_at = excluded.resolved_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "message.updated": {
            const payloadJson = yield* encodeMessagePayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_messages (
                message_id,
                thread_id,
                run_id,
                node_id,
                role,
                streaming,
                created_at,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.role},
                ${booleanInt(event.payload.streaming)},
                ${formatIsoTimestamp(event.payload.createdAt)},
                ${formatIsoTimestamp(event.payload.updatedAt)},
                ${payloadJson}
              )
              ON CONFLICT(message_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                role = excluded.role,
                streaming = excluded.streaming,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "plan.updated": {
            const payloadJson = yield* encodePlanPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_plans (
                plan_id,
                thread_id,
                run_id,
                node_id,
                kind,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${payloadJson}
              )
              ON CONFLICT(plan_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                kind = excluded.kind,
                status = excluded.status,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "turn-item.updated": {
            const payloadJson = yield* encodeTurnItemPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id,
                thread_id,
                run_id,
                node_id,
                provider_thread_id,
                provider_turn_id,
                parent_item_id,
                ordinal,
                type,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.parentItemId},
                ${event.payload.ordinal},
                ${event.payload.type},
                ${event.payload.status},
                ${formatIsoTimestamp(event.payload.updatedAt)},
                ${payloadJson}
              )
              ON CONFLICT(turn_item_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                parent_item_id = excluded.parent_item_id,
                ordinal = excluded.ordinal,
                type = excluded.type,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "checkpoint-scope.created": {
            const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_checkpoint_scopes (
                scope_id,
                thread_id,
                run_id,
                node_id,
                parent_scope_id,
                provider_thread_id,
                kind,
                ordinal_within_parent,
                advances_app_run_count,
                created_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.parentScopeId},
                ${event.payload.providerThreadId},
                ${event.payload.kind},
                ${event.payload.ordinalWithinParent},
                ${booleanInt(event.payload.advancesAppRunCount)},
                ${formatIsoTimestamp(event.payload.createdAt)},
                ${payloadJson}
              )
              ON CONFLICT(scope_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                parent_scope_id = excluded.parent_scope_id,
                provider_thread_id = excluded.provider_thread_id,
                kind = excluded.kind,
                ordinal_within_parent = excluded.ordinal_within_parent,
                advances_app_run_count = excluded.advances_app_run_count,
                created_at = excluded.created_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "checkpoint.captured": {
            const payloadJson = yield* encodeCheckpointPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_checkpoints (
                checkpoint_id,
                thread_id,
                scope_id,
                run_id,
                node_id,
                parent_checkpoint_id,
                ordinal_within_scope,
                app_run_ordinal,
                status,
                captured_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.scopeId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.parentCheckpointId},
                ${event.payload.ordinalWithinScope},
                ${event.payload.appRunOrdinal},
                ${event.payload.status},
                ${formatIsoTimestamp(event.payload.capturedAt)},
                ${payloadJson}
              )
              ON CONFLICT(checkpoint_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                scope_id = excluded.scope_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                parent_checkpoint_id = excluded.parent_checkpoint_id,
                ordinal_within_scope = excluded.ordinal_within_scope,
                app_run_ordinal = excluded.app_run_ordinal,
                status = excluded.status,
                captured_at = excluded.captured_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "checkpoint.rollback-requested":
            break;
          case "context-handoff.updated": {
            const rows =
              event.payload.preservedFromPrior !== undefined &&
              event.payload.preservedFromPrior.length > 0
                ? yield* sql<{ readonly payload_json: string }>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_context_handoffs
                    WHERE context_handoff_id = ${event.payload.id}
                  `
                : [];
            const existing =
              rows[0] === undefined
                ? undefined
                : yield* decodeContextHandoffPayload(rows[0].payload_json);
            const hydrated = hydrateContextHandoffFromPrior(event.payload, existing);
            const payloadJson = yield* encodeContextHandoffPayload(hydrated);
            yield* sql`
              INSERT INTO orchestration_v2_projection_context_handoffs (
                context_handoff_id,
                thread_id,
                target_run_id,
                to_provider_thread_id,
                strategy,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${hydrated.id},
                ${hydrated.threadId},
                ${hydrated.targetRunId},
                ${hydrated.toProviderThreadId},
                ${hydrated.strategy},
                ${hydrated.status},
                ${formatIsoTimestamp(hydrated.updatedAt)},
                ${payloadJson}
              )
              ON CONFLICT(context_handoff_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                target_run_id = excluded.target_run_id,
                to_provider_thread_id = excluded.to_provider_thread_id,
                strategy = excluded.strategy,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
          case "context-transfer.created":
          case "context-transfer.updated": {
            const payloadJson = yield* encodeContextTransferPayload(event.payload);
            yield* sql`
              INSERT INTO orchestration_v2_projection_context_transfers (
                context_transfer_id,
                source_thread_id,
                target_thread_id,
                target_run_id,
                type,
                status,
                source_provider,
                target_provider,
                source_provider_instance_id,
                target_provider_instance_id,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.sourceThreadId},
                ${event.payload.targetThreadId},
                ${event.payload.targetRunId},
                ${event.payload.type},
                ${event.payload.status},
                ${event.payload.sourceProviderInstanceId},
                ${event.payload.targetProviderInstanceId},
                ${event.payload.sourceProviderInstanceId},
                ${event.payload.targetProviderInstanceId},
                ${formatIsoTimestamp(event.payload.updatedAt)},
                ${payloadJson}
              )
              ON CONFLICT(context_transfer_id)
              DO UPDATE SET
                source_thread_id = excluded.source_thread_id,
                target_thread_id = excluded.target_thread_id,
                target_run_id = excluded.target_run_id,
                type = excluded.type,
                status = excluded.status,
                source_provider = excluded.source_provider,
                target_provider = excluded.target_provider,
                source_provider_instance_id = excluded.source_provider_instance_id,
                target_provider_instance_id = excluded.target_provider_instance_id,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `;
            break;
          }
        }

        if (
          event.type !== "thread.created" &&
          event.type !== "thread.archived" &&
          event.type !== "thread.unarchived" &&
          event.type !== "thread.deleted" &&
          event.type !== "thread.settled" &&
          event.type !== "thread.unsettled" &&
          event.type !== "thread.snoozed" &&
          event.type !== "thread.unsnoozed" &&
          event.type !== "thread.auto-settle-set" &&
          event.type !== "thread.pinned" &&
          event.type !== "thread.unpinned" &&
          event.type !== "thread.pin-reordered" &&
          event.type !== "thread.active-reordered" &&
          event.type !== "thread.visited" &&
          event.type !== "thread.marked-unread" &&
          event.type !== "thread.metadata-updated" &&
          event.type !== "thread.pull-request-synced" &&
          event.type !== "thread.runtime-mode-updated" &&
          event.type !== "thread.interaction-mode-updated" &&
          event.type !== "thread.model-selection-updated" &&
          event.type !== "thread.provider-switched"
        ) {
          const occurredAt = formatIsoTimestamp(event.occurredAt);
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET
              updated_at = ${occurredAt},
              payload_json = json_set(payload_json, '$.updatedAt', ${occurredAt})
            WHERE thread_id = ${event.threadId}
          `;
        }
      }).pipe(
        Effect.tap(() => Effect.sync(() => invalidatePresentation(event))),
        Effect.mapError(
          (cause) =>
            new ProjectionStoreApplyEventError({
              eventType: event.type,
              cause,
            }),
        ),
      );

    const readPresentationTriggers = (threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
      Effect.gen(function* () {
        const result = new Map<string, OrchestrationV2ConversationMessage>();
        if (runIds.length === 0) return result;
        const rows = yield* sql<PayloadRow & { run_id: string }>`
        SELECT message.payload_json, run.run_id FROM orchestration_v2_projection_runs AS run
        JOIN orchestration_v2_projection_messages AS message
          ON message.message_id = COALESCE((
            SELECT human.message_id FROM orchestration_v2_projection_messages AS human
            WHERE +human.thread_id = run.thread_id AND human.run_id = run.run_id AND human.role = 'user'
              AND json_extract(human.payload_json, '$.createdBy') = 'user'
            ORDER BY +human.created_at DESC, human.message_id DESC LIMIT 1
          ), json_extract(run.payload_json, '$.userMessageId')) AND message.thread_id = run.thread_id
        WHERE +run.thread_id = ${threadId} AND run.run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))`;
        for (const row of rows)
          result.set(row.run_id, yield* decodeMessagePayload(row.payload_json));
        return result;
      });

    // Read-time rule, so old runs show their replies without a stored-data rewrite. It reads past
    // the page because a later run decides whether a reply folds.
    const readReplyLabels = (threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
      Effect.gen(function* () {
        if (runIds.length === 0) return resolveReplyLabels([]);
        const threads = yield* sql<{ readonly relationship: string | null }>`
          SELECT json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
        if (threads[0]?.relationship === "subagent") return resolveReplyLabels([]);
        const runRows = yield* sql<{
          readonly run_id: RunId;
          readonly status: OrchestrationV2Run["status"];
        }>`
          WITH page AS (
            SELECT MIN(ordinal) AS first_ordinal, MAX(ordinal) AS last_ordinal
            FROM orchestration_v2_projection_runs
            WHERE +thread_id = ${threadId}
              AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
          )
          SELECT run.run_id, run.status FROM orchestration_v2_projection_runs AS run, page
          WHERE run.thread_id = ${threadId}
            AND run.ordinal BETWEEN page.first_ordinal
              AND page.last_ordinal + ${REPLY_FOLD_LOOKAHEAD_RUNS}
          ORDER BY run.ordinal ASC`;
        const pageRunIds = runRows.map((row) => row.run_id);
        if (pageRunIds.length === 0) return resolveReplyLabels([]);
        const triggers = yield* readPresentationTriggers(threadId, pageRunIds);
        const replyRows = yield* sql<{
          readonly run_id: string;
          readonly message_id: MessageId;
          readonly created_at: string;
          readonly text: string;
        }>`
          SELECT run_id, message_id, created_at, text FROM (
            SELECT run_id, message_id, created_at, json_extract(payload_json, '$.text') AS text,
              ROW_NUMBER() OVER (
                PARTITION BY run_id ORDER BY created_at DESC, message_id DESC
              ) AS newest
            FROM orchestration_v2_projection_messages
            WHERE +thread_id = ${threadId} AND role = 'assistant'
              AND run_id IN (SELECT value FROM json_each(${encodeIdList(pageRunIds)}))
              AND TRIM(json_extract(payload_json, '$.text')) <> ''
              AND json_extract(payload_json, '$.createdBy') IS NOT 'system'
          ) WHERE newest = 1`;
        const replies = new Map(replyRows.map((row) => [row.run_id, row]));
        return resolveReplyLabels(
          runRows.map((row): ReplyRun => {
            const trigger = triggers.get(row.run_id);
            const reply = replies.get(row.run_id);
            return {
              id: row.run_id,
              status: row.status,
              isWake: trigger !== undefined && resolveMessagePresentation(trigger) === "activity",
              reply:
                reply === undefined
                  ? null
                  : {
                      id: reply.message_id,
                      createdAtMs: Date.parse(reply.created_at),
                      text: reply.text,
                    },
            };
          }),
        );
      });

    // The projection owns invalidation, including human steering through commands. Provider
    // token flushes only consult this bounded cache; a missing trigger is never cached.
    const getRunPresentation: ProjectionStoreV2Shape["getRunPresentation"] = (threadId, runId) =>
      Effect.gen(function* () {
        const key = `${threadId}:${runId}`;
        const cached = runPresentations.get(key);
        if (cached !== undefined) {
          runPresentations.delete(key);
          runPresentations.set(key, cached);
          return cached;
        }
        const revision = presentationRevision;
        const trigger = (yield* readPresentationTriggers(threadId, [runId])).get(runId);
        if (trigger === undefined) return "conversation" as const;
        const presentation = resolveMessagePresentation(trigger);
        if (revision === presentationRevision) {
          runPresentations.set(key, presentation);
          if (runPresentations.size > 256)
            runPresentations.delete(runPresentations.keys().next().value!);
        }
        return presentation;
      }).pipe(Effect.mapError(controlReadError(threadId)));

    const readCanonicalProjection = (
      threadId: ThreadId,
      window?: SnapshotWindow,
      fields?: ReadonlyArray<ProjectionRecordField>,
      filter?: ProjectionRecordFilter,
    ) =>
      Effect.gen(function* () {
        const threadRows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
        const threadRow = threadRows[0];
        if (!threadRow) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }

        const matchesRecoveryTurnItemIndex =
          filter?.turnItemTypes !== undefined &&
          filter.turnItemTypes.length > 0 &&
          filter.turnItemTypes.every(
            (type) =>
              type === "command_execution" || type === "dynamic_tool" || type === "subagent",
          ) &&
          filter?.turnItemStatuses !== undefined &&
          filter.turnItemStatuses.length > 0 &&
          filter.turnItemStatuses.every(
            (status) => status === "pending" || status === "running" || status === "waiting",
          );
        const matchesFilteredTurnItemTypeIndex =
          !matchesRecoveryTurnItemIndex &&
          filter?.turnItemRunId === undefined &&
          filter?.turnItemRunIds === undefined &&
          filter?.turnItemTypes !== undefined &&
          filter.turnItemTypes.length > 0 &&
          filter.turnItemTypes.every(
            (type) =>
              type !== "command_execution" &&
              type !== "reasoning" &&
              type !== "dynamic_tool" &&
              type !== "checkpoint",
          );
        const matchesActiveStatusTurnItemIndex =
          !matchesRecoveryTurnItemIndex &&
          filter?.turnItemStatuses !== undefined &&
          filter.turnItemStatuses.length > 0 &&
          filter.turnItemStatuses.every(
            (status) => status === "pending" || status === "running" || status === "waiting",
          );
        const singleFilteredTurnItemType =
          matchesFilteredTurnItemTypeIndex && filter?.turnItemTypes?.length === 1
            ? filter.turnItemTypes[0]
            : undefined;
        const turnItemNonNullRunIds =
          filter?.turnItemRunIds === undefined
            ? undefined
            : filter.turnItemRunIds.filter((id): id is RunId => id !== null);
        const turnItemIncludesNullRunId = filter?.turnItemRunIds?.includes(null) ?? false;
        const turnItemRunIdsPredicate =
          filter?.turnItemRunIds === undefined || turnItemNonNullRunIds === undefined
            ? sql``
            : turnItemIncludesNullRunId
              ? turnItemNonNullRunIds.length === 0
                ? sql`AND run_id IS NULL`
                : sql`AND (run_id IN (SELECT value FROM json_each(${encodeIdList(turnItemNonNullRunIds)})) OR run_id IS NULL)`
              : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(turnItemNonNullRunIds)}))`;
        const matchesRunIdTurnItemIndex =
          !matchesRecoveryTurnItemIndex &&
          (filter?.turnItemRunId !== undefined ||
            (filter?.turnItemRunIds !== undefined &&
              (!turnItemIncludesNullRunId || (turnItemNonNullRunIds?.length ?? 0) === 0)));
        const preferNonOrdinalIndex =
          matchesRecoveryTurnItemIndex ||
          (matchesFilteredTurnItemTypeIndex && singleFilteredTurnItemType === undefined) ||
          matchesActiveStatusTurnItemIndex ||
          matchesRunIdTurnItemIndex;
        const emptyTurnItemFilter =
          window === undefined &&
          (filter?.turnItemTypes?.length === 0 ||
            filter?.turnItemStatuses?.length === 0 ||
            filter?.turnItemRunIds?.length === 0);
        const boundedTurnItemRows: ReadonlyArray<PayloadRow & { readonly proof?: number }> =
          (fields !== undefined && !fields.includes("turnItems")) || emptyTurnItemFilter
            ? []
            : window === undefined
              ? yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId}
                  ${matchesRecoveryTurnItemIndex ? sql`AND type IN ('command_execution', 'dynamic_tool', 'subagent') AND status IN ('pending', 'running', 'waiting')` : sql``}
                  ${matchesActiveStatusTurnItemIndex ? sql`AND status IN ('pending', 'running', 'waiting')` : sql``}
                  ${matchesFilteredTurnItemTypeIndex ? sql`AND type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')` : sql``}
                  ${singleFilteredTurnItemType !== undefined ? sql`AND type = ${singleFilteredTurnItemType}` : filter?.turnItemTypes === undefined ? sql`` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
                  ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
                  ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
                  ${turnItemRunIdsPredicate}
                ORDER BY ${preferNonOrdinalIndex ? sql`+ordinal` : sql`ordinal`} ASC, turn_item_id ASC
              `
              : yield* sql<PayloadRow & { readonly proof: number }>`
                WITH eligible AS NOT MATERIALIZED (
                  SELECT item.payload_json, item.ordinal, item.turn_item_id,
                    item.run_id, item.node_id, item.type
                  FROM orchestration_v2_projection_turn_items AS item
                  LEFT JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = item.run_id
                  WHERE item.thread_id = ${threadId}
                    AND item.ordinal <= COALESCE(
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${threadId}
                          AND turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    AND (
                      ${window.requiredRunId ?? null} IS NOT NULL
                      OR (
                        (run.status IS NULL OR run.status <> 'rolled_back')
                        AND NOT (
                          item.type = 'user_message'
                          AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
                          AND run.status IS 'cancelled'
                        )
                      )
                    )
                    AND (
                      ${window.requiredRunId ?? null} IS NULL
                      OR (
                        item.run_id IS NULL
                        AND EXISTS (
                          SELECT 1
                          FROM orchestration_v2_projection_threads AS source_thread
                          WHERE source_thread.thread_id = item.thread_id
                            AND json_extract(source_thread.payload_json, '$.historyOrigin') = 'v1_import'
                        )
                      )
                      OR run.ordinal <= (
                        SELECT required_run.ordinal
                        FROM orchestration_v2_projection_runs AS required_run
                        WHERE required_run.thread_id = item.thread_id
                          AND required_run.run_id = ${window.requiredRunId ?? null}
                        LIMIT 1
                      )
                    )
                    AND NOT (
                      item.type = 'run_interrupt_result'
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_run_attempts AS attempt
                        WHERE attempt.run_id = item.run_id
                          AND attempt.root_node_id = item.node_id
                          AND attempt.status = 'superseded'
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS request
                        WHERE request.thread_id = item.thread_id
                          AND request.run_id = item.run_id
                          AND request.type = 'run_interrupt_request'
                      )
                    )
                ), turn_anchors AS (
                  SELECT ordinal, payload_json
                  FROM eligible
                  WHERE type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
                    AND type = 'user_message'
                    AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
                    AND ${window.userTurnLimit ?? null} IS NOT NULL
                  ORDER BY ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), user_anchors AS (
                  SELECT ordinal
                  FROM turn_anchors
                  WHERE json_extract(payload_json, '$.createdBy') = 'user'
                  ORDER BY ordinal DESC
                  LIMIT ${(window.userTurnLimit ?? 0) + 2}
                ), boundary AS (
                  SELECT CASE
                    WHEN COUNT(*) >= ${(window.userTurnLimit ?? 0) + 2} THEN MIN(ordinal)
                    WHEN (SELECT COUNT(*) FROM turn_anchors) >= ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                      THEN (SELECT MIN(ordinal) FROM turn_anchors)
                    ELSE 0
                  END AS ordinal, (SELECT COUNT(*) FROM turn_anchors) AS anchors
                  FROM user_anchors
                ), windowed AS (
                  -- Keep large tool outputs out of the window sort and unions.
                  -- Fetch JSON by primary key only after choosing the page and proof row.
                  SELECT ordinal, turn_item_id, run_id, type,
                    CASE WHEN ${window.byteBudget ?? null} IS NULL THEN 0
                      ELSE octet_length(payload_json) END AS bytes,
                    turn_item_id IS ${window.anchorItemId ?? null} AS is_anchor
                  FROM eligible
                  WHERE ordinal >= (SELECT ordinal FROM boundary)
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT CASE
                    WHEN ${window.rowLimit} = 0 THEN 0
                    WHEN (SELECT anchors FROM boundary) > 0 THEN -1
                    ELSE ${window.rowLimit}
                  END
                ), costed AS (
                  SELECT *, COALESCE(SUM(CASE WHEN is_anchor THEN 0 ELSE bytes END) OVER (
                    ORDER BY ordinal DESC, turn_item_id DESC
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                  ), 0) AS before_bytes
                  FROM windowed
                ), fitted AS (
                  SELECT *, (
                    ${window.byteBudget ?? null} IS NULL OR is_anchor
                    OR before_bytes = 0 OR before_bytes + bytes <= ${window.byteBudget ?? null}
                  ) AS fits
                  FROM costed
                ), selected AS (
                  SELECT ordinal, turn_item_id, run_id, type, NOT fits AS proof
                  FROM fitted
                  WHERE fits
                    OR before_bytes = (SELECT MIN(before_bytes) FROM fitted WHERE NOT fits)
                ), retained AS (
                  SELECT ordinal, turn_item_id, proof FROM selected
                  UNION
                  SELECT request.ordinal, request.turn_item_id, 0
                  FROM orchestration_v2_projection_turn_items AS request
                  WHERE request.thread_id = ${threadId}
                    AND request.run_id IN (
                      SELECT run_id FROM selected
                      WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
                    )
                    AND request.type = 'run_interrupt_request'
                  UNION
                  SELECT latest.ordinal, latest.turn_item_id, 0
                  FROM (
                    SELECT ordinal, turn_item_id
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId}
                      AND ${window.anchorItemId ?? null} IS NULL
                      AND ${window.requiredRunId ?? null} IS NULL
                    ORDER BY ordinal DESC, turn_item_id DESC
                    LIMIT 1
                  ) AS latest
                ), page AS (
                  SELECT turn_item_id, ordinal, MAX(proof) AS proof
                  FROM retained
                  GROUP BY turn_item_id
                )
                SELECT item.payload_json, page.proof
                FROM page
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                WHERE item.turn_item_id = page.turn_item_id
                ORDER BY page.ordinal ASC, page.turn_item_id ASC
              `;
        if (
          window?.byteBudget !== undefined &&
          boundedTurnItemRows.some((row) => row.proof === 1)
        ) {
          window.onTruncated?.();
        }
        // Reuse the decoded items for cohort IDs and the resulting projection.
        // Parsing these rows separately duplicates every retained tool output.
        const turnItems = yield* decodeRows(decodeTurnItemPayload, threadId)(boundedTurnItemRows);
        const cohortJson = (field: string) =>
          JSON.stringify(
            turnItems.flatMap((payload) => {
              const value = nullableStringField(payload, field);
              return value === null ? [] : [value];
            }),
          );
        const cohortRunIds = cohortJson("runId");
        // A run can contain thousands of completed nodes. Load the visible
        // nodes and live control dependencies, then walk only their ancestors.
        const cohortNodeIds =
          window === undefined
            ? cohortJson("nodeId")
            : encodeIdList(
                (yield* sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND run_id = ${window.requiredRunId ?? null}
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status IN ('queued','preparing','starting','running','waiting')
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE +thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE +thread_id = ${threadId} AND run_id = ${window.requiredRunId ?? null}
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            SELECT node_id FROM retained WHERE node_id IS NOT NULL
          `).map((row) => row.node_id),
              );
        const cohortProviderThreadIds = cohortJson("providerThreadId");
        const cohortProviderTurnIds = cohortJson("providerTurnId");
        const cohortMessageIds = cohortJson("messageId");
        const cohortPlanIds = cohortJson("planId");
        const cohortCheckpointIds = cohortJson("checkpointId");
        const cohortHandoffIds = cohortJson("contextHandoffId");

        const [
          thread,
          runRows,
          attemptRows,
          nodeRows,
          subagentRows,
          providerSessionRows,
          providerThreadRows,
          providerTurnRows,
          runtimeRequestRows,
          messageRows,
          planRows,
          checkpointScopeRows,
          checkpointRows,
          contextHandoffRows,
          contextTransferRows,
        ] = yield* Effect.all([
          decodeThreadPayload(threadRow.payload_json),
          fields !== undefined && !fields.includes("runs")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            WHERE ${filter?.runIds === undefined ? sql`thread_id` : sql`+thread_id`} = ${threadId}
              ${filter?.runIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.runIds)}))`}
            ORDER BY ordinal ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM (
              SELECT run_id, ordinal, payload_json
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('queued','preparing','starting','running','waiting')
              UNION
              SELECT run_id, ordinal, payload_json
              FROM orchestration_v2_projection_runs
              WHERE +thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION
              SELECT run_id, ordinal, payload_json
              FROM orchestration_v2_projection_runs
              WHERE +thread_id = ${threadId}
                AND run_id = ${window.requiredRunId ?? null}
            )
            ORDER BY ordinal ASC
          `,
          fields !== undefined && !fields.includes("attempts")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM (
              SELECT attempt_id, run_id, attempt_ordinal, payload_json
              FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId}
                AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT attempt_id, run_id, attempt_ordinal, payload_json
              FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
            ORDER BY run_id ASC, attempt_ordinal ASC
          `,
          fields !== undefined && !fields.includes("nodes")
            ? Effect.succeed([])
            : window === undefined
              ? filter?.nodeIds?.length === 0 ||
                filter?.nodeRunIds?.length === 0 ||
                filter?.nodeStatuses?.length === 0
                ? Effect.succeed([])
                : filter?.nodeIds !== undefined ||
                    filter?.nodeRunIds !== undefined ||
                    filter?.nodeStatuses !== undefined
                  ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_nodes
            WHERE ${filter.nodeIds !== undefined ? sql`+thread_id = ${threadId}` : sql`thread_id = ${threadId}`}
              ${filter.nodeIds !== undefined ? sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))` : sql``}
              ${filter.nodeRunIds !== undefined ? sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeRunIds)}))` : sql``}
              ${
                filter.nodeStatuses !== undefined &&
                filter.nodeStatuses.every(
                  (status) => status === "pending" || status === "running" || status === "waiting",
                )
                  ? sql`AND status IN ('pending', 'starting', 'running', 'waiting')`
                  : sql``
              }
              ${filter.nodeStatuses !== undefined ? sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.nodeStatuses)}))` : sql``}
            ORDER BY COALESCE(+started_at, ''), node_id ASC
          `
                  : sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId}
            ORDER BY COALESCE(started_at, ''), node_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE +thread_id = ${threadId}
              AND node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            ORDER BY COALESCE(started_at, ''), node_id ASC
          `,
          fields !== undefined && !fields.includes("subagents")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM (
              SELECT subagent_id, started_at, payload_json
              FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId}
                AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT subagent_id, started_at, payload_json
              FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION
              SELECT subagent_id, started_at, payload_json
              FROM orchestration_v2_projection_subagents
              WHERE +thread_id = ${threadId}
                AND parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `,
          fields !== undefined && !fields.includes("providerSessions")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `
              : sql<PayloadRow>`
            SELECT DISTINCT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            LEFT JOIN orchestration_v2_projection_provider_threads AS threads
              ON threads.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
              AND (sessions.status IN ('starting','running','waiting')
                OR threads.provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds})))
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
          fields !== undefined && !fields.includes("providerThreads")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id = ${threadId}
               OR provider_thread_id IN (
                 SELECT pt.provider_thread_id
                 FROM orchestration_v2_projection_provider_threads AS pt
                 CROSS JOIN orchestration_v2_projection_nodes AS n
                   ON n.node_id = pt.owner_node_id
                 WHERE pt.owner_node_id > ''
                   AND n.thread_id = ${threadId}
               )
               OR provider_thread_id IN (
                 SELECT provider_thread_id
                 FROM orchestration_v2_projection_subagents
                 WHERE thread_id = ${threadId}
                   AND provider_thread_id IS NOT NULL
               )
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              OR owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `,
          fields !== undefined && !fields.includes("providerTurns")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId}
            ORDER BY provider_thread_id ASC, ordinal ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM (
              SELECT provider_turn_id, provider_thread_id, ordinal, payload_json
              FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId}
                AND status IN ('starting','running','waiting')
              UNION
              SELECT provider_turn_id, provider_thread_id, ordinal, payload_json
              FROM orchestration_v2_projection_provider_turns
              WHERE +thread_id = ${threadId}
                AND provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
              UNION
              SELECT provider_turn_id, provider_thread_id, ordinal, payload_json
              FROM orchestration_v2_projection_provider_turns
              WHERE +thread_id = ${threadId}
                AND node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
            ORDER BY provider_thread_id ASC, ordinal ASC
          `,
          fields !== undefined && !fields.includes("runtimeRequests")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
            ORDER BY created_at ASC, runtime_request_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
          fields !== undefined && !fields.includes("messages")
            ? Effect.succeed([])
            : window === undefined
              ? filter?.messageTailLimit !== undefined
                ? sql<PayloadRow>`
                  SELECT payload_json FROM (
                    SELECT message_id, created_at, payload_json FROM (
                      SELECT message_id, created_at, payload_json
                      FROM orchestration_v2_projection_messages
                      WHERE ${filter?.messageIds === undefined ? sql`thread_id` : sql`+thread_id`} = ${threadId}
                        ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                        ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                        ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                      ORDER BY created_at DESC, message_id DESC
                      LIMIT ${filter.messageTailLimit}
                    )
                    ${
                      filter.messageUserTailLimit === undefined
                        ? sql``
                        : sql`
                      UNION
                      SELECT message_id, created_at, payload_json FROM (
                        SELECT message_id, created_at, payload_json
                        FROM orchestration_v2_projection_messages
                        WHERE thread_id = ${threadId}
                          AND role = 'user'
                        ORDER BY updated_at DESC, message_id DESC
                        LIMIT ${filter.messageUserTailLimit}
                      )
                    `
                    }
                  )
                  ORDER BY created_at ASC, message_id ASC
                `
                : sql<PayloadRow>`
                  SELECT payload_json FROM orchestration_v2_projection_messages
                  WHERE ${filter?.messageIds === undefined ? sql`thread_id` : sql`+thread_id`} = ${threadId}
                    ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                    ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                    ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                  ORDER BY created_at ASC, message_id ASC
                `
              : sql<PayloadRow>`
                SELECT payload_json FROM (
                  SELECT message_id, created_at, payload_json
                  FROM orchestration_v2_projection_messages
                  WHERE +thread_id = ${threadId}
                    AND message_id IN (SELECT value FROM json_each(${cohortMessageIds}))
                  UNION
                  SELECT message_id, created_at, payload_json
                  FROM orchestration_v2_projection_messages
                  WHERE +thread_id = ${threadId}
                    AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    )
                )
                ORDER BY created_at ASC, message_id ASC
              `,
          fields !== undefined && !fields.includes("plans")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} ORDER BY plan_id ASC
              `
              : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans AS plan
                WHERE plan.thread_id = ${threadId}
                  AND (
                    plan.status = 'active'
                    OR plan.plan_id IN (
                      SELECT value FROM json_each(${cohortPlanIds})
                    )
                  )
                ORDER BY plan_id ASC
              `,
          fields !== undefined && !fields.includes("checkpointScopes")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `,
          fields !== undefined && !fields.includes("checkpoints")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','capturing')
                OR checkpoint_id IN (SELECT value FROM json_each(${cohortCheckpointIds}))
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `,
          fields !== undefined && !fields.includes("contextHandoffs")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} ORDER BY rowid ASC
              `
              : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs AS handoff
                WHERE handoff.thread_id = ${threadId}
                  AND (
                    handoff.status IN ('pending', 'ready')
                    OR handoff.context_handoff_id IN (
                      SELECT value FROM json_each(${cohortHandoffIds})
                    )
                  )
                ORDER BY rowid ASC
              `,
          fields !== undefined && !fields.includes("contextTransfers")
            ? Effect.succeed([])
            : window === undefined
              ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id = ${threadId} OR target_thread_id = ${threadId}
            ORDER BY rowid ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE (source_thread_id = ${threadId} OR target_thread_id = ${threadId})
              AND (status IN ('pending','running','waiting')
                OR target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR json_extract(payload_json, '$.contextHandoffId') IN
                  (SELECT value FROM json_each(${cohortHandoffIds})))
            ORDER BY rowid ASC
          `,
        ]);

        const [
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          plans,
          checkpointScopes,
          checkpoints,
          contextHandoffs,
          contextTransfers,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(runRows),
          decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
          decodeRows(decodeNodePayload, threadId)(nodeRows),
          decodeRows(decodeSubagentPayload, threadId)(subagentRows),
          decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
          decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
          decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
          decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
          decodeRows(decodeMessagePayload, threadId)(messageRows),
          decodeRows(decodePlanPayload, threadId)(planRows),
          decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
          decodeRows(decodeCheckpointPayload, threadId)(checkpointRows),
          decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
          decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
        ]);
        // A metadata read must preserve message ordering without decoding tool output.
        // Skip when turnItems are already loaded (sortMessagesByTurnItemOrder reads them
        // directly), scope bounded/filtered message reads to the returned messages'
        // runs (+ runless items) via the (thread_id, run_id) / (run_id, ordinal) indexes,
        // and include the partial-index predicate on the unbounded branch so SQLite uses
        // orchestration_v2_projection_turn_items_thread_type_ordinal_idx instead of scanning
        // every turn item in timeline_covering_idx.
        const messageOrdinals = new Map<string, number>();
        if (
          fields !== undefined &&
          fields.includes("messages") &&
          !fields.includes("turnItems") &&
          messages.length > 1
        ) {
          const isBoundedMessageRead =
            window !== undefined ||
            filter?.messageIds !== undefined ||
            filter?.messageRunIds !== undefined ||
            filter?.messageTailLimit !== undefined ||
            filter?.messageUserTailLimit !== undefined;
          const scopedRunIds = isBoundedMessageRead
            ? [
                ...new Set(
                  messages
                    .map((message) => message.runId)
                    .filter((runId): runId is RunId => runId !== null),
                ),
              ]
            : null;
          const rows =
            scopedRunIds !== null
              ? yield* sql<{ message_id: string; ordinal: number }>`
                  SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
                  FROM (
                    SELECT ordinal, payload_json
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId}
                      AND run_id IS NULL
                      AND +type IN ('user_message', 'assistant_message')
                    ${
                      scopedRunIds.length === 0
                        ? sql``
                        : sql`
                      UNION ALL
                      SELECT ordinal, payload_json
                      FROM orchestration_v2_projection_turn_items
                      WHERE +thread_id = ${threadId}
                        AND run_id IN ${sql.in(scopedRunIds)}
                        AND +type IN ('user_message', 'assistant_message')
                    `
                    }
                  )
                  GROUP BY json_extract(payload_json, '$.messageId')
                `
              : yield* sql<{ message_id: string; ordinal: number }>`
                  SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId}
                    AND type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
                    AND type IN ('user_message', 'assistant_message')
                  GROUP BY json_extract(payload_json, '$.messageId')
                `;
          for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
        }
        // Resolve only the returned page's run triggers, including triggers outside its window.
        // This is read-time enrichment of legacy records, never a history rewrite.
        const legacyRunIds = new Set<RunId>();
        const replyRunIds = new Set<RunId>();
        if (fields === undefined) {
          for (const row of [...messages, ...turnItems]) {
            if (row.runId === null) continue;
            if ("role" in row ? row.role === "assistant" : row.type === "assistant_message")
              replyRunIds.add(row.runId);
            if (
              "role" in row
                ? row.role === "assistant" && row.presentation === undefined
                : row.type === "assistant_message" && row.presentation === undefined
            )
              legacyRunIds.add(row.runId);
          }
        }
        const triggers = yield* readPresentationTriggers(threadId, [...legacyRunIds]);
        const replyLabels = yield* readReplyLabels(threadId, [...replyRunIds]);
        const runsById = new Map(runs.map((run) => [run.id, run]));
        const rawMessagesById = new Map(messages.map((message) => [message.id, message]));
        const triggerFor = (runId: RunId | null) => {
          if (runId === null) return undefined;
          const run = runsById.get(runId);
          return (
            triggers.get(runId) ??
            (run === undefined ? undefined : rawMessagesById.get(run.userMessageId))
          );
        };
        const enrichedMessages = messages.map((message) => {
          const trigger = message.role === "assistant" ? triggerFor(message.runId) : undefined;
          return {
            ...message,
            presentation:
              replyLabels.get(message.id) ??
              message.presentation ??
              (trigger === undefined
                ? resolveMessagePresentation(message)
                : resolveMessagePresentation(trigger)),
          };
        });
        const messagesById = new Map(enrichedMessages.map((message) => [message.id, message]));
        const enrichedItems = turnItems.map((item) => {
          if (item.type !== "user_message" && item.type !== "assistant_message") return item;
          const message = messagesById.get(item.messageId);
          const trigger = item.type === "assistant_message" ? triggerFor(item.runId) : undefined;
          return {
            ...item,
            presentation:
              replyLabels.get(item.messageId) ??
              item.presentation ??
              message?.presentation ??
              (trigger === undefined
                ? resolveMessagePresentation({
                    ...item,
                    role: item.type === "user_message" ? "user" : "assistant",
                  })
                : resolveMessagePresentation(trigger)),
          };
        });
        const orderedMessages = sortMessagesByTurnItemOrder(
          enrichedMessages,
          turnItems,
          messageOrdinals,
        );
        const projection = {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages: orderedMessages,
          plans,
          turnItems: enrichedItems,
          checkpointScopes,
          checkpoints,
          contextHandoffs,
          contextTransfers,
          visibleTurnItems: [],
          updatedAt: thread.updatedAt,
        } satisfies OrchestrationV2ThreadProjection;
        return fields === undefined ? withLocalVisibleTurnItems(projection) : projection;
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({
                threadId,
                cause,
              }),
        ),
      );

    const readProjection = (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: SnapshotWindow & {
        readonly historyAnchor?:
          | { readonly threadId: ThreadId; readonly itemId: TurnItemId }
          | undefined;
      },
    ): Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> =>
      Effect.gen(function* () {
        const localWindow =
          window?.suppressLocal === true ||
          (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
            ? { ...window, rowLimit: 0, anchorItemId: undefined }
            : window;
        let localTruncated = false;
        const projection = yield* readCanonicalProjection(
          threadId,
          localWindow === undefined
            ? undefined
            : {
                ...localWindow,
                onTruncated: () => {
                  localTruncated = true;
                  window?.onTruncated?.();
                },
              },
        );
        const forkedFrom = projection.thread.forkedFrom;
        if (forkedFrom?.type !== "run" || seenThreadIds.has(forkedFrom.threadId)) {
          return withLocalVisibleTurnItems(projection);
        }

        // The byte cap cut this thread's own history, so ancestors are older
        // than the cut and the next page reaches them.
        if (localTruncated) {
          return withLocalVisibleTurnItems(projection);
        }

        // A row-limited segment without turn anchors must finish paging locally
        // before inherited user turns can influence the page boundary.
        if (
          window?.userTurnLimit !== undefined &&
          localWindow !== undefined &&
          localWindow.rowLimit > 0 &&
          projection.turnItems.length >= localWindow.rowLimit &&
          !projection.turnItems.some(isThreadHistoryTurnStart)
        ) {
          return withLocalVisibleTurnItems(projection);
        }

        const sourceWindow =
          window === undefined
            ? undefined
            : yield* Effect.gen(function* () {
                const historyAnchor = window.historyAnchor;
                const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
                const rows = yield* sql<{ readonly turn_item_id: string }>`
                  WITH fork_run AS (
                    SELECT ordinal
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${forkedFrom.threadId}
                      AND run_id = ${forkedFrom.runId}
                    LIMIT 1
                  ), fork_boundary AS (
                    SELECT (
                      SELECT item.ordinal
                      FROM orchestration_v2_projection_turn_items AS item
                      WHERE item.run_id = run.run_id
                      ORDER BY item.ordinal DESC
                      LIMIT 1
                    ) AS ordinal
                    FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${forkedFrom.threadId}
                      AND run.ordinal <= (SELECT ordinal FROM fork_run)
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS item
                        WHERE item.run_id = run.run_id
                        LIMIT 1
                      )
                    ORDER BY run.ordinal DESC
                    LIMIT 1
                  ), effective_boundary AS (
                    SELECT COALESCE(
                      (SELECT ordinal FROM fork_boundary),
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${forkedFrom.threadId}
                          AND run_id IS NULL
                          AND json_extract(payload_json, '$.historyOrigin') = 'v1_import'
                        ORDER BY ordinal DESC, turn_item_id DESC
                        LIMIT 1
                      ),
                      -1
                    ) AS ordinal
                  )
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${forkedFrom.threadId}
                    AND ordinal <= COALESCE(
                      (SELECT ordinal FROM effective_boundary),
                      -1
                    )
                    AND (
                      ${anchorBelongsToSource ? 1 : 0} = 0
                      OR ordinal <= COALESCE(
                        (SELECT ordinal FROM orchestration_v2_projection_turn_items
                         WHERE thread_id = ${forkedFrom.threadId}
                           AND turn_item_id = ${historyAnchor?.itemId ?? null}
                         LIMIT 1),
                        (SELECT ordinal FROM effective_boundary),
                        -1
                      )
                    )
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT 1
                `;
                const anchor = rows[0]?.turn_item_id;
                const anchorIsInDescendant =
                  historyAnchor !== undefined &&
                  historyAnchor.threadId !== threadId &&
                  historyAnchor.threadId !== forkedFrom.threadId;
                return {
                  rowLimit: window.rowLimit,
                  userTurnLimit: window.userTurnLimit,
                  byteBudget: window.byteBudget,
                  onTruncated: window.onTruncated,
                  requiredRunId: forkedFrom.runId,
                  suppressLocal: anchor === undefined || anchorIsInDescendant,
                  ...(anchor === undefined || anchorIsInDescendant
                    ? {}
                    : { anchorItemId: TurnItemId.make(anchor) }),
                  ...(historyAnchor === undefined || historyAnchor.threadId === threadId
                    ? {}
                    : { historyAnchor }),
                };
              });

        const sourceProjection = yield* readProjection(
          forkedFrom.threadId,
          new Set([...seenThreadIds, threadId]),
          sourceWindow,
        );
        return {
          ...projection,
          visibleTurnItems: buildVisibleTurnItems({
            projection,
            sourceProjection,
          }),
        };
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
      function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
        const clearedInstanceIds = options.clearedInstanceIds ?? [];
        const clearedMatch =
          clearedInstanceIds.length > 0
            ? sql`t.provider_instance_id IN ${sql.in(clearedInstanceIds)}`
            : sql`0`;
        // Indexed latest-run and root-error lookups avoid reading run histories,
        // counting transcript items, or walking fork ancestors on scheduler ticks.
        const rows = yield* sql<{
          readonly payload_json: string;
          readonly run_id: string;
          readonly completed_at: string | null;
          readonly failure_payload_json: string;
          readonly last_error: string | null;
        }>`
          SELECT t.payload_json, r.run_id, r.completed_at,
            item.payload_json AS failure_payload_json,
            (
              SELECT json_extract(session.payload_json, '$.lastError')
              FROM orchestration_v2_projection_provider_session_bindings binding
              CROSS JOIN orchestration_v2_projection_provider_sessions session
                ON session.provider_session_id = binding.provider_session_id
              WHERE binding.thread_id = t.thread_id
                AND session.provider_instance_id = t.provider_instance_id
              ORDER BY session.updated_at DESC, session.provider_session_id DESC
              LIMIT 1
            ) AS last_error
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            ORDER BY latest.ordinal DESC, latest.run_id DESC LIMIT 1
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            AND json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
            AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(COALESCE(r.completed_at, json_extract(t.payload_json, '$.updatedAt')))
            AND (
              (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
                AND json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
                AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
                AND (
                  ${booleanInt(options.failover === true)}
                  OR ${clearedMatch}
                  OR (
                    julianday(json_extract(item.payload_json, '$.failure.resetAt')) <= julianday(${DateTime.formatIso(options.now)})
                    AND (
                      json_extract(t.payload_json, '$.snoozedUntil') IS NULL
                      OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${DateTime.formatIso(options.now)})
                    )
                  )
                )
              )
              OR (
                (
                  json_extract(t.payload_json, '$.limitRecovery.runId') IS NOT r.run_id
                  OR json_extract(t.payload_json, '$.limitRecovery.resetAt') IS NOT json_extract(item.payload_json, '$.failure.resetAt')
                )
                AND (
                  ${booleanInt(options.autoResume)}
                  OR (${booleanInt(options.snooze)} AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)}))
                )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY t.thread_id
        `;
        const candidates: Array<ProjectionLimitRecoveryCandidate> = [];
        for (const row of rows) {
          const thread = yield* decodeThreadPayload(row.payload_json);
          const item = yield* decodeTurnItemPayload(row.failure_payload_json);
          const summary = threadErrorSummary(
            item.type === "error" ? item.failure : null,
            row.last_error,
          );
          if (summary.lastErrorClass !== "usage_limit") continue;
          candidates.push({
            id: thread.id,
            status: "failed",
            lastErrorClass: summary.lastErrorClass,
            usageLimitResetAt: summary.usageLimitResetAt,
            latestRunId: RunId.make(row.run_id),
            latestRunCompletedAt:
              row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
            updatedAt: thread.updatedAt,
            archivedAt: thread.archivedAt,
            settledOverride: thread.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: thread.limitRecovery ?? null,
            snoozedUntil: thread.snoozedUntil ?? null,
            modelSelection: thread.modelSelection,
            lineage: thread.lineage,
            ...(thread.origin === undefined ? {} : { origin: thread.origin }),
            createdBy: thread.createdBy,
            creationSource: thread.creationSource,
          });
        }
        return candidates;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getActiveRunCountsByProviderInstanceId = Effect.fn(
      "ProjectionStore.getActiveRunCountsByProviderInstanceId",
    )(
      function* () {
        // Repeat the partial-index predicate of orchestration_v2_projection_runs_recovery_idx
        // so SQLite seeks active runs through that index instead of scanning historical runs.
        const rows = yield* sql<{
          readonly provider_instance_id: string | null;
          readonly active_count: number;
        }>`
          SELECT
            COALESCE(
              provider_instance_id,
              json_extract(payload_json, '$.providerInstanceId')
            ) AS provider_instance_id,
            COUNT(*) AS active_count
          FROM orchestration_v2_projection_runs
          WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND status IN ('preparing', 'starting', 'running')
          GROUP BY 1
        `;
        const counts = new Map<string, number>();
        for (const row of rows) {
          if (typeof row.provider_instance_id === "string" && row.provider_instance_id.length > 0) {
            counts.set(row.provider_instance_id, Number(row.active_count));
          }
        }
        return counts as ReadonlyMap<string, number>;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
      function* (kind: ProjectionRecoveryKind) {
        if (kind === "subagent-results") {
          // CROSS JOIN locks SQLite's join order to drive from the tiny trigger-maintained
          // pending lookup table and primary-key-seek threads, even on small or freshly
          // ANALYZEd databases where an IN subquery can fall back to scanning threads.
          const rows = yield* sql<{ readonly thread_id: string }>`
            SELECT t.thread_id
            FROM orchestration_v2_projection_pending_subagent_results AS pending
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = pending.thread_id
            WHERE t.deleted_at IS NULL
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          return rows.map((row) => ThreadId.make(row.thread_id));
        }

        if (kind === "restart-stopped") {
          // Drive from the tiny partial covering indexes on interrupted runs and server-restart
          // interrupt turn items, then CROSS JOIN to primary-key-seek threads so SQLite never
          // falls back to scanning runs or threads before or after ANALYZE.
          const rows = yield* sql<{ readonly thread_id: string }>`
            WITH restart_threads AS MATERIALIZED (
              SELECT DISTINCT run.thread_id
              FROM orchestration_v2_projection_runs AS run
              WHERE run.status = 'interrupted'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.run_id = run.run_id
                    AND item.type = 'run_interrupt_request'
                    AND CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.forServerRestart') = 1
                      ELSE 0 END
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS later
                  WHERE later.thread_id = run.thread_id
                    AND later.ordinal > run.ordinal
                    AND later.status <> 'queued'
                )
            )
            SELECT t.thread_id
            FROM restart_threads AS candidate
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = candidate.thread_id
            WHERE t.deleted_at IS NULL
              AND t.archived_at IS NULL
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          return rows.map((row) => ThreadId.make(row.thread_id));
        }

        const candidates = (() => {
          switch (kind) {
            case "queued-runs":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  AND status = 'queued'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = orchestration_v2_projection_runs.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
            case "delegated-completions":
              return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                    OR json_array_length(payload_json, '$.delegatedCompletion.pendingFollowups') > 0
                  ELSE 0 END
              `;
            case "runtime":
            case "runtime-reconcile":
            case "runtime-active": {
              const sessionBranch =
                kind === "runtime"
                  ? sql`
                      UNION
                      SELECT bindings.thread_id
                      FROM orchestration_v2_projection_provider_sessions AS sessions
                      CROSS JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                        ON bindings.provider_session_id = sessions.provider_session_id
                      WHERE sessions.status NOT IN ('stopped', 'error')
                    `
                  : kind === "runtime-reconcile"
                    ? sql`
                        UNION
                        SELECT MIN(bindings.thread_id)
                        FROM orchestration_v2_projection_provider_sessions AS sessions
                        CROSS JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                          ON bindings.provider_session_id = sessions.provider_session_id
                        INNER JOIN orchestration_v2_projection_threads AS bound_thread
                          ON bound_thread.thread_id = bindings.thread_id
                          AND bound_thread.deleted_at IS NULL
                        WHERE sessions.status NOT IN ('stopped', 'error')
                        GROUP BY sessions.provider_session_id
                      `
                    : sql``;
              return sql`
                WITH pending_provider_threads AS MATERIALIZED (
                  SELECT provider_thread_id, thread_id, owner_node_id
                  FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                )
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                UNION
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                WHERE status = 'pending'
                ${sessionBranch}
                UNION
                SELECT thread_id FROM pending_provider_threads
                UNION
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                UNION
                SELECT subagents.child_thread_id FROM orchestration_v2_projection_subagents AS subagents
                WHERE subagents.child_thread_id IN (
                  SELECT node.thread_id FROM orchestration_v2_projection_nodes AS node
                  WHERE node.status IN ('pending', 'starting', 'running', 'waiting')
                    AND node.status <> 'starting'
                    AND node.run_id IS NULL
                    AND node.kind = 'root_turn'
                )
                UNION
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT thread_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              `;
            }
          }
        })();
        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND thread_id IN (${candidates})
            ${kind === "queued-runs" ? sql`AND archived_at IS NULL` : sql``}
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return rows.map((row) => ThreadId.make(row.thread_id));
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    // Decode every canonical row once. Full thread reads repeat shared sessions,
    // provider threads, transfers, and inherited fork histories for each owner.
    const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
      function* () {
        const actualThreadIds = new Set<ThreadId>();
        const unreadable = new Set<ThreadId>();
        const forkChildren = new Map<ThreadId, Array<ThreadId>>();
        const tables: ReadonlyArray<{
          readonly name: string;
          readonly id: string;
          readonly decode: (payload: string, entityId: string) => Effect.Effect<unknown, unknown>;
        }> = [
          {
            name: "threads",
            id: "thread_id",
            decode: (payload: string, entityId: string) =>
              decodeThreadPayload(payload).pipe(
                Effect.tap((thread) =>
                  Effect.sync(() => {
                    if (thread.forkedFrom?.type !== "run") return;
                    const sourceId = thread.forkedFrom.threadId;
                    const children = forkChildren.get(sourceId) ?? [];
                    children.push(ThreadId.make(entityId));
                    forkChildren.set(sourceId, children);
                  }),
                ),
              ),
          },
          { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
          {
            name: "run_attempts",
            id: "attempt_id",
            decode: (payload) => decodeRunAttemptPayload(payload),
          },
          { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
          {
            name: "subagents",
            id: "subagent_id",
            decode: (payload) => decodeSubagentPayload(payload),
          },
          {
            name: "provider_sessions",
            id: "provider_session_id",
            decode: (payload) => decodeProviderSessionPayload(payload),
          },
          {
            name: "provider_threads",
            id: "provider_thread_id",
            decode: (payload) => decodeProviderThreadPayload(payload),
          },
          {
            name: "provider_turns",
            id: "provider_turn_id",
            decode: (payload) => decodeProviderTurnPayload(payload),
          },
          {
            name: "runtime_requests",
            id: "runtime_request_id",
            decode: (payload) => decodeRuntimeRequestPayload(payload),
          },
          {
            name: "messages",
            id: "message_id",
            decode: (payload) => decodeMessagePayload(payload),
          },
          { name: "plans", id: "plan_id", decode: decodePlanPayload },
          {
            name: "turn_items",
            id: "turn_item_id",
            decode: (payload) => decodeTurnItemPayload(payload),
          },
          {
            name: "checkpoint_scopes",
            id: "scope_id",
            decode: (payload) => decodeCheckpointScopePayload(payload),
          },
          {
            name: "checkpoints",
            id: "checkpoint_id",
            decode: (payload) => decodeCheckpointPayload(payload),
          },
          {
            name: "context_handoffs",
            id: "context_handoff_id",
            decode: (payload) => decodeContextHandoffPayload(payload),
          },
          {
            name: "context_transfers",
            id: "context_transfer_id",
            decode: (payload) => decodeContextTransferPayload(payload),
          },
        ];
        const pageSize = 500;
        for (const table of tables) {
          let afterRowId = 0;
          while (true) {
            const rows = yield* sql<{
              readonly row_id: number;
              readonly entity_id: string;
              readonly thread_id: string | null;
              readonly target_thread_id: string | null;
              readonly payload_json: string;
            }>`
              SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
                ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
                ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
                payload_json
              FROM ${sql(`orchestration_v2_projection_${table.name}`)}
              WHERE rowid > ${afterRowId}
              ORDER BY rowid ASC LIMIT ${pageSize}
            `;
            for (const row of rows) {
              if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
              const decoded = yield* Effect.exit(
                Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
              );
              if (decoded._tag === "Success") continue;
              if (table.name === "provider_sessions") {
                const bindings = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                  WHERE provider_session_id = ${row.entity_id}
                `;
                for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
              } else {
                if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
                if (row.target_thread_id !== null)
                  unreadable.add(ThreadId.make(row.target_thread_id));
              }
              if (table.name === "provider_threads") {
                const owners = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_nodes
                  WHERE node_id = (
                    SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${row.entity_id}
                  )
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_subagents
                  WHERE provider_thread_id = ${row.entity_id}
                `;
                for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
              }
            }
            if (rows.length < pageSize) break;
            afterRowId = rows[rows.length - 1]!.row_id;
            yield* Effect.yieldNow;
          }
        }
        // A full fork projection also reads its source. Propagate decode failures
        // and missing sources through the same ancestry without loading history.
        const pending = [
          ...unreadable,
          ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
        ];
        for (let index = 0; index < pending.length; index += 1) {
          for (const childId of forkChildren.get(pending[index]!) ?? []) {
            if (unreadable.has(childId)) continue;
            unreadable.add(childId);
            pending.push(childId);
          }
        }
        return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

    // SQLite trim defaults to ASCII spaces; compact recognition uses JavaScript trim.
    const javascriptTrimWhitespace =
      " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

    // Startup needs execution metadata, not the transcript or inherited fork history.
    const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const runs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} ORDER BY ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
            const attempts = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} ORDER BY run_id ASC, attempt_ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunAttemptPayload, threadId)));
            const nodes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_nodes
              WHERE +thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE +thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
            const subagents = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status NOT IN ('interrupted','failed','cancelled') ORDER BY subagent_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
            const providerThreads = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
            const providerTurns = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} ORDER BY provider_thread_id ASC, ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
            const checkpointScopes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
            const contextHandoffs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
            const contextTransfers = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE source_thread_id = ${threadId} OR target_thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
            const turnItems = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
              WHERE +thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
            const providerSessions = yield* sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
            // Compact retries need their original markers; emptiness is an existence check.
            const messages = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND (
                message_id IN (SELECT json_extract(payload_json, '$.userMessageId') FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND run_id = ${runId})
                OR (role = 'user' AND lower(trim(json_extract(payload_json, '$.text'), ${javascriptTrimWhitespace})) IN ('/compact', '/clear'))
              ) ORDER BY created_at ASC, message_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
            const conversation = yield* sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND role = 'user'
                    AND (lower(trim(json_extract(payload_json, '$.text'), ${javascriptTrimWhitespace})) NOT IN ('/compact', '/clear')
                      OR json_array_length(payload_json, '$.attachments') > 0)
              ) AS present
            `;
            return {
              hasConversation: conversation[0]?.present === 1,
              thread,
              runs,
              attempts,
              nodes,
              subagents,
              providerSessions,
              providerThreads,
              providerTurns,
              messages,
              checkpointScopes,
              contextHandoffs,
              contextTransfers,
              turnItems,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = (threadId, runIds) =>
      Effect.gen(function* () {
        if (runIds !== undefined && runIds.length === 0) {
          return [];
        }
        // When runIds are provided, +thread_id lets SQLite probe run_ordinal_idx(run_id, ordinal)
        // directly instead of scanning all turn items of the thread; when unbounded, +type keeps
        // timeline_covering_idx(thread_id, ordinal, turn_item_id, ..., type) in index order and
        // filters non-matching item types inside the index before fetching table payloads.
        const rows =
          runIds === undefined
            ? yield* sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId}
                  AND +type IN ('user_message','assistant_message','command_execution','error',
                    'run_interrupt_result','file_change','proposed_plan')
                ORDER BY ordinal ASC, turn_item_id ASC
              `
            : yield* sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_turn_items
                WHERE +thread_id = ${threadId}
                  AND +type IN ('user_message','assistant_message','command_execution','error',
                    'run_interrupt_result','file_change','proposed_plan')
                  AND run_id IN ${sql.in(runIds)}
                ORDER BY ordinal ASC, turn_item_id ASC
              `;
        return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
      }).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

    const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
      readProjection(threadId, new Set());

    const getRuntimeRecoveryProjection: ProjectionStoreV2Shape["getRuntimeRecoveryProjection"] = (
      threadId,
    ) =>
      Effect.gen(function* () {
        const threadRows = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `;
        if (threadRows[0] === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        const [
          thread,
          runRows,
          attemptRows,
          nodeRows,
          subagentRows,
          providerSessionRows,
          providerThreadRows,
          providerTurnRows,
          runtimeRequestRows,
          messageRows,
          turnItemRows,
        ] = yield* Effect.all([
          decodeThreadPayload(threadRows[0].payload_json),
          sql<PayloadRow>`
              SELECT payload_json FROM (
                SELECT run.run_id, run.ordinal, run.payload_json
                FROM orchestration_v2_projection_runs AS run
                WHERE run.thread_id = ${threadId}
                  AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                UNION
                SELECT latest.run_id, latest.ordinal, latest.payload_json
                FROM (
                  SELECT run_id, ordinal, payload_json
                  FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND status <> 'queued'
                  ORDER BY ordinal DESC LIMIT 1
                ) AS latest
                UNION
                SELECT superseding.run_id, superseding.ordinal, superseding.payload_json
                FROM (
                  SELECT run_id, ordinal, payload_json
                  FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status NOT IN ('queued', 'rolled_back')
                    AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
                    AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NULL
                    AND json_extract(payload_json, '$.continuationOfRunId') IS NULL
                    AND COALESCE(json_extract(payload_json, '$.preservesHeldQueue'), 0) <> 1
                    AND COALESCE(json_extract(payload_json, '$.userMessageId'), '') NOT GLOB 'limit-resume:*'
                    AND COALESCE(json_extract(payload_json, '$.userMessageId'), '') NOT GLOB 'limit-move:*'
                    AND COALESCE(json_extract(payload_json, '$.userMessageId'), '') NOT GLOB 'message:prompt-too-long-recovery:*'
                    AND COALESCE(json_extract(payload_json, '$.userMessageId'), '') NOT GLOB 'message:unsupported-history-recovery:*'
                    AND COALESCE(json_extract(payload_json, '$.userMessageId'), '') NOT GLOB 'message:wake-retry:*'
                    AND EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status = 'queued'
                        AND COALESCE(json_extract(payload_json, '$.queueHeld'), 0) = 1
                    )
                  ORDER BY ordinal DESC LIMIT 1
                ) AS superseding
                UNION
                SELECT run.run_id, run.ordinal, run.payload_json
                FROM orchestration_v2_projection_runs AS run
                WHERE +run.thread_id = ${threadId}
                  AND run.run_id IN (
                    SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND +item.run_id IS NOT NULL
                  )
              )
              ORDER BY ordinal ASC
            `,
          sql<PayloadRow>`
              SELECT attempt.payload_json
              FROM orchestration_v2_projection_run_attempts AS attempt
              WHERE attempt.thread_id = ${threadId}
                AND attempt.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
            `,
          sql<PayloadRow>`
              SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(+node.started_at, ''), node.node_id ASC
            `,
          sql<PayloadRow>`
              SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.thread_id = ${threadId}
                AND subagent.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
            `,
          sql<PayloadRow>`
              SELECT DISTINCT session.payload_json
              FROM orchestration_v2_projection_provider_sessions AS session
              JOIN orchestration_v2_projection_provider_session_bindings AS binding
                ON binding.provider_session_id = session.provider_session_id
              WHERE binding.thread_id = ${threadId}
                AND (
                  session.status NOT IN ('stopped', 'error')
                  OR session.provider_session_id IN (
                    SELECT provider_thread.provider_session_id
                    FROM orchestration_v2_projection_provider_threads AS provider_thread
                    WHERE provider_thread.provider_thread_id IN (
                      SELECT run.provider_thread_id
                      FROM orchestration_v2_projection_runs AS run
                      WHERE run.thread_id = ${threadId}
                        AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY session.updated_at ASC, session.provider_session_id ASC
            `,
          sql<PayloadRow>`
              SELECT provider_thread.payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.provider_thread_id IN (
                  SELECT active_pt.provider_thread_id
                  FROM orchestration_v2_projection_provider_threads AS active_pt
                  WHERE active_pt.status = 'active'
                    OR CASE WHEN json_valid(active_pt.payload_json)
                      THEN json_array_length(active_pt.payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                  UNION
                  SELECT run.provider_thread_id
                  FROM orchestration_v2_projection_runs AS run
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND run.provider_thread_id IS NOT NULL
                  UNION
                  SELECT item.provider_thread_id
                  FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${threadId}
                    AND item.status IN ('pending', 'running', 'waiting')
                    AND item.provider_thread_id IS NOT NULL
                )
                AND (
                  provider_thread.thread_id = ${threadId}
                  OR (
                    provider_thread.owner_node_id IS NOT NULL
                    AND EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_nodes AS owner
                      WHERE owner.node_id = provider_thread.owner_node_id
                        AND owner.thread_id = ${threadId}
                    )
                  )
                  OR EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents AS subagent
                    WHERE subagent.provider_thread_id = provider_thread.provider_thread_id
                      AND subagent.thread_id = ${threadId}
                  )
                )
              ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
            `,
          sql<PayloadRow>`
              SELECT provider_turn.payload_json
              FROM orchestration_v2_projection_provider_turns AS provider_turn
              WHERE provider_turn.thread_id = ${threadId}
                AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
                AND provider_turn.run_attempt_id IN (
                  SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                  WHERE thread_id = ${threadId}
                    AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    )
                )
              ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
            `,
          sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status = 'pending'
              ORDER BY created_at ASC, runtime_request_id ASC
            `,
          sql<PayloadRow>`
              SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
              WHERE message.thread_id = ${threadId} AND message.streaming = 1
                AND message.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY message.created_at ASC, message.message_id ASC
            `,
          sql<PayloadRow>`
              SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${threadId}
                AND item.status IN ('pending', 'running', 'waiting')
                AND (
                  item.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  OR (
                    item.run_id IS NULL
                    AND item.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY +item.ordinal ASC, item.turn_item_id ASC
            `,
        ]);
        const [
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(runRows),
          decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
          decodeRows(decodeNodePayload, threadId)(nodeRows),
          decodeRows(decodeSubagentPayload, threadId)(subagentRows),
          decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
          decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
          decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
          decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
          decodeRows(decodeMessagePayload, threadId)(messageRows),
          decodeRows(decodeTurnItemPayload, threadId)(turnItemRows),
        ]);
        return {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        } satisfies ProjectionRuntimeRecoveryState;
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getThread: ProjectionStoreV2Shape["getThread"] = (threadId) =>
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
        `;
        if (rows[0] === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        return yield* decodeThreadPayload(rows[0].payload_json);
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const requireThread = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
        if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      });
    const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
      isProjectionStoreThreadNotFoundError(cause)
        ? cause
        : new ProjectionStoreReadError({ threadId, cause });

    const isSubagentThread = (threadId: ThreadId) =>
      sql<{ readonly relationship: string | null }>`
        SELECT json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.relationship === "subagent"),
      );

    const getPendingNativeUserInputs: ProjectionStoreV2Shape["getPendingNativeUserInputs"] = (
      threadId,
      providerTurnId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND kind = 'user_input' AND status = 'pending'
        `;
            const decoded = yield* decodeRows(decodeRuntimeRequestPayload, threadId)(rows);
            // A helper's own "I'll keep going meanwhile" question ends with its turn: its caller
            // already has the result, and left open it marks every thread above as waiting on
            // the user. App-owned questions (ask_user, no native ref) and top-level threads keep
            // theirs until answered.
            const helperAsync =
              decoded.some(
                (request) =>
                  request.responseCapability.type === "message" &&
                  request.nativeRequestRef !== null,
              ) && (yield* isSubagentThread(threadId));
            const runtimeRequests = decoded.filter(
              (request) =>
                request.responseCapability.type !== "message" ||
                (helperAsync && request.nativeRequestRef !== null),
            );
            if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
            const nodeRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND ${sql.in(
            "node_id",
            runtimeRequests.map((request) => request.nodeId),
          )}
        `;
            const itemRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND type = 'user_input_request'
        `;
            const requestIds = new Set(runtimeRequests.map((request) => request.id));
            return {
              runtimeRequests,
              nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
                (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
              ),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodePlanPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
      (threadId, requestId, resultId) =>
        Effect.gen(function* () {
          const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}
        ) AS pending
      `;
          return rows[0]?.pending === 1;
        }).pipe(Effect.mapError(controlReadError(threadId)));

    const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
            return rows[0] === undefined
              ? undefined
              : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            // Match the full projection's ownership scope, but fetch only the target
            // records. Transcript items and fork ancestors are never read here.
            const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads AS pt
            WHERE pt.provider_thread_id = ${target.providerThreadId} AND (
              pt.thread_id = ${threadId}
              OR (pt.owner_node_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_nodes AS n
                WHERE n.node_id = pt.owner_node_id AND n.thread_id = ${threadId}
              ))
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_subagents AS s
                WHERE s.thread_id = ${threadId} AND s.provider_thread_id = pt.provider_thread_id
              )
            )`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
              target.attemptId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
              target.messageId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
            ]);
            const providerThread =
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
            const providerTurn =
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
            const attempt =
              attemptRows[0] === undefined
                ? undefined
                : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
            const message =
              messageRows[0] === undefined
                ? undefined
                : yield* decodeMessagePayload(messageRows[0].payload_json);
            let run: OrchestrationV2Run | undefined;
            if (target.messageId !== undefined && providerTurn !== undefined) {
              const rows =
                yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.activeAttemptId') IS ${providerTurn.runAttemptId}
            ORDER BY ordinal ASC LIMIT 1`;
              if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
            }
            return { providerThread, providerTurn, attempt, message, run };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
            const run =
              rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
            if (run === undefined)
              return { run, providerThread: undefined, providerTurn: undefined };
            const threadRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
            const turnRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running'`;
            return {
              run,
              providerThread:
                threadRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
              providerTurn:
                turnRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
      threadId,
      targetInstanceId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const sessionRows = yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `;
            const threadRows =
              targetInstanceId === undefined
                ? []
                : yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${thread.activeProviderThreadId}
             OR provider_thread_id = (
               SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
               WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                 AND provider_instance_id = ${targetInstanceId}
               ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
             )
          ORDER BY updated_at ASC, provider_thread_id ASC
        `;
            return {
              thread,
              providerSessions: yield* decodeRows(
                decodeProviderSessionPayload,
                threadId,
              )(sessionRows),
              providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
      threadId,
      requestId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const request = yield* getRuntimeRequest(threadId, requestId);
            if (request === undefined)
              return { request, node: undefined, item: undefined, session: undefined };
            const nodeRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
            const itemRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
            const sessionRows =
              request.responseCapability.type !== "live"
                ? []
                : yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
            return {
              request,
              node:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              item:
                itemRows[0] === undefined
                  ? undefined
                  : yield* decodeTurnItemPayload(itemRows[0].payload_json),
              session:
                sessionRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointContext: ProjectionStoreV2Shape["getCheckpointContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threads = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} LIMIT 1
          `;
            if (threads.length === 0) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            // Checkpoint diffs need no transcript or fork ancestry. Select just the
            // metadata columns so large run/checkpoint JSON payloads stay in SQLite.
            const [runs, checkpointScopes, checkpoints] = yield* Effect.all([
              sql`
              SELECT run_id AS id, ordinal, status
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
              ORDER BY ordinal ASC
            `,
              sql`
              SELECT scope_id AS id, run_id AS "runId", kind,
                json_extract(payload_json, '$.cwd') AS cwd
              FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId}
              ORDER BY ordinal_within_parent ASC, scope_id ASC
            `,
              sql`
              SELECT scope_id AS "scopeId", run_id AS "runId",
                app_run_ordinal AS "appRunOrdinal", status,
                json_extract(payload_json, '$.ref') AS ref
              FROM orchestration_v2_projection_checkpoints
              WHERE thread_id = ${threadId}
              ORDER BY scope_id ASC, ordinal_within_scope ASC
            `,
            ]);
            return yield* decodeCheckpointContext({ runs, checkpointScopes, checkpoints });
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const listOtherThreadWorkspacePaths: NonNullable<
      ProjectionStoreV2Shape["listOtherThreadWorkspacePaths"]
    > = (excludeThreadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [threadRows, scopeRows, sessionRows] = yield* Effect.all([
              sql<{
                readonly worktree_path: string | null;
                readonly root_project_id: ProjectId | null;
              }>`
                SELECT DISTINCT
                  json_extract(payload_json, '$.worktreePath') AS worktree_path,
                  CASE
                    WHEN json_extract(payload_json, '$.worktreePath') IS NULL
                      THEN project_id
                    ELSE NULL
                  END AS root_project_id
                FROM orchestration_v2_projection_threads
                WHERE thread_id <> ${excludeThreadId}
                  AND deleted_at IS NULL
              `,
              sql<{ readonly cwd: string }>`
                SELECT DISTINCT json_extract(scope.payload_json, '$.cwd') AS cwd
                FROM orchestration_v2_projection_checkpoint_scopes AS scope
                INNER JOIN orchestration_v2_projection_threads AS t
                  ON t.thread_id = scope.thread_id
                WHERE scope.thread_id <> ${excludeThreadId}
                  AND t.deleted_at IS NULL
                  AND json_extract(scope.payload_json, '$.cwd') IS NOT NULL
              `,
              sql<PayloadRow>`
                SELECT DISTINCT session.payload_json
                FROM orchestration_v2_projection_provider_sessions AS session
                INNER JOIN orchestration_v2_projection_provider_session_bindings AS binding
                  ON binding.provider_session_id = session.provider_session_id
                INNER JOIN orchestration_v2_projection_threads AS t
                  ON t.thread_id = binding.thread_id
                WHERE binding.thread_id <> ${excludeThreadId}
                  AND t.deleted_at IS NULL
                  AND session.status <> 'stopped'
              `,
            ]);
            const sessions = yield* decodeRows(
              decodeProviderSessionPayload,
              excludeThreadId,
            )(sessionRows);
            const pathSet = new Set<string>();
            const rootProjectIdSet = new Set<ProjectId>();
            for (const row of threadRows) {
              if (row.worktree_path !== null) {
                pathSet.add(row.worktree_path);
              } else if (row.root_project_id !== null) {
                rootProjectIdSet.add(row.root_project_id);
              }
            }
            for (const row of scopeRows) {
              pathSet.add(row.cwd);
            }
            for (const session of sessions) {
              if (
                session.status !== "stopped" &&
                !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
              ) {
                pathSet.add(session.cwd);
              }
            }
            return {
              paths: [...pathSet],
              rootProjectIds: [...rootProjectIdSet],
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(excludeThreadId)));

    const getCheckpointCaptureContext: ProjectionStoreV2Shape["getCheckpointCaptureContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const runRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${target.runId}`;
            const run =
              runRows[0] === undefined
                ? undefined
                : yield* decodeRunPayload(runRows[0].payload_json);
            const [nodeRows, scopeRows, providerRows, readyRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND node_id = ${run?.rootNodeId ?? null}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads AS pt
            WHERE pt.provider_thread_id = ${run?.providerThreadId ?? null}
              AND (pt.thread_id = ${threadId}
                OR (pt.owner_node_id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes AS n
                  WHERE n.node_id = pt.owner_node_id AND n.thread_id = ${threadId}
                ))
                OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS s
                  WHERE s.thread_id = ${threadId} AND s.provider_thread_id = pt.provider_thread_id
                ))`,
              sql<{ readonly ordinal: number }>`SELECT ordinal_within_scope AS ordinal
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId} AND status = 'ready'`,
            ]);
            return {
              run,
              rootNode:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              scope:
                scopeRows[0] === undefined
                  ? undefined
                  : yield* decodeCheckpointScopePayload(scopeRows[0].payload_json),
              providerThread:
                providerRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(providerRows[0].payload_json),
              readyCheckpointOrdinals: readyRows.map(({ ordinal }) => ordinal),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued')
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND (status IN ('preparing', 'starting', 'running', 'waiting')
                  OR (status = 'queued' AND json_extract(payload_json, '$.queueHeld') = 1)))`;
            return rows.length > 0;
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
      sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
        Effect.mapError(controlReadError(threadId)),
      );

    const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = (threadId) =>
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
    `.pipe(
        Effect.map((rows) => rows.map((row) => row.id)),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (
      threadId,
      fields,
      filter,
    ) =>
      sql.withTransaction(readCanonicalProjection(threadId, undefined, fields, filter)).pipe(
        Effect.map(
          (projection) =>
            Object.fromEntries([
              ["thread", projection.thread],
              ...fields.map((field) => [field, projection[field]]),
            ]) as ProjectionRecords<(typeof fields)[number]>,
        ),
        Effect.mapError(controlReadError(threadId)),
      );

    const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const projection = yield* getThreadProjection(threadId);
            const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
          `;
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
              projection,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    // Only the timeline index is assembled across fork ancestry. Payloads are read
    // after page selection, so a small MCP page never hydrates all tool output.
    type TimelineIndexItem = Pick<
      OrchestrationV2TurnItem,
      "id" | "threadId" | "runId" | "nodeId" | "type"
    > & {
      readonly inputIntent?: "queued_turn";
    };
    type TimelineIndexRow = {
      readonly sourceThreadId: ThreadId;
      readonly sourceItemId: TurnItemId;
      readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
      readonly item: TimelineIndexItem;
      readonly synthetic?: OrchestrationV2TurnItem;
    };
    const readTimelineIndex = (
      threadId: ThreadId,
      seen: ReadonlySet<ThreadId>,
      canReadSource: ProjectionTimelinePageOptions["canReadSource"],
    ): Effect.Effect<
      {
        readonly records: ProjectionRecords<"runs" | "attempts">;
        readonly local: ReadonlyArray<TimelineIndexRow>;
        readonly visible: ReadonlyArray<TimelineIndexRow>;
      },
      ProjectionStoreV2Error
    > =>
      Effect.gen(function* () {
        const records = yield* getThreadRecords(threadId, ["runs", "attempts"]);
        const [rows, queuedRows] = yield* Effect.all([
          sql<{
            turn_item_id: string;
            run_id: string | null;
            node_id: string | null;
            type: OrchestrationV2TurnItem["type"];
          }>`SELECT turn_item_id, run_id, node_id, type
          FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}
          ORDER BY ordinal ASC, turn_item_id ASC`,
          sql<{
            turn_item_id: string;
          }>`SELECT turn_item_id
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type = 'user_message'
            AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'`,
        ]);
        const queuedTurnItemIds = new Set(queuedRows.map((row) => row.turn_item_id));
        const items: Array<TimelineIndexItem> = rows.map((row) => ({
          id: TurnItemId.make(row.turn_item_id),
          threadId,
          runId: row.run_id === null ? null : RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          type: row.type,
          ...(queuedTurnItemIds.has(row.turn_item_id)
            ? { inputIntent: "queued_turn" as const }
            : {}),
        }));
        const local: Array<TimelineIndexRow> = items.map((item) => ({
          sourceThreadId: threadId,
          sourceItemId: item.id,
          visibility: "local",
          item,
        }));
        const isVisible = createOrchestrationV2TurnItemVisibility({
          runs: records.runs,
          attempts: records.attempts,
          items,
        });
        const visible = local.filter((row) => isVisible(row.item));
        const fork = records.thread.forkedFrom;
        if (
          fork?.type !== "run" ||
          seen.has(fork.threadId) ||
          (canReadSource && !(yield* canReadSource(fork.threadId)))
        )
          return { records, local, visible };
        const source = yield* readTimelineIndex(
          fork.threadId,
          new Set([...seen, threadId]),
          canReadSource,
        );
        const sourceRun = source.records.runs.find((run) => run.id === fork.runId);
        let inherited: Array<TimelineIndexRow> = [];
        if (sourceRun !== undefined) {
          const ordinals = new Map(source.records.runs.map((run) => [run.id, run.ordinal]));
          const sourceItems = source.local.map((row) => row.item);
          inherited = [
            ...source.visible.filter(
              (row) => row.item.threadId !== fork.threadId || row.item.type === "fork",
            ),
            ...source.local.filter(
              (row) =>
                !isOrchestrationV2SupersededInterrupt({
                  item: row.item,
                  attempts: source.records.attempts,
                  items: sourceItems,
                }) &&
                isTurnItemAtOrBeforeRun({
                  historyOrigin: source.records.thread.historyOrigin,
                  itemRunId: row.item.runId,
                  runOrdinalById: ordinals,
                  sourceRunOrdinal: sourceRun.ordinal,
                }),
            ),
          ].map((row) => ({ ...row, visibility: "inherited" }));
        }
        const marker = makeForkMarkerTurnItem({
          targetProjection: records,
          sourceThreadId: fork.threadId,
          sourceRunId: fork.runId,
        });
        return {
          records,
          local,
          visible: [
            ...inherited,
            {
              sourceThreadId: fork.threadId,
              sourceItemId: marker.id,
              visibility: "synthetic" as const,
              item: marker,
              synthetic: marker,
            },
            ...visible,
          ],
        };
      }).pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

    const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const index = yield* readTimelineIndex(threadId, new Set(), options.canReadSource);
            const matching = index.visible
              .map((row, position) => ({ ...row, position }))
              .filter((row) =>
                options.itemId === undefined
                  ? row.position > (options.afterPosition ?? -1) &&
                    (options.view === "activity" ||
                      ["user_message", "assistant_message", "proposed_plan"].includes(
                        row.item.type,
                      ))
                  : row.sourceItemId === options.itemId,
              );
            // `latest` reads the end of the conversation: where it left off, without paging there.
            const page = options.latest
              ? matching.slice(Math.max(0, matching.length - options.limit))
              : matching.slice(0, options.limit);
            const runIdsByThread = new Map<ThreadId, Set<RunId>>();
            for (const row of page) {
              if (row.item.type !== "assistant_message" || row.item.runId === null) continue;
              const ids = runIdsByThread.get(row.sourceThreadId) ?? new Set<RunId>();
              ids.add(row.item.runId);
              runIdsByThread.set(row.sourceThreadId, ids);
            }
            const triggers = new Map<string, OrchestrationV2ConversationMessage>();
            const replyLabels = new Map<string, OrchestrationV2MessagePresentation>();
            for (const [sourceThreadId, runIds] of runIdsByThread) {
              for (const [runId, message] of yield* readPresentationTriggers(sourceThreadId, [
                ...runIds,
              ])) {
                triggers.set(`${sourceThreadId}:${runId}`, message);
              }
              for (const [messageId, label] of yield* readReplyLabels(sourceThreadId, [
                ...runIds,
              ])) {
                replyLabels.set(messageId, label);
              }
            }
            const turnItemIdsByThread = new Map<ThreadId, Array<string>>();
            for (const row of page) {
              if (row.synthetic !== undefined) continue;
              const ids = turnItemIdsByThread.get(row.sourceThreadId);
              if (ids === undefined)
                turnItemIdsByThread.set(row.sourceThreadId, [row.sourceItemId]);
              else ids.push(row.sourceItemId);
            }
            const itemsBySourceKey = new Map<string, OrchestrationV2TurnItem>();
            for (const [sourceThreadId, itemIds] of turnItemIdsByThread) {
              const uniqueIds = [...new Set(itemIds)];
              for (let offset = 0; offset < uniqueIds.length; offset += 200) {
                const chunk = uniqueIds.slice(offset, offset + 200);
                const payloads = yield* sql<{
                  readonly turn_item_id: string;
                  readonly payload_json: string;
                }>`SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${sourceThreadId} AND turn_item_id IN ${sql.in(chunk)}`;
                const decoded = yield* decodeRows(decodeTurnItemPayload, sourceThreadId)(payloads);
                for (let idx = 0; idx < payloads.length; idx += 1) {
                  const payloadRow = payloads[idx];
                  const decodedItem = decoded[idx];
                  if (payloadRow !== undefined && decodedItem !== undefined) {
                    itemsBySourceKey.set(
                      `${sourceThreadId}:${payloadRow.turn_item_id}`,
                      decodedItem,
                    );
                  }
                }
              }
            }
            const items = yield* Effect.forEach(page, (row) =>
              Effect.gen(function* () {
                if (row.synthetic !== undefined)
                  return {
                    position: row.position,
                    sourceThreadId: row.sourceThreadId,
                    sourceItemId: row.sourceItemId,
                    visibility: row.visibility,
                    item: row.synthetic,
                  };
                let item = itemsBySourceKey.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                if (item === undefined)
                  return yield* new ProjectionStoreReadError({
                    threadId,
                    cause: "Timeline item disappeared during snapshot",
                  });
                if (item.type === "user_message" || item.type === "assistant_message") {
                  const key = `${row.sourceThreadId}:${item.runId}`;
                  const trigger = item.type === "assistant_message" ? triggers.get(key) : undefined;
                  item = {
                    ...item,
                    presentation:
                      replyLabels.get(item.messageId) ??
                      item.presentation ??
                      (trigger === undefined
                        ? resolveMessagePresentation({
                            ...item,
                            role: item.type === "user_message" ? "user" : "assistant",
                          })
                        : resolveMessagePresentation(trigger)),
                  };
                }
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item,
                };
              }),
            );
            return {
              items,
              totalItems: index.visible.length,
              hasMore: options.latest ? false : matching.length > page.length,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const getThreadSnapshotWindow: ProjectionStoreV2Shape["getThreadSnapshotWindow"] = (
      threadId,
      options,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const historyAnchor =
              options.anchorItemId === undefined
                ? undefined
                : {
                    itemId: options.anchorItemId,
                    threadId:
                      options.anchorThreadId ??
                      (yield* sql<{ readonly thread_id: string }>`
                        SELECT thread_id
                        FROM orchestration_v2_projection_turn_items
                        WHERE turn_item_id = ${options.anchorItemId}
                        LIMIT 1
                      `).map((row) => ThreadId.make(row.thread_id))[0] ??
                      threadId,
                  };
            let windowTruncated = false;
            let projection = yield* readProjection(threadId, new Set(), {
              rowLimit: options.rowLimit,
              userTurnLimit: options.userTurnLimit,
              byteBudget: options.byteBudget,
              onTruncated: () => {
                windowTruncated = true;
              },
              ...(historyAnchor?.threadId === threadId
                ? { anchorItemId: historyAnchor.itemId }
                : {}),
              ...(historyAnchor === undefined ? {} : { historyAnchor }),
            });
            if (options.anchorItemId === undefined) {
              // Keep turn items backing pending runtime requests in `turnItems`
              // even when newer turns pushed them past the recent visible window,
              // without adding them to `visibleTurnItems` or shifting pagination cursors.
              const missingPendingRequestIds = projection.runtimeRequests
                .filter((request) => {
                  if (
                    request.status !== "pending" ||
                    request.kind === "auth_refresh" ||
                    request.kind === "dynamic_tool_call"
                  ) {
                    return false;
                  }
                  const expectedType =
                    request.kind === "user_input" ? "user_input_request" : "approval_request";
                  return !projection.turnItems.some(
                    (item) => item.type === expectedType && item.requestId === request.id,
                  );
                })
                .map((request) => request.id);
              if (missingPendingRequestIds.length > 0) {
                const pendingItemRows = yield* sql<PayloadRow>`
                  SELECT payload_json
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId}
                    AND type IN ('approval_request', 'user_input_request')
                    AND json_extract(payload_json, '$.requestId') IN (
                      SELECT value FROM json_each(${encodeIdList(missingPendingRequestIds)})
                    )
                  ORDER BY ordinal ASC, turn_item_id ASC
                `;
                if (pendingItemRows.length > 0) {
                  const pendingItems = yield* decodeRows(
                    decodeTurnItemPayload,
                    threadId,
                  )(pendingItemRows);
                  const existingIds = new Set(projection.turnItems.map((item) => item.id));
                  const extras = pendingItems.filter((item) => !existingIds.has(item.id));
                  if (extras.length > 0) {
                    projection = {
                      ...projection,
                      turnItems: [...projection.turnItems, ...extras].toSorted(
                        (a, b) => a.ordinal - b.ordinal || String(a.id).localeCompare(String(b.id)),
                      ),
                    };
                  }
                }
              }
            }
            const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence
              FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            `;
            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
              projection,
              windowTruncated,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        );

    const SHELL_SQL_IN_CHUNK_SIZE = 500;
    const readChunkedThreadIds = <A, E>(
      ids: ReadonlyArray<ThreadId>,
      read: (chunk: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, E>,
    ): Effect.Effect<ReadonlyArray<A>, E> => {
      if (ids.length === 0) {
        return Effect.succeed([] as ReadonlyArray<A>);
      }
      if (ids.length <= SHELL_SQL_IN_CHUNK_SIZE) {
        return read(ids);
      }
      const chunks: Array<ReadonlyArray<ThreadId>> = [];
      for (let index = 0; index < ids.length; index += SHELL_SQL_IN_CHUNK_SIZE) {
        chunks.push(ids.slice(index, index + SHELL_SQL_IN_CHUNK_SIZE));
      }
      return Effect.map(Effect.forEach(chunks, read), (parts) => parts.flat());
    };

    const selectShellThreadRowsQuery = (
      threadIds?: ReadonlyArray<ThreadId>,
      location?: "active" | "archive",
      unsettledOnly = false,
      projectId?: ProjectId,
    ) =>
      sql<ShellThreadRow>`
            SELECT
              t.thread_id,
              t.payload_json,
              CASE
                WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
                  THEN json_extract(t.payload_json, '$.forkedFrom.threadId')
                ELSE NULL
              END AS forked_from_run_source_thread_id,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              json_extract(presented.payload_json, '$.startedAt') AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              json_extract(presented.payload_json, '$.stoppedByRestart') AS latest_run_stopped_by_restart,
              CASE
                WHEN presented.run_id IS NULL THEN NULL
                ELSE (
                  SELECT json_extract(turn.payload_json, '$.answeringModel')
                  FROM orchestration_v2_projection_run_attempts attempt
                  CROSS JOIN orchestration_v2_projection_provider_turns turn
                    ON turn.run_attempt_id = attempt.attempt_id
                  WHERE attempt.run_id = presented.run_id
                    AND turn.thread_id = t.thread_id
                    AND turn.node_id = attempt.root_node_id
                    AND json_extract(turn.payload_json, '$.answeringModel') IS NOT NULL
                  ORDER BY attempt.attempt_ordinal DESC, turn.ordinal DESC
                  LIMIT 1
                )
              END AS latest_run_answering_model,
              (
                -- The sending agent's thread when an agent message started the presented run.
                -- A primary-key lookup per thread; an automatic reply is not a request.
                SELECT json_extract(starter.payload_json, '$.senderThreadId')
                FROM orchestration_v2_projection_messages starter
                WHERE starter.message_id = json_extract(presented.payload_json, '$.userMessageId')
                  AND json_extract(starter.payload_json, '$.createdBy') = 'agent'
                  AND starter.message_id NOT LIKE ${`${AGENT_REPLY_MESSAGE_ID_PREFIX}%`}
              ) AS latest_run_requested_by_thread_id,
              CASE
                WHEN activity.run_id IS NULL THEN NULL
                WHEN activity.status IN ('preparing', 'starting', 'running') THEN activity.run_id
                ELSE (
                  SELECT r.run_id
                  FROM orchestration_v2_projection_runs r
                  WHERE r.thread_id = t.thread_id
                    AND r.status IN ('preparing', 'starting', 'running')
                  ORDER BY r.ordinal DESC, r.run_id DESC
                  LIMIT 1
                )
              END AS active_run_id,
              activity.status AS activity_run_status,
              CASE
                WHEN activity.run_id IS NOT NULL
                  THEN COALESCE(json_extract(activity.payload_json, '$.startedAt'), activity.requested_at)
                ELSE NULL
              END AS activity_run_started_at,
              CASE
                WHEN activity.status = 'starting'
                  THEN json_extract(activity.payload_json, '$.admissionHoldReason')
                ELSE NULL
              END AS activity_run_hold_reason,
              (
                SELECT json_extract(session.payload_json, '$.lastError')
                FROM orchestration_v2_projection_provider_session_bindings binding
                CROSS JOIN orchestration_v2_projection_provider_sessions session
                  ON session.provider_session_id = binding.provider_session_id
                WHERE binding.thread_id = t.thread_id
                  AND session.provider_instance_id = t.provider_instance_id
                ORDER BY session.updated_at DESC, session.provider_session_id DESC
                LIMIT 1
              ) AS last_error,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE presented.status = 'failed'
                  AND item.thread_id = t.thread_id
                  AND item.run_id = presented.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(presented.payload_json, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS terminal_failure_payload_json,
              blocked.run_id AS blocking_run_id,
              blocked.requested_at AS blocking_run_requested_at,
              json_extract(blocked.payload_json, '$.startedAt') AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              CASE
                WHEN blocked.run_id IS NULL THEN NULL
                ELSE (
                  SELECT json_extract(turn.payload_json, '$.answeringModel')
                  FROM orchestration_v2_projection_run_attempts attempt
                  CROSS JOIN orchestration_v2_projection_provider_turns turn
                    ON turn.run_attempt_id = attempt.attempt_id
                  WHERE attempt.run_id = blocked.run_id
                    AND turn.thread_id = t.thread_id
                    AND turn.node_id = attempt.root_node_id
                    AND json_extract(turn.payload_json, '$.answeringModel') IS NOT NULL
                  ORDER BY attempt.attempt_ordinal DESC, turn.ordinal DESC
                  LIMIT 1
                )
              END AS blocking_run_answering_model,
              CASE
                WHEN blocked.run_id IS NULL THEN NULL
                ELSE (
                  SELECT item.payload_json
                  FROM orchestration_v2_projection_turn_items item
                  WHERE item.thread_id = t.thread_id
                    AND item.run_id = blocked.run_id
                    AND item.type = 'error' AND item.status = 'failed'
                    AND item.node_id IS json_extract(blocked.payload_json, '$.rootNodeId')
                  ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                  LIMIT 1
                )
              END AS blocking_failure_payload_json,
              (
                SELECT request.payload_json
                FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id
                  AND request.status = 'pending'
                ORDER BY CASE WHEN json_extract(request.payload_json, '$.responseCapability.type') = 'message' THEN 1 ELSE 0 END,
                  request.created_at DESC, request.runtime_request_id DESC
                LIMIT 1
              ) AS pending_request_payload_json,
              (
                -- A bounded excerpt of the assistant's last finished message of the
                -- presented run, only once that run settled or waits on a request.
                -- The run-scoped lookup uses the run_id index, so it reads one run's
                -- messages per thread, and a streaming run reads none.
                SELECT json_object(
                  'id', message.message_id,
                  'updatedAt', message.updated_at,
                  'text', substr(json_extract(message.payload_json, '$.text'), 1, ${SHELL_MESSAGE_EXCERPT_LIMIT})
                )
                FROM orchestration_v2_projection_messages message
                WHERE message.run_id = presented.run_id
                  AND (
                    presented.status IN ('completed', 'failed')
                    OR EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_runtime_requests pending
                      WHERE pending.thread_id = t.thread_id
                        AND pending.status = 'pending'
                    )
                  )
                  AND message.thread_id = t.thread_id
                  AND message.role = 'assistant'
                  AND message.streaming = 0
                  AND trim(json_extract(message.payload_json, '$.text')) <> ''
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_assistant_message_json,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan,
              COALESCE(item_counts.total_count - item_counts.rolled_back_count, 0) AS item_count,
              COALESCE(item_counts.runless_count, 0) AS runless_item_count
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_thread_item_counts item_counts
              ON item_counts.thread_id = t.thread_id
            -- The newest run not waiting in a held queue, matching latestUnheldRun.
            LEFT JOIN orchestration_v2_projection_runs presented ON presented.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
              WHERE candidate.thread_id = t.thread_id
                AND NOT (
                  candidate.status = 'queued'
                  AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
                )
              ORDER BY candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
              WHERE candidate.thread_id = t.thread_id
                AND candidate.status <> 'queued'
                AND NOT (
                  candidate.status = 'cancelled'
                  AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
                )
              ORDER BY candidate.ordinal DESC, candidate.run_id DESC LIMIT 1
            ) AND blocked.status = 'failed'
            LEFT JOIN orchestration_v2_projection_runs activity ON activity.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running', 'waiting')
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${
              threadIds === undefined
                ? sql``
                : threadIds.length === 1
                  ? sql` AND t.thread_id = ${threadIds[0]}`
                  : sql` AND t.thread_id IN ${sql.in(threadIds)}`
            }${projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`}${
              location === "active"
                ? sql` AND t.archived_at IS NULL`
                : location === "archive"
                  ? sql` AND t.archived_at IS NOT NULL`
                  : sql``
            }${
              unsettledOnly
                ? sql` AND (
                    (
                      json_extract(t.payload_json, '$.settledAt') IS NULL
                      AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
                    )
                    OR json_extract(t.payload_json, '$.settledOverride') = 'active'
                    OR json_extract(t.payload_json, '$.pinnedAt') IS NOT NULL
                    OR presented.status IN ('preparing', 'queued', 'starting', 'running', 'waiting', 'failed')
                    OR EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_runs run_candidate
                      WHERE run_candidate.thread_id = t.thread_id
                        AND run_candidate.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
                    )
                    OR EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_runtime_requests req_candidate
                      WHERE req_candidate.thread_id = t.thread_id
                        AND req_candidate.status = 'pending'
                    )
                    OR (
                      json_extract(t.payload_json, '$.interactionMode') = 'plan'
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_plans plan_candidate
                        WHERE plan_candidate.thread_id = t.thread_id
                          AND plan_candidate.kind = 'proposed_plan'
                          AND plan_candidate.status = 'active'
                      )
                    )
                  )`
                : sql``
            }
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;

    const selectShellThreadRows = (
      threadIds?: ReadonlyArray<ThreadId>,
      location?: "active" | "archive",
      unsettledOnly = false,
      projectId?: ProjectId,
    ) =>
      threadIds === undefined
        ? selectShellThreadRowsQuery(undefined, location, unsettledOnly, projectId)
        : readChunkedThreadIds(threadIds, (chunk) =>
            selectShellThreadRowsQuery(chunk, location, unsettledOnly, projectId),
          );

    const selectShellRunRows = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<ShellRunRow>`
            SELECT thread_id, run_id, ordinal
            FROM orchestration_v2_projection_runs
          `
        : sql<ShellRunRow>`
            SELECT thread_id, run_id, ordinal
            FROM orchestration_v2_projection_runs
            WHERE thread_id IN ${sql.in(threadIds)}
          `;

    const selectShellRunItemCounts = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<ShellRunItemCountRow>`
            SELECT thread_id, run_id, COUNT(*) AS item_count
            FROM orchestration_v2_projection_turn_items
            WHERE run_id IS NOT NULL
            GROUP BY thread_id, run_id
          `
        : sql<ShellRunItemCountRow>`
            SELECT thread_id, run_id, COUNT(*) AS item_count
            FROM orchestration_v2_projection_turn_items
            WHERE run_id IS NOT NULL
              AND thread_id IN ${sql.in(threadIds)}
            GROUP BY thread_id, run_id
          `;

    const selectShellProviderThreadRows = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IS NOT NULL
          `
        : sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IN ${sql.in(threadIds)}
          `;

    // Settlement & archive candidate queries only pass provider threads into
    // `derivePendingBackgroundWork` (they do not compute `providerInstanceHistory`).
    // Matching `orchestration_v2_projection_provider_threads_pending_recovery_idx`
    // with unary `+thread_id` lets SQLite scan only active / pending-task rows
    // instead of decoding every historical provider thread for all candidates.
    const selectPendingBackgroundProviderThreadRows = (threadIds: ReadonlyArray<ThreadId>) =>
      sql<PayloadRow & { readonly thread_id: string }>`
        SELECT thread_id, payload_json
        FROM orchestration_v2_projection_provider_threads
        WHERE +thread_id IN ${sql.in(threadIds)}
          AND (
            status = 'active'
            OR CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
              ELSE 0 END
          )
          AND CASE WHEN json_valid(payload_json)
            THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
            ELSE 0 END
      `;

    const selectShellPendingTurnItemRows = (threadIds?: ReadonlyArray<ThreadId>) =>
      threadIds === undefined
        ? sql<PayloadRow & { readonly thread_id: string }>`
            SELECT i.thread_id, i.payload_json
            FROM orchestration_v2_projection_turn_items i
            LEFT JOIN orchestration_v2_projection_runs r
              ON r.run_id = i.run_id
            WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
              AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
              -- A rolled-back run's items are abandoned, not pending. Without
              -- this the shell reports Waiting for work no one will finish,
              -- matching the item_count query's exclusion above.
              AND (i.run_id IS NULL OR r.status <> 'rolled_back')
          `
        : sql<PayloadRow & { readonly thread_id: string }>`
            SELECT i.thread_id, i.payload_json
            FROM orchestration_v2_projection_turn_items i
            LEFT JOIN orchestration_v2_projection_runs r
              ON r.run_id = i.run_id
            WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
              AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
              AND (i.run_id IS NULL OR r.status <> 'rolled_back')
              AND i.thread_id IN ${sql.in(threadIds)}
          `;

    const runMapsByThreadId = (input: {
      readonly runRows: ReadonlyArray<ShellRunRow>;
      readonly itemCountRows: ReadonlyArray<ShellRunItemCountRow>;
    }) => {
      const runOrdinalsByThreadId = new Map<ThreadId, Map<RunId, number>>();
      for (const row of input.runRows) {
        const threadId = ThreadId.make(row.thread_id);
        const runId = RunId.make(row.run_id);
        const existing = runOrdinalsByThreadId.get(threadId) ?? new Map<RunId, number>();
        existing.set(runId, row.ordinal);
        runOrdinalsByThreadId.set(threadId, existing);
      }
      const itemCountsByThreadId = new Map<ThreadId, Map<RunId, number>>();
      for (const row of input.itemCountRows) {
        const threadId = ThreadId.make(row.thread_id);
        const runId = RunId.make(row.run_id);
        const existing = itemCountsByThreadId.get(threadId) ?? new Map<RunId, number>();
        existing.set(runId, row.item_count);
        itemCountsByThreadId.set(threadId, existing);
      }
      return { runOrdinalsByThreadId, itemCountsByThreadId };
    };

    const pendingBackgroundDataByThreadId = (input: {
      readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
      readonly pendingTurnItemRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
    }) =>
      Effect.gen(function* () {
        const providerThreadsByThreadId = new Map<
          ThreadId,
          Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
        >();
        for (const row of input.providerThreadRows) {
          const providerThread = yield* decodeProviderThreadPayload(row.payload_json);
          const threadId =
            row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
          if (threadId === null) {
            continue;
          }
          const existing = providerThreadsByThreadId.get(threadId) ?? [];
          existing.push(providerThread);
          providerThreadsByThreadId.set(threadId, existing);
        }

        const pendingTurnItemsByThreadId = new Map<ThreadId, Array<OrchestrationV2TurnItem>>();
        for (const row of input.pendingTurnItemRows) {
          const turnItem = yield* decodeTurnItemPayload(row.payload_json);
          const threadId = ThreadId.make(row.thread_id);
          const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
          existing.push(turnItem);
          pendingTurnItemsByThreadId.set(threadId, existing);
        }

        return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
      });

    const selectSettlementCandidates = (
      conditions: Statement.Fragment,
      options?: { readonly preferRangeIndexOverOrderBy?: boolean },
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Settlement needs activity timestamps, not item counts, run history,
            // provider sessions or inherited fork rows. Reject parked and busy
            // threads before loading the remaining candidates' background work.
            const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, t.payload_json,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL
              AND json_extract(t.payload_json, '$.archivedAt') IS NULL
              AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
              ${conditions}
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id AND request.status = 'pending'
              )
            ORDER BY ${options?.preferRangeIndexOverOrderBy ? sql`+t.updated_at` : sql`t.updated_at`} ASC, t.thread_id ASC
          `;
            if (rows.length === 0) return [];
            const threadIds = rows.map((row) => ThreadId.make(row.thread_id));
            const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
              yield* pendingBackgroundDataByThreadId({
                providerThreadRows: yield* selectPendingBackgroundProviderThreadRows(threadIds),
                pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
              });
            return yield* Effect.forEach(rows, (row) =>
              Effect.gen(function* () {
                const thread = yield* decodeThreadPayload(row.payload_json);
                const status = shellStatusFromStoredRunStatus(row.latest_run_status);
                const latestRunId =
                  row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
                return {
                  ...thread,
                  pinnedAt: thread.pinnedAt ?? null,
                  autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
                  snoozedUntil: thread.snoozedUntil ?? null,
                  snoozedAt: thread.snoozedAt ?? null,
                  status,
                  latestRunId,
                  latestRunRequestedAt:
                    row.latest_run_requested_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_requested_at),
                  latestRunStartedAt:
                    row.latest_run_started_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_started_at),
                  latestRunCompletedAt:
                    row.latest_run_completed_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_run_completed_at),
                  latestUserMessageAt:
                    row.latest_user_message_at === null
                      ? null
                      : DateTime.makeUnsafe(row.latest_user_message_at),
                  activityRunStatus: null,
                  activityRunStartedAt: null,
                  activityRunHoldReason: null,
                  pendingRuntimeRequest: null,
                  pendingBackgroundTasks: derivePendingBackgroundWork({
                    latestRun:
                      latestRunId === null || status === "idle"
                        ? null
                        : { id: latestRunId, ordinal: 0, status },
                    providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
                    turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
                    activeProviderThreadId: thread.activeProviderThreadId,
                    hasActiveRun: false,
                  }),
                } satisfies ProjectionArchiveCandidate;
              }),
            );
          }),
        )
        .pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

    const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
      selectSettlementCandidates(sql`
        ${threadId === undefined ? sql`` : sql`AND t.thread_id = ${threadId}`}
        AND json_extract(t.payload_json, '$.settledOverride') IS NULL
        AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs active
          WHERE active.thread_id = t.thread_id
            AND active.status IN ('preparing', 'starting', 'running', 'waiting')
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs queued
          WHERE queued.thread_id = t.thread_id
            AND queued.status = 'queued'
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages starter
              WHERE starter.message_id = json_extract(queued.payload_json, '$.userMessageId')
                AND (
                  json_extract(starter.payload_json, '$.notification') IS NOT NULL
                  OR json_extract(starter.payload_json, '$.delegatedCompletion') IS NOT NULL
                )
            )
        )
      `);

    // A thread the user created is theirs to put away, and a schedule's thread
    // is written to again on its next run. A queued message counts as work.
    const getArchiveCandidates: ProjectionStoreV2Shape["getArchiveCandidates"] = (settledBefore) =>
      selectSettlementCandidates(
        sql`
        AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
        AND json_extract(t.payload_json, '$.settledAt') IS NOT NULL
        ${
          settledBefore === undefined
            ? sql``
            : sql`AND json_extract(t.payload_json, '$.settledAt') < ${DateTime.formatIso(settledBefore)}`
        }
        AND json_extract(t.payload_json, '$.createdBy') IN ('agent', 'system')
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs active
          WHERE active.thread_id = t.thread_id
            AND active.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        )
        AND t.thread_id NOT IN (
          SELECT task.thread_id
          FROM scheduled_tasks task
          WHERE task.enabled = 1
            AND task.thread_id IS NOT NULL
          UNION
          SELECT task.run_thread_id
          FROM scheduled_tasks task
          WHERE task.enabled = 1
            AND task.run_thread_id IS NOT NULL
        )
      `,
        { preferRangeIndexOverOrderBy: settledBefore !== undefined },
      );

    const getInheritedPinThreadIds: ProjectionStoreV2Shape["getInheritedPinThreadIds"] = (
      threadId,
      pinnedAt,
    ) =>
      Effect.gen(function* () {
        // One pass over the pinned threads, then a walk in memory: lineage lives
        // in the payload, so a recursive query would scan the table per level.
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly parent_thread_id: string | null;
          readonly pinned_at: string;
          readonly archived_at: string | null;
        }>`
          SELECT thread_id,
            json_extract(payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
            json_extract(payload_json, '$.pinnedAt') AS pinned_at,
            json_extract(payload_json, '$.archivedAt') AS archived_at
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND json_extract(payload_json, '$.pinnedAt') IS NOT NULL
            AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
        `;
        return inheritedPinThreadIds({
          threadId,
          pinnedAtMs: DateTime.toEpochMillis(pinnedAt),
          threads: rows.map((row) => ({
            id: ThreadId.make(row.thread_id),
            parentThreadId: row.parent_thread_id,
            pinnedAtMs: Date.parse(row.pinned_at),
            archived: row.archived_at !== null,
          })),
        });
      }).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

    const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] = () =>
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND CASE WHEN json_valid(payload_json)
              THEN json_extract(payload_json, '$.archivedAt') IS NULL
                AND json_array_length(payload_json, '$.pullRequests') > 0
              ELSE 0 END
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeThreadPayload(row.payload_json).pipe(
            Effect.map((thread): ProjectionThreadPullRequests => ({
              id: thread.id,
              projectId: thread.projectId,
              settledOverride: thread.settledOverride,
              settledAt: thread.settledAt,
              pullRequests: thread.pullRequests ?? [],
            })),
          ),
        );
      }).pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

    const shellThreadStateFromRow = (input: {
      readonly row: ShellThreadRow;
      readonly runOrdinalsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
      readonly itemCountsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2TurnItem>
      >;
    }) =>
      Effect.gen(function* () {
        const {
          row,
          runOrdinalsByThreadId,
          itemCountsByThreadId,
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
        } = input;
        const thread = yield* decodeThreadPayload(row.payload_json);
        const pendingRuntimeRequest =
          row.pending_request_payload_json === null
            ? null
            : yield* decodeRuntimeRequestPayload(row.pending_request_payload_json);
        let terminalFailureItem =
          row.terminal_failure_payload_json === null
            ? null
            : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
        let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
        let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
        let latestRunStoppedByRestart = row.latest_run_stopped_by_restart === 1;
        let latestRunRequestedAt =
          row.latest_run_requested_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_run_requested_at);
        let latestRunStartedAt =
          row.latest_run_started_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_run_started_at);
        let latestRunCompletedAt =
          row.latest_run_completed_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_run_completed_at);
        let latestRunAnsweringModel = row.latest_run_answering_model ?? undefined;
        let assistantMessageJson = row.latest_assistant_message_json;
        if (row.blocking_run_id !== null && row.blocking_failure_payload_json !== null) {
          const blockingFailure = yield* decodeTurnItemPayload(
            row.blocking_failure_payload_json,
          ).pipe(Effect.orElseSucceed(() => null));
          const blocksQueue =
            threadErrorSummary(
              blockingFailure?.type === "error" ? blockingFailure.failure : null,
              row.last_error,
            ).lastErrorClass === "usage_limit";
          if (blocksQueue && blockingFailure !== null) {
            // The excerpt belongs to the presented run, not the failure shown instead.
            assistantMessageJson = null;
            terminalFailureItem = blockingFailure;
            latestRunId = RunId.make(row.blocking_run_id);
            latestRunStatus = "failed";
            latestRunStoppedByRestart = false;
            latestRunRequestedAt =
              row.blocking_run_requested_at === null
                ? null
                : DateTime.makeUnsafe(row.blocking_run_requested_at);
            latestRunStartedAt =
              row.blocking_run_started_at === null
                ? null
                : DateTime.makeUnsafe(row.blocking_run_started_at);
            latestRunCompletedAt =
              row.blocking_run_completed_at === null
                ? null
                : DateTime.makeUnsafe(row.blocking_run_completed_at);
            latestRunAnsweringModel = row.blocking_run_answering_model ?? undefined;
          }
        }
        const pendingBackgroundTasks = [
          ...derivePendingBackgroundWork({
            latestRun:
              latestRunId === null || latestRunStatus === "idle"
                ? null
                : {
                    id: latestRunId,
                    ordinal: 0,
                    status: latestRunStatus,
                  },
            providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
            turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
            activeProviderThreadId: thread.activeProviderThreadId,
            hasActiveRun: row.active_run_id !== null,
          }),
        ];
        return {
          thread,
          latestRunId,
          latestRunStatus,
          latestRunRequestedAt,
          latestRunStartedAt,
          latestRunCompletedAt,
          latestRunStoppedByRestart,
          latestRunAnsweringModel,
          latestRunRequestedByThreadId:
            row.latest_run_requested_by_thread_id === null
              ? undefined
              : ThreadId.make(row.latest_run_requested_by_thread_id),
          activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
          activityRunStartedAt:
            row.activity_run_started_at === null
              ? null
              : DateTime.makeUnsafe(row.activity_run_started_at),
          activityRunHoldReason: row.activity_run_hold_reason,
          activityRunStatus:
            row.activity_run_status === "preparing" ||
            row.activity_run_status === "starting" ||
            row.activity_run_status === "running" ||
            row.activity_run_status === "waiting"
              ? row.activity_run_status
              : null,
          ...threadErrorSummary(
            terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
            row.last_error,
          ),
          pendingRuntimeRequest,
          latestVisibleMessage:
            assistantMessageJson === null
              ? null
              : yield* decodeShellMessageExcerpt(assistantMessageJson),
          latestUserMessageAt:
            row.latest_user_message_at === null
              ? null
              : DateTime.makeUnsafe(row.latest_user_message_at),
          hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
          pendingBackgroundTasks,
          providerInstanceHistory: providerInstanceHistoryForShell({
            threadId: thread.id,
            providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          }),
          itemCount: row.item_count,
          runlessItemCount: row.runless_item_count,
          updatedAt: thread.updatedAt,
          runOrdinalById: runOrdinalsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
          itemCountByRunId: itemCountsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
        } satisfies ShellThreadState;
      });

    const buildShellSnapshot = (
      options?: Parameters<ProjectionStoreV2Shape["getShellSnapshot"]>[0],
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const targetThreadRows = yield* selectShellThreadRows(
              undefined,
              options?.location,
              options?.unsettledOnly ?? false,
              options?.projectId,
            );
            const targetThreadIds = new Set(
              targetThreadRows.map((row) => ThreadId.make(row.thread_id)),
            );
            const rowsByThreadId = new Map(
              targetThreadRows.map((row) => [ThreadId.make(row.thread_id), row] as const),
            );
            const pendingSourceIds = targetThreadRows.flatMap((row) =>
              row.forked_from_run_source_thread_id === null
                ? []
                : [ThreadId.make(row.forked_from_run_source_thread_id)],
            );
            const missingSourceIds = new Set<ThreadId>();
            while (pendingSourceIds.length > 0) {
              const batch: Array<ThreadId> = [];
              while (pendingSourceIds.length > 0) {
                const sourceId = pendingSourceIds.pop();
                if (
                  sourceId === undefined ||
                  rowsByThreadId.has(sourceId) ||
                  missingSourceIds.has(sourceId)
                ) {
                  continue;
                }
                missingSourceIds.add(sourceId);
                batch.push(sourceId);
              }
              if (batch.length === 0) break;
              const sources = yield* selectShellThreadRows(batch);
              for (const source of sources) {
                const id = ThreadId.make(source.thread_id);
                rowsByThreadId.set(id, source);
                if (source.forked_from_run_source_thread_id !== null) {
                  pendingSourceIds.push(ThreadId.make(source.forked_from_run_source_thread_id));
                }
              }
            }
            const threadRows = [...rowsByThreadId.values()];
            const threadIds = [...rowsByThreadId.keys()];
            const forkSourceThreadIds = [
              ...new Set(
                threadRows.flatMap((row) =>
                  row.forked_from_run_source_thread_id === null
                    ? []
                    : [ThreadId.make(row.forked_from_run_source_thread_id)],
                ),
              ),
            ].filter((id) => rowsByThreadId.has(id));
            const readForIds = <A, E>(
              ids: ReadonlyArray<ThreadId>,
              read: (targetIds: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, E>,
            ) => readChunkedThreadIds(ids, read);
            const isUnfilteredRebuild =
              options?.location === undefined &&
              options?.unsettledOnly !== true &&
              options?.projectId === undefined;
            const readForThreadIds = <A>(
              read: (ids?: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, unknown>,
            ) =>
              threadIds.length === 0
                ? Effect.succeed([] as ReadonlyArray<A>)
                : isUnfilteredRebuild
                  ? read(undefined)
                  : read(threadIds);
            const [runRows, itemCountRows, sequenceRows, providerThreadRows, pendingTurnItemRows] =
              yield* Effect.all([
                readForIds(forkSourceThreadIds, selectShellRunRows),
                readForIds(forkSourceThreadIds, selectShellRunItemCounts),
                sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
          `,
                readForThreadIds(selectShellProviderThreadRows),
                readForThreadIds(selectShellPendingTurnItemRows),
              ]);

            const { runOrdinalsByThreadId, itemCountsByThreadId } = runMapsByThreadId({
              runRows,
              itemCountRows,
            });
            const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
              yield* pendingBackgroundDataByThreadId({
                providerThreadRows: isUnfilteredRebuild
                  ? providerThreadRows.filter((row) =>
                      rowsByThreadId.has(ThreadId.make(row.thread_id)),
                    )
                  : providerThreadRows,
                pendingTurnItemRows: isUnfilteredRebuild
                  ? pendingTurnItemRows.filter((row) =>
                      rowsByThreadId.has(ThreadId.make(row.thread_id)),
                    )
                  : pendingTurnItemRows,
              });
            const states = yield* Effect.forEach(threadRows, (row) =>
              shellThreadStateFromRow({
                row,
                runOrdinalsByThreadId,
                itemCountsByThreadId,
                providerThreadsByThreadId,
                pendingTurnItemsByThreadId,
              }),
            );
            const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));

            const shells = states
              .filter((state) => targetThreadIds.has(state.thread.id))
              .map((state) =>
                shellFromState({
                  state,
                  visibleItemCount: visibleItemCountForShell({
                    threadId: state.thread.id,
                    statesByThreadId,
                  }),
                }),
              )
              .filter(
                (shell) =>
                  options?.unsettledOnly !== true || includeShellInUnsettledSnapshot(shell),
              );

            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0,
              threads: shells.filter((thread) => thread.archivedAt === null),
              archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
            };
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectionStoreReadError({
                threadId: ThreadId.make("thread:shell"),
                cause,
              }),
          ),
        );

    // Every thread's shell, kept between reads. Building all of them reads every
    // thread row and parses every payload (over a second on a large install), and
    // the push badge, the agents headline, PR sync and the Director read it often.
    // A read rebuilds only the shells that may have changed: threads this process
    // projected (`apply` marks them) and threads with events after the cached
    // sequence (another process, such as the CLI, may have written them). Reads run
    // in a transaction, which holds the only connection, so no write lands while a
    // read refreshes the cache.
    // Reads a batch of threads plus their deduplicated fork-source chains in
    // breadth-first SQL batches inside an existing read transaction (no nested
    // savepoint). Missing or deleted threads are omitted from the returned map.
    const readThreadShellsFromDb = (requestedThreadIds: ReadonlyArray<ThreadId>) =>
      Effect.gen(function* () {
        const result = new Map<ThreadId, OrchestrationV2ThreadShell>();
        if (requestedThreadIds.length === 0) {
          return result;
        }
        const rowsByThreadId = new Map<ThreadId, ShellThreadRow>();
        const queriedIds = new Set<ThreadId>();
        let pending: Array<ThreadId> = [];
        for (const id of requestedThreadIds) {
          if (!queriedIds.has(id)) {
            queriedIds.add(id);
            pending.push(id);
          }
        }
        while (pending.length > 0) {
          const rows = yield* selectShellThreadRows(pending);
          const nextPending: Array<ThreadId> = [];
          for (const row of rows) {
            const id = ThreadId.make(row.thread_id);
            rowsByThreadId.set(id, row);
            if (row.forked_from_run_source_thread_id !== null) {
              const sourceId = ThreadId.make(row.forked_from_run_source_thread_id);
              if (!queriedIds.has(sourceId)) {
                queriedIds.add(sourceId);
                nextPending.push(sourceId);
              }
            }
          }
          pending = nextPending;
        }
        if (rowsByThreadId.size === 0) {
          return result;
        }

        const threadIds = [...rowsByThreadId.keys()];
        const forkSourceThreadIds = [
          ...new Set(
            [...rowsByThreadId.values()].flatMap((row) =>
              row.forked_from_run_source_thread_id === null
                ? []
                : [ThreadId.make(row.forked_from_run_source_thread_id)],
            ),
          ),
        ].filter((id) => rowsByThreadId.has(id));
        const [runRows, itemCountRows, providerThreadRows, pendingTurnItemRows] = yield* Effect.all(
          [
            readChunkedThreadIds(forkSourceThreadIds, selectShellRunRows),
            readChunkedThreadIds(forkSourceThreadIds, selectShellRunItemCounts),
            readChunkedThreadIds(threadIds, selectShellProviderThreadRows),
            readChunkedThreadIds(threadIds, selectShellPendingTurnItemRows),
          ],
        );
        const { runOrdinalsByThreadId, itemCountsByThreadId } = runMapsByThreadId({
          runRows,
          itemCountRows,
        });
        const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
          yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });

        const states = yield* Effect.forEach([...rowsByThreadId.values()], (row) =>
          shellThreadStateFromRow({
            row,
            runOrdinalsByThreadId,
            itemCountsByThreadId,
            providerThreadsByThreadId,
            pendingTurnItemsByThreadId,
          }),
        );
        const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));
        for (const threadId of requestedThreadIds) {
          if (result.has(threadId)) continue;
          const state = statesByThreadId.get(threadId);
          if (state === undefined) continue;
          result.set(
            threadId,
            shellFromState({
              state,
              visibleItemCount: visibleItemCountForShell({ threadId, statesByThreadId }),
            }),
          );
        }
        return result;
      });

    const readThreadShellFromDb = (threadId: ThreadId) =>
      Effect.map(readThreadShellsFromDb([threadId]), (shells) => shells.get(threadId) ?? null);

    let shellCache: {
      readonly sequence: number;
      readonly builtAtMs: number;
      readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
    } | null = null;

    const latestThreadEventSequence = Effect.map(
      sql<{ readonly sequence: number | null }>`
        SELECT MAX(sequence) AS sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
      `,
      (rows) => rows[0]?.sequence ?? 0,
    );

    const tryRefreshShellCacheIncremental = (latest: number, nowMs: number) =>
      Effect.gen(function* () {
        const cached = shellCache;
        if (
          cached === null ||
          latest < cached.sequence ||
          latest - cached.sequence > SHELL_CACHE_MAX_EVENT_SCAN ||
          dirtyShellThreads.size > SHELL_CACHE_MAX_DIRTY_THREADS ||
          nowMs - cached.builtAtMs > SHELL_CACHE_MAX_AGE_MS
        ) {
          return null;
        }
        const changed = new Set(dirtyShellThreads);
        if (latest > cached.sequence) {
          const rows = yield* sql<{ readonly stream_id: string }>`
            SELECT DISTINCT stream_id
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND sequence > ${cached.sequence}
              AND sequence <= ${latest}
          `;
          for (const row of rows) changed.add(ThreadId.make(row.stream_id));
        }
        if (changed.size > SHELL_CACHE_MAX_DIRTY_THREADS) {
          return null;
        }
        if (changed.size === 0) {
          dirtyShellThreads.clear();
          return latest === cached.sequence
            ? cached
            : { sequence: latest, builtAtMs: cached.builtAtMs, shells: cached.shells };
        }
        // Batch-read all changed threads (and shared fork ancestors) in one SQL
        // pass, then mutate cached.shells in place so incremental refreshes stay
        // O(|changed|) and keep mutations atomic on error.
        const refreshed = yield* readThreadShellsFromDb([...changed]);
        for (const threadId of changed) {
          const shell = refreshed.get(threadId);
          if (shell === undefined) cached.shells.delete(threadId);
          else cached.shells.set(threadId, shell);
        }
        dirtyShellThreads.clear();
        return { sequence: latest, builtAtMs: cached.builtAtMs, shells: cached.shells };
      });

    const refreshShellCache = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const latest = yield* latestThreadEventSequence;
      const incremental = yield* tryRefreshShellCacheIncremental(latest, nowMs);
      if (incremental !== null) {
        return incremental;
      }
      dirtyShellThreads.clear();
      return yield* Effect.map(buildShellSnapshot(), (full) => ({
        sequence: full.snapshotSequence,
        builtAtMs: nowMs,
        shells: new Map(
          [...full.threads, ...full.archivedThreads].map((shell) => [shell.id, shell] as const),
        ),
      }));
    });

    const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const cache = yield* refreshShellCache;
            shellCache = cache;
            const location = options?.location;
            const projectId = options?.projectId;
            const unsettledOnly = options?.unsettledOnly === true;
            const activeEntries: Array<{
              readonly updatedAtMs: number;
              readonly shell: OrchestrationV2ThreadShell;
            }> = [];
            const archivedEntries: Array<{
              readonly updatedAtMs: number;
              readonly shell: OrchestrationV2ThreadShell;
            }> = [];
            const settledCountsByProject:
              | Record<ProjectId, { total: number; automation: number }>
              | undefined = unsettledOnly && location !== "archive" ? {} : undefined;
            for (const shell of cache.shells.values()) {
              const isArchived = shell.archivedAt !== null;
              if (
                location === "active" ? isArchived : location === "archive" ? !isArchived : false
              ) {
                continue;
              }
              if (projectId !== undefined && shell.projectId !== projectId) {
                continue;
              }
              if (unsettledOnly && !includeShellInUnsettledSnapshot(shell)) {
                if (!isArchived && settledCountsByProject !== undefined) {
                  accumulateOmittedSettledShellCount(settledCountsByProject, shell);
                }
                continue;
              }
              const entry = { updatedAtMs: DateTime.toEpochMillis(shell.updatedAt), shell };
              if (isArchived) archivedEntries.push(entry);
              else activeEntries.push(entry);
            }
            const compareEntries = (
              left: { readonly updatedAtMs: number; readonly shell: OrchestrationV2ThreadShell },
              right: { readonly updatedAtMs: number; readonly shell: OrchestrationV2ThreadShell },
            ) =>
              left.updatedAtMs - right.updatedAtMs ||
              (left.shell.id < right.shell.id ? -1 : left.shell.id > right.shell.id ? 1 : 0);
            activeEntries.sort(compareEntries);
            archivedEntries.sort(compareEntries);

            return {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence: cache.sequence,
              threads: activeEntries.map((entry) => entry.shell),
              archivedThreads: archivedEntries.map((entry) => entry.shell),
              ...(settledCountsByProject !== undefined ? { settledCountsByProject } : {}),
            };
          }),
        )
        .pipe(
          // A failed read may have taken dirty marks with it; rebuild from scratch next time.
          Effect.tapError(() =>
            Effect.sync(() => {
              shellCache = null;
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ProjectionStoreReadError({
                threadId: ThreadId.make("thread:shell"),
                cause,
              }),
          ),
        );

    // Per-thread shell for the live shell streams: reuses the warm shellCache
    // incrementally so repeated listeners (ws, push, awareness, brief facts)
    // share one refresh instead of re-querying SQLite on every call. Falls back
    // directly to a single-thread DB read when the cache is cold or too stale
    // so a single-thread lookup never forces a full-workspace rebuild.
    const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (shellCache !== null) {
              const nowMs = yield* Clock.currentTimeMillis;
              const latest = yield* latestThreadEventSequence;
              const incremental = yield* tryRefreshShellCacheIncremental(latest, nowMs);
              if (incremental !== null) {
                shellCache = incremental;
                return incremental.shells.get(threadId) ?? null;
              }
            }
            return yield* readThreadShellFromDb(threadId);
          }),
        )
        .pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              shellCache = null;
            }),
          ),
          Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
        );

    const getThreadShells: ProjectionStoreV2Shape["getThreadShells"] = (threadIds) => {
      if (threadIds.length === 0) {
        return Effect.succeed(new Map<ThreadId, OrchestrationV2ThreadShell | null>());
      }
      return sql
        .withTransaction(
          Effect.gen(function* () {
            if (shellCache !== null) {
              const nowMs = yield* Clock.currentTimeMillis;
              const latest = yield* latestThreadEventSequence;
              const incremental = yield* tryRefreshShellCacheIncremental(latest, nowMs);
              if (incremental !== null) {
                shellCache = incremental;
                const shells = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
                for (const threadId of threadIds) {
                  shells.set(threadId, incremental.shells.get(threadId) ?? null);
                }
                return shells;
              }
            }
            const loaded = yield* readThreadShellsFromDb(threadIds);
            const shells = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
            for (const threadId of threadIds) {
              shells.set(threadId, loaded.get(threadId) ?? null);
            }
            return shells;
          }),
        )
        .pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              shellCache = null;
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ProjectionStoreReadError({
                threadId: threadIds[0] ?? ThreadId.make("thread:shell"),
                cause,
              }),
          ),
        );
    };

    const countThreads: ProjectionStoreV2Shape["countThreads"] = () =>
      sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
      `.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(
          (cause) =>
            new ProjectionStoreReadError({
              threadId: ThreadId.make("thread:count"),
              cause,
            }),
        ),
      );

    const listProjectThreadIds: ProjectionStoreV2Shape["listProjectThreadIds"] = (projectId) =>
      sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND project_id = ${projectId}
        ORDER BY updated_at ASC, thread_id ASC
      `.pipe(
        Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
        Effect.mapError(
          (cause) =>
            new ProjectionStoreReadError({
              threadId: ThreadId.make(`project:${projectId}`),
              cause,
            }),
        ),
      );

    return {
      apply,
      getShellSnapshot,
      countThreads,
      listProjectThreadIds,
      getThreadShell,
      getThreadShells,
      getThread,
      getSettlementCandidates,
      getArchiveCandidates,
      getInheritedPinThreadIds,
      getThreadsWithPullRequests,
      getThreadProjection,
      getTurnStartContext,
      getTurnStartHistory,
      getRuntimeRecoveryProjection,
      getRunningTurnContext,
      getThreadProviderContext,
      getRuntimeResponseContext,
      getCheckpointContext,
      listOtherThreadWorkspacePaths,
      getCheckpointCaptureContext,
      getRunMessage,
      getRunPresentation,
      getReplyLabels: (threadId, runIds) =>
        readReplyLabels(threadId, runIds).pipe(Effect.mapError(controlReadError(threadId))),
      canStartQueuedRun,
      getPendingNativeUserInputs,
      hasUnpairedRunInterruptRequest,
      getMessageCount,
      getNextTurnItemOrdinal,
      getThreadRecords,
      getRuntimeRequest,
      getPlan,
      getProviderControlContext,
      getLimitRecoveryCandidates,
      getActiveRunCountsByProviderInstanceId,
      getRecoveryThreadIds,
      getUnreadableThreadIds,
      getThreadSnapshot,
      getThreadSnapshotWindow,
      getTimelinePage,
      getThreadAttachmentIds,
    } satisfies ProjectionStoreV2Shape;
  }),
);

export const layerMemory: Layer.Layer<ProjectionStoreV2> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const replayState = yield* Ref.make(makeProjectionReplayState());
    const sequence = yield* Ref.make(0);

    const service: ProjectionStoreV2Shape = {
      apply: (event) =>
        Effect.gen(function* () {
          const result = yield* Ref.modify(replayState, (existing) => {
            const next: ProjectionReplayState = {
              projections: new Map(existing.projections),
              providerSessionThreadIds: new Map(existing.providerSessionThreadIds),
            };
            if (!applyToProjectionReplayState(next, event)) {
              return [
                new ProjectionStoreThreadNotFoundError({ threadId: event.threadId }),
                existing,
              ] as const;
            }
            return [undefined, next] as const;
          });

          if (result) {
            return yield* result;
          }
          yield* Ref.update(sequence, (current) => current + 1);
        }),
      getShellSnapshot: (options) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          const selectedThreadIds = [...existing.entries()]
            .filter(([, projection]) => {
              if (
                options?.projectId !== undefined &&
                projection.thread.projectId !== options.projectId
              ) {
                return false;
              }
              if (options?.location === "active") return projection.thread.archivedAt === null;
              if (options?.location === "archive") return projection.thread.archivedAt !== null;
              return true;
            })
            .map(([threadId]) => threadId);
          const shells = yield* Effect.forEach(
            selectedThreadIds.toSorted((left, right) => String(left).localeCompare(String(right))),
            (threadId) =>
              service.getThreadProjection(threadId).pipe(Effect.map(threadShellFromProjection)),
          );
          const unsettledOnly = options?.unsettledOnly === true;
          const settledCountsByProject:
            | Record<ProjectId, { total: number; automation: number }>
            | undefined = unsettledOnly && options?.location !== "archive" ? {} : undefined;
          const visible: OrchestrationV2ThreadShell[] = [];
          for (const thread of shells) {
            if (thread.deletedAt !== null) {
              continue;
            }
            if (unsettledOnly && !includeShellInUnsettledSnapshot(thread)) {
              if (thread.archivedAt === null && settledCountsByProject !== undefined) {
                accumulateOmittedSettledShellCount(settledCountsByProject, thread);
              }
              continue;
            }
            visible.push(thread);
          }
          return {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence: yield* Ref.get(sequence),
            threads: visible.filter((thread) => thread.archivedAt === null),
            archivedThreads: visible.filter((thread) => thread.archivedAt !== null),
            ...(settledCountsByProject !== undefined ? { settledCountsByProject } : {}),
          };
        }),
      countThreads: () =>
        Effect.map(Ref.get(replayState), (state) => {
          let count = 0;
          for (const projection of state.projections.values()) {
            if (projection.thread.deletedAt === null) {
              count += 1;
            }
          }
          return count;
        }),
      listProjectThreadIds: (projectId) =>
        Effect.map(Ref.get(replayState), (state) =>
          [...state.projections.values()]
            .filter(
              (projection) =>
                projection.thread.deletedAt === null && projection.thread.projectId === projectId,
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.thread.updatedAt) -
                  DateTime.toEpochMillis(right.thread.updatedAt) ||
                String(left.thread.id).localeCompare(String(right.thread.id)),
            )
            .map((projection) => projection.thread.id),
        ),
      getThreadShell: (threadId) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          if (!existing.has(threadId)) {
            return null;
          }
          const shell = yield* service
            .getThreadProjection(threadId)
            .pipe(Effect.map(threadShellFromProjection));
          return shell.deletedAt === null ? shell : null;
        }),
      getThreadShells: (threadIds) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          const result = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
          for (const threadId of threadIds) {
            if (result.has(threadId)) continue;
            if (!existing.has(threadId)) {
              result.set(threadId, null);
              continue;
            }
            const shell = yield* service
              .getThreadProjection(threadId)
              .pipe(Effect.map(threadShellFromProjection));
            result.set(threadId, shell.deletedAt === null ? shell : null);
          }
          return result;
        }),
      getThread: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          return projection.thread;
        }),
      getSettlementCandidates: (threadId) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          return [...projections.values()]
            .filter(({ thread, runs, messages, runtimeRequests }) => {
              if (
                (threadId !== undefined && thread.id !== threadId) ||
                thread.deletedAt !== null ||
                thread.archivedAt !== null ||
                thread.settledOverride !== null ||
                thread.pinnedAt != null ||
                thread.autoSettleDisabledAt != null ||
                runs.some(isActivityRunForShell) ||
                runtimeRequests.some((request) => request.status === "pending")
              ) {
                return false;
              }
              const automaticMessageIds = new Set(
                messages
                  .filter(
                    (message) =>
                      message.notification !== undefined ||
                      message.delegatedCompletion !== undefined,
                  )
                  .map((message) => message.id),
              );
              return !runs.some(
                (run) => run.status === "queued" && !automaticMessageIds.has(run.userMessageId),
              );
            })
            .map(threadShellFromProjection)
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt) ||
                left.id.localeCompare(right.id),
            );
        }),
      getArchiveCandidates: (settledBefore) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          const settledBeforeMs =
            settledBefore === undefined ? null : DateTime.toEpochMillis(settledBefore);
          return [...projections.values()]
            .filter(
              ({ thread, runs, runtimeRequests }) =>
                thread.deletedAt === null &&
                thread.archivedAt === null &&
                thread.settledOverride === "settled" &&
                thread.settledAt !== null &&
                (settledBeforeMs === null ||
                  DateTime.toEpochMillis(thread.settledAt) < settledBeforeMs) &&
                thread.pinnedAt == null &&
                thread.createdBy !== "user" &&
                !runs.some((run) => run.status === "queued" || isActivityRunForShell(run)) &&
                !runtimeRequests.some((request) => request.status === "pending"),
            )
            .map(threadShellFromProjection)
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt) ||
                left.id.localeCompare(right.id),
            );
        }),
      getInheritedPinThreadIds: (threadId, pinnedAt) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            inheritedPinThreadIds({
              threadId,
              pinnedAtMs: DateTime.toEpochMillis(pinnedAt),
              threads: [...state.projections.values()].flatMap(({ thread }) =>
                thread.deletedAt === null && thread.pinnedAt != null
                  ? [
                      {
                        id: thread.id,
                        parentThreadId: thread.lineage.parentThreadId,
                        pinnedAtMs: DateTime.toEpochMillis(thread.pinnedAt),
                        archived: thread.archivedAt !== null,
                      },
                    ]
                  : [],
              ),
            }),
          ),
        ),
      getThreadsWithPullRequests: () =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()]
              .map(({ thread }) => thread)
              .filter(
                (thread) =>
                  thread.deletedAt === null &&
                  thread.archivedAt === null &&
                  (thread.pullRequests ?? []).length > 0,
              )
              .toSorted(
                (left, right) =>
                  DateTime.toEpochMillis(left.updatedAt) -
                    DateTime.toEpochMillis(right.updatedAt) || left.id.localeCompare(right.id),
              )
              .map((thread): ProjectionThreadPullRequests => ({
                id: thread.id,
                projectId: thread.projectId,
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt,
                pullRequests: thread.pullRequests ?? [],
              })),
          ),
        ),
      getLimitRecoveryCandidates: (options) =>
        Ref.get(replayState).pipe(
          Effect.map((state) =>
            [...state.projections.values()]
              .filter(
                ({ thread }) =>
                  thread.deletedAt === null &&
                  thread.archivedAt === null &&
                  thread.settledOverride !== "settled",
              )
              .map(threadShellFromProjection)
              .filter(
                (thread) =>
                  thread.status === "failed" &&
                  thread.lastErrorClass === "usage_limit" &&
                  thread.usageLimitResetAt !== null &&
                  thread.pendingRuntimeRequest === null,
              )
              .filter((thread) => {
                const resetMs = Date.parse(thread.usageLimitResetAt!);
                const nowMs = DateTime.toEpochMillis(options.now);
                if (
                  !Number.isFinite(resetMs) ||
                  resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
                )
                  return false;
                if (
                  thread.limitRecovery?.runId !== thread.latestRunId ||
                  thread.limitRecovery.resetAt !== thread.usageLimitResetAt
                ) {
                  return options.autoResume || (options.snooze && resetMs > nowMs);
                }
                const cleared =
                  options.clearedInstanceIds !== undefined &&
                  options.clearedInstanceIds.includes(thread.modelSelection.instanceId);
                return (
                  thread.limitRecovery.autoResume &&
                  (options.failover === true ||
                    cleared ||
                    (resetMs <= nowMs &&
                      (thread.snoozedUntil == null ||
                        DateTime.toEpochMillis(thread.snoozedUntil) <= nowMs)))
                );
              })
              .toSorted((left, right) => left.id.localeCompare(right.id)),
          ),
        ),
      getActiveRunCountsByProviderInstanceId: () =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const counts = new Map<string, number>();
            for (const projection of state.projections.values()) {
              for (const run of projection.runs) {
                if (
                  run.status === "preparing" ||
                  run.status === "starting" ||
                  run.status === "running"
                ) {
                  counts.set(run.providerInstanceId, (counts.get(run.providerInstanceId) ?? 0) + 1);
                }
              }
            }
            return counts as ReadonlyMap<string, number>;
          }),
        ),
      getRecoveryThreadIds: (kind) =>
        Effect.gen(function* () {
          const projections = (yield* Ref.get(replayState)).projections;
          const representativeSessionThreads = new Set<ThreadId>();
          if (kind === "runtime-reconcile") {
            const minThreadBySession = new Map<string, ThreadId>();
            for (const projection of projections.values()) {
              for (const session of projection.providerSessions) {
                if (session.status === "stopped" || session.status === "error") continue;
                const current = minThreadBySession.get(session.id);
                if (current === undefined || projection.thread.id < current) {
                  minThreadBySession.set(session.id, projection.thread.id);
                }
              }
            }
            for (const threadId of minThreadBySession.values()) {
              representativeSessionThreads.add(threadId);
            }
          }
          return [...projections.values()]
            .filter((projection) =>
              kind === "runtime-reconcile"
                ? needsRecovery(projection, "runtime-active") ||
                  representativeSessionThreads.has(projection.thread.id)
                : needsRecovery(projection, kind),
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.thread.updatedAt) -
                  DateTime.toEpochMillis(right.thread.updatedAt) ||
                left.thread.id.localeCompare(right.thread.id),
            )
            .map((projection) => projection.thread.id);
        }),
      getUnreadableThreadIds: () => Effect.succeed([]),
      getPendingNativeUserInputs: (threadId, providerTurnId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined) return { runtimeRequests: [], nodes: [], turnItems: [] };
          const runtimeRequests = projection.runtimeRequests.filter(
            (request) =>
              request.providerTurnId === providerTurnId &&
              request.kind === "user_input" &&
              request.status === "pending" &&
              request.responseCapability.type !== "message",
          );
          const requestIds = new Set(runtimeRequests.map((request) => request.id));
          const nodeIds = new Set(runtimeRequests.map((request) => request.nodeId));
          return {
            runtimeRequests,
            nodes: projection.nodes.filter((node) => nodeIds.has(node.id)),
            turnItems: projection.turnItems.filter(
              (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
            ),
          };
        }),
      getPlan: (threadId, planId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return projection.plans.find((plan) => plan.id === planId);
        }),
      hasUnpairedRunInterruptRequest: (threadId, requestId, resultId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          return (
            projection !== undefined &&
            projection.turnItems.some((item) => item.id === requestId) &&
            !projection.turnItems.some((item) => item.id === resultId)
          );
        }),
      getMessageCount: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => state.projections.get(threadId)?.messages.length ?? 0),
        ),
      getNextTurnItemOrdinal: (threadId) =>
        Ref.get(replayState).pipe(
          Effect.map(
            (state) =>
              (state.projections
                .get(threadId)
                ?.turnItems.reduce((max, item) => Math.max(max, item.ordinal), 0) ?? 0) + 1,
          ),
        ),
      getThreadAttachmentIds: (threadId) =>
        service
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) => [
              ...new Set(
                projection.messages.flatMap((message) =>
                  message.attachments.map((attachment) => attachment.id),
                ),
              ),
            ]),
          ),
      getThreadRecords: (threadId, fields, filter) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const selected = {
            ...projection,
            messages: (() => {
              const filtered = projection.messages.filter(
                (row) =>
                  (filter?.messageRunIds === undefined ||
                    (row.runId !== null && filter.messageRunIds.includes(row.runId))) &&
                  (filter?.messageIds === undefined || filter.messageIds.includes(row.id)) &&
                  (filter?.messageRoles === undefined || filter.messageRoles.includes(row.role)),
              );
              if (filter?.messageTailLimit === undefined) {
                return filtered;
              }
              const keepIds = new Set(
                filtered.slice(-Math.max(0, filter.messageTailLimit)).map((row) => row.id),
              );
              if (filter.messageUserTailLimit !== undefined) {
                for (const userRow of projection.messages
                  .filter((row) => row.role === "user")
                  .slice(-Math.max(0, filter.messageUserTailLimit))) {
                  keepIds.add(userRow.id);
                }
              }
              return projection.messages.filter((row) => keepIds.has(row.id));
            })(),
            runs:
              filter?.runIds === undefined
                ? projection.runs
                : projection.runs.filter((row) => filter.runIds!.includes(row.id)),
            nodes: projection.nodes.filter(
              (row) =>
                (filter?.nodeIds === undefined || filter.nodeIds.includes(row.id)) &&
                (filter?.nodeRunIds === undefined ||
                  (row.runId !== null && filter.nodeRunIds.includes(row.runId))) &&
                (filter?.nodeStatuses === undefined || filter.nodeStatuses.includes(row.status)),
            ),
            turnItems: projection.turnItems.filter(
              (row) =>
                (filter?.turnItemRunIds === undefined ||
                  filter.turnItemRunIds.includes(row.runId)) &&
                (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(row.type)) &&
                (filter?.turnItemStatuses === undefined ||
                  filter.turnItemStatuses.includes(row.status)) &&
                (filter?.turnItemRunId === undefined || filter.turnItemRunId === row.runId),
            ),
          };
          return Object.fromEntries([
            ["thread", projection.thread],
            ...fields.map((field) => [field, selected[field]]),
          ]) as ProjectionRecords<(typeof fields)[number]>;
        }),
      getRuntimeRequest: (threadId, requestId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return projection.runtimeRequests.find((request) => request.id === requestId);
        }),
      getProviderControlContext: (threadId, target) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const providerTurn = projection.providerTurns.find(
            (turn) => turn.id === target.providerTurnId,
          );
          return {
            providerThread: projection.providerThreads.find(
              (thread) => thread.id === target.providerThreadId,
            ),
            providerTurn,
            attempt:
              target.attemptId === undefined
                ? undefined
                : projection.attempts.find((attempt) => attempt.id === target.attemptId),
            message:
              target.messageId === undefined
                ? undefined
                : projection.messages.find((message) => message.id === target.messageId),
            run:
              target.messageId === undefined || providerTurn === undefined
                ? undefined
                : projection.runs.find((run) => run.activeAttemptId === providerTurn.runAttemptId),
          };
        }),
      getRunningTurnContext: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((run) => run.status === "running");
          return {
            run,
            providerThread: projection.providerThreads.find(
              (thread) => thread.id === run?.providerThreadId,
            ),
            providerTurn: projection.providerTurns.find(
              (turn) =>
                turn.providerThreadId === run?.providerThreadId &&
                turn.runAttemptId === run?.activeAttemptId &&
                turn.nodeId === run?.rootNodeId &&
                turn.status === "running",
            ),
          };
        }),
      getThreadProviderContext: (threadId, targetInstanceId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const target = projection.providerThreads
            .filter(
              (thread) =>
                thread.appThreadId === threadId &&
                thread.ownerNodeId === null &&
                thread.providerInstanceId === targetInstanceId,
            )
            .toSorted(
              (a, b) =>
                DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt) ||
                a.id.localeCompare(b.id),
            )[0];
          return {
            thread: projection.thread,
            providerSessions: projection.providerSessions,
            providerThreads:
              targetInstanceId === undefined
                ? []
                : projection.providerThreads.filter(
                    (thread) =>
                      thread.id === projection.thread.activeProviderThreadId ||
                      thread.id === target?.id,
                  ),
          };
        }),
      getRuntimeResponseContext: (threadId, requestId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const request = projection.runtimeRequests.find((request) => request.id === requestId);
          return {
            request,
            node: projection.nodes.find((node) => node.id === request?.nodeId),
            item: projection.turnItems.find(
              (item) =>
                item.nodeId === request?.nodeId &&
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === requestId,
            ),
            session: projection.providerSessions.find(
              (session) =>
                request?.responseCapability.type === "live" &&
                session.id === request.responseCapability.providerSessionId,
            ),
          };
        }),
      getCheckpointContext: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          return {
            runs: projection.runs.map(({ id, ordinal, status }) => ({ id, ordinal, status })),
            checkpointScopes: projection.checkpointScopes.map(({ id, runId, kind, cwd }) => ({
              id,
              runId,
              kind,
              cwd,
            })),
            checkpoints: projection.checkpoints.map(
              ({ scopeId, runId, appRunOrdinal, status, ref }) => ({
                scopeId,
                runId,
                appRunOrdinal,
                status,
                ref,
              }),
            ),
          };
        }),
      listOtherThreadWorkspacePaths: (excludeThreadId) =>
        Ref.get(replayState).pipe(
          Effect.map((state) => {
            const pathSet = new Set<string>();
            const rootProjectIdSet = new Set<ProjectId>();
            for (const projection of state.projections.values()) {
              if (
                projection.thread.id === excludeThreadId ||
                projection.thread.deletedAt !== null
              ) {
                continue;
              }
              if (projection.thread.worktreePath !== null) {
                pathSet.add(projection.thread.worktreePath);
              } else {
                rootProjectIdSet.add(projection.thread.projectId);
              }
              for (const scope of projection.checkpointScopes) {
                pathSet.add(scope.cwd);
              }
              for (const session of projection.providerSessions) {
                if (
                  session.status !== "stopped" &&
                  !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
                ) {
                  pathSet.add(session.cwd);
                }
              }
            }
            return {
              paths: [...pathSet],
              rootProjectIds: [...rootProjectIdSet],
            };
          }),
        ),
      getCheckpointCaptureContext: (threadId, target) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((candidate) => candidate.id === target.runId);
          return {
            run,
            rootNode: projection.nodes.find((candidate) => candidate.id === run?.rootNodeId),
            scope: projection.checkpointScopes.find((candidate) => candidate.id === target.scopeId),
            providerThread: projection.providerThreads.find(
              (candidate) => candidate.id === run?.providerThreadId,
            ),
            readyCheckpointOrdinals: projection.checkpoints
              .filter(
                (candidate) => candidate.scopeId === target.scopeId && candidate.status === "ready",
              )
              .map((candidate) => candidate.ordinalWithinScope),
          };
        }),
      getRunPresentation: (threadId, runId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return resolveMessagePresentation({ role: "assistant", runId }, projection);
        }),
      getReplyLabels: (threadId, runIds) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          if (projection.thread.lineage.relationshipToParent === "subagent")
            return resolveReplyLabels([]);
          const ordinals = projection.runs
            .filter((run) => runIds.includes(run.id))
            .map((run) => run.ordinal);
          const last = Math.max(...ordinals) + REPLY_FOLD_LOOKAHEAD_RUNS;
          return resolveReplyLabels(
            projection.runs
              .filter((run) => run.ordinal >= Math.min(...ordinals) && run.ordinal <= last)
              .toSorted((left, right) => left.ordinal - right.ordinal)
              .map((run): ReplyRun => {
                const trigger = projection.messages.find(
                  (message) => message.id === run.userMessageId,
                );
                const reply = projection.messages.findLast(
                  (message) =>
                    message.runId === run.id &&
                    message.role === "assistant" &&
                    message.createdBy !== "system" &&
                    message.text.trim().length > 0,
                );
                return {
                  id: run.id,
                  status: run.status,
                  isWake:
                    trigger !== undefined && resolveMessagePresentation(trigger) === "activity",
                  reply:
                    reply === undefined
                      ? null
                      : {
                          id: reply.id,
                          createdAtMs: DateTime.toEpochMillis(reply.createdAt),
                          text: reply.text,
                        },
                };
              }),
          );
        }),
      getRunMessage: (threadId, runId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const run = projection.runs.find((candidate) => candidate.id === runId);
          return projection.messages.find((message) => message.id === run?.userMessageId);
        }),
      canStartQueuedRun: (threadId) =>
        Effect.gen(function* () {
          const projection = (yield* Ref.get(replayState)).projections.get(threadId);
          if (projection === undefined)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          return (
            projection.thread.archivedAt === null &&
            projection.thread.deletedAt === null &&
            projection.runs.some((run) => run.status === "queued") &&
            !projection.runs.some(
              (run) =>
                run.status === "preparing" ||
                run.status === "starting" ||
                run.status === "running" ||
                run.status === "waiting" ||
                (run.status === "queued" && run.queueHeld === true),
            )
          );
        }),
      getThreadProjection: (threadId) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(replayState)).projections;
          const readProjection = (
            targetThreadId: ThreadId,
            seenThreadIds: ReadonlySet<ThreadId>,
          ): OrchestrationV2ThreadProjection | null => {
            const projection = existing.get(targetThreadId);
            if (!projection) {
              return null;
            }
            const forkedFrom = projection.thread.forkedFrom;
            if (forkedFrom?.type !== "run" || seenThreadIds.has(forkedFrom.threadId)) {
              return withLocalVisibleTurnItems(projection);
            }
            const sourceProjection = readProjection(
              forkedFrom.threadId,
              new Set([...seenThreadIds, targetThreadId]),
            );
            return {
              ...projection,
              visibleTurnItems: buildVisibleTurnItems({
                projection,
                sourceProjection,
              }),
            };
          };
          const projection = readProjection(threadId, new Set());
          if (!projection) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          return projection;
        }),
      getTurnStartContext: (threadId, runId) =>
        service.getThreadProjection(threadId).pipe(
          Effect.map((projection) => ({
            ...projection,
            hasConversation: projection.messages.some(
              (message) =>
                message.role === "user" &&
                (!["/compact", "/clear"].includes(message.text.trim().toLowerCase()) ||
                  message.attachments.length > 0),
            ),
            turnItems: projection.turnItems.filter((item) => item.runId === runId),
          })),
        ),
      getTurnStartHistory: (threadId, runIds) =>
        service
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  [
                    "user_message",
                    "assistant_message",
                    "command_execution",
                    "error",
                    "run_interrupt_result",
                    "file_change",
                    "proposed_plan",
                  ].includes(item.type) &&
                  (runIds === undefined || (item.runId !== null && runIds.includes(item.runId))),
              ),
            ),
          ),
      getRuntimeRecoveryProjection: (threadId) => service.getThreadProjection(threadId),
      getThreadSnapshot: (threadId) =>
        service.getThreadProjection(threadId).pipe(
          Effect.flatMap((projection) =>
            Ref.get(sequence).pipe(
              Effect.map((snapshotSequence) => ({
                schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
                snapshotSequence,
                projection,
              })),
            ),
          ),
        ),
      getTimelinePage: (threadId, options) =>
        Effect.gen(function* () {
          let visible = (yield* service.getThreadProjection(threadId)).visibleTurnItems;
          if (options.canReadSource && visible[0]?.sourceThreadId !== threadId) {
            // In memory the fork history is already assembled, oldest ancestor first.
            let source = threadId;
            for (let i = visible.length - 1; i >= 0; i--) {
              const row = visible[i]!;
              if (row.sourceThreadId === source) continue;
              source = row.sourceThreadId;
              if (!(yield* options.canReadSource(source))) {
                visible = renumberVisibleTurnItems(visible.slice(i + 1));
                break;
              }
            }
          }
          const matching = visible.filter((row) =>
            options.itemId === undefined
              ? row.position > (options.afterPosition ?? -1) &&
                (options.view === "activity" ||
                  ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type))
              : row.sourceItemId === options.itemId,
          );
          return {
            items: matching.slice(0, options.limit),
            totalItems: visible.length,
            hasMore: matching.length > options.limit,
          };
        }),
      getThreadSnapshotWindow: (threadId, options) =>
        service.getThreadSnapshot(threadId).pipe(
          Effect.map((snapshot) => {
            const anchorIndex =
              options.anchorItemId === undefined
                ? snapshot.projection.visibleTurnItems.length
                : snapshot.projection.visibleTurnItems.findIndex(
                    (row) => row.sourceItemId === options.anchorItemId,
                  ) + 1;
            const candidates = snapshot.projection.visibleTurnItems.slice(0, anchorIndex);
            const turnAnchors =
              options.userTurnLimit === undefined
                ? []
                : candidates.flatMap((row, index) =>
                    isThreadHistoryTurnStart(row.item) ? [index] : [],
                  );
            const rawStart = turnAnchors.at(-(THREAD_HISTORY_MAX_RAW_TURNS + 2)) ?? 0;
            const anchors = turnAnchors.filter(
              (index) => index >= rawStart && isThreadHistoryUserTurn(candidates[index]!.item),
            );
            const anchorLimit = (options.userTurnLimit ?? 0) + 2;
            const start =
              turnAnchors.length > 0
                ? anchors.length < anchorLimit
                  ? rawStart
                  : anchors.at(-anchorLimit)!
                : Math.max(0, anchorIndex - options.rowLimit);
            let visibleTurnItems = candidates.slice(start);
            let windowTruncated = false;
            if (options.byteBudget !== undefined) {
              // Same rule as the SQL window: newest non-anchor row always fits,
              // one proof row follows the last row that fits.
              let used = 0;
              let cut = 0;
              for (let index = visibleTurnItems.length - 1; index >= 0; index -= 1) {
                const row = visibleTurnItems[index]!;
                const isAnchor = row.sourceItemId === options.anchorItemId;
                const bytes = isAnchor ? 0 : Buffer.byteLength(JSON.stringify(row.item));
                if (used > 0 && used + bytes > options.byteBudget) {
                  cut = index;
                  windowTruncated = true;
                  break;
                }
                used += bytes;
              }
              visibleTurnItems = visibleTurnItems.slice(cut);
            }
            return {
              ...snapshot,
              projection: { ...snapshot.projection, visibleTurnItems },
              windowTruncated,
            };
          }),
        ),
    };

    return service;
  }),
);
