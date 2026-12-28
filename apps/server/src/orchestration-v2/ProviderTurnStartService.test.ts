import { expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import { AcpRequestError } from "effect-acp/errors";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import {
  CheckpointScopeId,
  ContextHandoffId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  ProjectId,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAuthService from "../provider/Services/ProviderAuthService.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS } from "./EventPayloadBounds.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderAdapterEventStreamError } from "./ProviderAdapter.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

it("does not commit running state when inherited background routing cannot be read", async () => {
  const threadId = ThreadId.make("thread_provider_turn_start_projection_failure");
  const runId = RunId.make("run_provider_turn_start_projection_failure");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_projection_failure");
  const rootNodeId = NodeId.make("node_provider_turn_start_projection_failure");
  const providerThreadId = ProviderThreadId.make(
    "provider_thread_provider_turn_start_projection_failure",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider_session_provider_turn_start_projection_failure",
  );
  const messageId = MessageId.make("message_provider_turn_start_projection_failure");
  const checkpointScopeId = CheckpointScopeId.make(
    "checkpoint_scope_provider_turn_start_projection_failure",
  );
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_projection_failure"),
      branch: "feature/restore",
      worktreePath: "/tmp/missing-provider-turn-start-worktree",
    },
    runs: [
      {
        id: runId,
        status: "starting",
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 2,
      },
    ],
    nodes: [{ id: rootNodeId, checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [{ id: providerThreadId, providerSessionId }],
    messages: [{ id: messageId, text: "Continue", attachments: [] }],
    checkpointScopes: [{ id: checkpointScopeId }],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  let projectionReadCount = 0;
  const writeIfRunCurrent = vi.fn(() =>
    Effect.succeed({ committed: true, storedEvents: [] } as never),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const pruneWorktrees = vi.fn(() => Effect.void);
  const createWorktree = vi.fn(() => Effect.succeed({} as never));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        Layer.succeed(FileSystem.FileSystem, { exists: () => Effect.succeed(false) } as never),
        Layer.mock(GitWorkflow.GitWorkflowService)({ pruneWorktrees, createWorktree }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              Option.some({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getTurnStartContext: () => {
            projectionReadCount += 1;
            return Effect.succeed({
              ...projection,
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (!["/compact", "/clear"].includes(m.text.trim().toLowerCase()) ||
                    m.attachments.length > 0),
              ),
            });
          },
          getRuntimeRecoveryProjection: () => {
            projectionReadCount += 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: "simulated inherited-background projection failure",
              }),
            );
          },
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
  );

  await Effect.gen(function* () {
    const error = yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2)
      .start({ threadId, runId })
      .pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(projectionReadCount).toBe(2);
    expect(pruneWorktrees).toHaveBeenCalledWith({ cwd: "/tmp/provider-turn-start-project" });
    expect(createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/provider-turn-start-project",
      refName: "feature/restore",
      path: "/tmp/missing-provider-turn-start-worktree",
    });
    expect(writeIfRunCurrent).not.toHaveBeenCalled();
    expect(startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

it("settles a paid turn that would pass the day's limit, with the reason on the thread", async () => {
  const threadId = ThreadId.make("thread_paid_limit");
  const runId = RunId.make("run_paid_limit");
  const attemptId = RunAttemptId.make("attempt_paid_limit");
  const rootNodeId = NodeId.make("node_paid_limit");
  const providerThreadId = ProviderThreadId.make("provider_thread_paid_limit");
  const providerSessionId = ProviderSessionId.make("provider_session_paid_limit");
  const messageId = MessageId.make("message_paid_limit");
  const checkpointScopeId = CheckpointScopeId.make("scope_paid_limit");
  const instanceId = ProviderInstanceId.make("cheaperinference");
  const now = DateTime.makeUnsafe("2026-10-22T12:00:00Z");
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_paid_limit"),
      branch: null,
      worktreePath: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "deepseek-v4.1-flash" },
        providerThreadId,
        userMessageId: messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "starting",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/paid-limit",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const writeIfRunCurrent = vi.fn(({ events: incoming, expectedStatus }) =>
    Effect.sync(() => {
      expect(expectedStatus).toBe("starting");
      events.push(...incoming);
      return { committed: true, storedEvents: [] } as never;
    }),
  );
  const open = vi.fn(() => Effect.die("A refused turn must not open a provider session."));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        FileSystem.layerNoop({}),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getTurnStartContext: () => Effect.succeed({ ...projection, hasConversation: true }),
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({ ...projection, hasConversation: true }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({}),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
    // The gate reads the routing service from the turn's own context rather than declaring it as
    // a requirement, so the mock has to stay in the output too.
    Layer.provideMerge(
      Layer.mock(RoutingService.RoutingService)({
        admitTurn: () =>
          Effect.succeed({
            title: "Daily paid limit reached",
            message: "Paid turns have used $5.00 of the $5.00 daily limit.",
          }),
      }),
    ),
  );

  await Effect.gen(function* () {
    yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    expect(open).not.toHaveBeenCalled();
    const item = events.find((event) => event.type === "turn-item.updated")?.payload as {
      readonly title?: string;
      readonly failure?: { readonly code?: string | null };
    };
    expect(item.title).toBe("Daily paid limit reached");
    expect(item.failure?.code).toBe("paid_spend_limit");
    expect(events.find((event) => event.type === "run.updated")?.payload).toMatchObject({
      status: "failed",
    });
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly compactionRecovery?:
    | "success"
    | "failure"
    | "cancel"
    | "crash"
    | "unrelated"
    | "oversized"
    | "rewrite"
    | "oversizeTwice"
    | "rewriteDropsId";
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  /** Opens the session, then fails loading its provider thread. */
  readonly ensureThreadFailure?: unknown;
  /**
   * Resumes a thread that has a native ref: resume fails, the fresh-thread
   * fallback succeeds, then reading history for its handoff fails.
   */
  readonly historyReadFailureAfterFallback?: unknown;
  readonly interruptOpen?: boolean;
  /** Overrides the id of the run's user message. */
  readonly messageId?: string;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  /** The session manager fails when a cleared session is detached. */
  readonly detachFailure?: unknown;
  /**
   * The run is the first one after a completed `/clear`: an earlier question on an old provider
   * thread, the `/clear` run on the fresh provider thread, then this run.
   */
  readonly afterClear?: boolean;
  /** An earlier run left a command going in this provider thread's process. */
  readonly commandStillRunning?: boolean;
  /** Attachments on the run's user message. */
  readonly messageAttachments?: OrchestrationV2ThreadProjection["messages"][number]["attachments"];
}) {
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make(input.messageId ?? "message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: newInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: input.messageAttachments ?? [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      branch: null,
      worktreePath: null,
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const clearedRunId = RunId.make("run-before-clear");
  const clearRunId = RunId.make("run-clear");
  const clearMessageId = MessageId.make("message-clear");
  const questionMessageId = MessageId.make("message-before-clear");
  const sessionBeforeClearId = ProviderThreadId.make("provider-thread-before-clear");
  if (input.afterClear === true) {
    const questionRun = {
      ...run,
      id: clearedRunId,
      ordinal: 1,
      status: "completed" as const,
      providerThreadId: sessionBeforeClearId,
      userMessageId: questionMessageId,
      completedAt: now,
    };
    const clearRun = {
      ...run,
      id: clearRunId,
      ordinal: 2,
      status: "completed" as const,
      userMessageId: clearMessageId,
      completedAt: now,
    };
    projection = {
      ...projection,
      runs: [questionRun, clearRun, { ...run, ordinal: 3 }],
      providerThreads: [
        {
          ...providerThread,
          id: sessionBeforeClearId,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "native-before-clear",
            strength: "strong" as const,
          },
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          status: "idle",
        },
        { ...providerThread, firstRunOrdinal: 2, lastRunOrdinal: 3 },
      ],
      messages: [
        { ...message, id: questionMessageId, runId: clearedRunId, text: "Fix the login bug" },
        { ...message, id: clearMessageId, runId: clearRunId, text: "/clear" },
        message,
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  if (input.compactionRecovery) {
    const priorRunId = RunId.make("missing-native-compact");
    const priorMessageId = MessageId.make("missing-native-message");
    const priorAttemptId = RunAttemptId.make("missing-native-attempt");
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((p) =>
        p.id === providerThreadId
          ? {
              ...p,
              nativeThreadRef: {
                driver: p.driver,
                nativeId: "missing-native-session",
                strength: "strong" as const,
              },
            }
          : p,
      ),
    };
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: priorRunId,
          ordinal: 1,
          status: "failed",
          userMessageId: priorMessageId,
          activeAttemptId: priorAttemptId,
        },
        ...projection.runs,
      ],
    };
    projection = {
      ...projection,
      messages: [
        { ...message, id: priorMessageId, runId: priorRunId, text: "/compact" },
        {
          ...message,
          id: MessageId.make("original-permissions"),
          runId: priorRunId,
          text: "Do not send again: unknown outcome receipt 123; /private/backlog-progress.md",
        },
        ...projection.messages,
      ],
    };
    projection = {
      ...projection,
      attempts: [
        {
          ...projection.attempts[0]!,
          id: priorAttemptId,
          runId: priorRunId,
          nativeThreadId: "missing-native-session",
        },
        ...projection.attempts,
      ],
    };
    projection = {
      ...projection,
      turnItems: [
        {
          id: TurnItemId.make("missing-error"),
          threadId,
          runId: priorRunId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          title: "Provider error",
          failure: {
            class: "provider_error",
            code: null,
            retryable: null,
            message:
              input.compactionRecovery === "unrelated"
                ? "Network error"
                : "No conversation found with session ID: missing-native-session",
          },
        },
      ] as OrchestrationV2ThreadProjection["turnItems"],
    };
  }
  if (input.compactionRecovery === "oversized") {
    projection = {
      ...projection,
      messages: [
        ...projection.messages,
        {
          ...message,
          id: MessageId.make("oversized-source"),
          role: "assistant",
          text: "x".repeat(2 * 1024 * 1024),
        },
      ],
    };
  }
  if (input.commandStillRunning) {
    projection = {
      ...projection,
      turnItems: [
        {
          id: TurnItemId.make("command-left-running"),
          threadId,
          runId: RunId.make("earlier-run"),
          providerThreadId,
          type: "command_execution",
          status: "running",
        },
      ] as unknown as OrchestrationV2ThreadProjection["turnItems"],
    };
  }
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const resumeThread = vi.fn(() =>
    Effect.fail(
      new ProviderAdapterEventStreamError({
        driver: providerThread.driver,
        providerSessionId,
        cause: "native thread is gone",
      }),
    ),
  );
  const resumeFallbackSession = {
    driver: providerThread.driver,
    resumeThread,
    ensureThread: () => Effect.succeed(providerThread),
  };
  const facts = "Do not send again: unknown outcome receipt 123; /private/backlog-progress.md";
  const bigSummary = `${facts} ${"filler ".repeat(1000)}`;
  const modelUsage = (model: string, requested: boolean, inputTokens: number, costUsd: number) => ({
    model,
    requested,
    inputTokens,
    outputTokens: 20,
    cachedInputTokens: 5,
    cacheCreationTokens: 0,
    reportedCostUsd: costUsd,
  });
  const summarizeForCompaction = vi.fn((_input?: { readonly text: string }) =>
    Effect.gen(function* () {
      expect(
        projection.providerThreads.find((p) => p.id === providerThreadId)?.nativeThreadRef
          ?.nativeId,
      ).toBe("missing-native-session");
      if (input.compactionRecovery === "failure")
        return yield* new ProviderAdapterEventStreamError({
          driver: providerThread.driver,
          providerSessionId,
          cause: "Summary unavailable",
        });
      if (input.compactionRecovery === "cancel") interruptRun();
      if (input.compactionRecovery === "crash") return yield* Effect.die("worker crashed");
      const isRewrite = _input?.text.includes("Shortening request") === true;
      const text =
        input.compactionRecovery === "oversizeTwice" ||
        (!isRewrite &&
          (input.compactionRecovery === "rewrite" || input.compactionRecovery === "rewriteDropsId"))
          ? bigSummary
          : input.compactionRecovery === "rewriteDropsId"
            ? "Do not send again: unknown outcome receipt 123"
            : facts;
      return {
        text,
        nativeThreadId: isRewrite ? "rewritten-native-session" : "compacted-native-session",
        usage: {
          requestedModel: "test-model",
          attribution: "per_model" as const,
          reportedModels: ["test-model", "test-aux-model"],
          unrequestedModels: ["test-aux-model"],
          models: [
            modelUsage("test-model", true, 100, 0.01),
            modelUsage("test-aux-model", false, 50, 0.002),
          ],
          inputTokens: 150,
          outputTokens: 40,
          cachedInputTokens: 10,
          cacheCreationTokens: 0,
          reportedCostUsd: 0.012,
        },
      };
    }),
  );
  const open = vi.fn(() =>
    input.compactionRecovery
      ? Effect.succeed({
          driver: providerThread.driver,
          summarizeForCompaction,
          resumeThread,
          ensureThread,
        } as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread, resumeThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : Effect.die("A local command must not open a native session."),
  );
  const renewTokenForOwner = vi.fn((_input: { readonly runId: RunId }) => Effect.void);
  const startRootRun = vi.fn(() => Effect.die("A local command must not start a native turn."));
  const tryHandlePromptCommand = vi.fn(() =>
    input.compactionRecovery
      ? Effect.succeed(false)
      : input.logoutFailure === undefined
        ? Effect.succeed(true)
        : Effect.fail(
            new ProviderSetupError({
              instanceId: oldInstanceId,
              operation: "logout",
              detail: input.logoutFailure,
            }),
          ),
  );
  const writeIfRunCurrent = vi.fn(({ events: incoming, activeAttemptId, expectedStatus }) =>
    "writeFailure" in input
      ? Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: incoming.length,
            cause: input.writeFailure,
          }),
        )
      : Effect.sync(() => {
          const current = projection.runs.find((candidate) => candidate.id === runId);
          const committed =
            current !== undefined &&
            current.activeAttemptId === activeAttemptId &&
            current.status === expectedStatus;
          if (committed) {
            for (const event of incoming) {
              expect(isDomainEvent(event)).toBe(true);
              events.push(event);
              projection = ProjectionStore.applyToProjection(projection, event);
            }
          }
          return { committed, storedEvents: [] };
        }),
  );
  const detach = vi.fn(() =>
    "detachFailure" in input ? Effect.fail(input.detachFailure as never) : Effect.void,
  );
  const prepareClearHandoff = vi.fn((request: { readonly createdAt: DateTime.Utc }) =>
    Effect.succeed({
      id: ContextHandoffId.make("handoff-after-clear"),
      transferId: null,
      threadId,
      targetRunId: runId,
      fromProviderThreadIds: [sessionBeforeClearId],
      toProviderThreadId: providerThreadId,
      coveredRunOrdinals: { from: 2, to: 2 },
      strategy: "manual_context" as const,
      status: "ready" as const,
      summaryMessageId: null,
      summaryText: "Provider context handoff after /clear.\n\nFix the login bug",
      history: {
        messages: [],
        coverage: "Provider context handoff after /clear.",
        omittedItems: 0,
      },
      createdByProviderInstanceId: null,
      createdAt: request.createdAt,
      updatedAt: request.createdAt,
    }),
  );
  const getTurnStartHistory = vi.fn((_threadId: ThreadId, _runIds?: ReadonlyArray<RunId>) =>
    input.afterClear === true
      ? Effect.succeed([] as never)
      : Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.historyReadFailureAfterFallback,
          }),
        ),
  );
  const write = vi.fn(({ events: incoming }: { readonly events: ReadonlyArray<unknown> }) =>
    Effect.sync(() => {
      for (const event of incoming) {
        expect(isDomainEvent(event)).toBe(true);
        events.push(event as OrchestrationV2DomainEvent);
        projection = ProjectionStore.applyToProjection(
          projection,
          event as OrchestrationV2DomainEvent,
        );
      }
      return { storedEvents: [] } as never;
    }),
  );
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff: () => Effect.die("history read must fail first"),
          prepareClearHandoff: prepareClearHandoff as never,
        }),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent, write: write as never }),
        IdAllocator.layer,
        FileSystem.layerNoop({}),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadProjection: () => Effect.succeed(projection),
          getTurnStartContext: () =>
            Effect.succeed({
              ...projection,
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (!["/compact", "/clear"].includes(m.text.trim().toLowerCase()) ||
                    m.attachments.length > 0),
              ),
            }),
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (!["/compact", "/clear"].includes(m.text.trim().toLowerCase()) ||
                    m.attachments.length > 0),
              ),
            }),
          getTurnStartHistory: getTurnStartHistory as never,
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          detach,
          renewTokenForOwner,
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () => Effect.succeed({} as never),
        }),
      ),
    ),
  );
  return {
    open,
    renewTokenForOwner,
    runId,
    summarizeForCompaction,
    detach,
    ensureThread,
    prepareClearHandoff,
    getTurnStartHistory,
    sessionBeforeClearId,
    clearedRunId,
    providerSessionId,
    providerThreadId,
    threadId,
    resumeThread,
    writeIfRunCurrent,
    startRootRun,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect("offers to renew the token before opening the session, not after", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      historyReadFailureAfterFallback: new Error("stop here"),
    });

    yield* Effect.exit(harness.start);

    expect(harness.renewTokenForOwner).toHaveBeenCalledOnce();
    expect(harness.renewTokenForOwner.mock.calls[0]?.[0]).toMatchObject({
      threadId: harness.threadId,
      providerSessionId: harness.providerSessionId,
      runId: harness.runId,
      nativeThreadId: "native-resume-thread",
    });
    expect(harness.renewTokenForOwner.mock.invocationCallOrder[0]).toBeLessThan(
      harness.open.mock.invocationCallOrder[0]!,
    );
  }),
);

