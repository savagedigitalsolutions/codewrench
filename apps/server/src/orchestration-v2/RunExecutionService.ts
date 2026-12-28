import * as RunAttemptObservation from "../routing/RunAttemptObservation.ts";
import {
  ASSISTANT_STREAMING_IDLE_FLUSH_MS,
  makeAssistantStreamingController,
} from "./assistantStreaming.ts";
import {
  isOrchestrationV2WorkActive,
  CommandId,
  type EventId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
  type OrchestrationV2MessagePresentation,
  MessageId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  classifyRuntimeApprovalRequest,
  isHarnessAutoClassifierEligible,
} from "./AutoPermissionClassifier.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import { LocalToolRepeatBreaker } from "./LocalToolRepeatBreaker.ts";
import { isLocalProviderInstanceConfig } from "./RunAdmission.ts";
import type {
  ProviderAdapterV2Event,
  ProviderAdapterV2RuntimePolicy,
  ProviderAdapterV2SessionRuntime,
  ProviderAdapterV2TurnMessage,
} from "./ProviderAdapter.ts";
import { ProviderAdapterTurnStartError } from "./ProviderAdapter.ts";
import {
  MAX_NATIVE_SESSION_ATTEMPTS,
  MID_TURN_SESSION_RESTORED_NOTICE,
  NATIVE_SESSION_MISSING_CODE,
  SESSION_RESTORED_NOTICE,
  nativeSessionLostSignal,
} from "./NativeSessionRecovery.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import { makeProviderFailure, makeProviderFailureTurnItem } from "./ProviderFailure.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import { runProducedNothingFailure } from "./WakeRecovery.ts";

export interface ProviderEventRoutingState {
  readonly ownedThreadIds: ReadonlySet<ThreadId>;
  // Set once this run's root turn ended. A child thread created after that
  // belongs to the run that is live then, so this one no longer adopts it.
  readonly rootTurnEnded: boolean;
  readonly ownedProviderThreadIds: ReadonlySet<ProviderThreadId>;
  readonly ownedProviderTurnIds: ReadonlySet<ProviderTurnId>;
  readonly inheritedBackgroundTurnItems: ReadonlyMap<TurnItemId, OrchestrationV2Run["id"]>;
  readonly rootProviderTurnId: ProviderTurnId | null;
}

export interface ProviderEventRouteIdentity {
  readonly threadId: ThreadId;
  readonly runId: OrchestrationV2Run["id"];
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
}

export interface InheritedBackgroundTurnItemRoute {
  readonly id: TurnItemId;
  readonly runId: OrchestrationV2Run["id"];
}

type ProviderTerminalEvent = Extract<ProviderAdapterV2Event, { readonly type: "turn.terminal" }>;

function isTerminalProviderTurnStatus(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function isSettledSubagentStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

// Turn item types whose lifecycle can outlive the root turn (background
// commands, monitors/dynamic tools, subagent rows). Ingestion must not stop
// while one of these is still non-terminal, or the late completion event is
// dropped and the item spins forever in the projection.
const backgroundCapableTurnItemTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

function isSettledTurnItemStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

function isSettledRunEligibleForInheritedBackground(status: OrchestrationV2Run["status"]): boolean {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

/**
 * Transfer delivery permission for exact live background items whose original
 * run no longer has a subscriber. Provider sessions are runtime containers and
 * can host multiple provider threads, so the durable provider-thread lineage is
 * the discriminator. Completed, rolled-back, and already-terminal items remain
 * excluded.
 */
export function selectInheritedBackgroundTurnItems(input: {
  readonly threadId: ThreadId;
  readonly currentProviderThreadId: ProviderThreadId;
  readonly currentRunOrdinal: number;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): ReadonlyArray<InheritedBackgroundTurnItemRoute> {
  const settledPriorRunIds = new Set(
    input.runs
      .filter(
        (run) =>
          run.threadId === input.threadId &&
          run.ordinal < input.currentRunOrdinal &&
          isSettledRunEligibleForInheritedBackground(run.status),
      )
      .map((run) => run.id),
  );
  return input.turnItems.flatMap((turnItem) =>
    turnItem.threadId === input.threadId &&
    turnItem.providerThreadId === input.currentProviderThreadId &&
    turnItem.runId !== null &&
    settledPriorRunIds.has(turnItem.runId) &&
    backgroundCapableTurnItemTypes.has(turnItem.type) &&
    !isSettledTurnItemStatus(turnItem.status)
      ? [{ id: turnItem.id, runId: turnItem.runId }]
      : [],
  );
}

/**
 * Whether earlier runs left something at work inside this provider thread's process, so that
 * ending the process would stop it. Tasks CodeWrench handed to other threads run in sessions of
 * their own and do not count.
 */
export function hasWorkInProcess(input: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly runId: RunId;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  return (
    (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    input.turnItems.some(
      (item) =>
        item.providerThreadId === input.providerThread.id &&
        item.runId !== input.runId &&
        backgroundCapableTurnItemTypes.has(item.type) &&
        !(item.type === "subagent" && item.origin === "app_owned") &&
        !isSettledTurnItemStatus(item.status),
    )
  );
}

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

type OpenRunOwnedSubagentProjection = {
  readonly subagents: ReadonlyMap<NodeId, OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyMap<NodeId, SubagentTurnItem>;
  readonly childTurnItems: ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>;
  readonly nodes: ReadonlyMap<NodeId, OrchestrationV2ExecutionNode>;
  /** Child threads once linked by a root-run subagent row; kept for cascade. */
  readonly linkedChildThreadIds: ReadonlySet<ThreadId>;
};

type RunOwnedSubagentTerminalStatus = Extract<
  OrchestrationV2Subagent["status"],
  "interrupted" | "failed" | "cancelled"
>;

function isOpenExecutionNodeStatus(status: OrchestrationV2ExecutionNode["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isRunOwnedSubagentTerminalStatus(
  status: ProviderTerminalEvent["status"],
): status is RunOwnedSubagentTerminalStatus {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

/**
 * Whether a new run takes over a subagent's child thread, so a later message
 * can resume it there. A running subagent stays with the run that launched it,
 * which keeps ingesting until it ends; taking it over too would store its
 * events twice. An interrupted, failed or cancelled one is never resumed.
 */
export function canRouteRelatedSubagent(status: OrchestrationV2Subagent["status"]): boolean {
  return status === "completed";
}

function emptyOpenRunOwnedSubagentProjection(): OpenRunOwnedSubagentProjection {
  return {
    subagents: new Map(),
    turnItems: new Map(),
    childTurnItems: new Map(),
    nodes: new Map(),
    linkedChildThreadIds: new Set(),
  };
}

function withLinkedChildThreadId(
  current: OpenRunOwnedSubagentProjection,
  childThreadId: ThreadId | null,
): OpenRunOwnedSubagentProjection {
  if (childThreadId === null || current.linkedChildThreadIds.has(childThreadId)) {
    return current;
  }
  const linkedChildThreadIds = new Set(current.linkedChildThreadIds);
  linkedChildThreadIds.add(childThreadId);
  return { ...current, linkedChildThreadIds };
}

export function cascadeTerminalizeRunOwnedSubagents(input: {
  readonly run: OrchestrationV2Run;
  readonly open: OpenRunOwnedSubagentProjection;
  readonly status: RunOwnedSubagentTerminalStatus;
  readonly completedAt: DateTime.Utc;
  readonly allocateEventId: () => Effect.Effect<EventId, IdAllocator.IdAllocatorV2AllocationError>;
}): Effect.Effect<
  ReadonlyArray<OrchestrationV2DomainEvent>,
  IdAllocator.IdAllocatorV2AllocationError
> {
  return Effect.gen(function* () {
    const events: Array<OrchestrationV2DomainEvent> = [];
    // Prefer lifetime linkage over currently-open rows: subagent/turn-item
    // snapshots may terminalize before the linked child-thread node settles.
    const childThreadIds = new Set(input.open.linkedChildThreadIds);
    for (const item of [...input.open.subagents.values(), ...input.open.turnItems.values()]) {
      if (item.childThreadId !== null) {
        childThreadIds.add(item.childThreadId);
      }
    }
    const keys = new Set<NodeId>([
      ...input.open.subagents.keys(),
      ...input.open.turnItems.keys(),
      ...input.open.nodes.keys(),
    ]);
    for (const key of keys) {
      const subagent = input.open.subagents.get(key);
      if (subagent !== undefined && !isSettledSubagentStatus(subagent.status)) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "subagent.updated",
          threadId: subagent.threadId,
          runId: input.run.id,
          nodeId: subagent.id,
          driver: subagent.driver,
          providerInstanceId: subagent.providerInstanceId,
          occurredAt: input.completedAt,
          payload: {
            ...subagent,
            status: input.status,
            completedAt: input.completedAt,
            updatedAt: input.completedAt,
          },
        });
      }
      const node = input.open.nodes.get(key);
      if (
        node !== undefined &&
        ((node.threadId === input.run.threadId && node.runId === input.run.id) ||
          childThreadIds.has(node.threadId)) &&
        isOpenExecutionNodeStatus(node.status)
      ) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "node.updated",
          threadId: node.threadId,
          runId: node.runId ?? input.run.id,
          nodeId: node.id,
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.completedAt,
          payload: {
            ...node,
            status: input.status,
            completedAt: input.completedAt,
          },
        });
      }
      const turnItem = input.open.turnItems.get(key);
      if (
        turnItem !== undefined &&
        turnItem.runId === input.run.id &&
        !isSettledTurnItemStatus(turnItem.status)
      ) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "turn-item.updated",
          threadId: turnItem.threadId,
          runId: input.run.id,
          ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.completedAt,
          payload: {
            ...turnItem,
            status: input.status,
            completedAt: input.completedAt,
            updatedAt: input.completedAt,
          },
        });
      }
    }
    for (const turnItem of input.open.childTurnItems.values()) {
      if (!childThreadIds.has(turnItem.threadId) || isSettledTurnItemStatus(turnItem.status)) {
        continue;
      }
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: turnItem.threadId,
        runId: turnItem.runId ?? input.run.id,
        ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...turnItem,
          ...("streaming" in turnItem ? { streaming: false } : {}),
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    return events;
  });
}

