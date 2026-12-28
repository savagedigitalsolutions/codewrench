import { modelSelectionsEqual } from "@t3tools/shared/model";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import {
  CommandId,
  parsePromptTooLongRecoveryMessageId,
  isUnsupportedHistoryRecoveryMessageId,
  isWakeRetryMessageId,
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ModelGuide from "../director/ModelGuide.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as WakeGuard from "../scheduledTasks/WakeAttemptGuard.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import {
  projectMemoryDir,
  readProjectMemoryIndex,
  renderProjectContext,
} from "../project/ProjectContext.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderAuthService from "../provider/Services/ProviderAuthService.ts";
import * as EventSink from "./EventSink.ts";
import {
  CLEAR_HANDOFF_SOURCE_RUNS,
  CLEAR_MARKER_TEXT,
  clearHandoffWorkspace,
  isClearCommand,
  isClearHandoff,
} from "./ClearCommand.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { boundOmittedItemIds } from "./EventPayloadBounds.ts";
import {
  compactDurableTranscript,
  hasMissingNativeCompaction,
  isMissingNativeSessionError,
  latestFailedNativeRun,
  type CompactionCallMeta,
} from "./CompactionRecovery.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  handoffCoverage,
  nativeTranscriptOutgrowsWindow,
  attachmentTokenAllowance,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
  selectHistory,
} from "./ContextHandoffBudget.ts";
import {
  deliverContextHandoffs,
  pendingContextHandoffs,
  planContextHandoffDelivery,
} from "./ContextHandoffDelivery.ts";
import {
  MID_TURN_RECOVERY_CONTEXT_NOTE,
  MID_TURN_SESSION_RESTORED_NOTICE,
  earlierNativeSessionCandidates,
  nativeSessionLostSignal,
} from "./NativeSessionRecovery.ts";
import {
  ProviderAdapterTurnStartError,
  ProviderAdapterCompactionError,
  type ProviderAdapterV2Error,
  type ProviderCompactionUsage,
  type ProviderAdapterV2HistoricalContext,
  type ProviderAdapterV2SessionRuntime,
} from "./ProviderAdapter.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { makeProviderFailure } from "./ProviderFailure.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildPlannerOrchestratorInstructions,
  isExecutorChildThread,
  resolveEffectivePlannerExecutor,
} from "./PlannerExecutor.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  restartCancelledBackgroundWorkNote,
} from "./RestartBackgroundNote.ts";
import { isProviderWake, stoppedSinceLatestRequest, wakePromptText } from "./WakeRecovery.ts";

const UNAVAILABLE_MODEL_FAILURE_PATTERN =
  /\bmodel\b[^\n]*\bis unavailable\b|\bis unavailable for this (?:google )?account\b|claude code [^\n]* is too old for\b/i;
const isProviderWorkspaceMissingError = Schema.is(ProviderWorkspaceMissingError);

function isNonRetryableProviderStartFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (isProviderWorkspaceMissingError(current)) {
      return true;
    }
    if (
      typeof current === "object" &&
      "code" in current &&
      (current as { readonly code?: unknown }).code === -32602 &&
      "message" in current &&
      typeof (current as { readonly message?: unknown }).message === "string" &&
      UNAVAILABLE_MODEL_FAILURE_PATTERN.test((current as { readonly message: string }).message)
    ) {
      return true;
    }
    current =
      typeof current === "object" && "cause" in current
        ? (current as { readonly cause?: unknown }).cause
        : undefined;
  }
  return false;
}

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnStartError = Schema.is(ProviderTurnStartError);