effectIt.effect("keeps the session while an earlier run's command is still going in it", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      historyReadFailureAfterFallback: new Error("stop here"),
      commandStillRunning: true,
    });

    yield* Effect.exit(harness.start);

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.renewTokenForOwner).not.toHaveBeenCalled();
  }),
);

effectIt.effect("terminalizes a starting run when its provider session cannot open", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("DESCRIPTION is not valid ACP JSON"),
    });

    yield* harness.start;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        activeAttemptId: harness.attemptId,
        expectedStatus: "starting",
      }),
    );
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "DESCRIPTION is not valid ACP JSON",
        },
      },
    ]);
  }),
);

effectIt.effect("leaves the run starting when a session-open failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect(
  "terminalizes immediately on unavailable-model invalid-params session-open failures even when willRetry is true",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new Error("Failed to open antigravity provider session", {
          cause: AcpRequestError.invalidParams(
            "Antigravity model 'gemini-4-argon' is unavailable for this Google account. Select an available model.",
          ),
        }),
      });

      yield* harness.startWithRetry;

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    }),
);

effectIt.effect(
  "terminalizes immediately on missing-workspace session-open failures even when willRetry is true",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new ProviderWorkspaceMissingError({
          threadId: "thread-missing-cwd",
          cwd: "/tmp/does-not-exist",
        }),
      });

      yield* harness.startWithRetry;

      expect(harness.open).toHaveBeenCalledOnce();
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.projection().runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    }),
);