/** Shown in place of a failure while a helper's process has to live on. */
export const BACKGROUND_HOLD_NOTICE =
  "Starts when the helper finishes. Press Stop to cancel this message.";
const BACKGROUND_HOLD_POLL = Duration.seconds(2);

export function finalProviderThreadStatus(
  disposition: ProviderTerminalEvent["threadDisposition"],
): OrchestrationV2ProviderThread["status"] {
  return disposition === "broken" ? "error" : "idle";
}

export function makeProviderEventRoutingState(input: {
  readonly identity: ProviderEventRouteIdentity;
  readonly inheritedBackgroundTurnItems?: ReadonlyArray<InheritedBackgroundTurnItemRoute>;
  readonly providerTurnId: ProviderTurnId | null;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
}): ProviderEventRoutingState {
  return {
    ownedThreadIds: new Set([input.identity.threadId, ...(input.relatedThreadIds ?? [])]),
    rootTurnEnded: false,
    ownedProviderThreadIds: new Set([
      input.identity.providerThreadId,
      ...(input.relatedProviderThreadIds ?? []),
    ]),
    ownedProviderTurnIds:
      input.providerTurnId === null ? new Set() : new Set([input.providerTurnId]),
    inheritedBackgroundTurnItems: new Map(
      (input.inheritedBackgroundTurnItems ?? []).map((item) => [item.id, item.runId]),
    ),
    rootProviderTurnId: input.providerTurnId,
  };
}

export function routeProviderEvent(
  event: ProviderAdapterV2Event,
  input: ProviderEventRouteIdentity,
  state: ProviderEventRoutingState,
): readonly [boolean, ProviderEventRoutingState] {
  const ownsThread = (threadId: ThreadId): boolean => state.ownedThreadIds.has(threadId);
  const ownsChildThread = (threadId: ThreadId): boolean =>
    threadId !== input.threadId && ownsThread(threadId);
  const ownsRun = (runId: string | null): boolean => runId === input.runId;
  const addProviderThread = (providerThreadId: ProviderThreadId): ProviderEventRoutingState => ({
    ...state,
    ownedProviderThreadIds: new Set([...state.ownedProviderThreadIds, providerThreadId]),
  });
  const addProviderTurn = (
    providerTurnId: ProviderTurnId,
    root: boolean,
  ): ProviderEventRoutingState => ({
    ...state,
    ownedProviderTurnIds: new Set([...state.ownedProviderTurnIds, providerTurnId]),
    rootProviderTurnId: root ? providerTurnId : state.rootProviderTurnId,
  });

  switch (event.type) {
    case "provider_session.updated":
      // The session manager persists process-wide status once for every
      // attached app thread before broadcasting the adapter event.
      return [false, state];
    case "app_thread.created": {
      if (event.appThread.id === input.threadId) {
        return [true, state];
      }
      const isOwnedSubagent =
        !state.rootTurnEnded &&
        event.appThread.lineage.relationshipToParent === "subagent" &&
        event.appThread.lineage.parentThreadId !== null &&
        ownsThread(event.appThread.lineage.parentThreadId);
      if (!isOwnedSubagent) {
        return [false, state];
      }
      return [
        true,
        {
          ...state,
          ownedThreadIds: new Set([...state.ownedThreadIds, event.appThread.id]),
        },
      ];
    }
    case "provider_thread.updated": {
      const belongs =
        state.ownedProviderThreadIds.has(event.providerThread.id) ||
        (event.providerThread.appThreadId !== null && ownsThread(event.providerThread.appThreadId));
      return belongs ? [true, addProviderThread(event.providerThread.id)] : [false, state];
    }
    case "provider_turn.updated": {
      const isRoot = event.providerTurn.runAttemptId === input.attemptId;
      const belongs =
        isRoot ||
        (event.providerTurn.providerThreadId !== input.providerThreadId &&
          state.ownedProviderThreadIds.has(event.providerTurn.providerThreadId)) ||
        state.ownedProviderTurnIds.has(event.providerTurn.id) ||
        (event.threadId !== undefined && ownsChildThread(event.threadId));
      return belongs ? [true, addProviderTurn(event.providerTurn.id, isRoot)] : [false, state];
    }
    case "node.updated": {
      const belongs = ownsRun(event.node.runId) || ownsChildThread(event.node.threadId);
      if (!belongs || event.node.providerThreadId === null) {
        return [belongs, state];
      }
      return [true, addProviderThread(event.node.providerThreadId)];
    }
    case "subagent.updated":
      return [ownsRun(event.subagent.runId) || ownsChildThread(event.subagent.threadId), state];
    case "message.updated":
      return [ownsRun(event.message.runId) || ownsChildThread(event.message.threadId), state];
    case "turn_item.updated": {
      if (ownsRun(event.turnItem.runId) || ownsChildThread(event.turnItem.threadId)) {
        return [true, state];
      }
      const inheritedRunId = state.inheritedBackgroundTurnItems.get(event.turnItem.id);
      // Preserve the item's original ownership while allowing the one live run
      // to deliver an exact carryover identity selected from the projection.
      const isInheritedBackgroundItem =
        event.turnItem.threadId === input.threadId &&
        event.turnItem.runId !== null &&
        event.turnItem.runId === inheritedRunId &&
        backgroundCapableTurnItemTypes.has(event.turnItem.type);
      if (!isInheritedBackgroundItem) {
        return [false, state];
      }
      if (!isSettledTurnItemStatus(event.turnItem.status)) {
        return [true, state];
      }
      const inheritedBackgroundTurnItems = new Map(state.inheritedBackgroundTurnItems);
      inheritedBackgroundTurnItems.delete(event.turnItem.id);
      return [true, { ...state, inheritedBackgroundTurnItems }];
    }
    case "plan.updated":
      return [ownsRun(event.plan.runId) || ownsChildThread(event.plan.threadId), state];
    case "runtime_request.updated":
      return [
        (event.threadId !== undefined && ownsChildThread(event.threadId)) ||
          (event.runtimeRequest.providerTurnId !== null &&
            state.ownedProviderTurnIds.has(event.runtimeRequest.providerTurnId)),
        state,
      ];
    case "subagents.process_ended":
      return [false, state];
    case "turn.terminal":
      return event.providerTurnId === state.rootProviderTurnId
        ? [true, { ...state, rootTurnEnded: true }]
        : [false, state];
  }
}