export interface ProviderTurnStartServiceV2Shape {
  /**
   * Starts the run's provider turn. When `willRetry` is true, a session open
   * failure is returned so the caller can retry. Otherwise the run is settled
   * as failed.
   */
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
  }) => Effect.Effect<void, ProviderTurnStartError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const projects = yield* ProjectService.ProjectService;
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const wakeSql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const modelGuide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const auditorStandIn = Effect.gen(function* () {
      if (Option.isNone(modelGuide)) return null;
      const standIn = ModelGuide.auditorStandIn(yield* modelGuide.value.current);
      if (standIn === null) return null;
      const providers = Option.isSome(providerRegistry)
        ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => []))
        : [];
      const match = providers.find((item) => item.instanceId === standIn.instanceId);
      if (!match) return null;
      return {
        instanceId: standIn.instanceId,
        model: standIn.model,
        driver: match.driver,
      } satisfies WakeGuard.AuditorStandInTarget;
    });
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    // Project memory lives under the state directory. Tests without a config get no memory.
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);

    // What a thread's first turn tells the provider about its project. Later turns rely on
    // the provider's own history, and a failure here must never stop a turn.
    const loadProjectContext = (projectId: ProjectId, threadId: ThreadId) =>
      Effect.gen(function* () {
        const project = yield* projects.getById(projectId);
        if (Option.isNone(project)) return "";
        const memoryDir = Option.isSome(serverConfig)
          ? projectMemoryDir(serverConfig.value.stateDir, projectId)
          : null;
        return renderProjectContext({
          title: project.value.title,
          goal: project.value.goal ?? null,
          instructions: project.value.instructions ?? null,
          memoryDir,
          memoryIndex:
            memoryDir === null ? null : yield* readProjectMemoryIndex(fileSystem, memoryDir),
          coordinator: project.value.coordinatorThreadId === threadId,
        });
      }).pipe(Effect.catchCause(() => Effect.succeed("")));

    // These callbacks outlive startup while a run drains background work. Build
    // them outside start's scope so they cannot retain its full thread history.
    const makeStopSession =
      (providerSessionId: Parameters<typeof providerSessions.release>[0]["providerSessionId"]) =>
      (detail: string) =>
        providerSessions.release({ providerSessionId, reason: "runtime_error", detail });

    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly runOrdinal: number;
      readonly inheritedBackgroundTurnItems: ReturnType<
        typeof RunExecutionService.selectInheritedBackgroundTurnItems
      >;
    }) => {
      // Guards and background routing need live execution state, not a fresh
      // allocation of every completed message and tool output in the thread.
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
          Effect.map((current) => {
            const run = current.runs.find((candidate) => candidate.id === input.runId);
            return run?.activeAttemptId === input.attemptId && run.status === expectedStatus;
          }),
          Effect.catchCause(() => Effect.succeed(false)),
        );
      return {
        isCurrentAttemptInStatus,
        loadInheritedBackgroundTurnItems: () =>
          projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
            Effect.map((current) =>
              RunExecutionService.selectInheritedBackgroundTurnItems({
                threadId: input.threadId,
                currentProviderThreadId: input.providerThreadId,
                currentRunOrdinal: input.runOrdinal,
                runs: current.runs,
                turnItems: current.turnItems,
              }),
            ),
            Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems)),
          ),
        shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () =>
          projectionStore.getRuntimeRecoveryProjection(input.threadId).pipe(
            Effect.map((current) => {
              const run = current.runs.find((candidate) => candidate.id === input.runId);
              return (
                run?.activeAttemptId === input.attemptId &&
                (run.status === "starting" || run.status === "running")
              );
            }),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
      };
    };

    const makeDeliverySession = (
      session: ProviderAdapterV2SessionRuntime,
      startWithHandoffs: (
        input: Parameters<ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<ProviderAdapterV2SessionRuntime["startTurn"]>,
    ) => {
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          // Only startup needs the handoff history. The event worker keeps this
          // session alive afterward, including when background work remains.
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly willRetry?: boolean;
    }) {
      const { runId } = input;
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (run.status !== "starting") {
        // The effect is idempotent once the run has advanced or terminalized.
        return;
      }
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      const handoffs = projection.contextHandoffs.filter(
        (handoff) =>
          handoff.status === "ready" &&
          (handoff.targetRunId === run.id ||
            (handoff.toProviderThreadId === run.providerThreadId &&
              projection.runs.some(
                (source) =>
                  source.id === handoff.targetRunId &&
                  (source.status === "failed" ||
                    source.status === "interrupted" ||
                    (source.status === "completed" &&
                      handoff.delivery === undefined &&
                      projection.messages.some(
                        (message) =>
                          message.id === source.userMessageId &&
                          message.attachments.length === 0 &&
                          message.text.trim().toLowerCase() === "/compact",
                      ))),
              ))),
      );
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      // Settles a run that never reached the provider: one signal turn item plus
      // terminal run, attempt and root node, written only while the run is still
      // the current starting attempt.
      const settleRunBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
        function* (input: {
          readonly signal: string;
          readonly status: "completed" | "failed" | "cancelled";
          readonly now: DateTime.Utc;
          /** Omitted when the run never started, so `startedAt` stays as projected. */
          readonly startedAt?: DateTime.Utc;
          readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
          readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"];
          readonly item:
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "error" }>,
                "type" | "title" | "failure"
              >
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
                "type" | "title" | "input" | "output" | "exitCode"
              >
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
                "type" | "title" | "driver" | "summary"
              >
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "system_notice" }>,
                "type" | "title" | "message"
              >;
          /** Emitted after the run events when the provider thread should go idle. */
          readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
          readonly additionalEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
        }) {
          const { now, status } = input;
          const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
          const item: OrchestrationV2TurnItem = {
            id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
            threadId: projection.thread.id,
            runId,
            nodeId: rootNode.id,
            providerThreadId: input.itemProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal:
              Math.max(
                0,
                ...projection.turnItems
                  .filter((item) => item.runId === runId)
                  .map((item) => item.ordinal),
              ) + 1,
            status,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            ...input.item,
          };
          const eventPayloads = [
            { type: "turn-item.updated", payload: item },
            { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
            {
              type: "run-attempt.updated",
              payload: { ...attempt, status, ...started, completedAt: now },
            },
            {
              type: "node.updated",
              payload: { ...rootNode, status, ...started, completedAt: now },
            },
            ...(input.providerThreadUpdate === undefined
              ? []
              : [
                  {
                    type: "provider-thread.updated" as const,
                    payload: input.providerThreadUpdate,
                  },
                ]),
          ] as const;
          const events = yield* Effect.forEach(eventPayloads, (event) =>
            Effect.gen(function* () {
              return {
                ...event,
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                threadId: projection.thread.id,
                runId,
                nodeId: rootNode.id,
                providerInstanceId: input.providerInstanceId,
                occurredAt: now,
              } satisfies OrchestrationV2DomainEvent;
            }),
          );
          yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [...events, ...(input.additionalEvents ?? [])],
          });
        },
      );
      const restricted = yield* WakeGuard.requiresWakeProof(
        wakeSql,
        input.threadId,
        message.id,
        message.scheduledTaskId,
      );
      const refuseWake = () =>
        Effect.gen(function* () {
          yield* settleRunBeforeStart({
            signal: "scheduled-wake-refused",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: "Scheduled Wake Refused",
              failure: makeProviderFailure({
                class: "permission_error",
                message: WakeGuard.wakeRefusal,
                retryable: false,
              }),
            },
          });
        });
      const wakeStandIn = restricted ? yield* auditorStandIn : null;
      if (
        restricted &&
        !(yield* WakeGuard.verifyWakeAttempt(
          wakeSql,
          projection,
          input.threadId,
          runId,
          undefined,
          wakeStandIn,
        ))
      ) {
        return yield* refuseWake();
      }
      if (message.attachments.length === 0 && message.text.trimStart().startsWith("/")) {
        const isClear = isClearCommand(message);
        const isEmptyCompaction =
          message.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
        // Preparing a run may already point the thread at a newly selected
        // provider. Account commands still belong to its last native session.
        const nativeThreads = new Map(
          projection.providerThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.providerThreadId !== null &&
            nativeThreads.has(candidate.providerThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.providerThreadId ??
            projection.thread.activeProviderThreadId ??
            providerThread.id,
        );
        const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
        const authResult =
          isEmptyCompaction || isClear
            ? null
            : yield* Effect.result(
                providerAuth.tryHandlePromptCommand({
                  instanceId: authInstanceId,
                  text: projectComposerContextForProvider({
                    text: message.text,
                    records: message.context?.records ?? [],
                  }),
                  hasAttachments: false,
                }),
              );
        if (isEmptyCompaction || isClear || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeProviderFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeProviderFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* settleRunBeforeStart({
            signal: isClear
              ? "context-cleared"
              : isEmptyCompaction
                ? "empty-compaction"
                : "provider-sign-out",
            status,
            now,
            startedAt: now,
            providerInstanceId: isClear ? run.providerInstanceId : authInstanceId,
            itemProviderThreadId: isClear
              ? providerThread.id
              : (nativeThread?.id ?? providerThread.id),
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : isClear
                  ? {
                      type: "command_execution",
                      title: CLEAR_MARKER_TEXT,
                      input: message.text.trim(),
                      output: CLEAR_MARKER_TEXT,
                      exitCode: 0,
                    }
                  : {
                      type: "command_execution",
                      title: "Provider signed out",
                      input: message.text.trim(),
                      output: "Provider signed out",
                      exitCode: 0,
                    },
            providerThreadUpdate: {
              ...providerThread,
              status: providerThread.nativeThreadRef === null ? "not_loaded" : "idle",
              updatedAt: now,
            },
          });
          if (isClear) {
            // End the session the old conversation lives in. The next message opens a new one
            // on the provider thread `/clear` created, which has no native session to resume.
            yield* providerSessions
              .detach({
                providerSessionId: providerThread.providerSessionId,
                threadId: projection.thread.id,
                detail: "Context cleared.",
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning("failed to end the provider session after /clear", {
                        threadId: projection.thread.id,
                        providerSessionId: providerThread.providerSessionId,
                        cause: Cause.pretty(cause),
                      }),
                ),
              );
          }
          return;
        }
      }
      // The daily paid limit is checked here, before every provider turn, because it used to be
      // read only when a thread started: a paid thread already running then spent past it for the
      // rest of the day. A refusal settles the run the way a provider failure does, so the reason
      // appears on the thread rather than the turn quietly not happening.
      const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
      if (Option.isSome(routing)) {
        const refusal = yield* routing.value.admitTurn({
          threadId: run.threadId,
          instanceId: run.providerInstanceId,
          model: run.modelSelection.model,
          startedByUser: message.createdBy === "user",
        });
        if (refusal !== null) {
          const now = yield* DateTime.now;
          yield* settleRunBeforeStart({
            signal: "paid-spend-limit",
            status: "failed",
            now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: refusal.title,
              failure: makeProviderFailure({
                class: refusal.failureClass ?? "validation_error",
                code: refusal.code ?? "paid_spend_limit",
                message: refusal.message,
                ...(refusal.resetAt === undefined ? {} : { resetAt: refusal.resetAt }),
              }),
            },
            providerThreadUpdate: {
              ...providerThread,
              status: providerThread.nativeThreadRef === null ? "not_loaded" : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      const { worktreePath, branch } = projection.thread;
      if (worktreePath !== null && branch !== null) {
        const exists = yield* fileSystem
          .exists(worktreePath)
          .pipe(Effect.orElseSucceed(() => true));
        if (!exists) {
          const project = yield* projects.getById(projection.thread.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
          if (project !== undefined) {
            yield* Effect.logWarning("provider turn start recreating missing worktree", {
              threadId: projection.thread.id,
              worktreePath,
              branch,
            });
            yield* gitWorkflow.pruneWorktrees({ cwd: project.workspaceRoot }).pipe(
              Effect.andThen(
                gitWorkflow.createWorktree({
                  cwd: project.workspaceRoot,
                  refName: branch,
                  path: worktreePath,
                }),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("provider turn start failed to recreate worktree", {
                      threadId: projection.thread.id,
                      worktreePath,
                      cause: Cause.pretty(cause),
                    }),
              ),
            );
          }
        }
      }
      const selectInheritedBackgroundItems = (
        current: ProjectionStore.ProjectionRuntimeRecoveryState,
      ): ReturnType<typeof RunExecutionService.selectInheritedBackgroundTurnItems> =>
        RunExecutionService.selectInheritedBackgroundTurnItems({
          threadId: current.thread.id,
          currentProviderThreadId: providerThread.id,
          currentRunOrdinal: run.ordinal,
          runs: current.runs,
          turnItems: current.turnItems,
        });
      const recoveryState = yield* projectionStore.getRuntimeRecoveryProjection(
        projection.thread.id,
      );
      const inheritedBackgroundTurnItems = selectInheritedBackgroundItems(recoveryState);
      const providerSessionId = providerThread.providerSessionId;
      const runControls = makeRunControls({
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        providerThreadId: providerThread.id,
        runOrdinal: run.ordinal,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: projection.thread,
        modelSelection: run.modelSelection,
      });
      const existingSessionProjection = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (
        nativeThreadId != null &&
        !RunExecutionService.hasWorkInProcess({
          providerThread,
          runId: run.id,
          turnItems: recoveryState.turnItems,
        })
      ) {
        yield* providerSessions.renewTokenForOwner({
          threadId: projection.thread.id,
          providerSessionId,
          runId: run.id,
          nativeThreadId,
          cwd: resolvedRuntimePolicy.cwd,
        });
      }
      const sessionResult = yield* Effect.result(
        providerSessions.open({
          threadId: projection.thread.id,
          providerSessionId,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          ...(existingSessionProjection === undefined
            ? {}
            : { resumeFromSession: existingSessionProjection }),
          ...(providerThread.nativeThreadRef?.nativeId == null
            ? {}
            : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
          ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialProviderItemIdentityVersion:
                  providerThread.nativeMetadata.itemIdentityVersion,
              }),
        }),
      );
      // The last start attempt fails the run with the provider's own reason
      // instead of leaving it `starting` after the effect gives up. A run that
      // already left `starting` is not overwritten, and a failed write returns
      // its error to the effect worker.
      const settleStartFailure = (failed: {
        readonly signal: string;
        readonly title: string;
        readonly error: Error;
      }) =>
        Effect.gen(function* () {
          const nestedCause = "cause" in failed.error ? failed.error.cause : undefined;
          yield* settleRunBeforeStart({
            signal: failed.signal,
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: failed.title,
              failure:
                // @effect-diagnostics-next-line instanceOfSchema:off - predates the integration line; kept as is.
                failed.error instanceof ProviderAdapterCompactionError
                  ? failed.error.failure
                  : makeProviderFailure({
                      cause: failed.error,
                      message:
                        nestedCause instanceof Error
                          ? nestedCause.message
                          : typeof nestedCause === "string"
                            ? nestedCause
                            : failed.error.message,
                      class: "provider_error",
                    }),
            },
          });
        });
      if (sessionResult._tag === "Failure") {
        if (
          input.willRetry === true &&
          !isNonRetryableProviderStartFailure(sessionResult.failure)
        ) {
          return yield* sessionResult.failure;
        }
        yield* settleStartFailure({
          signal: "provider-session-open-failure",
          title: "Provider session failed to open",
          error: sessionResult.failure,
        });
        return;
      }
      const session = sessionResult.success;
      if (
        restricted &&
        (!WakeGuard.matchesWakeRuntime(session, providerSessionId, wakeStandIn) ||
          session.instanceId !== run.providerInstanceId)
      ) {
        return yield* refuseWake();
      }
      // RunExecutionService records a native session it found gone and starts this run again, so
      // the recovery below happens inside the run and the person never sees the error.
      const lostNativeIds = new Set(
        projection.attempts.flatMap((candidate) =>
          candidate.runId === run.id &&
          candidate.nativeThreadId !== undefined &&
          projection.turnItems.some(
            (item) =>
              item.id ===
              idAllocator.derive.runSignalTurnItem({
                runId,
                signal: nativeSessionLostSignal(candidate.nativeThreadId!),
              }),
          )
            ? [candidate.nativeThreadId]
            : [],
        ),
      );
      const currentNativeId = providerThread.nativeThreadRef?.nativeId;
      const currentNativeSessionLost =
        currentNativeId != null && lostNativeIds.has(currentNativeId);
      if (
        message.attachments.length === 0 &&
        message.text.trim().toLowerCase() === "/compact" &&
        session.summarizeForCompaction !== undefined &&
        providerThread.nativeThreadRef !== null
      ) {
        const recoveryItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "missing-session-compaction",
        });
        if (projection.turnItems.some((item) => item.id === recoveryItemId)) {
          yield* settleStartFailure({
            signal: "missing-session-compaction",
            title: "Compaction recovery interrupted",
            error: new Error(
              "A compaction recovery already started for this run. Its result was not committed; original history and native association remain recoverable. Request /compact again explicitly.",
            ),
          });
          return;
        }
        // The expensive complete projection is read only for an explicit recovery command.
        // Turn-start history intentionally excludes tool receipts and is not sufficient here.
        const source = yield* projectionStore.getThreadProjection(input.threadId);
        if (
          currentNativeSessionLost ||
          hasMissingNativeCompaction({ projection: source, providerThread, run })
        ) {
          const startedAt = yield* DateTime.now;
          const marker: OrchestrationV2TurnItem = {
            id: recoveryItemId,
            threadId: input.threadId,
            runId,
            nodeId: rootNode.id,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "system_notice",
            title: "Recovering compaction",
            message:
              "Summarizing durable history without tools. Original native association is retained until the checkpoint commits.",
            status: "running",
            startedAt,
            completedAt: null,
            updatedAt: startedAt,
          };
          const marked = yield* eventSink.writeIfRunCurrent({
            threadId: input.threadId,
            runId,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                type: "turn-item.updated",
                threadId: input.threadId,
                runId,
                nodeId: rootNode.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: startedAt,
                payload: marker,
              },
            ],
          });
          if (!marked.committed) return;
          const reference = `Full original history and receipts remain in CodeWrench thread ${input.threadId}. Retrieve with t3_thread_read({threadId:"${input.threadId}",view:"activity"}), paginate afterPosition and itemId/textOffset. External backlog-progress/private receipt paths are references, not reread or verified during compaction. Unknown send outcomes remain unknown. This checkpoint is a lossy summary, not evidence that any work was executed.`;
          const preservedInstructions = Array.from(
            new Set(
              source.messages
                .filter(
                  (m) =>
                    m.role === "user" &&
                    !["/compact", "/clear"].includes(m.text.trim().toLowerCase()),
                )
                .map((m) => m.text),
            ),
          ).join("\n\n");
          const summarize = session.summarizeForCompaction;
          let summaryCalls = 0;
          const usageReceipts: ProviderCompactionUsage[] = [];
          type ModelTotals = {
            calls: number;
            requested: boolean;
            inputTokens: number;
            outputTokens: number;
            cachedInputTokens: number;
            cacheCreationTokens: number;
            reportedCostUsd: number;
          };
          const modelTotals = new Map<string, ModelTotals>();
          const unattributed = {
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            reportedCostUsd: 0,
          };
          const selectedModel = run.modelSelection.model;
          const writeReceipt = (input2: {
            readonly signal: string;
            readonly ordinal: number;
            readonly title: string;
            readonly body: Record<string, unknown>;
          }) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              // Usage is an observation, including for cancelled/failed recovery. It never
              // replaces the native association or marks a run recovered.
              yield* eventSink.write({
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                    type: "turn-item.updated",
                    threadId: input.threadId,
                    runId,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt: now,
                    payload: {
                      ...marker,
                      id: idAllocator.derive.runSignalTurnItem({
                        runId,
                        signal: input2.signal,
                      }),
                      ordinal: input2.ordinal,
                      status: "completed",
                      completedAt: now,
                      updatedAt: now,
                      title: input2.title,
                      // @effect-diagnostics-next-line preferSchemaOverJson:off - predates the integration line; kept as is.
                      message: JSON.stringify(input2.body),
                    },
                  },
                ],
              });
            });
          const recordUsage = (
            usage: ProviderCompactionUsage | undefined,
            queryStatus: "requested" | "completed" | "failed",
            meta: CompactionCallMeta,
          ) =>
            Effect.gen(function* () {
              if (usage !== undefined && queryStatus !== "requested") {
                usageReceipts.push(usage);
                if (usage.attribution === "unattributed") {
                  unattributed.calls++;
                  unattributed.inputTokens += usage.inputTokens;
                  unattributed.outputTokens += usage.outputTokens;
                  unattributed.cachedInputTokens += usage.cachedInputTokens;
                  unattributed.cacheCreationTokens += usage.cacheCreationTokens;
                  unattributed.reportedCostUsd += usage.reportedCostUsd;
                }
                for (const m of usage.models) {
                  const t = modelTotals.get(m.model) ?? {
                    calls: 0,
                    requested: m.requested,
                    inputTokens: 0,
                    outputTokens: 0,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    reportedCostUsd: 0,
                  };
                  t.calls++;
                  t.inputTokens += m.inputTokens;
                  t.outputTokens += m.outputTokens;
                  t.cachedInputTokens += m.cachedInputTokens;
                  t.cacheCreationTokens += m.cacheCreationTokens;
                  t.reportedCostUsd += m.reportedCostUsd;
                  modelTotals.set(m.model, t);
                }
              }
              yield* writeReceipt({
                signal: `compaction-usage-${summaryCalls}`,
                ordinal: marker.ordinal + summaryCalls,
                title: "Compaction model usage",
                body: {
                  purpose: meta.kind === "shorten" ? "compaction_shorten" : "compaction_summary",
                  call: summaryCalls,
                  round: meta.round,
                  part: meta.part,
                  parts: meta.parts,
                  queryStatus,
                  usageStatus: usage === undefined ? "unknown" : "reported",
                  selectedModel,
                  ...usage,
                  costMeaning: "SDK-reported estimate; not subscription billing or money charged",
                },
              });
            });
          // One total per attempt, written once the queries end and before the checkpoint commits,
          // so it reports the queries only: it never says the recovery itself was committed.
          const recordTotal = (outcome: "queries_completed" | "queries_failed") =>
            writeReceipt({
              signal: "compaction-usage-total",
              ordinal: marker.ordinal + summaryCalls + 1,
              title: "Compaction model usage total",
              body: {
                purpose: "compaction_total",
                outcome,
                note: "Totals the summary queries only. Whether the checkpoint was committed is recorded separately.",
                queries: summaryCalls,
                receiptsWithUsage: usageReceipts.length,
                receiptsWithoutUsage: summaryCalls - usageReceipts.length,
                selectedModel,
                requestedModel: usageReceipts[0]?.requestedModel ?? null,
                models: [...modelTotals.entries()].map(([model, t]) => ({ model, ...t })),
                unrequestedModels: [...modelTotals.entries()]
                  .filter(([, t]) => !t.requested)
                  .map(([model]) => model),
                unattributed,
                reportedCostUsd:
                  [...modelTotals.values()].reduce((sum, t) => sum + t.reportedCostUsd, 0) +
                  unattributed.reportedCostUsd,
                costMeaning: "SDK-reported estimate; not subscription billing or money charged",
              },
            });
          const result = yield* Effect.result(
            compactDurableTranscript({
              // @effect-diagnostics-next-line preferSchemaOverJson:off - predates the integration line; kept as is.
              source: JSON.stringify({
                messages: source.messages,
                turnItems: source.turnItems,
                contextHandoffs: source.contextHandoffs,
                contextTransfers: source.contextTransfers,
                runs: source.runs,
                attempts: source.attempts,
                subagents: source.subagents,
              }),
              reference,
              preservedInstructions,
              maxQueryBytes: Math.min(
                96_000,
                Math.floor(
                  (session.getModelContextWindow?.(run.modelSelection, resolvedRuntimePolicy.cwd) ??
                    128_000) * 0.75,
                ),
              ),
              summarize: (text, meta) =>
                Effect.gen(function* () {
                  if (!(yield* isCurrentAttemptInStatus("starting")))
                    return yield* Effect.interrupt;
                  summaryCalls++;
                  yield* recordUsage(undefined, "requested", meta);
                  const response = yield* Effect.result(
                    summarize({
                      threadId: input.threadId,
                      modelSelection: run.modelSelection,
                      runtimePolicy: resolvedRuntimePolicy,
                      text,
                    }),
                  );
                  if (response._tag === "Failure") {
                    yield* recordUsage(
                      // @effect-diagnostics-next-line instanceOfSchema:off - predates the integration line; kept as is.
                      response.failure instanceof ProviderAdapterCompactionError
                        ? response.failure.usage
                        : undefined,
                      "failed",
                      meta,
                    );
                    return yield* response.failure;
                  }
                  yield* recordUsage(response.success.usage, "completed", meta);
                  return response.success;
                }),
            }),
          );
          if (summaryCalls > 0)
            yield* recordTotal(result._tag === "Failure" ? "queries_failed" : "queries_completed");
          if (result._tag === "Failure") {
            yield* settleStartFailure({
              signal: "missing-session-compaction",
              title: "Compaction recovery failed",
              error: result.failure,
            });
            return;
          }
          const now = yield* DateTime.now;
          const recovered = result.success;
          const handoffId = yield* idAllocator.allocate.contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: run.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
          });
          const summary = `${reference}\n\nVerbatim user instructions:\n${preservedInstructions}\n\n${recovered.text}\n\nCompaction used ${summaryCalls} model queries (${recovered.shortenCalls} of them size rewrites); ${usageReceipts.length} SDK usage receipts are retained in this run's activity. Reported costs are estimates, not subscription charges.`;
          const handoff = {
            id: handoffId,
            transferId: null,
            threadId: input.threadId,
            targetRunId: runId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            coveredRunOrdinals: { from: 1, to: Math.max(1, run.ordinal - 1) },
            strategy: "full_thread_summary" as const,
            status: "ready" as const,
            summaryMessageId: null,
            summaryText: summary,
            // The source was summarized, not injected verbatim. Preserve exact retrieval IDs.
            delivery: {
              nativeThreadId: recovered.nativeThreadId,
              status: "inline" as const,
              itemIds: [],
              omittedItemIds: boundOmittedItemIds(source.turnItems.map((item) => item.id)) ?? [],
            },
            createdByProviderInstanceId: run.providerInstanceId,
            createdAt: now,
            updatedAt: now,
          };
          const additionalEvents = yield* Effect.forEach(
            [
              ...source.contextHandoffs
                .filter((h) => h.toProviderThreadId === providerThread.id && h.status === "ready")
                .map((h) => ({ ...h, status: "superseded" as const, updatedAt: now })),
              handoff,
            ],
            (payload) =>
              Effect.gen(function* () {
                return {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "context-handoff.updated" as const,
                  threadId: input.threadId,
                  runId,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload,
                };
              }),
          );
          yield* settleRunBeforeStart({
            signal: "missing-session-compaction",
            status: "completed",
            now,
            startedAt,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "compaction",
              title: "Recovered from durable history",
              driver: session.driver,
              summary,
            },
            providerThreadUpdate: {
              ...providerThread,
              providerSessionId,
              nativeThreadRef: {
                ...providerThread.nativeThreadRef,
                nativeId: recovered.nativeThreadId,
              },
              nativeConversationHeadRef: null,
              nativeMetadata: {},
              contextUsage: { usedTokens: recovered.contextBytes },
              handoffIds: [...providerThread.handoffIds, handoffId],
              status: "idle",
              updatedAt: now,
            },
            additionalEvents,
          });
          return;
        }
      }

      // Only the provider's own thread load fails the run on the last attempt;
      // store, id and handoff failures around it keep their typed errors.
      const loadFromProvider = (
        load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>,
      ) =>
        Effect.gen(function* () {
          const loaded = yield* Effect.result(load);
          if (loaded._tag === "Success") return loaded.success;
          if (input.willRetry === true && !isNonRetryableProviderStartFailure(loaded.failure)) {
            return yield* loaded.failure;
          }
          yield* settleStartFailure({
            signal: "provider-thread-load-failure",
            title: "Provider turn failed to start",
            error: loaded.failure,
          });
          return undefined;
        });
      let effectiveHandoffs = handoffs;
      // The first run on the provider thread `/clear` created gets a short handoff, once. Runs
      // before the clear are never read beyond the few the handoff is built from.
      const clearRun = projection.runs.findLast(
        (candidate) =>
          candidate.id !== run.id &&
          candidate.providerThreadId === providerThread.id &&
          candidate.ordinal < run.ordinal &&
          candidate.status === "completed" &&
          projection.messages.some(
            (entry) => entry.id === candidate.userMessageId && isClearCommand(entry),
          ),
      );
      if (
        clearRun !== undefined &&
        providerThread.nativeThreadRef === null &&
        !projection.contextHandoffs.some(
          (handoff) => handoff.toProviderThreadId === providerThread.id && isClearHandoff(handoff),
        )
      ) {
        const clearMessageIds = new Set(
          projection.messages.filter((entry) => isClearCommand(entry)).map((entry) => entry.id),
        );
        const previousClearOrdinal = projection.runs.reduce(
          (latest, candidate) =>
            candidate.ordinal < clearRun.ordinal && clearMessageIds.has(candidate.userMessageId)
              ? Math.max(latest, candidate.ordinal)
              : latest,
          0,
        );
        const sourceRuns = projection.runs
          .filter(
            (candidate) =>
              candidate.ordinal > previousClearOrdinal && candidate.ordinal < clearRun.ordinal,
          )
          .slice(-CLEAR_HANDOFF_SOURCE_RUNS);
        const createdAt = yield* DateTime.now;
        const clearHandoff = yield* contextHandoffService.prepareClearHandoff({
          threadId: projection.thread.id,
          targetRunId: run.id,
          fromProviderThreadIds: Array.from(
            new Set(
              sourceRuns.flatMap((source) =>
                source.providerThreadId === null ? [] : [source.providerThreadId],
              ),
            ),
          ),
          toProviderThreadId: providerThread.id,
          providerInstanceId: run.providerInstanceId,
          clearRunOrdinal: clearRun.ordinal,
          workspace: clearHandoffWorkspace(projection.thread),
          items:
            sourceRuns.length === 0
              ? []
              : yield* projectionStore.getTurnStartHistory(
                  input.threadId,
                  sourceRuns.map((source) => source.id),
                ),
          createdAt,
        });
        effectiveHandoffs = [clearHandoff, ...effectiveHandoffs];
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: clearHandoff,
            },
          ],
        });
      }
      let startsFreshNativeSession = false;
      // A wake never prompts anything: the CLI continued by itself and this run only attaches to
      // what that turn produces. Nothing about the app's own state says it is running, because the
      // run before it settled, so the session is asked.
      const isWake = isProviderWake(message);
      const wakeAttaches =
        isWake && session.canAttachWake !== undefined
          ? yield* session.canAttachWake(providerThread)
          : undefined;
      if (isWake && wakeAttaches === false) {
        // Stop ends the process and its wake with it, so a wake queued behind one has no claim on
        // the agent, and starting it again would undo the Stop.
        const stops = yield* projectionStore.getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request"],
        });
        const stoppedSinceRequest = stoppedSinceLatestRequest({
          runs: projection.runs,
          messages: projection.messages,
          stopItems: stops.turnItems,
          beforeOrdinal: run.ordinal,
        });
        if (stoppedSinceRequest) {
          const now = yield* DateTime.now;
          yield* settleRunBeforeStart({
            signal: "wake-after-stop",
            status: "cancelled",
            now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "system_notice",
              title: "Background update not delivered",
              message: "The agent was stopped, so this update was not sent to it.",
            },
            providerThreadUpdate: {
              ...providerThread,
              status: providerThread.nativeThreadRef === null ? "not_loaded" : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      const filterSummaryHistoryItems = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
        items.filter(
          (item) =>
            item.runId === null ||
            (currentNativeSessionLost && item.runId === run.id && item.type !== "user_message") ||
            projection.runs.some(
              (source) => source.id === item.runId && source.ordinal < run.ordinal,
            ),
        );
      const replaceWithFreshNativeSession = (
        preloadedSummaryItems?: ReadonlyArray<OrchestrationV2TurnItem>,
      ) =>
        Effect.gen(function* () {
          const replacement = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              // The native ref is dropped so the adapter binds a fresh native
              // session instead of retrying the old one, while still adopting
              // this row's identity.
              existingProviderThread: { ...providerThread, nativeThreadRef: null },
            }),
          );
          if (replacement === undefined) return undefined;
          startsFreshNativeSession = true;
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: { from: 1, to: Math.max(1, run.ordinal - 1) },
            strategy: "full_thread_summary",
            runs: projection.runs,
            items:
              preloadedSummaryItems ??
              filterSummaryHistoryItems(yield* projectionStore.getTurnStartHistory(input.threadId)),
            createdAt,
          });
          effectiveHandoffs = [handoff, ...effectiveHandoffs];
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  id: transferId,
                  type: "provider_handoff",
                  sourceThreadId: projection.thread.id,
                  targetThreadId: projection.thread.id,
                  sourcePoint: { threadId: projection.thread.id },
                  basePoint: null,
                  sourceProviderInstanceId: providerThread.providerInstanceId,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "resolved_portable",
                  resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                  createdBy: "system",
                  error: null,
                  createdAt,
                  updatedAt: createdAt,
                  consumedAt: null,
                },
              },
            ],
          });
          return replacement;
        });
      const loadedProviderThread = yield* Effect.gen(function* () {
        if (nativeForkTransfer !== undefined) {
          const sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "providerThreads", "attempts", "providerTurns"],
          );
          const sourceRun = sourceProjection.runs.find(
            (candidate) => candidate.id === nativeForkTransfer.sourcePoint.runId,
          );
          const sourceProviderThread = sourceProjection.providerThreads.find(
            (candidate) => candidate.id === sourceRun?.providerThreadId,
          );
          const sourceAttempt = sourceProjection.attempts.find(
            (candidate) => candidate.id === sourceRun?.activeAttemptId,
          );
          const sourceProviderTurn = sourceProjection.providerTurns.find(
            (candidate) =>
              candidate.id === sourceAttempt?.providerTurnId ||
              candidate.runAttemptId === sourceAttempt?.id,
          );
          if (sourceRun === undefined || sourceProviderThread === undefined) {
            return yield* new ProviderTurnStartError({
              runId,
              cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
            });
          }
          return yield* loadFromProvider(
            session.forkThread({
              sourceProviderThread,
              sourceProviderTurns: sourceProjection.providerTurns,
              targetThreadId: projection.thread.id,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              ...(sourceProviderTurn === undefined
                ? {}
                : { providerTurnId: sourceProviderTurn.id }),
            }),
          );
        }
        if (providerThread.nativeThreadRef === null) {
          // Hand the run's provider thread to the adapter so it adopts this
          // row's identity when attaching native state. An adapter that mints
          // its own row instead leaves two live rows per app thread, and
          // `activeProviderThreadId` then flaps between them on every update.
          return yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: providerThread,
            }),
          );
        }
        if (wakeAttaches === true) {
          return yield* loadFromProvider(
            session.resumeThread({
              providerThread,
              threadId: projection.thread.id,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
            }),
          );
        }
        const uncertainDelivery = projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status === "pending",
        );
        const targetWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        const outgrowsTarget = (thread: OrchestrationV2ProviderThread) => {
          const measured = latestNativeContextUsage(projection, thread);
          return nativeTranscriptOutgrowsWindow({
            usedTokens: measured?.usage.usedTokens,
            measuredWindow:
              measured === undefined
                ? undefined
                : (session.getModelContextWindow?.(
                    measured.modelSelection,
                    resolvedRuntimePolicy.cwd,
                  ) ?? measured.usage.maxTokens),
            targetWindow,
          });
        };
        // Unusable native history: skip resume and continue from the app history on a new session.
        const outgrown = outgrowsTarget(providerThread);
        // The CLI has no transcript for this session, so every resume fails the same way and
        // the thread would stay dead (Skill Finder, 2026-10-26). Continue on a new session.
        const failedNative = latestFailedNativeRun({ projection, providerThread, run });
        const nativeSessionMissing =
          currentNativeSessionLost ||
          (failedNative !== undefined &&
            (yield* projectionStore.getTurnStartHistory(input.threadId, [failedNative.runId])).some(
              (item) => isMissingNativeSessionError(item, failedNative.nativeId),
            ));
        // Better than a recap: an earlier session the run has lost nothing by going back to, when
        // the one bound here never ran. Only what happened since it is carried over.
        if (nativeSessionMissing && session.nativeSessionExists !== undefined) {
          for (const candidate of earlierNativeSessionCandidates({
            projection,
            providerThread,
            run,
            lostNativeIds,
          })) {
            const earlierThread: OrchestrationV2ProviderThread = {
              ...providerThread,
              nativeThreadRef: {
                ...providerThread.nativeThreadRef,
                nativeId: candidate.nativeId,
              },
              nativeConversationHeadRef: null,
            };
            if (
              outgrowsTarget(earlierThread) ||
              !(yield* session.nativeSessionExists({
                nativeThreadId: candidate.nativeId,
                cwd: resolvedRuntimePolicy.cwd,
              }))
            ) {
              continue;
            }
            const resumedEarlier = yield* Effect.result(
              session.resumeThread({
                providerThread: earlierThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
              }),
            );
            if (resumedEarlier._tag === "Failure") continue;
            yield* Effect.logInfo("Resuming an earlier native session instead of a missing one", {
              providerThreadId: providerThread.id,
              runId,
            });
            const since = candidate.lastRunOrdinal + 1;
            const missed =
              since >= run.ordinal
                ? []
                : (yield* projectionStore.getTurnStartHistory(input.threadId)).filter((item) => {
                    const source = projection.runs.find((entry) => entry.id === item.runId);
                    return (
                      source !== undefined &&
                      source.ordinal >= since &&
                      source.ordinal < run.ordinal &&
                      historicalMessage(item) !== null
                    );
                  });
            if (missed.length > 0) {
              const createdAt = yield* DateTime.now;
              const handoff = yield* contextHandoffService.prepareProviderHandoff({
                threadId: projection.thread.id,
                targetRunId: run.id,
                transferId: null,
                fromProviderThreadIds: [providerThread.id],
                toProviderThreadId: providerThread.id,
                fromProviderInstanceId: providerThread.providerInstanceId,
                toProviderInstanceId: run.providerInstanceId,
                coveredRunOrdinals: { from: since, to: run.ordinal - 1 },
                strategy: "delta_since_target_last_seen",
                runs: projection.runs,
                items: missed,
                createdAt,
              });
              effectiveHandoffs = [handoff, ...effectiveHandoffs];
              yield* eventSink.write({
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                    type: "context-handoff.updated",
                    threadId: projection.thread.id,
                    runId: run.id,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt: createdAt,
                    payload: handoff,
                  },
                ],
              });
            }
            return resumedEarlier.success;
          }
        }
        const freshRequested =
          outgrown ||
          nativeSessionMissing ||
          parsePromptTooLongRecoveryMessageId(message.id)?.step === "fresh" ||
          isUnsupportedHistoryRecoveryMessageId(message.id);
        const resumed = yield* Effect.result(
          uncertainDelivery || freshRequested
            ? Effect.fail(
                new ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: freshRequested
                    ? "Fresh session requested for conversation recovery"
                    : "Uncertain native history injection",
                }),
              )
            : session.resumeThread({
                providerThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
              }),
        );
        if (resumed._tag === "Success") {
          return resumed.success;
        }

        yield* Effect.logWarning("Provider resume failed; attempting a fresh native session", {
          driver: session.driver,
          providerThreadId: providerThread.id,
          runId,
          reason: outgrown
            ? "native_transcript_exceeds_model_window"
            : nativeSessionMissing
              ? "native_session_missing"
              : freshRequested
                ? "prompt_too_long_fresh_session"
                : uncertainDelivery
                  ? "uncertain_history_delivery"
                  : "resume_failed",
          errorTag: resumed.failure._tag,
        });
        return yield* replaceWithFreshNativeSession();
      });
      // The last attempt already failed the run.
      if (loadedProviderThread === undefined) return;
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      // Only started runs reached the provider-thread update below. Queued runs and
      // failures during session setup cannot establish a new telemetry selection.
      const measuredContext = latestNativeContextUsage(projection, providerThread);
      const previousSelection =
        measuredContext?.modelSelection ??
        projection.runs.findLast(
          (source) =>
            source.ordinal < run.ordinal &&
            source.startedAt !== null &&
            source.providerThreadId === providerThread.id,
        )?.modelSelection;
      const sameSelection =
        previousSelection === undefined ||
        modelSelectionsEqual(previousSelection, run.modelSelection);
      const reuseTelemetry =
        sameSelection ||
        (previousSelection !== undefined &&
          session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
      const knownModelWindow = session.getModelContextWindow?.(
        run.modelSelection,
        resolvedRuntimePolicy.cwd,
      );
      const projectedText = projectComposerContextForProvider({
        text: message.text,
        records: message.context?.records ?? [],
      });
      const isCompact =
        message.attachments.length === 0 && message.text.trim().toLowerCase() === "/compact";
      // Delivered once: this run's provider turn marks the work as told. A
      // restart continuation is prompted by its own text or resumes natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        projection.providerTurns,
      );
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        providerTurns: projection.providerTurns,
        compactionMessageIds: new Set(
          projection.messages
            .filter(
              (candidate) =>
                candidate.attachments.length === 0 &&
                candidate.text.trim().toLowerCase() === "/compact",
            )
            .map((candidate) => candidate.id),
        ),
        run,
        runAttemptIds: projection.attempts
          .filter((candidate) => candidate.runId === run.id)
          .map((candidate) => candidate.id),
      });
      const restartNote =
        restartCancelledWork.length === 0
          ? ""
          : restartCancelledBackgroundWorkNote(restartCancelledWork);
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const deliveredAttemptIds = new Set(
        projection.providerTurns.map((turn) => turn.runAttemptId),
      );
      const acceptedAttempts = projection.attempts.filter(
        (source) =>
          source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
      );
      let cachedProjectContext: string | undefined;
      const getProjectContext = () =>
        Effect.gen(function* () {
          if (cachedProjectContext === undefined) {
            cachedProjectContext = yield* loadProjectContext(
              projection.thread.projectId,
              projection.thread.id,
            );
          }
          return cachedProjectContext;
        });
      const buildTurnContext = (candidateLoadedThread: OrchestrationV2ProviderThread) =>
        Effect.gen(function* () {
          const sameNativeThread =
            !startsFreshNativeSession &&
            providerThread.nativeThreadRef?.nativeId != null &&
            candidateLoadedThread.nativeThreadRef?.nativeId ===
              providerThread.nativeThreadRef.nativeId;
          const threadUsage = candidateLoadedThread.contextUsage ?? providerThread.contextUsage;
          const previousUsage = measuredContext
            ? { ...threadUsage, ...measuredContext.usage }
            : threadUsage;
          const previousModelWindow =
            previousSelection === undefined
              ? undefined
              : (session.getModelContextWindow?.(previousSelection, resolvedRuntimePolicy.cwd) ??
                previousUsage?.maxTokens);
          const keepsContextWindow =
            sameSelection ||
            reuseTelemetry ||
            (knownModelWindow !== undefined &&
              previousModelWindow !== undefined &&
              knownModelWindow >= previousModelWindow);
          // Persist before delivery. Keep this native transcript's measured
          // occupancy. A different model drops compaction telemetry and uses the
          // new window when that window is known.
          const handoffUsage = contextUsageForHandoff({
            sameNativeThread,
            sameSelection,
            reuseTelemetry,
            previousUsage,
            knownModelWindow,
          });
          // A wake normally prompts nothing. Without a process to attach to, or on a session that has
          // never seen this conversation, it becomes a real turn so the agent carries on.
          const wakeNeedsPrompt = isWake && (wakeAttaches === false || startsFreshNativeSession);
          const userText = wakeNeedsPrompt ? wakePromptText(projectedText) : projectedText;
          const midTurnRecoveryNote =
            startsFreshNativeSession &&
            projection.turnItems.some(
              (item) =>
                item.runId === run.id &&
                item.type === "system_notice" &&
                item.message === MID_TURN_SESSION_RESTORED_NOTICE,
            )
              ? MID_TURN_RECOVERY_CONTEXT_NOTE
              : "";
          // The provider keeps the context in its own history after the first turn. A handoff still
          // to be delivered means a native thread that has not seen it, so it is sent again there:
          // a long-lived coordinator must not lose its role when its provider thread is replaced.
          const nativeThreadId = candidateLoadedThread.nativeThreadRef?.nativeId ?? undefined;
          const startsFreshNativeThread =
            pendingContextHandoffs(effectiveHandoffs, nativeThreadId).length > 0;
          // A slash command is the provider's own syntax and must reach it unprefixed.
          const projectContext =
            (run.ordinal === 1 || startsFreshNativeThread) &&
            !noteContinuation &&
            wakeAttaches !== true &&
            !userText.trimStart().startsWith("/")
              ? yield* getProjectContext()
              : "";
          const settledHandoffs = projection.contextHandoffs.filter(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.delivery?.nativeThreadId === nativeThreadId &&
              handoff.delivery?.status !== "pending",
          );
          const deliveredItemIds = new Set(
            settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
          );
          const coveredItemIds = new Set([
            ...deliveredItemIds,
            ...settledHandoffs.flatMap((handoff) => handoff.delivery?.omittedItemIds ?? []),
          ]);
          const nativeInputRunIds = new Set(
            acceptedAttempts
              .filter(
                (source) =>
                  source.nativeThreadId !== undefined && source.nativeThreadId === nativeThreadId,
              )
              .map((source) => source.runId),
          );
          const legacyInputRunIds = new Set(
            acceptedAttempts
              .filter((source) => source.nativeThreadId === undefined)
              .map((source) => source.runId),
          );
          const legacyRecoveredRunIds = new Set(
            projection.runs
              .filter(
                (source) =>
                  source.providerThreadId === providerThread.id &&
                  settledHandoffs.some(
                    (handoff) =>
                      handoff.strategy === "full_thread_summary" &&
                      handoff.fromProviderThreadIds.includes(providerThread.id) &&
                      source.ordinal >= handoff.coveredRunOrdinals.from &&
                      source.ordinal <= handoff.coveredRunOrdinals.to,
                  ),
              )
              .map((source) => source.id),
          );
          const missedRuns = projection.runs.filter(
            (source) =>
              source.ordinal < run.ordinal &&
              source.providerThreadId === providerThread.id &&
              (source.status === "failed" || source.status === "interrupted") &&
              !deliveredAttemptIds.has(source.activeAttemptId) &&
              // `delivery.omittedItemIds` is bounded, so a settled handoff from this
              // provider thread covers its run ordinal range even when older item IDs
              // were truncated from the omission list.
              !settledHandoffs.some(
                (handoff) =>
                  handoff.fromProviderThreadIds.includes(providerThread.id) &&
                  source.ordinal >= handoff.coveredRunOrdinals.from &&
                  source.ordinal <= handoff.coveredRunOrdinals.to,
              ),
          );
          const missedRunIds = new Set(missedRuns.map((source) => source.id));
          const missedItems =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getTurnStartHistory(input.threadId, [
                  ...missedRunIds,
                ])).filter(
                  (item) =>
                    item.runId !== null &&
                    missedRunIds.has(item.runId) &&
                    !coveredItemIds.has(item.id) &&
                    historicalMessage(item) !== null,
                );
          let cachedNativeEstimate: number | undefined;
          // Use saved text and actual native attachments when telemetry is absent.
          // Legacy attempts lack native identity; exclude their explicitly recovered
          // history, whose attachments were not replayed into the replacement thread.
          const nativeContextEstimate = Effect.gen(function* () {
            if (cachedNativeEstimate !== undefined) return cachedNativeEstimate;
            cachedNativeEstimate = sameNativeThread
              ? (yield* projectionStore.getTurnStartHistory(input.threadId)).reduce((sum, item) => {
                  if (
                    item.runId === run.id ||
                    (item.runId !== null &&
                      missedRunIds.has(item.runId) &&
                      !deliveredItemIds.has(item.id)) ||
                    (item.providerThreadId !== providerThread.id && !deliveredItemIds.has(item.id))
                  )
                    return sum;
                  const historical = historicalMessage(item);
                  const nativeAttachments =
                    item.type === "user_message" &&
                    item.providerThreadId === providerThread.id &&
                    item.runId !== null &&
                    (nativeInputRunIds.has(item.runId) ||
                      (legacyInputRunIds.has(item.runId) &&
                        !coveredItemIds.has(item.id) &&
                        !legacyRecoveredRunIds.has(item.runId)))
                      ? attachmentTokenAllowance(item.attachments)
                      : 0;
                  return (
                    sum +
                    (historical === null ? 0 : Buffer.byteLength(historical.text)) +
                    nativeAttachments
                  );
                }, 0)
              : 0;
            return cachedNativeEstimate;
          });
          const modelContextWindow =
            knownModelWindow ??
            (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
          return {
            sameNativeThread,
            previousUsage,
            keepsContextWindow,
            handoffUsage,
            wakeNeedsPrompt,
            userText,
            midTurnRecoveryNote,
            nativeThreadId,
            projectContext,
            deliveredItemIds,
            missedRuns,
            missedItems,
            nativeContextEstimate,
            modelContextWindow,
          };
        });

      let activeLoadedProviderThread = loadedProviderThread;
      let turnContext = yield* buildTurnContext(activeLoadedProviderThread);
      let preparedRetryHandoff: ReadonlyArray<OrchestrationV2ContextHandoff> | undefined;

      // When returning to an occupied native provider thread whose prior occupancy
      // leaves insufficient budget for pending handoff delivery, rotate once to a
      // fresh native session (zero prior native occupancy) before committing the
      // running state. If even the fresh native session cannot fit the request,
      // handoff delivery below fails closed with ContextHandoffBudgetError.
      if (
        turnContext.sameNativeThread &&
        wakeAttaches !== true &&
        !isCompact &&
        (pendingContextHandoffs(effectiveHandoffs, turnContext.nativeThreadId).length > 0 ||
          turnContext.missedItems.length > 0)
      ) {
        const retryHandoff =
          turnContext.missedItems.length === 0
            ? []
            : [
                yield* contextHandoffService.prepareProviderHandoff({
                  threadId: projection.thread.id,
                  targetRunId: run.id,
                  transferId: null,
                  fromProviderThreadIds: [providerThread.id],
                  toProviderThreadId: providerThread.id,
                  fromProviderInstanceId: run.providerInstanceId,
                  toProviderInstanceId: run.providerInstanceId,
                  coveredRunOrdinals: {
                    from: turnContext.missedRuns[0]!.ordinal,
                    to: turnContext.missedRuns.at(-1)!.ordinal,
                  },
                  strategy: "delta_since_target_last_seen",
                  items: turnContext.missedItems,
                  runs: projection.runs,
                  createdAt: yield* DateTime.now,
                }),
              ];
        preparedRetryHandoff = retryHandoff;
        const pending = pendingContextHandoffs(
          [...effectiveHandoffs, ...retryHandoff],
          turnContext.nativeThreadId,
        );
        if (pending.length > 0) {
          const currentBudget = handoffBudget({
            tokenCap,
            modelContextWindow: turnContext.modelContextWindow,
            userText: [
              turnContext.projectContext,
              restartNote,
              turnContext.midTurnRecoveryNote,
              turnContext.userText,
            ]
              .filter((part) => part !== "")
              .join("\n\n"),
            attachments: message.attachments,
            providerThread: {
              ...activeLoadedProviderThread,
              contextUsage: turnContext.handoffUsage,
            },
            compactsNearLimit: turnContext.sameNativeThread && turnContext.keepsContextWindow,
            nativeContextEstimate:
              turnContext.handoffUsage?.usedTokens === undefined
                ? yield* turnContext.nativeContextEstimate
                : 0,
          });
          const deliveryPlan = planContextHandoffDelivery({
            pending,
            appThreadId: projection.thread.id,
            budget: currentBudget,
            alreadyDeliveredItemIds: turnContext.deliveredItemIds,
          });
          if (deliveryPlan.exceedsBudget) {
            const freshUserText = isWake ? wakePromptText(projectedText) : projectedText;
            const freshMidTurnRecoveryNote = projection.turnItems.some(
              (item) =>
                item.runId === run.id &&
                item.type === "system_notice" &&
                item.message === MID_TURN_SESSION_RESTORED_NOTICE,
            )
              ? MID_TURN_RECOVERY_CONTEXT_NOTE
              : "";
            const freshProjectContext =
              turnContext.projectContext !== ""
                ? turnContext.projectContext
                : !noteContinuation && !freshUserText.trimStart().startsWith("/")
                  ? yield* getProjectContext()
                  : "";
            const freshModelContextWindow =
              knownModelWindow ??
              (reuseTelemetry ? turnContext.previousUsage?.maxTokens : undefined);
            const freshBudget = handoffBudget({
              tokenCap,
              modelContextWindow: freshModelContextWindow,
              userText: [freshProjectContext, restartNote, freshMidTurnRecoveryNote, freshUserText]
                .filter((part) => part !== "")
                .join("\n\n"),
              attachments: message.attachments,
              providerThread: {
                ...activeLoadedProviderThread,
                contextUsage: null,
              },
              compactsNearLimit: false,
              nativeContextEstimate: 0,
            });
            if (freshBudget > currentBudget) {
              const allTurnStartHistory = yield* projectionStore.getTurnStartHistory(
                input.threadId,
              );
              const runStatuses = new Map(
                projection.runs.map((source) => [source.id, source.status]),
              );
              const buildProbeHandoff = (probe: {
                readonly strategy: Extract<
                  OrchestrationV2ContextHandoff["strategy"],
                  "delta_since_target_last_seen" | "full_thread_summary"
                >;
                readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
                readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
              }) => {
                const coverage = handoffCoverage({
                  threadId: projection.thread.id,
                  coveredRunOrdinals: probe.coveredRunOrdinals,
                  items: probe.items,
                });
                const selected = selectHistory({
                  messages: probe.items.flatMap((item) => {
                    const historical = historicalMessage(item);
                    return historical === null
                      ? []
                      : [
                          {
                            ...historical,
                            ...(item.runId === null
                              ? {}
                              : { runStatus: runStatuses.get(item.runId) }),
                          },
                        ];
                  }),
                  coverage,
                  budget: tokenCap,
                });
                return {
                  threadId: projection.thread.id,
                  coveredRunOrdinals: probe.coveredRunOrdinals,
                  strategy: probe.strategy,
                  summaryText: "",
                  history: {
                    messages: selected.messages,
                    coverage,
                    omittedItems: selected.omittedItems,
                    omittedItemIds: selected.omittedItemIds,
                  },
                };
              };
              const freshSummaryItems = filterSummaryHistoryItems(allTurnStartHistory);
              const freshSummaryProbe = buildProbeHandoff({
                strategy: "full_thread_summary",
                coveredRunOrdinals: { from: 1, to: Math.max(1, run.ordinal - 1) },
                items: freshSummaryItems,
              });
              // On a fresh native session, settled delivery history is cleared, so all
              // existing effective handoffs plus any prior undelivered failed/interrupted
              // runs on this provider thread become pending alongside the new summary.
              const freshMissedRuns = projection.runs.filter(
                (source) =>
                  source.ordinal < run.ordinal &&
                  source.providerThreadId === providerThread.id &&
                  (source.status === "failed" || source.status === "interrupted") &&
                  !deliveredAttemptIds.has(source.activeAttemptId),
              );
              const freshMissedRunIds = new Set(freshMissedRuns.map((source) => source.id));
              const freshMissedItems =
                freshMissedRunIds.size === 0
                  ? []
                  : allTurnStartHistory.filter(
                      (item) =>
                        item.runId !== null &&
                        freshMissedRunIds.has(item.runId) &&
                        historicalMessage(item) !== null,
                    );
              const freshRetryProbe =
                freshMissedItems.length === 0
                  ? []
                  : [
                      buildProbeHandoff({
                        strategy: "delta_since_target_last_seen",
                        coveredRunOrdinals: {
                          from: freshMissedRuns[0]!.ordinal,
                          to: freshMissedRuns.at(-1)!.ordinal,
                        },
                        items: freshMissedItems,
                      }),
                    ];
              const freshDeliveryPlan = planContextHandoffDelivery({
                pending: [freshSummaryProbe, ...effectiveHandoffs, ...freshRetryProbe],
                appThreadId: projection.thread.id,
                budget: freshBudget,
                alreadyDeliveredItemIds: new Set(),
              });
              if (!freshDeliveryPlan.exceedsBudget) {
                yield* Effect.logWarning(
                  "Provider handoff exceeded context budget on existing native session; rotating to a fresh native session",
                  {
                    driver: session.driver,
                    providerThreadId: providerThread.id,
                    previousNativeThreadId: turnContext.nativeThreadId,
                    runId,
                    reason: "handoff_budget_overflow",
                    currentBudget,
                    freshBudget,
                  },
                );
                const replacement = yield* replaceWithFreshNativeSession(freshSummaryItems);
                if (replacement === undefined) return;
                if (!(yield* isCurrentAttemptInStatus("starting"))) {
                  return;
                }
                activeLoadedProviderThread = replacement;
                preparedRetryHandoff = undefined;
                turnContext = yield* buildTurnContext(replacement);
              }
            }
          }
        }
      }

      const {
        sameNativeThread,
        keepsContextWindow,
        handoffUsage,
        wakeNeedsPrompt,
        userText,
        midTurnRecoveryNote,
        projectContext,
        deliveredItemIds,
        missedRuns,
        missedItems,
        nativeContextEstimate,
        modelContextWindow,
      } = turnContext;
      const now = yield* DateTime.now;
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...activeLoadedProviderThread,
        contextUsage: handoffUsage,
        id: providerThread.id,
        driver: session.driver,
        providerInstanceId: run.providerInstanceId,
        providerSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: providerThread.ownerNodeId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds: providerThread.handoffIds,
        forkedFrom: providerThread.forkedFrom,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      const runningRun: OrchestrationV2Run = {
        ...run,
        status: "running",
        startedAt: now,
      };
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
      };
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            providerSessionId,
          }),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: session.providerSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningProviderThread,
        },
        ...(nativeForkTransfer === undefined || runningProviderThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    providerThreadRef: runningProviderThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      const runningWrite = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        events,
      });
      if (!runningWrite.committed) {
        return;
      }
      const routableSubagents = projection.subagents.filter((subagent) =>
        RunExecutionService.canRouteRelatedSubagent(subagent.status),
      );
      const serverSettingsOption = yield* Effect.serviceOption(
        ServerSettings.ServerSettingsService,
      );
      const plannerOrchestratorContext =
        !noteContinuation &&
        wakeAttaches !== true &&
        !userText.trimStart().startsWith("/") &&
        !isExecutorChildThread(projection.thread) &&
        !isDirectorWorkerThread(projection.thread.id) &&
        !isDirectorPlannerThread(projection.thread.id) &&
        Option.isSome(serverSettingsOption)
          ? yield* serverSettingsOption.value.getSettings.pipe(
              Effect.map((settings) => {
                const effective = resolveEffectivePlannerExecutor(settings);
                if (effective === null) return "";
                return buildPlannerOrchestratorInstructions({
                  plannerLabel: run.modelSelection.model,
                  executorLabel: `${effective.executor.model} (${effective.executor.instanceId})`,
                  maxRoundsPerTurn: effective.maxRoundsPerTurn,
                });
              }),
              Effect.catch(() => Effect.succeed("")),
            )
          : "";
      // Replacing a native thread clears its usage, not the selected model's capacity.
      const budgetProviderThread = {
        ...runningProviderThread,
        contextUsage: handoffUsage,
      };
      const startWithHandoffs = (
        turnInput: Parameters<typeof session.startTurn>[0],
        compact = false,
      ) =>
        Effect.gen(function* () {
          // A failed turn/start can leave the requested turn absent from
          // native history even when its preceding handoff was injected.
          const retryHandoff =
            preparedRetryHandoff ??
            (missedItems.length === 0
              ? []
              : [
                  yield* contextHandoffService.prepareProviderHandoff({
                    threadId: projection.thread.id,
                    targetRunId: run.id,
                    transferId: null,
                    fromProviderThreadIds: [providerThread.id],
                    toProviderThreadId: providerThread.id,
                    fromProviderInstanceId: run.providerInstanceId,
                    toProviderInstanceId: run.providerInstanceId,
                    coveredRunOrdinals: {
                      from: missedRuns[0]!.ordinal,
                      to: missedRuns.at(-1)!.ordinal,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: missedItems,
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ]);
          const delivery = yield* deliverContextHandoffs({
            handoffs: [...effectiveHandoffs, ...retryHandoff],
            deferInline: compact,
            providerThread: runningProviderThread,
            budget: Effect.gen(function* () {
              return handoffBudget({
                tokenCap,
                modelContextWindow,
                // The notes and the project context are sent with the user text, so they
                // spend the same allowance.
                userText: [projectContext, restartNote, midTurnRecoveryNote, userText]
                  .filter((part) => part !== "")
                  .join("\n\n"),
                attachments: message.attachments,
                providerThread: budgetProviderThread,
                compactsNearLimit: sameNativeThread && keepsContextWindow,
                nativeContextEstimate:
                  budgetProviderThread.contextUsage?.usedTokens === undefined
                    ? yield* nativeContextEstimate
                    : 0,
              });
            }),
            alreadyDeliveredItemIds: deliveredItemIds,
            ...(session.injectHistory === undefined
              ? {}
              : {
                  inject: (history: ProviderAdapterV2HistoricalContext) =>
                    session.injectHistory!({
                      providerThread: runningProviderThread,
                      ...history,
                    }),
                }),
            persist: (handoff) =>
              Effect.gen(function* () {
                const updatedAt = yield* DateTime.now;
                yield* eventSink.write({
                  events: [
                    {
                      id: yield* idAllocator.allocate.event({
                        threadId: projection.thread.id,
                      }),
                      type: "context-handoff.updated",
                      threadId: projection.thread.id,
                      runId: run.id,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: updatedAt,
                      payload: { ...handoff, updatedAt },
                    },
                  ],
                });
              }),
          });
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
          const start = compact ? session.compactThread! : session.startTurn;
          const context = [
            projectContext,
            plannerOrchestratorContext,
            delivery.context,
            restartNote,
            midTurnRecoveryNote,
          ]
            .filter((part) => part !== "")
            .join("\n\n");
          // A note continuation has no turn to resume; its text is the prompt.
          const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
          yield* start({
            ...(noteContinuation ? promptedInput : turnInput),
            message: {
              ...turnInput.message,
              text: context === "" ? userText : `${context}\n\nUser message:\n${userText}`,
            },
          });
          // The provider already accepted the turn. A stale pending marker
          // can force a fresh thread later, but must not stop live ingestion.
          yield* delivery.delivered.pipe(
            Effect.catchCause(() =>
              Effect.logWarning("Failed to record accepted context handoff delivery", {
                runId: run.id,
                deliveryStatus: "pending",
              }),
            ),
          );
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderAdapterTurnStartError"
              ? cause
              : new ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId: run.id,
                  cause,
                }),
          ),
        );
      // An attached wake sends no prompt, so anything "delivered" with it would be recorded as
      // delivered and never reach the agent. It stays pending for the next real turn.
      const deliverySession =
        wakeAttaches === true ||
        (effectiveHandoffs.length === 0 &&
          missedItems.length === 0 &&
          restartNote === "" &&
          projectContext === "" &&
          !noteContinuation)
          ? session
          : makeDeliverySession(session, startWithHandoffs);
      yield* runExecution.startRootRun({
        commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
        appThread: projection.thread,
        providerSessionId,
        session: deliverySession,
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        providerThread: runningProviderThread,
        attempt: runningAttempt,
        attemptId: attempt.id,
        loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
        ),
        providerTurnOrdinal:
          Math.max(
            0,
            ...projection.providerTurns
              .filter((turn) => turn.providerThreadId === providerThread.id)
              .map((turn) => turn.ordinal),
          ) + 1,
        ...(startsFreshNativeSession ? { startsFreshNativeSession: true } : {}),
        // Commands can end quietly, a restart continuation may find its turn already done, and
        // delegated completions settle through their own delivery cohort.
        answerRequired:
          isWake ||
          isWakeRetryMessageId(message.id) ||
          (session.reportsEveryAnswer === true &&
            !projectedText.trimStart().startsWith("/") &&
            run.restartContinuationOfRunId === undefined &&
            message.delegatedCompletion === undefined),
        shouldStartProviderTurn: runControls.shouldStartProviderTurn,
        shouldFinalizeRun: runControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
        stopSession: makeStopSession(providerSessionId),
        message: {
          messageId: message.id,
          text: userText,
          attachments: message.attachments,
          createdBy: message.createdBy,
          // "provider" tells the adapter to drain a wake instead of sending the text.
          creationSource: wakeNeedsPrompt ? "server" : message.creationSource,
          ...(restricted ? { requiresWakeProof: true } : {}),
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
      });
    });

    return ProviderTurnStartServiceV2.of({
      start: (input) =>
        start(input).pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    });
  }),
);