effectIt.effect("keeps a session-open failure retryable when terminal persistence fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      writeFailure: new Error("database unavailable"),
    });

    const error = yield* harness.start.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("does not terminalize a provider-session open interruption", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", interruptOpen: true });

    const exit = yield* Effect.exit(harness.start);

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("does not overwrite a run interrupted while its provider session opens", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      interruptRunBeforeOpenFailure: true,
    });

    yield* harness.start;

    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)?.status).toBe("interrupted");
    expect(projection.attempts[0]?.status).toBe("pending");
    expect(projection.nodes[0]?.status).toBe("pending");
    expect(projection.turnItems).toEqual([]);
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("fails a starting run when its last start attempt cannot load the thread", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("Pi RPC read failed: pi process exited with code 1."),
    });

    yield* harness.start;

    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider turn failed to start",
        failure: {
          class: "provider_error",
          message: "Pi RPC read failed: pi process exited with code 1.",
        },
      },
    ]);
  }),
);

effectIt.effect("leaves the run starting when a thread-load failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect("keeps a thread-load failure retryable when terminal persistence fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
      writeFailure: new Error("database unavailable"),
    });

    const error = yield* harness.start.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect(
  "keeps a store failure after the provider loaded the thread typed and retryable",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        historyReadFailureAfterFallback: new Error("database unavailable"),
      });

      const error = yield* harness.start.pipe(Effect.flip);

      // The provider succeeded; the failing stage is the projection read, so
      // the run is not failed as a provider error on the last attempt.
      expect(error._tag).toBe("ProviderTurnStartError");
      expect((error.cause as { _tag?: string } | undefined)?._tag).toBe("ProjectionStoreReadError");
      expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.events).toEqual([]);
    }),
);