/**
 * ERRORS
 */
export class RunExecutionStartError extends Schema.TaggedError<RunExecutionStartError>()(
  "RunExecutionStartError",
  {
    commandId: CommandId,
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to start orchestration V2 run execution ${this.runId}.`;
  }
}

export class RunExecutionIngestError extends Schema.TaggedError<RunExecutionIngestError>()(
  "RunExecutionIngestError",
  {
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while ingesting orchestration V2 run execution ${this.runId}.`;
  }
}

export const RunExecutionServiceV2Error = Schema.Union([
  RunExecutionStartError,
  RunExecutionIngestError,
]);
export type RunExecutionServiceV2Error = typeof RunExecutionServiceV2Error.Type;

/**
 * SERVICE DEFINITION
 */
export interface RunExecutionServiceV2StartRootRunInput {
  readonly commandId: CommandId;
  readonly appThread: OrchestrationV2AppThread;
  readonly providerSessionId: ProviderSessionId;
  readonly session: ProviderAdapterV2SessionRuntime;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly checkpointScope: OrchestrationV2CheckpointScope;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly attemptId: RunAttemptId;
  readonly providerTurnOrdinal: number;
  readonly startsFreshNativeSession?: boolean;
  /** Ending with nothing from the agent stops the run visibly instead of completing it. */
  readonly answerRequired?: boolean;
  readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
    ReadonlyArray<InheritedBackgroundTurnItemRoute>,
    unknown
  >;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly shouldStartProviderTurn?: () => Effect.Effect<boolean, never>;
  readonly shouldFinalizeRun?: () => Effect.Effect<boolean, never>;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly stopSession?: (detail: string) => Effect.Effect<void, unknown>;
  readonly message: ProviderAdapterV2TurnMessage;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
}

export interface RunExecutionServiceV2Shape {
  readonly startRootRun: (
    input: RunExecutionServiceV2StartRootRunInput,
  ) => Effect.Effect<void, RunExecutionServiceV2Error>;
}

export class RunExecutionServiceV2 extends Context.Service<
  RunExecutionServiceV2,
  RunExecutionServiceV2Shape
>()("t3/orchestration-v2/RunExecutionService/RunExecutionServiceV2") {}

/**
 * IMPLEMENTATIONS
 */