effectIt.effect.each([
  { messageId: "message:prompt-too-long-recovery:fresh:run-1", resumed: 0 },
  { messageId: "message:prompt-too-long-recovery:retry:run-1", resumed: 1 },
  { messageId: "message:unsupported-history-recovery:run-1", resumed: 0 },
])(
  "resumes the native session unless a fresh one was requested ($messageId)",
  ({ messageId, resumed }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        messageId,
        historyReadFailureAfterFallback: new Error("database unavailable"),
      });

      const error = yield* harness.start.pipe(Effect.flip);

      // Both end in the fresh-session fallback; only the recovery's fresh step skips the resume.
      expect((error.cause as { _tag?: string } | undefined)?._tag).toBe("ProjectionStoreReadError");
      expect(harness.resumeThread).toHaveBeenCalledTimes(resumed);
    }),
);

effectIt.effect("does not overwrite a run interrupted while its thread loads", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
      interruptRunBeforeOpenFailure: true,
    });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("interrupted");
    expect(harness.projection().turnItems).toEqual([]);
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect(
  "signs out the existing native provider before opening the newly selected provider",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Provider signed out",
          output: "Provider signed out",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
    }),
);

effectIt.effect("persists a failed sign-out without starting a provider turn", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/logout",
      logoutFailure: "Could not stop all sessions for this provider. Try again.",
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider sign-out failed",
        failure: {
          class: "permission_error",
          message: "Could not stop all sessions for this provider. Try again.",
        },
      },
    ]);
  }),
);

for (const previousMessages of [[], ["/compact", " /COMPACT "]]) {
  effectIt.effect(
    `rejects compaction without conversation context after ${previousMessages.length} prior compactions`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({ text: "/compact", previousMessages });

        yield* harness.start;

        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            failure: {
              class: "validation_error",
              message: "Start a conversation before compacting this thread.",
            },
          },
        ]);
      }),
  );
}

effectIt.effect(
  "settles /clear locally: marker in the timeline, session detached, no model turn",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/clear", previousMessages: ["Hello"] });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.detach).toHaveBeenCalledExactlyOnceWith({
        providerSessionId: harness.providerSessionId,
        threadId: harness.threadId,
        detail: "Context cleared.",
      });
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Context cleared — the next message starts a fresh session",
          output: "Context cleared — the next message starts a fresh session",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
      // The provider thread the next message uses has no native session to resume.
      expect(
        projection.providerThreads.find((thread) => thread.id === harness.providerThreadId),
      ).toMatchObject({ nativeThreadRef: null });
    }),
);

effectIt.effect("still clears when the provider session cannot be detached", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/clear",
      previousMessages: ["Hello"],
      detachFailure: new Error("session already gone"),
    });

    yield* harness.start;

    expect(harness.detach).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("completed");
    expect(harness.projection().turnItems).toMatchObject([{ type: "command_execution" }]);
  }),
);

effectIt.effect("treats /clear with an attachment as a normal message", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/clear",
      messageAttachments: [
        { type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
      ],
      ensureThreadFailure: new Error("reached the provider"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.detach).not.toHaveBeenCalled();
    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.projection().turnItems).toEqual([]);
  }),
);

effectIt.effect(
  "starts the first message after /clear on a new provider session with only the short handoff",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Now fix the signup bug",
        afterClear: true,
        ensureThreadFailure: new Error("stop after the thread is requested"),
      });

      const first = yield* harness.startWithRetry.pipe(Effect.flip);
      const retry = yield* harness.startWithRetry.pipe(Effect.flip);

      expect(first._tag).toBe("ProviderTurnStartError");
      expect(retry._tag).toBe("ProviderTurnStartError");
      // A new native session, never a resume of the one before the clear.
      expect(harness.ensureThread).toHaveBeenCalledTimes(2);
      expect(harness.resumeThread).not.toHaveBeenCalled();
      // Only the runs before the clear were read, never this run or the /clear run.
      expect(harness.getTurnStartHistory).toHaveBeenCalledExactlyOnceWith(harness.threadId, [
        harness.clearedRunId,
      ]);
      expect(harness.prepareClearHandoff).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          clearRunOrdinal: 2,
          fromProviderThreadIds: [harness.sessionBeforeClearId],
          toProviderThreadId: harness.providerThreadId,
        }),
      );
      // The handoff is stored once, so a retried start does not add a second one.
      expect(
        harness.events.filter((event) => event.type === "context-handoff.updated"),
      ).toHaveLength(1);
      expect(harness.projection().contextHandoffs).toHaveLength(1);
    }),
);

effectIt.effect("does not add a clear handoff to a thread that was never cleared", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("stop after the thread is requested"),
    });

    yield* harness.startWithRetry.pipe(Effect.flip);

    expect(harness.prepareClearHandoff).not.toHaveBeenCalled();
    expect(harness.projection().contextHandoffs).toEqual([]);
  }),
);

for (const outcome of [
  "success",
  "failure",
  "cancel",
  "crash",
  "unrelated",
  "oversized",
] as const) {
  effectIt.effect(`missing-session compaction recovery: ${outcome}`, () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/compact", compactionRecovery: outcome });
      const original = harness.projection();
      yield* Effect.exit(harness.start);
      const current = harness.projection();
      expect(current.messages).toEqual(original.messages);
      expect(current.turnItems.find((i) => i.id === original.turnItems[0]!.id)).toEqual(
        original.turnItems[0],
      );
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.summarizeForCompaction).toHaveBeenCalledTimes(
        ["unrelated", "oversized"].includes(outcome) ? 0 : 1,
      );
      const recovered = current.turnItems.find((i) => i.type === "compaction");
      expect(recovered !== undefined).toBe(outcome === "success");
      expect(
        current.providerThreads.find((p) => p.id === harness.providerThreadId)?.nativeThreadRef
          ?.nativeId,
      ).toBe(outcome === "success" ? "compacted-native-session" : "missing-native-session");
      if (outcome === "success") {
        const receipt = current.turnItems.find(
          (i) => i.type === "system_notice" && i.title === "Compaction model usage",
        );
        // @effect-diagnostics-next-line preferSchemaOverJson:off - predates the integration line; kept as is.
        expect(receipt?.type === "system_notice" && JSON.parse(receipt.message).inputTokens).toBe(
          150,
        );
        const commit = harness.writeIfRunCurrent.mock.calls.at(-1)![0];
        expect(
          commit.events.some(
            (e: OrchestrationV2DomainEvent) => e.type === "context-handoff.updated",
          ),
        ).toBe(true);
        expect(
          commit.events.some(
            (e: OrchestrationV2DomainEvent) => e.type === "provider-thread.updated",
          ),
        ).toBe(true);
        expect(
          commit.events.some(
            (e: OrchestrationV2DomainEvent) =>
              e.type === "run.updated" && e.payload.status === "completed",
          ),
        ).toBe(true);
      }
      if (outcome === "crash") {
        yield* harness.start;
        expect(harness.summarizeForCompaction).toHaveBeenCalledTimes(1);
        expect(harness.projection().turnItems.some((i) => i.type === "compaction")).toBe(false);
      }
    }),
  );
}

const usageItems = (
  turnItems: ReadonlyArray<{ type: string; title?: string | null; message?: string }>,
) =>
  turnItems
    .filter((i) => i.type === "system_notice" && i.title?.startsWith("Compaction model usage"))
    .map((i) => ({ title: i.title, body: JSON.parse(i.message!) }));

effectIt.effect(
  "an oversize summary is rewritten once and the rewrite becomes the checkpoint",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/compact", compactionRecovery: "rewrite" });
      yield* Effect.exit(harness.start);
      const current = harness.projection();
      expect(harness.summarizeForCompaction).toHaveBeenCalledTimes(2);
      expect(
        current.providerThreads.find((p) => p.id === harness.providerThreadId)?.nativeThreadRef
          ?.nativeId,
      ).toBe("rewritten-native-session");
      const receipts = usageItems(current.turnItems);
      const calls = receipts.filter((r) => r.body.purpose !== "compaction_total");
      expect(
        calls.map((r) => [r.body.purpose, r.body.round, r.body.part, r.body.queryStatus]),
      ).toEqual([
        ["compaction_summary", 1, 1, "completed"],
        ["compaction_shorten", 1, 1, "completed"],
      ]);
      // Both models are shown, the auxiliary one as not requested; totals are the sum.
      expect(calls[0]!.body.unrequestedModels).toEqual(["test-aux-model"]);
      const total = receipts.find((r) => r.body.purpose === "compaction_total")!.body;
      expect(total.queries).toBe(2);
      expect(total.outcome).toBe("queries_completed");
      expect(total.note).toContain("committed");
      expect(total.unrequestedModels).toEqual(["test-aux-model"]);
      expect(total.models.map((m: { model: string; calls: number }) => [m.model, m.calls])).toEqual(
        [
          ["test-model", 2],
          ["test-aux-model", 2],
        ],
      );
      expect(total.reportedCostUsd).toBeCloseTo(0.024, 9);
      const recovered = current.turnItems.find((i) => i.type === "compaction");
      expect(recovered?.type === "compaction" && recovered.summary).toContain("2 model queries");
      expect(recovered?.type === "compaction" && recovered.summary).toContain(
        "1 of them size rewrites",
      );
    }),
);

for (const outcome of ["oversizeTwice", "rewriteDropsId"] as const) {
  effectIt.effect(
    `a rewrite that is still oversize or drops an ID leaves history unchanged: ${outcome}`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({ text: "/compact", compactionRecovery: outcome });
        const original = harness.projection();
        yield* Effect.exit(harness.start);
        const current = harness.projection();
        // One summary plus at most one rewrite, never a second rewrite.
        expect(harness.summarizeForCompaction).toHaveBeenCalledTimes(2);
        expect(current.messages).toEqual(original.messages);
        expect(current.turnItems.some((i) => i.type === "compaction")).toBe(false);
        expect(current.contextHandoffs).toEqual(original.contextHandoffs);
        expect(
          current.providerThreads.find((p) => p.id === harness.providerThreadId)?.nativeThreadRef
            ?.nativeId,
        ).toBe("missing-native-session");
        expect(harness.startRootRun).not.toHaveBeenCalled();
        const total = usageItems(current.turnItems).find(
          (r) => r.body.purpose === "compaction_total",
        )!;
        expect(total.body.outcome).toBe("queries_failed");
        expect(total.body.queries).toBe(2);
        const failure = current.turnItems.findLast((i) => i.type === "error");
        expect(failure?.type === "error" && failure.failure.message).toContain("unchanged");
      }),
  );
}