export const layer: Layer.Layer<
  RunExecutionServiceV2,
  never,
  | CheckpointService.CheckpointServiceV2
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  RunExecutionServiceV2,
  Effect.gen(function* () {
    const checkpointService = yield* CheckpointService.CheckpointServiceV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const runObserver = yield* RunAttemptObservation.RunAttemptObserver;
    const finalizationObserver = yield* RunFinalizationService.RunFinalizationObserver;

    // The prompt never reached a model, so running it again repeats nothing. Starting a new
    // attempt keeps this the same run: ProviderTurnStartService finds the notice and recovers.
    const restartAfterLostNativeSession = (input: {
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly itemOrdinal: number;
      readonly midTurn?: boolean;
      readonly shouldFinalizeRun?: () => Effect.Effect<boolean, never>;
    }) =>
      Effect.gen(function* () {
        const nativeId = input.providerThread.nativeThreadRef?.nativeId;
        if (
          nativeId == null ||
          input.attempt.attemptOrdinal >= MAX_NATIVE_SESSION_ATTEMPTS ||
          (input.shouldFinalizeRun !== undefined && !(yield* input.shouldFinalizeRun()))
        ) {
          return false;
        }
        const now = yield* DateTime.now;
        const { run } = input;
        const attemptOrdinal = input.attempt.attemptOrdinal + 1;
        const nextAttemptId = idAllocator.derive.runAttempt({ runId: run.id, attemptOrdinal });
        const nextRootNodeId = idAllocator.derive.rootNodeAttempt({
          runId: run.id,
          attemptOrdinal,
        });
        const { delegatedCompletion: _delegatedCompletion, ...restartedRun } = run;
        const payloads = [
          {
            type: "turn-item.updated" as const,
            nodeId: input.rootNode.id,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId: run.id,
                signal: nativeSessionLostSignal(nativeId),
              }),
              threadId: run.threadId,
              runId: run.id,
              nodeId: input.rootNode.id,
              providerThreadId: input.providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: input.itemOrdinal,
              type: "system_notice" as const,
              title: "Session restored",
              message: input.midTurn ? MID_TURN_SESSION_RESTORED_NOTICE : SESSION_RESTORED_NOTICE,
              status: "completed" as const,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            type: "run-attempt.updated" as const,
            nodeId: input.rootNode.id,
            payload: { ...input.attempt, status: "superseded" as const, completedAt: now },
          },
          {
            type: "node.updated" as const,
            nodeId: input.rootNode.id,
            payload: { ...input.rootNode, status: "interrupted" as const, completedAt: now },
          },
          {
            type: "run.updated" as const,
            nodeId: nextRootNodeId,
            payload: {
              ...restartedRun,
              rootNodeId: nextRootNodeId,
              activeAttemptId: nextAttemptId,
              status: "starting" as const,
            },
          },
          {
            type: "run-attempt.created" as const,
            nodeId: nextRootNodeId,
            payload: {
              id: nextAttemptId,
              runId: run.id,
              attemptOrdinal,
              rootNodeId: nextRootNodeId,
              providerInstanceId: run.providerInstanceId,
              providerThreadId: input.providerThread.id,
              providerTurnId: null,
              reason: "provider_recovery" as const,
              status: "pending" as const,
              startedAt: null,
              completedAt: null,
            },
          },
          {
            type: "node.updated" as const,
            nodeId: nextRootNodeId,
            payload: {
              id: nextRootNodeId,
              threadId: run.threadId,
              runId: run.id,
              parentNodeId: null,
              rootNodeId: nextRootNodeId,
              kind: "root_turn" as const,
              status: "pending" as const,
              countsForRun: true,
              providerThreadId: input.providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: input.rootNode.checkpointScopeId,
              startedAt: null,
              completedAt: null,
            },
          },
        ];
        const events = yield* Effect.forEach(payloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              threadId: run.threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        yield* eventSink.writeWithEffects({
          events,
          effects: [
            {
              id: `effect:native-session-recovery:provider-turn.start:${nextAttemptId}`,
              commandId: CommandId.make(`command:effect:native-session-recovery:${nextAttemptId}`),
              threadId: run.threadId,
              request: { type: "provider-turn.start", runId: run.id },
            },
          ],
        });
        return true;
      });

    const writeFinalRunEvents = (input: {
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly checkpointScope: OrchestrationV2CheckpointScope;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly shouldFinalizeRun?: () => Effect.Effect<boolean, never>;
      readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
      readonly openRunOwnedSubagents?: OpenRunOwnedSubagentProjection;
      readonly terminal: ProviderTerminalEvent;
      readonly failureItemPersisted: boolean;
      readonly refreshAfterTurn: Effect.Effect<void>;
      readonly writeIfRunCurrent?: {
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
      };
    }) =>
      Effect.gen(function* () {
        const completedAt = yield* DateTime.now;
        const finalizedAttempt: OrchestrationV2RunAttempt | null = {
          ...input.attempt,
          status: input.terminal.status,
          completedAt,
        };
        const shouldFinalizeRun =
          input.shouldFinalizeRun === undefined ? true : yield* input.shouldFinalizeRun();
        if (!shouldFinalizeRun) {
          // Superseded attempt (steer / selection restart). Emit
          // run_interrupt_result only when hard Stop left an unpaired request
          // for this run; plain steers and already-paired stops emit nothing.
          if (input.terminal.status === "interrupted") {
            const hasUnpairedRequest =
              input.hasUnpairedRunInterruptRequest === undefined
                ? false
                : yield* input.hasUnpairedRunInterruptRequest();
            if (hasUnpairedRequest) {
              yield* eventSink.writeWithEffects({
                effects: [],
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      completedAt,
                    }),
                  },
                ],
              });
              yield* input.refreshAfterTurn;
            }
          }
          return;
        }
        const allocateEventId = () => idAllocator.allocate.event({ threadId: input.run.threadId });
        const open = input.openRunOwnedSubagents ?? emptyOpenRunOwnedSubagentProjection();
        const hasOpenSubagentProjection =
          open.subagents.size > 0 ||
          open.turnItems.size > 0 ||
          open.childTurnItems.size > 0 ||
          open.nodes.size > 0;
        const cascadedSubagentEvents =
          isRunOwnedSubagentTerminalStatus(input.terminal.status) && hasOpenSubagentProjection
            ? yield* cascadeTerminalizeRunOwnedSubagents({
                run: input.run,
                open,
                status: input.terminal.status,
                completedAt,
                allocateEventId,
              })
            : [];
        const persistedStatus =
          input.terminal.status === "completed" ? "waiting" : input.terminal.status;
        // Completion cohorts are advanced by Orchestrator while a provider
        // turn is in flight. Do not replay the run snapshot captured at start
        // over a newer acknowledgement, successor, or Stop barrier.
        const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } =
          input.run;
        const finalizedRun: OrchestrationV2Run = {
          ...runWithoutDelegatedCompletion,
          status: persistedStatus,
          completedAt: input.terminal.status === "completed" ? null : completedAt,
        };
        const finalizedRootNode: OrchestrationV2ExecutionNode = {
          ...input.rootNode,
          status: persistedStatus,
          completedAt: input.terminal.status === "completed" ? null : completedAt,
          checkpointScopeId: input.checkpointScope.id,
        };
        const finalizedProviderThread: OrchestrationV2ProviderThread = {
          ...input.providerThread,
          status: finalProviderThreadStatus(input.terminal.threadDisposition),
          updatedAt: completedAt,
        };
        const runEventId = yield* allocateEventId();
        const nodeEventId = yield* allocateEventId();
        const providerThreadEventId = yield* allocateEventId();
        const checkpointCaptureCommandId = CommandId.make(
          `command:effect:checkpoint.capture:${input.run.id}`,
        );
        // Stopped runs capture too: their checkpoint is the rollback point for
        // the next message. The capture is enqueued with these terminal events,
        // ahead of any later run's start on this thread's effect lane.
        const finalization = {
          effects:
            input.terminal.status === "completed" ||
            input.terminal.status === "interrupted" ||
            input.terminal.status === "cancelled"
              ? [
                  {
                    id: `effect:checkpoint.capture:${input.run.id}`,
                    commandId: checkpointCaptureCommandId,
                    threadId: input.run.threadId,
                    request: {
                      type: "checkpoint.capture" as const,
                      runId: input.run.id,
                      scopeId: input.checkpointScope.id,
                    },
                  },
                ]
              : [],
          events: [
            // Terminalize open run-owned subagent rows before the root run
            // settles so projections never keep a forever-running subagent card.
            ...cascadedSubagentEvents,
            ...(finalizedAttempt === null
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "run-attempt.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: finalizedAttempt,
                  },
                ]),
            ...(input.terminal.status === "interrupted"
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      completedAt,
                    }),
                  },
                ]
              : []),
            ...(input.terminal.status === "failed" && !input.failureItemPersisted
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeProviderFailureTurnItem({
                      idAllocator,
                      driver: input.terminal.driver,
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      providerThreadId: input.terminal.providerThreadId,
                      providerTurnId: input.terminal.providerTurnId,
                      itemOrdinal: input.terminal.failureItemOrdinal,
                      failure: input.terminal.failure,
                      occurredAt: completedAt,
                    }),
                  },
                ]
              : []),
            {
              id: runEventId,
              type: "run.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRun,
            },
            {
              id: nodeEventId,
              type: "node.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRootNode,
            },
            {
              id: providerThreadEventId,
              type: "provider-thread.updated",
              threadId: input.run.threadId,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedProviderThread,
            },
          ],
        } satisfies Parameters<typeof eventSink.writeWithEffects>[0];
        if (input.writeIfRunCurrent !== undefined) {
          const result = yield* eventSink.writeIfRunCurrent({
            threadId: input.run.threadId,
            runId: input.run.id,
            activeAttemptId: input.writeIfRunCurrent.activeAttemptId,
            expectedStatus: input.writeIfRunCurrent.expectedStatus,
            events: finalization.events,
          });
          if (!result.committed) {
            return;
          }
        } else {
          yield* eventSink.writeWithEffects(finalization);
        }
        yield* input.refreshAfterTurn;
      });

    return RunExecutionServiceV2.of({
      startRootRun: (input) =>
        Effect.gen(function* () {
          // Startup failure and stream shutdown can report the same attempt.
          const refreshAfterTurn = yield* Effect.cached(
            finalizationObserver.refreshAfterTurn(input.appThread.projectId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to refresh pull requests after run termination", {
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  cause,
                }),
              ),
            ),
          );
          const makeFailedTerminalEvent = (
            failure: OrchestrationV2ProviderFailure,
            failureItemOrdinal: number,
          ): ProviderTerminalEvent => ({
            type: "turn.terminal",
            driver: input.providerThread.driver,
            providerThreadId: input.providerThread.id,
            providerTurnId:
              input.attempt.providerTurnId ??
              idAllocator.derive.providerTurn({
                driver: input.providerThread.driver,
                nativeTurnId: `failed:${input.attempt.id}`,
              }),
            runOrdinal: input.run.ordinal,
            failureItemOrdinal,
            status: "failed",
            failure,
            threadDisposition: "reusable",
          });
          const preparation = yield* Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings;
            const responseStreamingMode = resolveProjectSettings(
              settings,
              input.appThread.projectId,
            ).settings.responseStreamingMode;
            const isLocalProvider = isLocalProviderInstanceConfig(
              settings.providerInstances?.[input.run.providerInstanceId],
            );
            yield* checkpointService
              .captureBaseline({
                scope: input.checkpointScope,
                ordinalWithinScope: Math.max(0, input.run.ordinal - 1),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning(
                        "orchestration V2 checkpoint baseline capture failed; starting provider without a baseline",
                        { runId: input.run.id },
                      ),
                ),
              );
            if (
              input.shouldStartProviderTurn !== undefined &&
              !(yield* input.shouldStartProviderTurn())
            ) {
              return null;
            }
            return { responseStreamingMode, isLocalProvider };
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (Cause.hasInterruptsOnly(cause)) {
                  return yield* Effect.failCause(cause);
                }
                yield* Effect.logError("orchestration V2 run preparation failed", {
                  runId: input.run.id,
                  cause,
                });
                yield* writeFinalRunEvents({
                  run: input.run,
                  rootNode: input.rootNode,
                  checkpointScope: input.checkpointScope,
                  providerThread: input.providerThread,
                  attempt: input.attempt,
                  terminal: makeFailedTerminalEvent(
                    makeProviderFailure({
                      cause: Cause.squash(cause),
                      // Keep exact underlying text in the logged cause only;
                      // the persisted turn item gets a bounded curated message.
                      message: "Run preparation failed.",
                      class: "unknown",
                    }),
                    input.providerTurnOrdinal * 100 + 1,
                  ),
                  failureItemPersisted: false,
                  refreshAfterTurn,
                  writeIfRunCurrent: {
                    activeAttemptId: input.attemptId,
                    expectedStatus: "running",
                  },
                });
                return null;
              }),
            ),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          if (preparation === null) {
            return;
          }
          const { responseStreamingMode } = preparation;
          const repeatBreaker = preparation.isLocalProvider ? new LocalToolRepeatBreaker() : null;
          const terminalEvent = yield* Ref.make<ProviderTerminalEvent | null>(null);
          const latestTurnItemOrdinal = yield* Ref.make(input.providerTurnOrdinal * 100);
          const latestProviderThread = yield* Ref.make(input.providerThread);
          const routeIdentity: ProviderEventRouteIdentity = {
            threadId: input.run.threadId,
            runId: input.run.id,
            attemptId: input.attempt.id,
            providerThreadId: input.providerThread.id,
          };
          const eventSubscription =
            input.session.subscribeEvents === undefined
              ? { events: input.session.events, close: Effect.void }
              : yield* input.session.subscribeEvents;
          const inheritedBackgroundTurnItems = yield* (
            input.loadInheritedBackgroundTurnItems?.() ?? Effect.succeed([])
          ).pipe(
            Effect.onError(() => eventSubscription.close),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          const inheritedBackgroundTurnItemsById = new Map(
            inheritedBackgroundTurnItems.map((item) => [item.id, item.runId]),
          );
          const eventRouting = yield* Ref.make<ProviderEventRoutingState>(
            makeProviderEventRoutingState({
              identity: routeIdentity,
              inheritedBackgroundTurnItems,
              providerTurnId: input.attempt.providerTurnId,
              ...(input.relatedThreadIds === undefined
                ? {}
                : { relatedThreadIds: input.relatedThreadIds }),
              ...(input.relatedProviderThreadIds === undefined
                ? {}
                : { relatedProviderThreadIds: input.relatedProviderThreadIds }),
            }),
          );
          const rootTerminalSeen = yield* Ref.make(false);
          const rootRunFinalized = yield* Ref.make(false);
          const rootProducedOutput = yield* Ref.make(false);
          const autoClassifiedRequestIds = new Set<string>();
          const attemptRestarted = yield* Ref.make(false);
          const providerThreadOwnerLost = yield* Ref.make(false);
          const activeChildProviderTurns = yield* Ref.make<ReadonlySet<ProviderTurnId>>(new Set());
          const activeChildSubagents = yield* Ref.make<ReadonlySet<NodeId>>(new Set());
          const activeBackgroundTurnItems = yield* Ref.make<
            ReadonlySet<OrchestrationV2TurnItem["id"]>
          >(new Set(inheritedBackgroundTurnItemsById.keys()));
          const openRunOwnedSubagents = yield* Ref.make(emptyOpenRunOwnedSubagentProjection());
          const finalizeRootRun = (
            terminal: ProviderTerminalEvent,
            options?: { readonly failureItemPersisted?: boolean },
          ) =>
            Effect.gen(function* () {
              if (yield* Ref.get(rootRunFinalized)) {
                return;
              }
              const providerThread = yield* Ref.get(latestProviderThread);
              const openSubagents = yield* Ref.get(openRunOwnedSubagents);
              const unanswered =
                terminal.status === "completed" &&
                input.answerRequired === true &&
                !(yield* Ref.get(rootProducedOutput));
              yield* writeFinalRunEvents({
                run: input.run,
                rootNode: input.rootNode,
                checkpointScope: input.checkpointScope,
                providerThread,
                attempt: input.attempt,
                ...(input.shouldFinalizeRun === undefined
                  ? {}
                  : { shouldFinalizeRun: input.shouldFinalizeRun }),
                ...(input.hasUnpairedRunInterruptRequest === undefined
                  ? {}
                  : {
                      hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
                    }),
                openRunOwnedSubagents: openSubagents,
                terminal: unanswered
                  ? makeFailedTerminalEvent(
                      runProducedNothingFailure(),
                      (yield* Ref.get(latestTurnItemOrdinal)) + 1,
                    )
                  : terminal,
                failureItemPersisted: options?.failureItemPersisted ?? terminal.status === "failed",
                refreshAfterTurn,
              }).pipe(
                Effect.mapError(
                  (cause) => new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
              );
              if (isRunOwnedSubagentTerminalStatus(terminal.status)) {
                yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
              }
              yield* Ref.set(rootRunFinalized, true);
            });
          const trackChildLifecycle = (event: ProviderAdapterV2Event, deliverable: boolean) =>
            Effect.gen(function* () {
              const routing = yield* Ref.get(eventRouting);
              if (event.type === "provider_turn.updated") {
                const isRoot =
                  event.providerTurn.runAttemptId === input.attempt.id ||
                  event.providerTurn.id === routing.rootProviderTurnId;
                if (!isRoot) {
                  yield* Ref.update(activeChildProviderTurns, (current) => {
                    const next = new Set(current);
                    if (isTerminalProviderTurnStatus(event.providerTurn.status)) {
                      next.delete(event.providerTurn.id);
                    } else {
                      next.add(event.providerTurn.id);
                    }
                    return next;
                  });
                }
              }
              if (event.type === "subagent.updated") {
                const belongsToRootRun = event.subagent.runId === input.run.id;
                const belongsToOwnedChildThread =
                  event.subagent.threadId !== input.run.threadId &&
                  routing.ownedThreadIds.has(event.subagent.threadId);
                if (belongsToRootRun || belongsToOwnedChildThread) {
                  yield* Ref.update(activeChildSubagents, (current) => {
                    const next = new Set(current);
                    if (isSettledSubagentStatus(event.subagent.status)) {
                      next.delete(event.subagent.id);
                    } else {
                      next.add(event.subagent.id);
                    }
                    return next;
                  });
                }
                // Snapshot run-owned subagents for interrupt cascade.
                // Preserve childThreadId linkage for the root-run lifetime even
                // after the subagent row terminalizes, so open child-thread
                // nodes can still be proven linked on a later root interrupt.
                if (belongsToRootRun) {
                  yield* Ref.update(openRunOwnedSubagents, (current) => {
                    const withLink = withLinkedChildThreadId(current, event.subagent.childThreadId);
                    const subagents = new Map(withLink.subagents);
                    if (isSettledSubagentStatus(event.subagent.status)) {
                      subagents.delete(event.subagent.id);
                    } else {
                      subagents.set(event.subagent.id, event.subagent);
                    }
                    return { ...withLink, subagents };
                  });
                }
              }
              if (event.type === "node.updated") {
                const belongsToRootSubagent =
                  event.node.kind === "subagent" && event.node.runId === input.run.id;
                const belongsToOwnedChildThread =
                  event.node.threadId !== input.run.threadId &&
                  routing.ownedThreadIds.has(event.node.threadId);
                if (!belongsToRootSubagent && !belongsToOwnedChildThread) {
                  return;
                }
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const nodes = new Map(current.nodes);
                  if (isOpenExecutionNodeStatus(event.node.status)) {
                    nodes.set(event.node.id, event.node);
                  } else {
                    nodes.delete(event.node.id);
                  }
                  return { ...current, nodes };
                });
              }
              if (event.type === "turn_item.updated") {
                const belongsToRootRun = event.turnItem.runId === input.run.id;
                const belongsToOwnedChildThread =
                  event.turnItem.threadId !== input.run.threadId &&
                  routing.ownedThreadIds.has(event.turnItem.threadId);
                const belongsToInheritedBackgroundItem =
                  event.turnItem.threadId === input.run.threadId &&
                  event.turnItem.runId !== null &&
                  inheritedBackgroundTurnItemsById.get(event.turnItem.id) === event.turnItem.runId;
                if (
                  backgroundCapableTurnItemTypes.has(event.turnItem.type) &&
                  (belongsToRootRun ||
                    belongsToOwnedChildThread ||
                    belongsToInheritedBackgroundItem)
                ) {
                  yield* Ref.update(activeBackgroundTurnItems, (current) => {
                    const next = new Set(current);
                    if (isSettledTurnItemStatus(event.turnItem.status)) {
                      next.delete(event.turnItem.id);
                    } else {
                      next.add(event.turnItem.id);
                    }
                    return next;
                  });
                }
                if (belongsToOwnedChildThread && deliverable) {
                  yield* Ref.update(openRunOwnedSubagents, (current) => {
                    const childTurnItems = new Map(current.childTurnItems);
                    if (isSettledTurnItemStatus(event.turnItem.status)) {
                      childTurnItems.delete(event.turnItem.id);
                    } else {
                      childTurnItems.set(event.turnItem.id, event.turnItem);
                    }
                    return { ...current, childTurnItems };
                  });
                }
                if (belongsToRootRun && event.turnItem.type === "subagent") {
                  const subagentItem = event.turnItem;
                  yield* Ref.update(openRunOwnedSubagents, (current) => {
                    const withLink = withLinkedChildThreadId(current, subagentItem.childThreadId);
                    const turnItems = new Map(withLink.turnItems);
                    if (isSettledTurnItemStatus(subagentItem.status)) {
                      turnItems.delete(subagentItem.subagentId);
                    } else {
                      turnItems.set(subagentItem.subagentId, subagentItem);
                    }
                    return { ...withLink, turnItems };
                  });
                }
              }
            });
          const shouldStopProviderEventIngestion = Effect.gen(function* () {
            if (yield* Ref.get(attemptRestarted)) {
              return true;
            }
            if (!(yield* Ref.get(rootTerminalSeen))) {
              return false;
            }
            const terminal = yield* Ref.get(terminalEvent);
            // Non-completed terminals drop background tracking immediately.
            if (terminal !== null && terminal.status !== "completed") {
              return true;
            }
            const childProviderTurns = yield* Ref.get(activeChildProviderTurns);
            if (childProviderTurns.size > 0) {
              return false;
            }
            const childSubagents = yield* Ref.get(activeChildSubagents);
            if (childSubagents.size > 0) {
              return false;
            }
            // Keep ingesting past root settlement while background-capable
            // items owned by this run (or an owned child thread) are still
            // non-terminal, so their late completion events reach the
            // projection (stuck-spinner fix). Only for completed runs:
            // interrupted/failed turns intentionally drop background tracking
            // rather than pinning the stream open. Newly owned items depend on
            // adapters emitting a non-terminal event before the root terminal.
            // Exact inherited items are seeded from their selected durable rows.
            //
            // Owner loss (a newer run claimed lastRunOrdinal) must not close
            // this stream while these sets are non-empty: turn_item.updated
            // writes are not ownership-gated, so late completions still land.
            const backgroundItems = yield* Ref.get(activeBackgroundTurnItems);
            if (backgroundItems.size > 0) {
              return false;
            }
            // Owner loss means do not hold the stream open solely for the
            // roster probe; once background sets are empty, release.
            if (yield* Ref.get(providerThreadOwnerLost)) {
              return true;
            }
            // Claude background Bash has no turn-item projection. Keep the
            // stream open while this root's provider thread still reports
            // pending roster work so late empty updates can clear Waiting.
            // Use only the thread-scoped probe: session-wide pending work
            // (siblings, wake buffers, session subagents) must not pin this
            // root subscription. Session idle release still uses
            // hasPendingBackgroundWork via ProviderSessionManager.
            const latestProviderThreadSnapshot = yield* Ref.get(latestProviderThread);
            if (input.session.hasPendingBackgroundWorkForThread !== undefined) {
              const hasPendingWork = yield* input.session
                .hasPendingBackgroundWorkForThread(latestProviderThreadSnapshot)
                .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (hasPendingWork) {
                return false;
              }
            }
            return true;
          });
          const assistantStreaming = makeAssistantStreamingController(responseStreamingMode);
          const ingestPermit = yield* Semaphore.make(1);
          const idleFlushGeneration = yield* Ref.make(0);
          const idleFlushFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
          const cancelIdleFlush = Effect.gen(function* () {
            yield* Ref.update(idleFlushGeneration, (generation) => generation + 1);
            const previous = yield* Ref.getAndSet(idleFlushFiberRef, null);
            if (previous !== null) {
              yield* Fiber.interrupt(previous).pipe(Effect.forkDetach);
            }
          });
          const scheduleIdleFlush = Effect.gen(function* () {
            const generation = yield* Ref.updateAndGet(
              idleFlushGeneration,
              (current) => current + 1,
            );
            const previous = yield* Ref.getAndSet(idleFlushFiberRef, null);
            if (previous !== null) {
              yield* Fiber.interrupt(previous).pipe(Effect.forkDetach);
            }
            if (!assistantStreaming.hasPending() || (yield* Ref.get(rootTerminalSeen))) {
              return;
            }
            const fiber = yield* Effect.sleep(
              Duration.millis(ASSISTANT_STREAMING_IDLE_FLUSH_MS),
            ).pipe(
              Effect.andThen(
                ingestPermit.withPermit(
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(idleFlushGeneration)) !== generation ||
                      (yield* Ref.get(rootTerminalSeen))
                    ) {
                      return;
                    }
                    const now = DateTime.toEpochMillis(yield* DateTime.now);
                    const flushedEvents = assistantStreaming.flushPending(now);
                    for (const flushedEvent of flushedEvents) {
                      const storedFlushed = yield* providerEventIngestor.ingestNormalized({
                        analyticsContext: {
                          modelSelection: input.modelSelection,
                          runtimeMode: input.runtimePolicy.runtimeMode,
                          interactionMode: input.runtimePolicy.interactionMode,
                        },
                        providerSessionId: input.providerSessionId,
                        providerInstanceId: input.run.providerInstanceId,
                        threadId: input.run.threadId,
                        runId: input.run.id,
                        nodeId: input.rootNode.id,
                        event: flushedEvent,
                        writeIfRunCurrent: {
                          runId: input.run.id,
                          activeAttemptId: input.attempt.id,
                          expectedStatus: "running" as const,
                        },
                      });
                      if (storedFlushed.length > 0) {
                        yield* trackChildLifecycle(flushedEvent, true);
                      }
                    }
                  }),
                ),
              ),
              Effect.ignoreCause,
              Effect.forkDetach,
            );
            yield* Ref.set(idleFlushFiberRef, fiber);
          });
          const providerEventFiber = yield* eventSubscription.events.pipe(
            Stream.filterEffect((event) =>
              Ref.modify(eventRouting, (state) => routeProviderEvent(event, routeIdentity, state)),
            ),
            Stream.tap((event) =>
              ingestPermit.withPermit(
                Effect.gen(function* () {
                  if (
                    event.type === "turn.terminal" &&
                    event.status === "failed" &&
                    event.failure.code === NATIVE_SESSION_MISSING_CODE
                  ) {
                    const restarted = yield* restartAfterLostNativeSession({
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: yield* Ref.get(latestProviderThread),
                      attempt: input.attempt,
                      itemOrdinal: (yield* Ref.get(latestTurnItemOrdinal)) + 1,
                      midTurn: yield* Ref.get(rootProducedOutput),
                      ...(input.shouldFinalizeRun === undefined
                        ? {}
                        : { shouldFinalizeRun: input.shouldFinalizeRun }),
                    });
                    if (restarted) {
                      yield* Ref.set(attemptRestarted, true);
                      return;
                    }
                  }
                  if (
                    event.type === "turn_item.updated" &&
                    event.turnItem.runId === input.run.id &&
                    event.turnItem.type !== "user_message" &&
                    event.turnItem.parentItemId === null
                  ) {
                    yield* Ref.set(rootProducedOutput, true);
                  }
                  let storedEventCount = 0;
                  const deliveredEvent = assistantStreaming.filter(
                    event,
                    DateTime.toEpochMillis(yield* DateTime.now),
                  );
                  if (deliveredEvent) {
                    // Root provider_thread.updated always uses an ownership gate:
                    // pre-terminal writeIfRunCurrent (attempt still running), or
                    // post-terminal writeIfProviderThreadOwner so late roster
                    // clears still land while this attempt owns the run and this
                    // run owns lastRunOrdinal.
                    const rootTerminalAlreadySeen = yield* Ref.get(rootTerminalSeen);
                    const isRootProviderThreadUpdate =
                      event.type === "provider_thread.updated" &&
                      event.providerThread.id === input.providerThread.id;
                    const storedEvents = yield* providerEventIngestor.ingestNormalized({
                      analyticsContext: {
                        modelSelection: input.modelSelection,
                        runtimeMode: input.runtimePolicy.runtimeMode,
                        interactionMode: input.runtimePolicy.interactionMode,
                      },
                      providerSessionId: input.providerSessionId,
                      providerInstanceId: input.run.providerInstanceId,
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      event: deliveredEvent,
                      ...(isRootProviderThreadUpdate
                        ? rootTerminalAlreadySeen
                          ? {
                              writeIfProviderThreadOwner: {
                                providerThreadId: input.providerThread.id,
                                runId: input.run.id,
                                activeAttemptId: input.attempt.id,
                                expectedLastRunOrdinal: input.run.ordinal,
                              },
                            }
                          : {
                              writeIfRunCurrent: {
                                runId: input.run.id,
                                activeAttemptId: input.attempt.id,
                                expectedStatus: "running" as const,
                              },
                            }
                        : {}),
                    });
                    storedEventCount = storedEvents.length;
                    if (
                      deliveredEvent.type === "turn_item.updated" &&
                      deliveredEvent.turnItem.type === "approval_request" &&
                      (deliveredEvent.turnItem.status === "waiting" ||
                        deliveredEvent.turnItem.status === "running") &&
                      !autoClassifiedRequestIds.has(deliveredEvent.turnItem.requestId)
                    ) {
                      const approvalItem = deliveredEvent.turnItem;
                      const currentSettings = yield* serverSettings.getSettings;
                      const effectiveProjectSettings = resolveProjectSettings(
                        currentSettings,
                        input.appThread.projectId,
                      ).settings;
                      if (
                        isHarnessAutoClassifierEligible({
                          runtimeMode: input.appThread.runtimeMode,
                          enabled: effectiveProjectSettings.autoPermissionClassifierEnabled,
                          requestKind: approvalItem.requestKind,
                        })
                      ) {
                        autoClassifiedRequestIds.add(approvalItem.requestId);
                        const promptText = approvalItem.prompt ?? approvalItem.appName;
                        const classification = classifyRuntimeApprovalRequest({
                          requestKind: approvalItem.requestKind,
                          title: promptText,
                          command: approvalItem.requestKind === "command" ? promptText : undefined,
                          path:
                            approvalItem.requestKind === "file-read" ||
                            approvalItem.requestKind === "file-change"
                              ? promptText
                              : undefined,
                          toolName: approvalItem.appName,
                          detail: promptText,
                          workspaceCwd: input.runtimePolicy.cwd,
                          workspaceMode: effectiveProjectSettings.workspaceMode,
                        });
                        yield* Effect.logInfo(
                          "orchestration-v2.auto-permission-classifier.decision",
                          {
                            threadId: input.run.threadId,
                            requestId: approvalItem.requestId,
                            requestKind: approvalItem.requestKind,
                            verdict: classification.verdict,
                            riskLevel: classification.riskLevel,
                            category: classification.category,
                            reason: classification.reason,
                          },
                        );
                        if (
                          (classification.verdict === "allow" ||
                            classification.verdict === "deny") &&
                          classification.decision !== undefined
                        ) {
                          yield* input.session
                            .respondToRuntimeRequest({
                              requestId: approvalItem.requestId,
                              decision: classification.decision,
                            })
                            .pipe(
                              Effect.catchCause((cause) =>
                                Effect.logWarning(
                                  "orchestration-v2.auto-permission-classifier.respond-failed",
                                  {
                                    threadId: input.run.threadId,
                                    requestId: approvalItem.requestId,
                                    cause,
                                  },
                                ),
                              ),
                            );
                        }
                      }
                    }
                    if (
                      isRootProviderThreadUpdate &&
                      rootTerminalAlreadySeen &&
                      storedEventCount === 0
                    ) {
                      // Ownership lost (or thread row missing). Stop pinning the
                      // stream on this run's background probe.
                      yield* Ref.set(providerThreadOwnerLost, true);
                    }
                  }
                  if (event.type === "provider_thread.updated") {
                    if (
                      event.providerThread.id === input.providerThread.id &&
                      storedEventCount > 0
                    ) {
                      yield* Ref.set(latestProviderThread, event.providerThread);
                    }
                  }
                  if (
                    event.type === "turn_item.updated" &&
                    event.turnItem.providerTurnId ===
                      (yield* Ref.get(eventRouting)).rootProviderTurnId
                  ) {
                    yield* Ref.update(latestTurnItemOrdinal, (current) =>
                      Math.max(current, event.turnItem.ordinal),
                    );
                  }
                  const repeatTrip =
                    repeatBreaker !== null &&
                    !(yield* Ref.get(rootTerminalSeen)) &&
                    event.type === "turn_item.updated" &&
                    event.turnItem.runId === input.run.id &&
                    event.turnItem.parentItemId === null
                      ? repeatBreaker.record(event.turnItem)
                      : null;
                  if (repeatTrip !== null) {
                    assistantStreaming.clearPending();
                    yield* cancelIdleFlush;
                    const failure = makeProviderFailure({
                      class: "unknown",
                      code: "repeated_tool_call",
                      message: repeatTrip.reason,
                      retryable: false,
                    });
                    const failedTerminal = makeFailedTerminalEvent(
                      failure,
                      (yield* Ref.get(latestTurnItemOrdinal)) + 1,
                    );
                    yield* Effect.logWarning("orchestration-v2.local-tool-repeat-breaker.tripped", {
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      providerInstanceId: input.run.providerInstanceId,
                      count: repeatTrip.count,
                      command: repeatTrip.command,
                    });
                    yield* Ref.set(terminalEvent, failedTerminal);
                    yield* Ref.set(rootTerminalSeen, true);
                    yield* finalizeRootRun(failedTerminal, { failureItemPersisted: false });
                    const providerTurnId =
                      (yield* Ref.get(eventRouting)).rootProviderTurnId ??
                      (event.type === "turn_item.updated" ? event.turnItem.providerTurnId : null) ??
                      input.attempt.providerTurnId;
                    let interrupted = false;
                    if (providerTurnId !== null) {
                      interrupted = yield* input.session
                        .interruptTurn({
                          providerThread: yield* Ref.get(latestProviderThread),
                          providerTurnId,
                        })
                        .pipe(
                          Effect.as(true),
                          Effect.catchCause((cause) =>
                            Effect.logWarning(
                              "orchestration-v2.local-tool-repeat-breaker.interrupt-failed",
                              {
                                threadId: input.run.threadId,
                                runId: input.run.id,
                                providerTurnId,
                                cause,
                              },
                            ).pipe(Effect.as(false)),
                          ),
                        );
                    }
                    if (!interrupted && input.stopSession !== undefined) {
                      yield* input.stopSession(repeatTrip.reason).pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.local-tool-repeat-breaker.stop-session-failed",
                            {
                              threadId: input.run.threadId,
                              runId: input.run.id,
                              providerSessionId: input.providerSessionId,
                              cause,
                            },
                          ),
                        ),
                      );
                    }
                  } else if (event.type === "turn.terminal") {
                    assistantStreaming.clearPending();
                    yield* cancelIdleFlush;
                    yield* Ref.set(terminalEvent, event);
                    yield* Ref.set(rootTerminalSeen, true);
                    yield* finalizeRootRun(event);
                  } else if (assistantStreaming.hasPending()) {
                    yield* scheduleIdleFlush;
                  } else {
                    yield* cancelIdleFlush;
                  }
                  yield* trackChildLifecycle(event, deliveredEvent !== null);
                }),
              ),
            ),
            Stream.takeUntilEffect(() => shouldStopProviderEventIngestion),
            Stream.runDrain,
            Effect.mapError((cause) => new RunExecutionIngestError({ runId: input.run.id, cause })),
            Effect.flatMap(() =>
              Effect.gen(function* () {
                const terminal = yield* Ref.get(terminalEvent);
                if (terminal === null) {
                  return;
                }
                yield* finalizeRootRun(terminal);
              }),
            ),
            Effect.catchCause((cause) =>
              Ref.get(rootRunFinalized).pipe(
                Effect.flatMap((finalized) =>
                  Effect.logWarning("orchestration V2 provider event ingestion failed", {
                    runId: input.run.id,
                    cause,
                  }).pipe(
                    Effect.andThen(
                      finalized
                        ? Effect.void
                        : Ref.get(latestProviderThread).pipe(
                            Effect.flatMap((providerThread) =>
                              Ref.get(latestTurnItemOrdinal).pipe(
                                Effect.flatMap((latestItemOrdinal) =>
                                  Ref.get(openRunOwnedSubagents).pipe(
                                    Effect.flatMap((openSubagents) =>
                                      writeFinalRunEvents({
                                        run: input.run,
                                        rootNode: input.rootNode,
                                        checkpointScope: input.checkpointScope,
                                        providerThread,
                                        attempt: input.attempt,
                                        ...(input.shouldFinalizeRun === undefined
                                          ? {}
                                          : { shouldFinalizeRun: input.shouldFinalizeRun }),
                                        ...(input.hasUnpairedRunInterruptRequest === undefined
                                          ? {}
                                          : {
                                              hasUnpairedRunInterruptRequest:
                                                input.hasUnpairedRunInterruptRequest,
                                            }),
                                        openRunOwnedSubagents: openSubagents,
                                        terminal: makeFailedTerminalEvent(
                                          makeProviderFailure({
                                            cause: Cause.squash(cause),
                                            class: "unknown",
                                          }),
                                          latestItemOrdinal + 1,
                                        ),
                                        failureItemPersisted: false,
                                        refreshAfterTurn,
                                      }),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                    ),
                    Effect.mapError(
                      (writeCause) =>
                        new RunExecutionIngestError({
                          runId: input.run.id,
                          cause: { ingest: cause, write: writeCause },
                        }),
                    ),
                  ),
                ),
              ),
            ),
            Effect.ensuring(cancelIdleFlush.pipe(Effect.andThen(eventSubscription.close))),
            Effect.forkDetach,
          );

          if (
            input.shouldStartProviderTurn !== undefined &&
            !(yield* input.shouldStartProviderTurn())
          ) {
            yield* Fiber.interrupt(providerEventFiber);
            return;
          }

          yield* runObserver.capture({
            attemptId: input.attemptId,
            runId: input.run.id,
            threadId: input.run.threadId,
            selection: input.modelSelection,
          });
          // Observation storage can yield. Ownership may change during that wait.
          if (
            input.shouldStartProviderTurn !== undefined &&
            !(yield* input.shouldStartProviderTurn())
          ) {
            yield* Fiber.interrupt(providerEventFiber);
            return;
          }

          // A provider turn is a sign that the session is still alive. Keep
          // its already-issued MCP credential valid even when the agent goes
          // a long time between browser-tool calls.
          yield* McpSessionRegistry.touchActiveMcpThread(input.run.threadId);
          const turnInput = {
            appThread: input.appThread,
            threadId: input.run.threadId,
            runId: input.run.id,
            runOrdinal: input.run.ordinal,
            providerTurnOrdinal: input.providerTurnOrdinal,
            ...(input.startsFreshNativeSession === true ? { startsFreshNativeSession: true } : {}),
            ...(input.run.restartContinuationOfRunId === undefined
              ? {}
              : {
                  restartContinuationOfRunId: input.run.restartContinuationOfRunId,
                }),
            attemptId: input.attemptId,
            rootNodeId: input.rootNode.id,
            providerThread: input.providerThread,
            message: input.message,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
          };
          const compact =
            input.message.attachments.length === 0 &&
            input.message.text.trim().toLowerCase() === "/compact";
          const startTurn = compact
            ? (input.session.compactThread?.(turnInput) ??
              Effect.fail(
                new ProviderAdapterTurnStartError({
                  driver: input.session.driver,
                  threadId: input.run.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.run.id,
                  cause: "This provider does not support context compaction.",
                }),
              ))
            : input.session.startTurn(turnInput);
          const beginTurn = startTurn.pipe(
            Effect.catchCause((cause) =>
              Effect.logError("orchestration V2 provider turn start failed", {
                runId: input.run.id,
                cause,
              }).pipe(
                Effect.andThen(Fiber.interrupt(providerEventFiber)),
                Effect.andThen(Ref.get(latestProviderThread)),
                Effect.flatMap((providerThread) =>
                  Ref.get(latestTurnItemOrdinal).pipe(
                    Effect.flatMap((latestItemOrdinal) =>
                      Ref.get(openRunOwnedSubagents).pipe(
                        Effect.flatMap((openSubagents) =>
                          writeFinalRunEvents({
                            run: input.run,
                            rootNode: input.rootNode,
                            checkpointScope: input.checkpointScope,
                            providerThread,
                            attempt: input.attempt,
                            ...(input.shouldFinalizeRun === undefined
                              ? {}
                              : { shouldFinalizeRun: input.shouldFinalizeRun }),
                            ...(input.hasUnpairedRunInterruptRequest === undefined
                              ? {}
                              : {
                                  hasUnpairedRunInterruptRequest:
                                    input.hasUnpairedRunInterruptRequest,
                                }),
                            openRunOwnedSubagents: openSubagents,
                            terminal: makeFailedTerminalEvent(
                              makeProviderFailure({
                                cause: Cause.squash(cause),
                                class: "provider_error",
                              }),
                              latestItemOrdinal + 1,
                            ),
                            failureItemPersisted: false,
                            refreshAfterTurn,
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
                Effect.mapError(
                  (writeCause) =>
                    new RunExecutionStartError({
                      commandId: input.commandId,
                      runId: input.run.id,
                      cause: { start: cause, write: writeCause },
                    }),
                ),
              ),
            ),
          );

          const heldByBackgroundWork = input.session.backgroundWorkHoldsTurn?.(turnInput);
          if (heldByBackgroundWork === undefined || !(yield* heldByBackgroundWork)) {
            yield* beginTurn;
            return;
          }

          // The wait runs apart from this effect: Stop is itself a provider effect, and the
          // helper's wake has to be free to arrive.
          const noticeEvents = (presentation: OrchestrationV2MessagePresentation) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const messageId = MessageId.make(`message:background-hold:${input.run.id}`);
              const shared = {
                threadId: input.run.threadId,
                runId: input.run.id,
                nodeId: input.rootNode.id,
                startedAt: now,
                updatedAt: now,
              };
              return [
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
                  type: "message.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    id: messageId,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    role: "assistant" as const,
                    text: BACKGROUND_HOLD_NOTICE,
                    presentation,
                    attachments: [],
                    streaming: false,
                    createdBy: "system" as const,
                    creationSource: "server" as const,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
                  type: "turn-item.updated" as const,
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  nodeId: input.rootNode.id,
                  providerInstanceId: input.run.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...shared,
                    id: TurnItemId.make(`item:background-hold:${input.run.id}`),
                    providerThreadId: input.providerThread.id,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: input.providerTurnOrdinal * 100 + 1,
                    status: "completed" as const,
                    title: null,
                    completedAt: now,
                    type: "assistant_message" as const,
                    messageId,
                    text: BACKGROUND_HOLD_NOTICE,
                    presentation,
                    streaming: false,
                  },
                },
              ];
            });
          yield* noticeEvents("conversation").pipe(
            Effect.flatMap((events) => eventSink.write({ events })),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          yield* Effect.gen(function* () {
            let admitted = true;
            while (true) {
              yield* Effect.sleep(BACKGROUND_HOLD_POLL);
              admitted =
                input.shouldStartProviderTurn === undefined ||
                (yield* input.shouldStartProviderTurn());
              if (!admitted || !(yield* heldByBackgroundWork)) break;
            }
            // The owner reads the turn's own reply, or the Stop, from here on. The wait stays in
            // Activity, because "Starts when" is no longer true.
            yield* noticeEvents("activity").pipe(
              Effect.flatMap((events) => eventSink.write({ events })),
            );
            yield* admitted ? beginTurn : Fiber.interrupt(providerEventFiber);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("orchestration V2 held turn failed to start", {
                runId: input.run.id,
                cause,
              }),
            ),
            Effect.forkDetach,
          );
        }),
    } satisfies RunExecutionServiceV2Shape);
  }),
);

function makeInterruptResultTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2Shape;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly completedAt: DateTime.Utc;
}): OrchestrationV2TurnItem {
  return {
    id: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-result",
    }),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.rootNode.id,
    providerThreadId: input.providerThread.id,
    providerTurnId: input.rootNode.providerTurnId,
    nativeItemRef: null,
    parentItemId: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-request",
    }),
    ordinal: input.run.ordinal * 100 + 98,
    status: "interrupted",
    title: "Interrupted",
    startedAt: input.completedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    type: "run_interrupt_result",
    message: "Run interrupted by user",
  };
}