function makeSettledHandoffCoverageHarness(input: {
  readonly scenario: "missing-session-compaction" | "retry-handoff-budget";
}) {
  const now = DateTime.makeUnsafe("2026-12-14T12:00:00Z");
  const threadId = ThreadId.make(`thread-settled-coverage-${input.scenario}`);
  const instanceId = ProviderInstanceId.make("codex-personal");
  const providerThreadId = ProviderThreadId.make(`provider-thread-${input.scenario}`);
  const providerSessionId = ProviderSessionId.make(`provider-session-${input.scenario}`);
  const initialNativeId =
    input.scenario === "missing-session-compaction"
      ? "missing-native-session"
      : "native-thread-budget";

  const makeRun = (
    ordinal: number,
    status: "completed" | "failed" | "interrupted" | "starting",
    text: string,
    nativeThreadId?: string,
  ) => {
    const runId = RunId.make(`run-${input.scenario}-${ordinal}`);
    const rootNodeId = NodeId.make(`root-${input.scenario}-${ordinal}`);
    const attemptId = RunAttemptId.make(`attempt-${input.scenario}-${ordinal}`);
    const messageId = MessageId.make(`message-${input.scenario}-${ordinal}`);
    const checkpointScopeId = CheckpointScopeId.make(`scope-${input.scenario}-${ordinal}`);
    return {
      run: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId,
        userMessageId: messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status,
        requestedAt: now,
        startedAt: status === "starting" ? null : now,
        completedAt: status === "starting" ? null : now,
        checkpointId: null,
        contextHandoffId: null,
      } satisfies OrchestrationV2ThreadProjection["runs"][number],
      attempt: {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial" as const,
        status:
          status === "starting"
            ? ("pending" as const)
            : status === "completed"
              ? ("completed" as const)
              : ("failed" as const),
        startedAt: status === "starting" ? null : now,
        completedAt: status === "starting" ? null : now,
        ...(nativeThreadId !== undefined ? { nativeThreadId } : {}),
      } satisfies OrchestrationV2ThreadProjection["attempts"][number],
      node: {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn" as const,
        status:
          status === "starting"
            ? ("pending" as const)
            : status === "completed"
              ? ("completed" as const)
              : ("failed" as const),
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: status === "starting" ? null : now,
        completedAt: status === "starting" ? null : now,
      } satisfies OrchestrationV2ThreadProjection["nodes"][number],
      message: {
        id: messageId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user" as const,
        text,
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationV2ThreadProjection["messages"][number],
      checkpointScope: {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run" as const,
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/settled-handoff-coverage",
        createdAt: now,
      } satisfies OrchestrationV2ThreadProjection["checkpointScopes"][number],
    };
  };

  const makeTextTurnItem = (
    id: string,
    runId: RunId,
    nodeId: NodeId,
    ordinal: number,
    type: "user_message" | "assistant_message",
    text: string,
  ): OrchestrationV2ThreadProjection["turnItems"][number] => {
    const base = {
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      messageId: MessageId.make(`item-msg-${id}`),
      text,
    };
    return type === "user_message"
      ? {
          ...base,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          attachments: [],
        }
      : {
          ...base,
          type: "assistant_message",
          streaming: false,
        };
  };

  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: instanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: initialNativeId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };

  const runs: Array<OrchestrationV2ThreadProjection["runs"][number]> = [];
  const attempts: Array<OrchestrationV2ThreadProjection["attempts"][number]> = [];
  const nodes: Array<OrchestrationV2ThreadProjection["nodes"][number]> = [];
  const messages: Array<OrchestrationV2ThreadProjection["messages"][number]> = [];
  const checkpointScopes: Array<OrchestrationV2ThreadProjection["checkpointScopes"][number]> = [];
  const providerTurns: Array<OrchestrationV2ThreadProjection["providerTurns"][number]> = [];
  const turnItems: Array<OrchestrationV2ThreadProjection["turnItems"][number]> = [];

  const appendBuiltRun = (built: ReturnType<typeof makeRun>) => {
    runs.push(built.run);
    attempts.push(built.attempt);
    nodes.push(built.node);
    messages.push(built.message);
    checkpointScopes.push(built.checkpointScope);
  };

  const omittedOverflowCount = MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS + 10;
  let earlyFailedItemId: TurnItemId;
  let initialRunId: RunId;

  if (input.scenario === "missing-session-compaction") {
    const failedRun = makeRun(1, "failed", "Early failed request before compaction");
    appendBuiltRun(failedRun);
    earlyFailedItemId = TurnItemId.make("early-failed-item-0");
    turnItems.push(
      makeTextTurnItem(
        earlyFailedItemId,
        failedRun.run.id,
        failedRun.node.id,
        1,
        "user_message",
        "Early failed request before compaction",
      ),
    );

    const completedRun = makeRun(2, "completed", "Completed work with many turn items");
    appendBuiltRun(completedRun);
    providerTurns.push({
      id: ProviderTurnId.make("provider-turn-completed-2"),
      providerThreadId,
      nodeId: completedRun.node.id,
      runAttemptId: completedRun.attempt.id,
      nativeTurnRef: {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "native-turn-2",
        strength: "strong",
      },
      ordinal: 1,
      status: "completed",
      startedAt: now,
      completedAt: now,
    });
    for (let index = 1; index <= omittedOverflowCount; index += 1) {
      turnItems.push(
        makeTextTurnItem(
          `later-item-${index}`,
          completedRun.run.id,
          completedRun.node.id,
          index + 1,
          index % 2 === 0 ? "assistant_message" : "user_message",
          `Subsequent conversation item ${index}`,
        ),
      );
    }

    const missingRun = makeRun(3, "failed", "/compact", initialNativeId);
    appendBuiltRun(missingRun);
    turnItems.push({
      id: TurnItemId.make("missing-session-error-item"),
      threadId,
      runId: missingRun.run.id,
      nodeId: missingRun.node.id,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: omittedOverflowCount + 2,
      status: "failed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "error",
      title: "Provider error",
      failure: {
        class: "provider_error",
        code: null,
        retryable: null,
        message: `No conversation found with session ID: ${initialNativeId}`,
      },
    });

    const compactRun = makeRun(4, "starting", "/compact");
    appendBuiltRun(compactRun);
    initialRunId = compactRun.run.id;
  } else {
    const failedRun1 = makeRun(1, "failed", "Oversized missed batch 1");
    const failedRun2 = makeRun(2, "interrupted", "Oversized missed batch 2");
    appendBuiltRun(failedRun1);
    appendBuiltRun(failedRun2);
    earlyFailedItemId = TurnItemId.make("oversized-missed-item-1");
    const half = Math.floor(omittedOverflowCount / 2);
    for (let index = 1; index <= omittedOverflowCount; index += 1) {
      const target = index <= half ? failedRun1 : failedRun2;
      turnItems.push(
        makeTextTurnItem(
          `oversized-missed-item-${index}`,
          target.run.id,
          target.node.id,
          index,
          index % 2 === 1 ? "user_message" : "assistant_message",
          `Oversized missed item ${index} ${"x".repeat(70_000)}`,
        ),
      );
    }

    const retryTurn = makeRun(3, "starting", "Continue after oversized missed runs");
    appendBuiltRun(retryTurn);
    initialRunId = retryTurn.run.id;
  }

  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      branch: null,
      worktreePath: null,
    } as OrchestrationV2ThreadProjection["thread"],
    runs,
    attempts,
    nodes,
    providerThreads: [{ ...providerThread, lastRunOrdinal: runs.at(-1)!.ordinal }],
    messages,
    checkpointScopes,
    providerSessions: [],
    providerTurns,
    contextHandoffs: [],
    contextTransfers: [],
    turnItems,
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };

  const events: Array<OrchestrationV2DomainEvent> = [];
  const startedTurns: Array<{ readonly text: string }> = [];
  const injectHistory = vi.fn(() => Effect.succeed(true));
  const summarizeForCompaction = vi.fn(() =>
    Effect.succeed({
      text: "Compacted thread checkpoint covering earlier work.",
      nativeThreadId: "compacted-native-session",
      usage: {
        requestedModel: "gpt-5.4",
        attribution: "per_model" as const,
        reportedModels: ["gpt-5.4"],
        unrequestedModels: [],
        models: [
          {
            model: "gpt-5.4",
            requested: true,
            inputTokens: 100,
            outputTokens: 20,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            reportedCostUsd: 0.01,
          },
        ],
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        reportedCostUsd: 0.01,
      },
    }),
  );

  const applyEvents = (incoming: ReadonlyArray<OrchestrationV2DomainEvent>) => {
    for (const event of incoming) {
      expect(isDomainEvent(event)).toBe(true);
      events.push(event);
      projection = ProjectionStore.applyToProjection(projection, event);
    }
  };

  const writeIfRunCurrent = vi.fn(
    ({
      runId: targetRunId,
      activeAttemptId,
      expectedStatus,
      events: incoming,
    }: {
      readonly runId: RunId;
      readonly activeAttemptId: RunAttemptId;
      readonly expectedStatus: string;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    }) =>
      Effect.sync(() => {
        const current = projection.runs.find((candidate) => candidate.id === targetRunId);
        const committed =
          current !== undefined &&
          current.activeAttemptId === activeAttemptId &&
          current.status === expectedStatus;
        if (committed) {
          applyEvents(incoming);
        }
        return { committed, storedEvents: [] };
      }),
  );

  const write = vi.fn(({ events: incoming }: { readonly events: ReadonlyArray<unknown> }) =>
    Effect.sync(() => {
      applyEvents(incoming as ReadonlyArray<OrchestrationV2DomainEvent>);
      return { storedEvents: [] } as never;
    }),
  );

  const startTurn = vi.fn((turnInput: { readonly message: { readonly text: string } }) =>
    Effect.sync(() => {
      startedTurns.push({ text: turnInput.message.text });
    }),
  );

  const session = {
    driver: providerThread.driver,
    providerSession: {
      id: providerSessionId,
      driver: providerThread.driver,
      providerInstanceId: instanceId,
      status: "ready" as const,
      cwd: "/tmp/settled-handoff-coverage",
      model: "gpt-5.4",
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    summarizeForCompaction,
    getModelContextWindow: () =>
      input.scenario === "missing-session-compaction" ? 128_000 : 32_000,
    ...(input.scenario === "retry-handoff-budget" ? { injectHistory } : {}),
    resumeThread: () =>
      Effect.sync(() =>
        projection.providerThreads.find((candidate) => candidate.id === providerThreadId)!,
      ),
    ensureThread: () =>
      Effect.sync(() =>
        projection.providerThreads.find((candidate) => candidate.id === providerThreadId)!,
      ),
    startTurn,
  };

  const startRootRun = vi.fn(
    (rootInput: {
      readonly run: OrchestrationV2ThreadProjection["runs"][number];
      readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number];
      readonly session: {
        readonly startTurn: (turnInput: unknown) => Effect.Effect<void>;
      };
    }) => {
      const msg = projection.messages.find(
        (candidate) => candidate.id === rootInput.run.userMessageId,
      )!;
      return rootInput.session.startTurn({
        providerThread: rootInput.providerThread,
        modelSelection: rootInput.run.modelSelection,
        runtimePolicy: {},
        message: {
          id: msg.id,
          text: msg.text,
          attachments: msg.attachments,
        },
      });
    },
  );

  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent, write: write as never }),
        IdAllocator.layer,
        FileSystem.layerNoop({}),
        Layer.mock(GitWorkflow.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadProjection: () => Effect.succeed(projection),
          getTurnStartContext: () =>
            Effect.succeed({
              ...projection,
              hasConversation: true,
            }),
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              hasConversation: true,
            }),
          getTurnStartHistory: (_threadId: ThreadId, runIds?: ReadonlyArray<RunId>) =>
            Effect.succeed(
              runIds === undefined
                ? projection.turnItems
                : projection.turnItems.filter(
                    (item) => item.runId !== null && runIds.includes(item.runId),
                  ),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: () => Effect.succeed(session as never),
          detach: () => Effect.void,
          renewTokenForOwner: () => Effect.void,
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun: startRootRun as never,
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () => Effect.succeed({} as never),
        }),
      ),
    ),
  );

  const enqueueRun = (
    text: string,
    options?: {
      readonly markPreviousRunStatus?: "completed" | "failed";
      readonly addFailedItem?: boolean;
    },
  ) => {
    const previous = projection.runs.at(-1)!;
    const previousStatus = options?.markPreviousRunStatus ?? "completed";
    const previousRootNodeId =
      previous.rootNodeId ?? NodeId.make(`root-${input.scenario}-${previous.ordinal}`);
    const nextProviderTurns: ReadonlyArray<
      OrchestrationV2ThreadProjection["providerTurns"][number]
    > =
      previousStatus === "completed"
        ? [
            ...projection.providerTurns,
            {
              id: ProviderTurnId.make(`provider-turn-${previous.ordinal}`),
              providerThreadId,
              nodeId: previousRootNodeId,
              runAttemptId: previous.activeAttemptId,
              nativeTurnRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: `native-turn-${previous.ordinal}`,
                strength: "strong",
              },
              ordinal: projection.providerTurns.length + 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          ]
        : projection.providerTurns;
    const extraItems =
      options?.addFailedItem === true
        ? [
            makeTextTurnItem(
              `failed-item-run-${previous.ordinal}`,
              previous.id,
              previousRootNodeId,
              projection.turnItems.length + 1,
              "user_message",
              `Uncovered failed run ${previous.ordinal}`,
            ),
          ]
        : [];
    const nextOrdinal = previous.ordinal + 1;
    const built = makeRun(nextOrdinal, "starting", text);
    projection = {
      ...projection,
      runs: [
        ...projection.runs.map((candidate) =>
          candidate.id === previous.id
            ? { ...candidate, status: previousStatus, completedAt: now }
            : candidate,
        ),
        built.run,
      ],
      attempts: [...projection.attempts, built.attempt],
      nodes: [...projection.nodes, built.node],
      messages: [...projection.messages, built.message],
      checkpointScopes: [...projection.checkpointScopes, built.checkpointScope],
      providerTurns: nextProviderTurns,
      turnItems: [...projection.turnItems, ...extraItems],
    };
    return built.run.id;
  };

  return {
    initialRunId,
    earlyFailedItemId,
    events,
    startedTurns,
    injectHistory,
    startRootRun,
    enqueueRun,
    projection: () => projection,
    startRun: (targetRunId: RunId) =>
      Effect.gen(function* () {
        yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
          threadId,
          runId: targetRunId,
        });
      }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect(
  "does not emit a follow-up retry handoff after missing-session compaction when > 64 turn items truncate delivery.omittedItemIds",
  () =>
    Effect.gen(function* () {
      const harness = makeSettledHandoffCoverageHarness({
        scenario: "missing-session-compaction",
      });
      yield* harness.startRun(harness.initialRunId);

      const afterCompaction = harness.projection();
      expect(afterCompaction.contextHandoffs).toHaveLength(1);
      const compactionHandoff = afterCompaction.contextHandoffs[0]!;
      expect(compactionHandoff.strategy).toBe("full_thread_summary");
      expect(compactionHandoff.coveredRunOrdinals).toEqual({ from: 1, to: 3 });
      expect(compactionHandoff.delivery?.status).toBe("inline");
      expect(compactionHandoff.delivery?.omittedItemIds).toHaveLength(
        MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS,
      );
      expect(compactionHandoff.delivery?.omittedItemIds).not.toContain(harness.earlyFailedItemId);

      const nextRunId = harness.enqueueRun("Continue after compaction");
      const handoffEventsBeforeNextTurn = harness.events.filter(
        (event) => event.type === "context-handoff.updated",
      ).length;
      yield* harness.startRun(nextRunId);

      const afterNextTurn = harness.projection();
      expect(afterNextTurn.contextHandoffs).toHaveLength(1);
      expect(
        harness.events.filter((event) => event.type === "context-handoff.updated"),
      ).toHaveLength(handoffEventsBeforeNextTurn);
      expect(harness.startRootRun).toHaveBeenCalledTimes(1);
      expect(harness.startedTurns).toEqual([{ text: "Continue after compaction" }]);
    }),
);

effectIt.effect(
  "does not repeat retryHandoff across turns when > 64 oversized missed items are omitted under budget, while still covering newer failed runs",
  () =>
    Effect.gen(function* () {
      const harness = makeSettledHandoffCoverageHarness({
        scenario: "retry-handoff-budget",
      });
      yield* harness.startRun(harness.initialRunId);

      const afterFirstRetry = harness.projection();
      expect(afterFirstRetry.contextHandoffs).toHaveLength(1);
      const firstRetryHandoff = afterFirstRetry.contextHandoffs[0]!;
      expect(firstRetryHandoff.strategy).toBe("delta_since_target_last_seen");
      expect(firstRetryHandoff.coveredRunOrdinals).toEqual({ from: 1, to: 2 });
      expect(firstRetryHandoff.delivery?.status).toBe("injected");
      expect(firstRetryHandoff.history?.omittedItems).toBeGreaterThan(
        MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS,
      );
      expect(firstRetryHandoff.delivery?.omittedItemIds).toHaveLength(
        MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS,
      );
      expect(firstRetryHandoff.delivery?.omittedItemIds).not.toContain(harness.earlyFailedItemId);
      expect(firstRetryHandoff.delivery?.itemIds).not.toContain(harness.earlyFailedItemId);
      expect(harness.injectHistory).toHaveBeenCalledTimes(1);

      const nextRunId = harness.enqueueRun("Next turn after settled retry handoff");
      const handoffEventsBeforeNextTurn = harness.events.filter(
        (event) => event.type === "context-handoff.updated",
      ).length;
      yield* harness.startRun(nextRunId);

      const afterNextTurn = harness.projection();
      expect(afterNextTurn.contextHandoffs).toHaveLength(1);
      expect(
        harness.events.filter((event) => event.type === "context-handoff.updated"),
      ).toHaveLength(handoffEventsBeforeNextTurn);
      expect(harness.injectHistory).toHaveBeenCalledTimes(1);

      // A later failed run outside coveredRunOrdinals (1..2) must still produce a retry handoff.
      const recoveryAfterLaterFailure = harness.enqueueRun("Recover after later failure", {
        markPreviousRunStatus: "failed",
        addFailedItem: true,
      });
      yield* harness.startRun(recoveryAfterLaterFailure);

      const afterLaterFailure = harness.projection();
      expect(afterLaterFailure.contextHandoffs).toHaveLength(2);
      const secondRetryHandoff = afterLaterFailure.contextHandoffs.find(
        (handoff) => handoff.id !== firstRetryHandoff.id,
      );
      expect(secondRetryHandoff?.coveredRunOrdinals).toEqual({ from: 4, to: 4 });
      expect(harness.injectHistory).toHaveBeenCalledTimes(2);
    }),
);
