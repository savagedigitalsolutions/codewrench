import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import type { ServerProvider } from "@t3tools/contracts";
import { limitQueueReleaseCommand, limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import * as RestartContinuation from "./RestartContinuation.ts";
import { RESTART_CONTINUATION_NOTE, RESTART_GATE_REASONS } from "./RestartStop.ts";
import { findSupersededQueuedRuns } from "./SupersededQueuedRuns.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  type ApplicationStoredEvent,
  CheckpointId,
  CheckpointRef,
  CommandId,
  EnvironmentId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  promptTooLongRecoveryMessageId,
  RuntimeRequestId,
  ScheduledTaskId,
  unsupportedHistoryRecoveryMessageId,
  wakeRetryMessageId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { HttpServer } from "effect/unstable/http";
import * as NetAddress from "effect/unstable/net/NetAddress";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/Services/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderInstanceRegistry from "../provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "./IdAllocator.ts";
import { ROLLBACK_FAILED_MESSAGE } from "./CheckpointRollbackService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type { ProviderAdapterV2SessionRuntime, ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  OrchestrationEventInfrastructureLayerLive,
  OrchestrationV2EventSinkLayerLive,
  OrchestrationV2LayerLive,
  ProjectServiceLayerLive,
} from "./runtimeLayer.ts";
import { shellStreamItemFromThreadShell } from "./ShellStream.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as StuckStartingRunSweep from "./StuckStartingRunSweep.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadMetadataMcp from "../mcp/ThreadMetadataMcpService.ts";

const isDispatchError = Schema.is(Orchestrator.OrchestratorDispatchError);

const PlatformTestLayer = Layer.merge(
  NodeServices.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

const VcsDriverRegistryTestLayer = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(PlatformTestLayer),
);

const CheckpointStoreTestLayer = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistryTestLayer),
);
const GitWorkflowTestLayer = Layer.mock(GitWorkflow.GitWorkflowService)({
  pruneWorktrees: () => Effect.void,
  createWorktree: () => Effect.succeed({} as never),
});
const ProjectServiceTestLayer = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeed(Option.none()),
});

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapterV2Shape;
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  // No supportedRuntimeModes: every runtime mode runs as stored.
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;

const TestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: (instanceId) =>
      Effect.succeed(
        [providerInstance, alternateProviderInstance].find(
          (instance) => instanceId === instance.instanceId,
        ),
      ),
    listInstances: Effect.succeed([providerInstance, alternateProviderInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  },
);

/** Seed a project row the way a committed `project.created` event folds into it. */
const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

/** Move a seeded project the way a committed `project.meta-updated` event does. */
const moveProject = (projectId: ProjectId, workspaceRoot: string, updatedAt: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`move:${projectId}:${workspaceRoot}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: updatedAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot, updatedAt },
    }),
  );

const TestLayer = Layer.mergeAll(
  ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(OrchestrationV2EventSinkLayerLive, ProjectionStore.layer, IdAllocator.layer),
    ),
  ),
  OrchestrationV2LayerLive,
  OrchestrationV2EventSinkLayerLive,
  ProjectStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(CheckpointStoreTestLayer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(TestProviderInstanceRegistry),
  Layer.provide(GitWorkflowTestLayer),
  Layer.provide(ProjectServiceTestLayer),
  Layer.provide(PlatformTestLayer),
);

const AskUserRegistryLayer = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make().pipe(
    Effect.provideService(HttpServer.HttpServer, {
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
      serve: () => Effect.void,
    }),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("ask-user-review:environment")),
      getDescriptor: Effect.die("unused"),
    }),
  ),
);

const AskUserTestLayer = ThreadMetadataMcp.layer.pipe(
  Layer.provide(ThreadManagementService.layer),
  Layer.provideMerge(TestLayer),
  Layer.provideMerge(AskUserRegistryLayer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(PlatformTestLayer),
);

it.layer(AskUserTestLayer)("ask_user ownership and retries", (it) => {
  const issueScope = Effect.fn("askUserTest.issueScope")(function* (threadId: ThreadId) {
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const credential = yield* registry.issue({
      threadId,
      providerInstanceId: modelSelection.instanceId,
    });
    const scope = yield* registry.resolve(
      credential.config.authorizationHeader.replace(/^Bearer\s+/, ""),
    );
    assert.isDefined(scope);
    return scope!;
  });

  const prepare = Effect.fn("askUserTest.prepare")(function* (name: string, queueFollowup = true) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`ask-user-review:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      createdBy: "user",
      creationSource: "web",
      threadId,
      projectId: ProjectId.make(`${threadId}:project`),
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    for (const index of queueFollowup ? [0, 1] : [0]) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:message:${index}`),
        createdBy: "user",
        creationSource: "web",
        threadId,
        messageId: MessageId.make(`${threadId}:message:${index}`),
        text: index === 0 ? "Do the work" : "A later task",
        attachments: [],
        modelSelection,
        dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
      });
    }
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs[0]!;
    if (queueFollowup) assert.equal(projection.runs[1]?.status, "queued");
    const scope = yield* issueScope(threadId);
    return { orchestrator, threadId, run, scope };
  });

  const input = {
    clientRequestId: "question-1",
    questions: [{ question: "Which color?", options: [{ label: "Blue" }, { label: "Red" }] }],
  };

  it.effect.each([false, true])(
    "validates MCP credentials across later same-provider runs (replaced: %s)",
    (replaceCredential) =>
      Effect.gen(function* () {
        const { orchestrator, threadId, run, scope } = yield* prepare(
          `session-${replaceCredential}`,
          false,
        );
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}:finish`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}:finish`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:next`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`${threadId}:next`),
          text: "Continue the work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        let currentScope = scope;
        if (replaceCredential) {
          yield* registry.revokeThread(threadId);
          currentScope = yield* issueScope(threadId);
          const stale = yield* service.askUser(scope, input).pipe(Effect.flip);
          assert.equal(stale.code, "parent_not_active");
          assert.match(stale.message, /MCP session is no longer active/);
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests, 0);
        }
        yield* service.askUser(currentScope, input);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          projection.turnItems.find((item) => item.type === "user_input_request")?.runId,
          projection.runs[1]?.id,
        );
      }),
  );

  it.effect("binds the MCP question to the active caller despite a newer queued run", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, run, scope } = yield* prepare("queued");
      const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      const result = yield* service.askUser(scope, input);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const card = projection.turnItems.find((item) => item.type === "user_input_request");
      assert.equal(card?.runId, run.id);
      const node = projection.nodes.find((item) => item.runtimeRequestId === result.requestId);
      assert.equal(node?.parentNodeId, run.rootNodeId);
      assert.equal(node?.runId, run.id);
      assert.equal(node?.countsForRun, false);
      assert.equal(projection.runtimeRequests[0]?.status, "pending");
      assert.equal(projection.runs[1]?.status, "queued");
      const queuedCaller = yield* orchestrator
        .dispatch({
          type: "thread.user-input.request",
          commandId: CommandId.make(`${threadId}:queued-caller`),
          threadId,
          runId: projection.runs[1]!.id,
          providerInstanceId: run.providerInstanceId,
          questions: [{ id: "q1", header: "Question", question: "Continue?", options: [] }],
        })
        .pipe(Effect.result);
      assert.equal(queuedCaller._tag, "Failure");
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests, 1);
    }),
  );

  it.effect("rejects an MCP provider mismatch without recording a question", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, scope } = yield* prepare("provider");
      const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      const error = yield* service
        .askUser({ ...scope, providerInstanceId: alternateInstanceId }, input)
        .pipe(Effect.flip);
      assert.equal(error.code, "parent_not_active");
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests, 0);
    }),
  );

  it.effect("rejects stale and mismatched internal callers before recording a question", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, run, scope } = yield* prepare("stale", false);
      const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
      const eventSink = yield* EventSink.EventSinkV2;
      const command = {
        type: "thread.user-input.request" as const,
        commandId: CommandId.make(`${threadId}:ask`),
        threadId,
        runId: run.id,
        providerInstanceId: alternateInstanceId,
        questions: [{ id: "q1", header: "Question", question: "Continue?", options: [] }],
      };
      const mismatch = yield* orchestrator.dispatch(command).pipe(Effect.result);
      assert.equal(mismatch._tag, "Failure");
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:finish`),
        events: [
          {
            id: EventId.make(`${threadId}:finish`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      const stale = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make(`${threadId}:stale`),
          providerInstanceId: run.providerInstanceId,
        })
        .pipe(Effect.result);
      assert.equal(stale._tag, "Failure");
      const error = yield* service.askUser(scope, input).pipe(Effect.flip);
      assert.equal(error.code, "parent_not_active");
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests, 0);
    }),
  );

  it.effect(
    "replays identical MCP questions but rejects changed questions under the same key",
    () =>
      Effect.gen(function* () {
        const { orchestrator, threadId, run, scope } = yield* prepare("retry", false);
        const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
        const result = yield* service.askUser(scope, input);
        assert.deepEqual(yield* service.askUser(scope, input), result);
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}:finish`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}:finish`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
        assert.deepEqual(yield* service.askUser(scope, input), result);
        for (const questions of [
          [{ question: "Which size?" }],
          [{ ...input.questions[0]!, options: [{ label: "Green" }] }],
          [{ ...input.questions[0]!, multiSelect: true }],
        ]) {
          const error = yield* service.askUser(scope, { ...input, questions }).pipe(Effect.flip);
          assert.match(error.message, /clientRequestId.*different question/);
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.runtimeRequests, 1);
        const card = projection.turnItems.find((item) => item.type === "user_input_request");
        assert.equal(card?.questions[0]?.question, "Which color?");
        yield* orchestrator.dispatch({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`${threadId}:dismiss`),
          threadId,
          requestId: RuntimeRequestId.make(result.requestId),
        });
        assert.deepEqual(yield* service.askUser(scope, input), result);
        const dismissed = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(dismissed.runtimeRequests, 1);
        assert.equal(dismissed.runtimeRequests[0]?.status, "resolved");
        assert.equal(dismissed.runtimeRequests[0]?.decision, "cancel");
      }),
  );

  it.effect(
    "serializes concurrent MCP retries with changed questions into one accepted request",
    () =>
      Effect.gen(function* () {
        const { orchestrator, threadId, scope } = yield* prepare("concurrent");
        const service = yield* ThreadMetadataMcp.ThreadMetadataMcpService;
        const results = yield* Effect.all(
          [
            service.askUser(scope, input).pipe(Effect.result),
            service
              .askUser(scope, { ...input, questions: [{ question: "Which size?" }] })
              .pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        assert.lengthOf(
          results.filter((result) => result._tag === "Success"),
          1,
        );
        assert.lengthOf(
          results.filter((result) => result._tag === "Failure"),
          1,
        );
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests, 1);
      }),
  );
});

const LegacyImportTestLayer = OrchestrationV2LayerLive.pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(CheckpointStoreTestLayer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(TestProviderInstanceRegistry),
  Layer.provide(GitWorkflowTestLayer),
  Layer.provide(ProjectServiceTestLayer),
  Layer.provide(PlatformTestLayer),
);

const ProjectDeletionTestLayer = Layer.mergeAll(
  OrchestrationV2LayerLive.pipe(Layer.provide(ProjectServiceLayerLive)),
  ProjectServiceLayerLive,
  OrchestrationV2EventSinkLayerLive,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(SqlitePersistenceMemory),
  Layer.provide(CheckpointStoreTestLayer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(TestProviderInstanceRegistry),
  Layer.provide(GitWorkflowTestLayer),
  Layer.provide(PlatformTestLayer),
);

it.layer(ProjectDeletionTestLayer)("project deletion during thread commands", (it) => {
  it.effect("waits for an in-flight thread update before planning deletion", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = ProjectId.make("runtime-project-delete-concurrent");
      const threadId = ThreadId.make("runtime-thread-delete-concurrent");
      const updateCommandId = CommandId.make("runtime-thread-delete-concurrent-update");
      yield* projects.create({
        commandId: CommandId.make("runtime-project-delete-concurrent-create"),
        projectId,
        title: "Concurrent deletion",
        workspaceRoot: "/work/concurrent-deletion",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-thread-delete-concurrent-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const updateReady = yield* Deferred.make<void>();
      const releaseUpdate = yield* Deferred.make<void>();
      const deletionQueued = yield* Deferred.make<void>();
      const commitCommand = eventSink.commitCommand;
      const withLock = executor.withLock;
      let threadLockRequests = 0;
      const commitSpy = vi
        .spyOn(eventSink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === updateCommandId
            ? Deferred.succeed(updateReady, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUpdate)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => {
        if (key !== threadId || ++threadLockRequests !== 2) return withLock(key, effect);
        return Deferred.succeed(deletionQueued, undefined).pipe(
          Effect.andThen(withLock(key, effect)),
        );
      };
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      yield* Effect.gen(function* () {
        const updateFiber = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: updateCommandId,
            threadId,
            title: "Updated before deletion",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(updateReady),
          Fiber.join(updateFiber).pipe(
            Effect.andThen(Effect.die("The update completed before reaching its commit barrier.")),
          ),
        );
        const deleteFiber = yield* projects
          .delete({
            commandId: CommandId.make("runtime-project-delete-concurrent-delete"),
            projectId,
            force: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(deletionQueued),
          Fiber.join(deleteFiber).pipe(
            Effect.andThen(Effect.die("Project deletion bypassed the in-flight thread command.")),
          ),
        );
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(updateFiber);
        const deletedProject = yield* Fiber.join(deleteFiber);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNotNull(deletedProject.deletedAt);
        assert.isNotNull(projection.thread.deletedAt);
        assert.equal(projection.thread.title, "Updated before deletion");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        ),
      );
    }),
  );
});

const SharedApplicationDataPlaneTestLayer = Layer.mergeAll(
  OrchestrationV2LayerLive.pipe(Layer.provide(ProjectServiceLayerLive)),
  ProjectServiceLayerLive,
  OrchestrationV2EventSinkLayerLive,
  OrchestrationEventInfrastructureLayerLive,
).pipe(
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(CheckpointStoreTestLayer),
  Layer.provide(ServerConfigLayer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(TestProviderInstanceRegistry),
  Layer.provide(GitWorkflowTestLayer),
  Layer.provide(PlatformTestLayer),
);

it.layer(TestLayer)("OrchestrationV2LayerLive", (it) => {
  it.effect(
    "publishes a conversation milestone durably without waking a run, including retries",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("milestone-thread");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("milestone-create"),
          threadId,
          projectId: ProjectId.make("milestone-project"),
          title: "Milestone",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const command = {
          type: "message.publish" as const,
          commandId: CommandId.make("milestone-publish"),
          threadId,
          messageId: MessageId.make("milestone-message"),
          text: "SEO audit is ready.",
        };
        const first = yield* orchestrator.dispatch(command);
        const retry = yield* orchestrator.dispatch(command);
        assert.equal(first.sequence, retry.sequence);
        assert.deepEqual(
          first.storedEvents.map((row) => row.event.type),
          ["message.updated", "turn-item.updated"],
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.messages[0]?.presentation, "conversation");
        assert.equal(projection.turnItems[0]?.type, "assistant_message");
        assert.equal(projection.runs.length, 0);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("milestone-agent-trigger"),
          threadId,
          messageId: MessageId.make("milestone-agent-trigger"),
          createdBy: "agent",
          creationSource: "mcp",
          text: "Continue SEO work",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        const beforeInternalMilestone = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          beforeInternalMilestone.messages.find((message) => message.role === "user")?.presentation,
          "activity",
        );
        const internalMilestone = {
          ...command,
          commandId: CommandId.make("milestone-during-internal"),
          messageId: MessageId.make("milestone-during-internal"),
        };
        yield* orchestrator.dispatch(internalMilestone);
        const afterInternalMilestone = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(afterInternalMilestone.runs, beforeInternalMilestone.runs);
        assert.equal(
          afterInternalMilestone.messages.find(
            (message) => message.id === internalMilestone.messageId,
          )?.presentation,
          "conversation",
        );
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        assert.deepEqual(yield* outbox.listByCommandId(command.commandId), []);
        assert.deepEqual(yield* outbox.listByCommandId(internalMilestone.commandId), []);
        const changed = yield* Effect.result(
          orchestrator.dispatch({ ...command, text: "Changed retry" }),
        );
        assert.equal(changed._tag, "Failure");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).messages[0]?.text,
          command.text,
        );
      }),
  );

  it.effect("emits model updates separately from provider switches", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-model-selection-events");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-model-selection-events-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-model-selection-events-project"),
        title: "Model selection events",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const sameInstance = yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-model-selection-events-update"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      assert.deepEqual(
        sameInstance.storedEvents.map((stored) => stored.event.type),
        ["thread.model-selection-updated"],
      );

      const differentInstance = yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-model-selection-events-switch"),
        threadId,
        modelSelection: { instanceId: alternateInstanceId, model: "gpt-5.5" },
      });
      assert.deepEqual(
        differentInstance.storedEvents.map((stored) => stored.event.type),
        ["thread.provider-switched"],
      );
    }),
  );

  /**
   * A thread with one ready checkpoint and no queued turn start. Every provider
   * rollback on it fails, so each rollback effect retries until it gives up.
   */
  const seedFailingRollbackThread = (name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make(name);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${name}-create`),
        threadId,
        projectId: ProjectId.make(`${name}-project`),
        title: "Rollback failure",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        // Its own path, so other rollback tests keep an isolated worktree.
        worktreePath: `/tmp/t3-${name}`,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${name}-message`),
        threadId,
        messageId: MessageId.make(`${name}-message`),
        text: "Create the provider thread and checkpoint scope.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const scope = (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make(`${name}-checkpoint`);
      yield* eventSink.write({
        commandId: CommandId.make(`${name}-seed`),
        events: [
          {
            id: EventId.make(`${name}-checkpoint-event`),
            type: "checkpoint.captured",
            threadId,
            occurredAt: now,
            payload: {
              id: checkpointId,
              threadId,
              scopeId: scope.id,
              runId: null,
              nodeId: scope.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make(`refs/t3/${name}`),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ],
      });
      // These tests cover rollback only, so drop the first message's start.
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "not under test",
      });
      return {
        threadId,
        rollback: (commandId: CommandId) =>
          orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId,
            threadId,
            checkpointId,
            scopeId: scope.id,
            restoreFiles: false,
          }),
      };
    });

  it.effect("projects a rollback that fails every attempt and clears it on the next one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { threadId, rollback } = yield* seedFailingRollbackThread("runtime-rollback-failure");

      const rollbackCommandId = CommandId.make("runtime-rollback-failure-rollback");
      yield* rollback(rollbackCommandId);
      // Retries back off on the clock; advance it until the worker gives up.
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }

      const [rollbackEffect] = yield* outbox.listByCommandId(rollbackCommandId);
      assert.equal(rollbackEffect?.status, "failed");
      const failed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(failed.thread.rollbackFailure, {
        requestId: rollbackCommandId,
        message: ROLLBACK_FAILED_MESSAGE,
      });

      yield* rollback(CommandId.make("runtime-rollback-failure-retry"));
      const retried = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(retried.thread.rollbackFailure);
    }),
  );

  it.effect("ignores a late failure from a rollback that a newer one superseded", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { threadId, rollback } = yield* seedFailingRollbackThread(
        "runtime-rollback-superseded",
      );

      const olderCommandId = CommandId.make("runtime-rollback-superseded-older");
      yield* rollback(olderCommandId);
      // Spend every attempt but the last.
      for (let attempt = 0; attempt < 4; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      const newerCommandId = CommandId.make("runtime-rollback-superseded-newer");
      yield* rollback(newerCommandId);
      // The older rollback's last attempt fails after the newer one started.
      yield* worker.drain();

      const [olderEffect] = yield* outbox.listByCommandId(olderCommandId);
      assert.equal(olderEffect?.status, "failed");
      const superseded = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(superseded.thread.rollbackFailure);

      for (let attempt = 0; attempt < 5; attempt++) {
        yield* TestClock.adjust("30 seconds");
        yield* worker.drain();
      }
      const [newerEffect] = yield* outbox.listByCommandId(newerCommandId);
      assert.equal(newerEffect?.status, "failed");
      const failed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(failed.thread.rollbackFailure, {
        requestId: newerCommandId,
        message: ROLLBACK_FAILED_MESSAGE,
      });
    }),
  );

  it.effect("rejects non-ready rollback targets before persisting events or effects", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-rollback-readiness");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-rollback-readiness-create"),
        threadId,
        projectId: ProjectId.make("runtime-rollback-readiness-project"),
        title: "Rollback readiness",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-rollback-readiness-message"),
        threadId,
        messageId: MessageId.make("runtime-rollback-readiness-message"),
        text: "Create the provider thread and checkpoint scope.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const scope = projection.checkpointScopes[0]!;
      const now = yield* DateTime.now;

      for (const status of ["missing", "error", "stale", "ready"] as const) {
        const checkpointId = CheckpointId.make("runtime-rollback-checkpoint");
        const commandId = CommandId.make(`runtime-rollback-${status}`);
        yield* eventSink.write({
          commandId: CommandId.make(`runtime-rollback-${status}-seed`),
          events: [
            {
              id: EventId.make(`runtime-rollback-${status}-event`),
              type: "checkpoint.captured",
              threadId,
              occurredAt: now,
              payload: {
                id: checkpointId,
                threadId,
                scopeId: scope.id,
                runId: null,
                nodeId: scope.nodeId,
                parentCheckpointId: null,
                ordinalWithinScope: 0,
                appRunOrdinal: null,
                ref: CheckpointRef.make(`refs/t3/runtime-rollback-${status}`),
                status,
                files: [],
                capturedAt: now,
              },
            },
          ],
        });
        const previousSequence = yield* orchestrator.getThreadEventSequence(threadId);
        const rollback = orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
        });

        if (status === "ready") {
          const accepted = yield* rollback;
          assert.deepEqual(
            accepted.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
          assert.deepEqual(
            (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request.type),
            ["provider-thread.rollback"],
          );
          const path = yield* Path.Path.pipe(Effect.provide(NodeServices.layer));
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("runtime-rollback-ancestor-create"),
            threadId: ThreadId.make("runtime-rollback-ancestor"),
            projectId: ProjectId.make("runtime-rollback-readiness-project"),
            title: "Ancestor workspace owner",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: path.dirname(process.cwd()),
          });
          const overlapCommandId = CommandId.make("runtime-rollback-overlap");
          const overlapSequence = yield* orchestrator.getThreadEventSequence(threadId);
          const overlap = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: overlapCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
            })
            .pipe(Effect.flip);
          assert.match(String(overlap.cause), /isolated worktree/);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), overlapSequence);
          assert.deepEqual(yield* outbox.listByCommandId(overlapCommandId), []);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("runtime-rollback-share"),
            threadId,
            worktreePath: null,
          });
          const sharedCommandId = CommandId.make("runtime-rollback-shared");
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const shared = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: sharedCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
            })
            .pipe(Effect.flip);
          assert.match(String(shared.cause), /isolated worktree/);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* outbox.listByCommandId(sharedCommandId), []);
          const conversationOnly = yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make("runtime-rollback-conversation"),
            threadId,
            checkpointId,
            scopeId: scope.id,
            restoreFiles: false,
          });
          assert.deepEqual(
            conversationOnly.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
        } else {
          const error = yield* rollback.pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          assert.equal(
            error.cause,
            `Checkpoint ${checkpointId} is ${status} and cannot be restored.`,
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), previousSequence);
          assert.deepEqual(
            yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect),
            [],
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        }
      }
    }).pipe(Effect.provide(Layer.fresh(TestLayer))),
  );

  it.effect("resolves delivery intent against the active run and starts after it completes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("runtime-delivery-intent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-delivery-intent-create"),
        threadId,
        projectId: ProjectId.make("runtime-delivery-intent-project"),
        title: "Delivery intent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("runtime-delivery-intent-first"),
        threadId,
        messageId: MessageId.make("runtime-delivery-intent-first"),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerThread = initial.providerThreads[0]!;
      const now = yield* DateTime.now;
      const providerSession = {
        id: providerThread.providerSessionId!,
        driver,
        providerInstanceId: modelSelection.instanceId,
        status: "running" as const,
        cwd: process.cwd(),
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const providerTurn = {
        id: ProviderTurnId.make("runtime-delivery-intent-turn"),
        providerThreadId: providerThread.id,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* eventSink.write({
        commandId: CommandId.make("runtime-delivery-intent-running"),
        events: [
          {
            id: EventId.make("runtime-delivery-intent-run-event"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make("runtime-delivery-intent-session-event"),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: providerSession,
          },
          {
            id: EventId.make("runtime-delivery-intent-turn-event"),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: providerTurn,
          },
        ],
      });
      const sessionSpy = vi
        .spyOn(sessions, "get")
        .mockReturnValue(
          Effect.succeed(Option.some({ providerSession } as ProviderAdapterV2SessionRuntime)),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));

      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const normalizeAnswer = (streaming: boolean) =>
        ingestor.normalize({
          threadId,
          providerSessionId: providerSession.id,
          providerInstanceId: modelSelection.instanceId,
          event: {
            type: "message.updated",
            driver,
            message: {
              id: MessageId.make("steering-answer"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              role: "assistant",
              text: "Answer to the current request",
              createdBy: "agent",
              creationSource: "provider",
              streaming,
              attachments: [],
              createdAt: now,
              updatedAt: now,
            },
          },
        });
      const beforeHuman = yield* normalizeAnswer(true);
      assert.equal(
        beforeHuman[0]?.type === "message.updated" && beforeHuman[0].payload.presentation,
        "activity",
      );

      const steerCommandId = CommandId.make("runtime-delivery-intent-auto");
      const steerMessageId = MessageId.make("runtime-delivery-intent-auto");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: steerCommandId,
        threadId,
        messageId: steerMessageId,
        text: "Include this in the active work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      const steered = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(steered.runs, 1);
      assert.equal(
        steered.runs[0]?.userMessageId,
        run.userMessageId,
        "human steering retains the original internal trigger",
      );
      for (const streaming of [true, true, false]) {
        const answer = yield* normalizeAnswer(streaming);
        assert.equal(
          answer[0]?.type === "message.updated" && answer[0].payload.presentation,
          "conversation",
        );
      }

      assert.equal(
        steered.messages.find((message) => message.id === steerMessageId)?.runId,
        run.id,
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(steerCommandId)).map((effect) => effect.request),
        [
          {
            type: "provider-turn.steer",
            providerSessionId: providerSession.id,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: steerMessageId,
          },
        ],
      );

      yield* eventSink.write({
        commandId: CommandId.make("runtime-delivery-intent-completed"),
        events: [
          {
            id: EventId.make("runtime-delivery-intent-run-completed"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("runtime-delivery-intent-turn-completed"),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...providerTurn, status: "completed", completedAt: now },
          },
        ],
      });
      const nextCommandId = CommandId.make("runtime-delivery-intent-next");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: nextCommandId,
        threadId,
        messageId: MessageId.make("runtime-delivery-intent-next"),
        text: "The previous run finished before this arrived.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "restart",
      });
      const restarted = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        restarted.runs.map((candidate) => candidate.status),
        ["completed", "starting"],
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(nextCommandId)).map((effect) => effect.request.type),
        ["provider-turn.start"],
      );
    }),
  );

  it.effect("answers an async question after its provider exits and commits the answer once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("runtime-async-question");
      const requestId = RuntimeRequestId.make("runtime-async-question-request");
      const nodeId = NodeId.make("runtime-async-question-node");
      const itemId = TurnItemId.make("runtime-async-question-item");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-async-question-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-async-question-project"),
        title: "Async question",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* eventSink.write({
        commandId: CommandId.make("runtime-async-question-seed"),
        events: [
          {
            id: EventId.make("runtime-async-question-node-event"),
            type: "node.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: nodeId,
              kind: "user_input_request",
              status: "waiting",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: EventId.make("runtime-async-question-request-event"),
            type: "runtime-request.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make("runtime-async-question-item-event"),
            type: "turn-item.updated",
            threadId,
            nodeId,
            occurredAt: now,
            payload: {
              id: itemId,
              type: "user_input_request",
              threadId,
              runId: null,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "waiting",
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              requestId,
              responseMode: "message",
              questions: [{ id: "color", header: "Color", question: "Which color?", options: [] }],
            },
          },
        ],
      });
      const invalid = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("runtime-async-question-blank"),
          threadId,
          requestId,
          answers: { color: " " },
        })
        .pipe(Effect.result);
      assert.equal(invalid._tag, "Failure");
      const unanswered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(unanswered.runtimeRequests[0]?.status, "pending");
      assert.deepEqual(unanswered.messages, []);

      const command = {
        type: "runtime-request.respond" as const,
        commandId: CommandId.make("runtime-async-question-answer"),
        threadId,
        requestId,
        answers: { color: "  Blue  " },
      };
      const accepted = yield* orchestrator.dispatch(command);
      const repeated = yield* orchestrator.dispatch(command);
      assert.equal(repeated.sequence, accepted.sequence);
      const answered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(answered.runtimeRequests[0]?.status, "resolved");
      assert.deepEqual(answered.runtimeRequests[0]?.answers, command.answers);
      assert.equal(answered.nodes.find((node) => node.id === nodeId)?.status, "completed");
      assert.equal(answered.turnItems.find((item) => item.id === itemId)?.status, "completed");
      const answeredItem = answered.turnItems.find((item) => item.id === itemId);
      assert.equal(answeredItem?.type, "user_input_request");
      if (answeredItem?.type === "user_input_request") {
        assert.deepEqual(answeredItem.questionAnswer, {
          requestId,
          answers: command.answers,
          attachmentsByQuestionId: {},
          questionTextById: { color: "Which color?" },
        });
      }
      assert.equal(answered.messages.length, 1);
      assert.equal(answered.messages[0]?.text, "Which color?\nBlue");
      assert.equal(answered.messages[0]?.role, "user");
      assert.equal(answered.runs.length, 1);

      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("runtime-async-question-duplicate"),
        })
        .pipe(Effect.result);
      assert.equal(duplicate._tag, "Failure");
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).messages.length, 1);
    }),
  );

  // 2026-10-27: an agent's question through `ask_user` marks the thread as waiting on the user
  // after its turn ends; reading or settling does not clear it, only an answer or dismissal does.
  it.effect("keeps an ask_user question waiting after the turn until the user answers", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-ask-user");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-ask-user-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-ask-user-project"),
        title: "Social",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const noTurn = yield* orchestrator
        .dispatch({
          type: "thread.user-input.request",
          commandId: CommandId.make("runtime-ask-user-too-early"),
          threadId,
          runId: RunId.make("runtime-ask-user-no-run"),
          providerInstanceId: modelSelection.instanceId,
          questions: [{ id: "q1", header: "Avatar", question: "Which avatar?", options: [] }],
        })
        .pipe(Effect.result);
      assert.equal(noTurn._tag, "Failure");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-ask-user-message"),
        threadId,
        messageId: MessageId.make("runtime-ask-user-message"),
        text: "Plan the avatar reels",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const ask = {
        type: "thread.user-input.request" as const,
        commandId: CommandId.make("runtime-ask-user-ask"),
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        questions: [
          {
            id: "q1",
            header: "Avatar",
            question: "Which avatar should the reels use?",
            options: [
              { label: "HeyGen", description: "Your HeyGen avatar" },
              { label: "Filmed", description: "Film yourself" },
            ],
            allowCustomAnswer: true,
          },
          {
            id: "q2",
            header: "Where",
            question: "Where should they be posted?",
            options: [
              { label: "Instagram", description: "The Instagram account" },
              { label: "TikTok", description: "The TikTok account" },
            ],
            multiSelect: true,
            allowCustomAnswer: true,
          },
        ],
      };
      yield* orchestrator.dispatch(ask);
      // The same command again (a retried tool call) asks once.
      yield* orchestrator.dispatch(ask);
      // The turn that asked ends.
      const now = yield* DateTime.now;
      yield* eventSink.commitCommand({
        commandId: CommandId.make("runtime-ask-user-turn-end"),
        threadId,
        commandType: "provider-runtime.reconcile",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("runtime-ask-user-turn-end-event"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
        effects: [],
      });
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-ask-user-read"),
        threadId,
        visitedAt: DateTime.formatIso(now),
      });
      const settle = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-ask-user-settle"),
          threadId,
        })
        .pipe(Effect.result);
      assert.equal(settle._tag, "Failure");
      if (settle._tag === "Failure") {
        assert.match(settle.failure.message, /Answer or dismiss its question first/);
      }

      const waiting = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(waiting.runtimeRequests, 1);
      const request = waiting.runtimeRequests[0]!;
      assert.equal(request.status, "pending");
      assert.equal(request.kind, "user_input");
      assert.deepEqual(request.responseCapability, { type: "message" });
      const card = waiting.turnItems.find((item) => item.type === "user_input_request");
      assert.equal(card?.status, "waiting");
      assert.equal(card?.runId, run.id);
      assert.equal(waiting.runs[0]?.status, "completed");
      assert.notEqual(waiting.thread.settledOverride, "settled");
      const shell = yield* orchestrator.getThreadShell(threadId);
      assert.equal(shell?.pendingRuntimeRequest?.kind, "user_input");

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("runtime-ask-user-answer"),
        threadId,
        requestId: request.id,
        // A multi-select question answers with the list of ticked options.
        answers: { q1: "HeyGen", q2: ["Instagram", "TikTok"] },
      });
      const answered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(answered.runtimeRequests[0]?.status, "resolved");
      const answer = answered.messages.find(
        (message) => message.role === "user" && message.text.includes("HeyGen"),
      );
      assert.equal(
        answer?.text,
        "Which avatar should the reels use?\nHeyGen\n\nWhere should they be posted?\nInstagram, TikTok",
      );
    }),
  );

  it.effect("dismisses message-capable questions, and settling waits for that", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;

      const seedQuestion = Effect.fn("runtimeLayerTest.seedQuestion")(function* (
        name: string,
        approval?: { readonly providerSessionId: string },
      ) {
        const threadId = ThreadId.make(`${name}-thread`);
        const requestId = RuntimeRequestId.make(`${name}-request`);
        const nodeId = NodeId.make(`${name}-node`);
        const itemId = TurnItemId.make(`${name}-item`);
        const now = yield* DateTime.now;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}-create`),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make(`${name}-project`),
          title: "Dismissible question",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* eventSink.write({
          commandId: CommandId.make(`${name}-seed`),
          events: [
            {
              id: EventId.make(`${name}-node-event`),
              type: "node.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`${name}-request-event`),
              type: "runtime-request.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: approval ? "command" : "user_input",
                status: "pending",
                responseCapability: approval
                  ? {
                      type: "live",
                      providerSessionId: ProviderSessionId.make(approval.providerSessionId),
                    }
                  : { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make(`${name}-item-event`),
              type: "turn-item.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: itemId,
                type: "user_input_request",
                threadId,
                runId: null,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                responseMode: "message",
                questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
              },
            },
          ],
        });
        return { threadId, requestId, nodeId, itemId };
      });

      const dismissed = yield* seedQuestion("runtime-dismiss-question");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-dismiss-question-command"),
        threadId: dismissed.threadId,
        requestId: dismissed.requestId,
      });
      const dismissedProjection = yield* orchestrator.getThreadProjection(dismissed.threadId);
      assert.equal(dismissedProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(dismissedProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        dismissedProjection.nodes.find((node) => node.id === dismissed.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        dismissedProjection.turnItems.find((item) => item.id === dismissed.itemId)?.status,
        "cancelled",
      );
      assert.lengthOf(dismissedProjection.messages, 0);

      // Settling never answers for the user: it is refused while the question waits, and the
      // question stays pending until it is answered or dismissed (2026-10-27).
      const settled = yield* seedQuestion("runtime-settle-question");
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-settle-question-command"),
          threadId: settled.threadId,
        })
        .pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
      const waiting = yield* orchestrator.getThreadProjection(settled.threadId);
      assert.notEqual(waiting.thread.settledOverride, "settled");
      assert.equal(waiting.runtimeRequests[0]?.status, "pending");
      assert.equal(waiting.turnItems.find((item) => item.id === settled.itemId)?.status, "waiting");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-settle-question-dismiss"),
        threadId: settled.threadId,
        requestId: settled.requestId,
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-settle-question-command-after"),
        threadId: settled.threadId,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(settled.threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.equal(settledProjection.runtimeRequests[0]?.decision, "cancel");

      // Close from a card keeps its note on the request.
      const closed = yield* seedQuestion("runtime-close-question");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-close-question-command"),
        threadId: closed.threadId,
        requestId: closed.requestId,
        reason: "Closed by Owner",
      });
      const closedProjection = yield* orchestrator.getThreadProjection(closed.threadId);
      assert.equal(closedProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(closedProjection.runtimeRequests[0]?.closedReason, "Closed by Owner");

      // An approval whose provider session is gone cannot be answered, but it can be closed.
      const orphan = yield* seedQuestion("runtime-close-orphan", {
        providerSessionId: "runtime-close-orphan-gone-session",
      });
      const answered = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("runtime-close-orphan-answer"),
          threadId: orphan.threadId,
          requestId: orphan.requestId,
          decision: "cancel",
        })
        .pipe(Effect.result);
      assert.equal(answered._tag, "Failure");
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("runtime-close-orphan-close"),
        threadId: orphan.threadId,
        requestId: orphan.requestId,
        decision: "cancel",
        reason: "Closed: No Answer in 14 Days",
      });
      const orphanProjection = yield* orchestrator.getThreadProjection(orphan.threadId);
      assert.equal(orphanProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(orphanProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        orphanProjection.runtimeRequests[0]?.closedReason,
        "Closed: No Answer in 14 Days",
      );
      const orphanShell = yield* orchestrator.getThreadShell(orphan.threadId);
      assert.equal(orphanShell?.pendingRuntimeRequest ?? null, null);
    }),
  );

  it.effect(
    "supersedes open message-mode user_input requests when the user sends a follow-up message",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("runtime-followup-supersedes-project");
        const modelSelection = {
          provider: "codex" as const,
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        };

        const seedQuestion = (slug: string, opts?: { readonly live?: boolean }) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(`${slug}-thread`);
            const nodeId = NodeId.make(`${slug}-node`);
            const requestId = RuntimeRequestId.make(`${slug}-request`);
            const itemId = TurnItemId.make(`${slug}-item`);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`${slug}-create`),
              createdBy: "user",
              creationSource: "web",
              threadId,
              projectId,
              title: slug,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: process.cwd(),
            });
            yield* eventSink.write({
              commandId: CommandId.make(`${slug}-seed`),
              events: [
                {
                  id: EventId.make(`${slug}-node-event`),
                  type: "node.updated",
                  threadId,
                  nodeId,
                  occurredAt: now,
                  payload: {
                    id: nodeId,
                    threadId,
                    runId: null,
                    parentNodeId: null,
                    rootNodeId: nodeId,
                    kind: "user_input_request",
                    status: "waiting",
                    countsForRun: false,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    runtimeRequestId: requestId,
                    checkpointScopeId: null,
                    startedAt: now,
                    completedAt: null,
                  },
                },
                {
                  id: EventId.make(`${slug}-request-event`),
                  type: "runtime-request.updated",
                  threadId,
                  nodeId,
                  occurredAt: now,
                  payload: {
                    id: requestId,
                    nodeId,
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "pending",
                    responseCapability: opts?.live
                      ? {
                          type: "live",
                          providerSessionId: ProviderSessionId.make(`${slug}-session`),
                        }
                      : { type: "message" },
                    createdAt: now,
                    resolvedAt: null,
                  },
                },
                {
                  id: EventId.make(`${slug}-item-event`),
                  type: "turn-item.updated",
                  threadId,
                  nodeId,
                  occurredAt: now,
                  payload: {
                    id: itemId,
                    type: "user_input_request",
                    threadId,
                    runId: null,
                    nodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "waiting",
                    title: null,
                    startedAt: now,
                    completedAt: null,
                    updatedAt: now,
                    requestId,
                    ...(opts?.live ? {} : { responseMode: "message" as const }),
                    questions: [
                      {
                        id: "confirm",
                        header: "Confirm",
                        question: "Should I proceed?",
                        options: [{ label: "Yes", description: "Go ahead" }],
                      },
                    ],
                  },
                },
              ],
            });
            return { threadId, nodeId, requestId, itemId };
          });

        // 1. A human follow-up message resolves open message-mode user_input requests
        // so the thread does not stay permanently blocked from settling.
        const followup = yield* seedQuestion("runtime-followup-message");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("runtime-followup-message-send"),
          threadId: followup.threadId,
          messageId: MessageId.make("runtime-followup-message-msg"),
          text: "I will take care of it later",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const afterFollowup = yield* orchestrator.getThreadProjection(followup.threadId);
        assert.equal(afterFollowup.runtimeRequests[0]?.status, "resolved");
        assert.equal(afterFollowup.runtimeRequests[0]?.decision, "cancel");
        assert.equal(afterFollowup.runtimeRequests[0]?.closedReason, "Superseded by user message");
        assert.equal(
          afterFollowup.nodes.find((node) => node.id === followup.nodeId)?.status,
          "cancelled",
        );
        assert.equal(
          afterFollowup.turnItems.find((item) => item.id === followup.itemId)?.status,
          "cancelled",
        );
        const afterFollowupShell = yield* orchestrator.getThreadShell(followup.threadId);
        assert.equal(afterFollowupShell?.pendingRuntimeRequest ?? null, null);

        // Once no run is active, thread.settle succeeds cleanly.
        for (const run of afterFollowup.runs) {
          if (run.status === "starting" || run.status === "running" || run.status === "queued") {
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`runtime-followup-complete-${run.id}`),
                  type: "run.updated",
                  threadId: followup.threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "completed", completedAt: now },
                },
              ],
            });
          }
        }
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-followup-settle"),
          threadId: followup.threadId,
        });
        assert.equal(
          (yield* orchestrator.getThreadProjection(followup.threadId)).thread.settledOverride,
          "settled",
        );

        // 2. Agent-authored messages do NOT clear an open ask_user question waiting on a human.
        const agentSent = yield* seedQuestion("runtime-followup-agent");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("runtime-followup-agent-send"),
          threadId: agentSent.threadId,
          messageId: MessageId.make("runtime-followup-agent-msg"),
          text: "Background agent check-in",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const afterAgent = yield* orchestrator.getThreadProjection(agentSent.threadId);
        assert.equal(afterAgent.runtimeRequests[0]?.status, "pending");

        // 3. Native live user_input requests are NOT auto-cancelled by a follow-up message.
        const liveQuestion = yield* seedQuestion("runtime-followup-live", { live: true });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("runtime-followup-live-send"),
          threadId: liveQuestion.threadId,
          messageId: MessageId.make("runtime-followup-live-msg"),
          text: "Regular follow-up while live prompt exists",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const afterLive = yield* orchestrator.getThreadProjection(liveQuestion.threadId);
        assert.equal(afterLive.runtimeRequests[0]?.status, "pending");
      }),
  );

  it.effect("merges an explicit provider-finished run while checkpoint capture is pending", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("runtime-layer-waiting-merge-project");
      const targetThreadId = ThreadId.make("runtime-layer-waiting-merge-target");
      const sourceThreadId = ThreadId.make("runtime-layer-waiting-merge-source");
      const baseRunId = RunId.make("runtime-layer-waiting-merge-base-run");
      const sourceRunId = RunId.make("runtime-layer-waiting-merge-source-run");
      const sourceProviderThreadId = ProviderThreadId.make(
        "runtime-layer-waiting-merge-provider-thread",
      );
      const forkTransferId = ContextTransferId.make("runtime-layer-waiting-merge-fork-transfer");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-waiting-merge-create-target"),
        threadId: targetThreadId,
        projectId,
        title: "Waiting merge target",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const target = yield* orchestrator.getThreadProjection(targetThreadId);

      yield* eventSink.write({
        commandId: CommandId.make("runtime-layer-waiting-merge-seed"),
        events: [
          {
            id: EventId.make("runtime-layer-waiting-merge-source-thread-event"),
            type: "thread.created",
            threadId: sourceThreadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...target.thread,
              id: sourceThreadId,
              title: "Waiting merge source",
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: targetThreadId,
                relationshipToParent: "fork",
                rootThreadId: targetThreadId,
              },
              forkedFrom: {
                type: "run",
                threadId: targetThreadId,
                runId: baseRunId,
              },
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("runtime-layer-waiting-merge-fork-transfer-event"),
            type: "context-transfer.created",
            threadId: sourceThreadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: forkTransferId,
              type: "fork",
              sourceThreadId: targetThreadId,
              targetThreadId: sourceThreadId,
              sourcePoint: { threadId: targetThreadId, runId: baseRunId },
              basePoint: null,
              sourceProviderInstanceId: modelSelection.instanceId,
              targetProviderInstanceId: modelSelection.instanceId,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          {
            id: EventId.make("runtime-layer-waiting-merge-provider-thread-event"),
            type: "provider-thread.updated",
            threadId: sourceThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: sourceProviderThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: null,
              appThreadId: sourceThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: "native-waiting-merge-source",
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
            },
          },
          {
            id: EventId.make("runtime-layer-waiting-merge-source-run-event"),
            type: "run.created",
            threadId: sourceThreadId,
            runId: sourceRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: sourceRunId,
              threadId: sourceThreadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: sourceProviderThreadId,
              userMessageId: MessageId.make("runtime-layer-waiting-merge-message"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "waiting",
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "thread.merge_back",
        createdBy: "user",
        creationSource: "mobile",
        commandId: CommandId.make("runtime-layer-waiting-merge"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "run", runId: sourceRunId },
        createdAt: now,
      });

      const mergedTarget = yield* orchestrator.getThreadProjection(targetThreadId);
      const transfer = mergedTarget.contextTransfers.find(
        (candidate) => candidate.type === "merge_back",
      );
      assert.isDefined(transfer);
      assert.equal(transfer.status, "pending");
      assert.equal(transfer.sourceThreadId, sourceThreadId);
      assert.equal(transfer.targetThreadId, targetThreadId);
      assert.equal(transfer.sourcePoint.runId, sourceRunId);
      assert.isUndefined(transfer.sourcePoint.checkpointId);
      assert.equal(transfer.sourcePoint.providerThreadRef?.nativeId, "native-waiting-merge-source");
      assert.equal(transfer.basePoint?.runId, baseRunId);
      assert.isNull(transfer.error);
    }),
  );
});

it.layer(LegacyImportTestLayer)("OrchestrationV2 legacy import", (it) => {
  it.effect("hydrates imported transcripts before commands and propagates hydration failures", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const metadataThreadId = ThreadId.make("runtime-layer-legacy-metadata-thread");
      const failureThreadId = ThreadId.make("runtime-layer-legacy-failure-thread");
      const projectId = ProjectId.make("runtime-layer-legacy-project");

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          ${projectId},
          'Legacy project',
          '/tmp/runtime-layer-legacy-project',
          '{"instanceId":"codex","model":"gpt-5.4"}',
          '[]',
          '2026-01-01T00:00:00.000Z',
          '2026-01-04T00:00:00.000Z',
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          settled_override,
          settled_at,
          deleted_at
        ) VALUES
          (
            ${metadataThreadId},
            ${projectId},
            'Legacy metadata title',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'main',
            '/tmp/runtime-layer-legacy-project',
            NULL,
            '2026-01-01T00:00:00.000Z',
            '2026-01-04T00:00:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL
          ),
          (
            ${failureThreadId},
            ${projectId},
            'Legacy failure title',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'main',
            '/tmp/runtime-layer-legacy-project',
            NULL,
            '2026-01-01T00:00:00.000Z',
            '2026-01-04T00:00:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        ) VALUES
          (
            'message:runtime-layer-legacy:1',
            ${metadataThreadId},
            NULL,
            'user',
            'First imported question',
            '[]',
            0,
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:2',
            ${metadataThreadId},
            NULL,
            'assistant',
            'First imported answer',
            '[]',
            0,
            '2026-01-02T01:00:00.000Z',
            '2026-01-02T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:3',
            ${metadataThreadId},
            NULL,
            'user',
            'Latest imported question',
            '[]',
            0,
            '2026-01-03T01:00:00.000Z',
            '2026-01-03T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:failure',
            ${failureThreadId},
            NULL,
            'user',
            'Imported context must load before archive',
            '[]',
            0,
            '2026-01-03T01:00:00.000Z',
            '2026-01-03T01:00:00.000Z'
          )
      `;

      yield* importer.reconcileShells;
      assert.isTrue((yield* maintenance.verify).valid);

      yield* threadManagement.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-legacy-metadata-update"),
        threadId: metadataThreadId,
        title: "Updated after import",
      });
      const updatedProjection = yield* threadManagement.getThreadProjection(metadataThreadId);
      assert.equal(updatedProjection.thread.title, "Updated after import");
      assert.deepEqual(
        updatedProjection.messages.map((message) => message.text),
        ["First imported question", "First imported answer", "Latest imported question"],
      );

      yield* sql`
        ALTER TABLE projection_thread_messages
        RENAME TO projection_thread_messages_unavailable
      `;
      const { projectionFailure, hydrationFailure } = yield* Effect.all({
        projectionFailure: threadManagement.getThreadProjection(failureThreadId).pipe(Effect.flip),
        hydrationFailure: threadManagement
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make("runtime-layer-legacy-failed-archive"),
            threadId: failureThreadId,
          })
          .pipe(Effect.flip),
      }).pipe(
        Effect.ensuring(
          sql`
            ALTER TABLE projection_thread_messages_unavailable
            RENAME TO projection_thread_messages
          `.pipe(Effect.orDie),
        ),
      );
      assert.instanceOf(projectionFailure, Orchestrator.OrchestratorProjectionError);
      assert.instanceOf(projectionFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);
      assert.instanceOf(hydrationFailure, Orchestrator.OrchestratorDispatchError);
      assert.instanceOf(hydrationFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);

      const projectionAfterFailure = yield* orchestrator.getThreadProjection(failureThreadId);
      assert.isNull(projectionAfterFailure.thread.archivedAt);

      yield* threadManagement.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-legacy-retried-archive"),
        threadId: failureThreadId,
      });
      const projectionAfterRetry = yield* threadManagement.getThreadProjection(failureThreadId);
      assert.isNotNull(projectionAfterRetry.thread.archivedAt);
    }),
  );
});

it.layer(TestLayer)("OrchestrationV2LayerLive lifecycle", (it) => {
  it.effect("applies lifecycle commands idempotently and emits archive/removal shell deltas", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-lifecycle-thread");
      const projectId = ProjectId.make("runtime-layer-lifecycle-project");
      const project = {
        projectId,
        title: "Lifecycle project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        createdAt: "2026-09-07T00:00:00.000Z",
      } as const;
      yield* seedProject(project);
      const create = {
        type: "thread.create" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        commandId: CommandId.make("runtime-layer-lifecycle-create"),
        threadId,
        projectId,
        title: "Lifecycle thread",
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
      };

      const firstCreate = yield* orchestrator.dispatch(create);
      const retriedCreate = yield* orchestrator.dispatch(create);
      assert.equal(retriedCreate.sequence, firstCreate.sequence);
      assert.lengthOf(retriedCreate.storedEvents, 1);

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-lifecycle-metadata"),
        threadId,
        title: "Renamed lifecycle thread",
        branch: "feature/v2",
        worktreePath: "/tmp/t3-v2-worktree",
      });
      const staleWorkspaceUpdate = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-lifecycle-stale-workspace"),
          threadId,
          branch: "feature/stale",
          worktreePath: "/tmp/stale-worktree",
          expectedWorktreePath: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleWorkspaceUpdate, Orchestrator.OrchestratorDispatchError);
      const projectionAfterStaleWorkspaceUpdate = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projectionAfterStaleWorkspaceUpdate.thread.branch, "feature/v2");
      assert.equal(projectionAfterStaleWorkspaceUpdate.thread.worktreePath, "/tmp/t3-v2-worktree");
      const pullRequestSnapshot = yield* orchestrator.getShellSnapshot();
      const pullRequest = {
        projectId,
        repository: "owner/repository",
        number: 24,
        url: "https://github.com/owner/repository/pull/24",
      };
      yield* moveProject(projectId, "/workspace/moved", "2026-09-07T00:01:00.000Z");
      const staleProjectWorkspace = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale-project-workspace"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: pullRequest,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleProjectWorkspace, Orchestrator.OrchestratorDispatchError);
      yield* moveProject(projectId, project.workspaceRoot, "2026-09-07T00:02:00.000Z");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.sync",
        commandId: CommandId.make("runtime-layer-lifecycle-pr-sync"),
        threadId,
        projectId,
        snapshotSequence: pullRequestSnapshot.snapshotSequence,
        expected: {
          workspaceRoot: "/workspace/project",
          branch: "feature/v2",
          worktreePath: "/tmp/t3-v2-worktree",
          linkedPullRequest: null,
          branchPullRequest: null,
        },
        branchPullRequest: pullRequest,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.branchPullRequest,
        pullRequest,
      );
      const stalePullRequestSync = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(stalePullRequestSync, Orchestrator.OrchestratorDispatchError);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("runtime-layer-lifecycle-runtime"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("runtime-layer-lifecycle-interaction"),
        threadId,
        interactionMode: "plan",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-lifecycle-model"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      yield* orchestrator.dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("runtime-layer-lifecycle-active-order"),
        threadId,
        orderKey: "a0",
      });
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).thread.activeOrderKey, "a0");

      // Automatic settlement (#8600): a stale snapshot loses to any change
      // made after it, and a fresh one settles like a user settle would.
      const preAutoProjection = yield* orchestrator.getThreadProjection(threadId);
      const staleAutoSettle = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("runtime-layer-lifecycle-auto-settle-stale"),
          threadId,
          snapshotAt: DateTime.makeUnsafe(
            DateTime.toEpochMillis(preAutoProjection.thread.updatedAt) - 1,
          ),
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleAutoSettle, Orchestrator.OrchestratorDispatchError);
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-settle"),
        threadId,
        snapshotAt: preAutoProjection.thread.updatedAt,
      });
      const autoSettledProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(autoSettledProjection.thread.settledOverride, "settled");
      assert.isNull(autoSettledProjection.thread.activeOrderKey);
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-unsettle"),
        threadId,
        reason: "user",
      });
      // An explicit un-settle outranks the sweep even with a fresh snapshot.
      const postUnsettleProjection = yield* orchestrator.getThreadProjection(threadId);
      const overriddenAutoSettle = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("runtime-layer-lifecycle-auto-settle-overridden"),
          threadId,
          snapshotAt: postUnsettleProjection.thread.updatedAt,
        })
        .pipe(Effect.flip);
      assert.instanceOf(overriddenAutoSettle, Orchestrator.OrchestratorDispatchError);

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-lifecycle-settle"),
        threadId,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.isNotNull(settledProjection.thread.settledAt);

      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("runtime-layer-lifecycle-unsettle"),
        threadId,
        reason: "user",
      });
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(activeProjection.thread.settledOverride, "active");
      assert.isNull(activeProjection.thread.settledAt);
      assert.isNotNull(activeProjection.thread.unsettledAt);
      const activeShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(activeShell?.unsettledAt, activeProjection.thread.unsettledAt);

      const archive = yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-lifecycle-archive"),
        threadId,
      });
      const archivedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(
        archivedShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.include(
        archivedShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      const activeOnlyShell = yield* orchestrator.getShellSnapshot({ location: "active" });
      assert.notInclude(
        activeOnlyShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.lengthOf(activeOnlyShell.archivedThreads, 0);
      const archiveOnlyShell = yield* orchestrator.getShellSnapshot({ location: "archive" });
      assert.lengthOf(archiveOnlyShell.threads, 0);
      assert.include(
        archiveOnlyShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      assert.deepEqual(
        shellStreamItemFromThreadShell({
          stored: archive.storedEvents[0]!,
          shell: yield* orchestrator.getThreadShell(threadId),
        }),
        {
          kind: "thread.removed",
          sequence: archive.sequence,
          location: "active",
          threadId,
        },
      );

      const remove = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("runtime-layer-lifecycle-delete"),
        threadId,
      });
      const deletedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(
        deletedShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.notInclude(
        deletedShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      assert.deepEqual(
        shellStreamItemFromThreadShell({
          stored: remove.storedEvents[0]!,
          shell: yield* orchestrator.getThreadShell(threadId),
        }),
        {
          kind: "thread.removed",
          sequence: remove.sequence,
          location: "active",
          threadId,
        },
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Renamed lifecycle thread");
      assert.equal(projection.thread.branch, "feature/v2");
      assert.equal(projection.thread.worktreePath, "/tmp/t3-v2-worktree");
      assert.equal(projection.thread.runtimeMode, "approval-required");
      assert.equal(projection.thread.interactionMode, "plan");
      assert.equal(projection.thread.modelSelection.model, "gpt-5.5");
      assert.isNotNull(projection.thread.archivedAt);
      assert.isNotNull(projection.thread.deletedAt);
    }),
  );

  it.effect("persists linked pull requests through projection rebuilds and unlinking", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("runtime-layer-linked-pull-request-thread");
      const linkedPullRequest = {
        projectId: ProjectId.make("runtime-layer-linked-pull-request-project"),
        repository: "pingdotgg/t3code",
        number: 8160,
        url: "https://github.com/pingdotgg/t3code/pull/8160",
      } as const;

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-linked-pull-request-create"),
        threadId,
        projectId: linkedPullRequest.projectId,
        title: "Linked pull request thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-linked-pull-request-link"),
        threadId,
        linkedPullRequest,
      });

      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.linkedPullRequest,
        linkedPullRequest,
      );
      const linkedShell = yield* orchestrator.getThreadShell(threadId);
      assert.isNotNull(linkedShell);
      assert.deepEqual(linkedShell.linkedPullRequest, linkedPullRequest);

      const rebuilt = yield* maintenance.rebuild;
      assert.isTrue(rebuilt.valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.linkedPullRequest,
        linkedPullRequest,
      );

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-linked-pull-request-unlink"),
        threadId,
        linkedPullRequest: null,
      });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.linkedPullRequest);
      const unlinkedShell = yield* orchestrator.getThreadShell(threadId);
      assert.isNotNull(unlinkedShell);
      assert.isNull(unlinkedShell.linkedPullRequest);
    }),
  );

  it.effect("keeps the branch pull request when linking another pull request", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("branch-pr-link");
      const projectId = ProjectId.make("branch-pr-project");
      yield* seedProject({
        projectId,
        title: "PR links",
        workspaceRoot: "/workspace/pr-links",
        defaultModelSelection: null,
        createdAt: "2026-09-17T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("branch-pr-create"),
        threadId,
        projectId,
        title: "PR links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/pr-links",
        worktreePath: null,
      });
      const snapshot = yield* orchestrator.getShellSnapshot();
      yield* orchestrator.dispatch({
        type: "thread.pull-request.sync",
        commandId: CommandId.make("branch-pr-discover"),
        threadId,
        projectId,
        snapshotSequence: snapshot.snapshotSequence,
        expected: {
          workspaceRoot: "/workspace/pr-links",
          branch: "feature/pr-links",
          worktreePath: null,
          linkedPullRequest: null,
          branchPullRequest: null,
        },
        branchPullRequest: {
          projectId,
          repository: "pingdotgg/t3code",
          number: 1,
          url: "https://github.com/pingdotgg/t3code/pull/1",
        },
      });
      for (const [index, number] of [2, 2, 1, 3].entries()) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`branch-pr-link-${index}`),
          threadId,
          host: "GitHub.com",
          repository: "Pingdotgg/T3code",
          number,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: "manual",
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map((link) => link.number),
          number === 3 ? [1, 2, 3] : [1, 2],
        );
      }
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("branch-pr-unlink"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 1,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("branch-pr-link-after-unlink"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 4,
        url: "https://github.com/pingdotgg/t3code/pull/4",
        source: "manual",
      });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map((link) => link.number),
        [2, 3, 4],
      );
    }),
  );

  it.effect("retains multiple pull requests and dismissed stack members through rebuilds", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("runtime-multiple-pull-requests");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("multi-pr-create"),
        threadId,
        projectId: ProjectId.make("multi-pr-project"),
        title: "Stack",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "GitHub.com", repository: "Pingdotgg/T3code" };
      for (const number of [1, 2]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`multi-pr-link-${number}`),
          threadId,
          ...key,
          number,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: number === 1 ? "manual" : "stack",
        });
      }
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.pullRequests?.map(({ host, repository, number }) => ({ host, repository, number })),
        [1, 2].map((number) => ({ host: "github.com", repository: "pingdotgg/t3code", number })),
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("multi-pr-dismiss"),
        threadId,
        ...key,
        number: 2,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("multi-pr-unlink"),
        threadId,
        ...key,
        number: 1,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map(({ number, source }) => ({
          number,
          source,
        })),
        [{ number: 2, source: "stack-dismissed" }],
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("multi-pr-rediscover"),
        threadId,
        ...key,
        number: 2,
        url: "https://github.com/pingdotgg/t3code/pull/2",
        source: "stack",
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "stack-dismissed",
      );
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "stack-dismissed",
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("multi-pr-restore"),
        threadId,
        ...key,
        number: 2,
        url: "https://github.com/pingdotgg/t3code/pull/2",
        source: "manual",
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "manual",
      );
    }),
  );

  it.effect("moves updatedAt for a user pull request link, not a background sync", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("runtime-pull-request-sync-updated-at");
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-sync-updated-at-create"),
        threadId,
        projectId: ProjectId.make("pr-sync-updated-at-project"),
        title: "Finished helper",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      // Every read path: the live projection, the per-thread shell, and the
      // persisted shell list.
      const updatedAtEverywhere = Effect.gen(function* () {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const shell = yield* orchestrator.getThreadShell(threadId);
        const listed = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        return [projection.thread.updatedAt, shell?.updatedAt, listed?.updatedAt].map((value) =>
          value === undefined ? null : DateTime.toEpochMillis(value),
        );
      });
      const expectEverywhere = (updatedAt: number) =>
        updatedAtEverywhere.pipe(
          Effect.map((values) => assert.deepEqual(values, [updatedAt, updatedAt, updatedAt])),
        );

      yield* TestClock.adjust("1 minute");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("pr-sync-updated-at-link"),
        threadId,
        ...key,
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "manual",
      });
      const linkedAt = (yield* DateTime.now).epochMilliseconds;
      yield* expectEverywhere(linkedAt);

      yield* TestClock.adjust("1 minute");
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-sync-updated-at-sync"),
        threadId,
        ...key,
        snapshot: {
          state: "merged",
          title: "Ship it",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: "2026-08-27T00:00:00.000Z",
          syncedAt: DateTime.formatIso(yield* DateTime.now),
          closedAt: null,
          mergedAt: "2026-08-27T00:00:00.000Z",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("pr-sync-updated-at-reorder"),
        threadId,
        orderKey: "a0",
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.snapshot?.state,
        "merged",
      );
      yield* expectEverywhere(linkedAt);
      assert.isTrue((yield* maintenance.rebuild).valid);
      yield* expectEverywhere(linkedAt);

      yield* TestClock.adjust("1 minute");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("pr-sync-updated-at-unlink"),
        threadId,
        ...key,
      });
      yield* expectEverywhere((yield* DateTime.now).epochMilliseconds);
    }),
  );

  it.effect("persists rejected command receipts across retries", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const command = {
        type: "thread.archive" as const,
        commandId: CommandId.make("runtime-layer-rejected-command"),
        threadId: ThreadId.make("runtime-layer-missing-thread"),
      };

      const first = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      const retry = yield* orchestrator.dispatch(command).pipe(Effect.flip);

      assert.equal(first._tag, "OrchestratorProjectionError");
      assert.equal(retry._tag, "OrchestratorCommandPreviouslyRejectedError");
    }),
  );

  it.effect(
    "admits restart continuations once and rejects a stale continuation behind newer work",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-restart-continuation");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("restart-create"),
          threadId,
          projectId: ProjectId.make("restart-project"),
          title: "Restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-restart",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("restart-user-message"),
          threadId,
          messageId: MessageId.make("restart-user-message"),
          text: "Original work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make("restart-cancel"),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make("restart-cancel-event"),
              type: "run.updated",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status: "cancelled", completedAt: now },
            },
          ],
          effects: [],
        });
        const command = {
          type: "message.dispatch" as const,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          commandId: CommandId.make("restart-automatic-message"),
          threadId,
          messageId: MessageId.make("restart-automatic-message"),
          text: "Continue where you left off.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" as const },
          restartContinuationOfRunId: original.id,
        };
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
        const admitted = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(admitted.runs, 2);
        assert.equal(admitted.runs[1]?.restartContinuationOfRunId, original.id);
        // A differently identified stale delivery still must not create another run.
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("restart-stale-race"),
          messageId: MessageId.make("restart-stale-race"),
        });
        const raced = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(raced.runs, 2);
        assert.isFalse(raced.messages.some((message) => message.id === "restart-stale-race"));
      }),
  );

  it.effect("does not admit a restart continuation of a failed run that lost background work", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-restart-failed-source");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("restart-failed-create"),
        threadId,
        projectId: ProjectId.make("restart-project"),
        title: "Restart",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-restart-failed",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("restart-failed-user-message"),
        threadId,
        messageId: MessageId.make("restart-failed-user-message"),
        text: "Original work",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* eventSink.commitCommand({
        commandId: CommandId.make("restart-failed-reconcile"),
        threadId,
        commandType: "provider-runtime.reconcile",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("restart-failed-run"),
            type: "run.updated",
            threadId,
            runId: original.id,
            occurredAt: now,
            payload: { ...original, status: "failed", completedAt: now },
          },
          {
            id: EventId.make("restart-failed-work"),
            type: "run.background-work-cancelled",
            threadId,
            runId: original.id,
            occurredAt: now,
            payload: {
              runId: original.id,
              restartCancelledBackgroundWork: [{ kind: "shell", label: "sleep 25" }],
            },
          },
        ],
        effects: [],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("restart-failed-continuation"),
        threadId,
        messageId: MessageId.make("restart-failed-continuation"),
        text: "Note: the CodeWrench server restarted.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        restartContinuationOfRunId: original.id,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(projection.runs, 1);
      assert.equal(projection.runs[0]?.status, "failed");
    }),
  );

  it.effect("rejects settling a thread while a run is active", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-active-settle-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-active-settle-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-active-settle-project"),
        title: "Active settle",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-active-settle",
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-active-settle-initial"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-active-settle-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-active-settle-message"),
        text: "Keep this run active.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const nonEmptyClaim = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-active-settle-empty-claim"),
          threadId,
          worktreePath: "/tmp/reassigned-after-message",
          expectedEmpty: true,
        })
        .pipe(Effect.flip);
      assert.instanceOf(nonEmptyClaim, Orchestrator.OrchestratorDispatchError);

      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-layer-active-settle"),
          threadId,
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "OrchestratorDispatchError");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.isNull(projection.thread.settledOverride);
      assert.isNull(projection.thread.settledAt);
      assert.isNotNull(projection.thread.unsettledAt);
    }),
  );

  it.effect("settles past held automatic runs but not held user messages", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-settle-automatic-queued");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-automatic-create"),
        threadId,
        projectId: ProjectId.make("settle-automatic-project"),
        title: "Settle automatic queued",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-settle-automatic",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-automatic-active"),
        threadId,
        messageId: MessageId.make("settle-automatic-active"),
        text: "Active",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const queueMessage = (id: string, automatic: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: automatic ? "agent" : "user",
          creationSource: automatic ? "provider" : "web",
          ...(automatic
            ? {
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "Background activity updated",
                },
              }
            : {}),
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      yield* queueMessage("settle-automatic-notification", true);

      // Simulate a restart: the active run ends and recovery holds the queue.
      const holdQueueAfterRestart = (commandId: string) =>
        Effect.gen(function* () {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          yield* eventSink.commitCommand({
            commandId: CommandId.make(commandId),
            threadId,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events: projection.runs
              .filter((run) => run.status === "starting" || run.status === "queued")
              .map((run) => ({
                id: EventId.make(`${commandId}:${run.id}`),
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                occurredAt: now,
                payload:
                  run.status === "queued"
                    ? { ...run, queueHeld: true }
                    : { ...run, status: "cancelled" as const, completedAt: now },
              })),
            effects: [],
          });
        });
      yield* holdQueueAfterRestart("settle-automatic-restart");

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-automatic-settle"),
        threadId,
      });
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(settled.thread.settledAt);
      assert.isTrue(settled.runs.every((run) => run.status === "cancelled"));

      // A held message the user typed still blocks settling.
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("settle-automatic-unsettle"),
        threadId,
        reason: "user",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-automatic-active-2"),
        threadId,
        messageId: MessageId.make("settle-automatic-active-2"),
        text: "Active again",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* queueMessage("settle-automatic-user-queued", false);
      yield* holdQueueAfterRestart("settle-automatic-restart-2");
      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-automatic-settle-2"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
    }),
  );

  it.effect("cancels queued work when a thread is archived", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-archive-queued-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-archive-queued-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-archive-queued-project"),
        title: "Archive queued work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-archive-queued",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-archive-queued-active-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-archive-queued-active-message"),
        text: "Keep the provider occupied.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-archive-queued-next-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-archive-queued-next-message"),
        text: "Do not run this after archive.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });

      const beforeArchive = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = beforeArchive.runs.find((run) => run.status === "starting");
      const queuedRun = beforeArchive.runs.find((run) => run.status === "queued");
      assert.isDefined(activeRun);
      assert.isDefined(queuedRun);

      const refused = yield* orchestrator
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make("runtime-layer-archive-queued-refused"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.include(String(refused.cause), "cannot be archived");
      // Archive is allowed once the working run has been told to stop.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("runtime-layer-archive-queued-interrupt"),
        threadId,
        runId: activeRun.id,
        holdQueue: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-archive-queued-archive"),
        threadId,
      });

      const archived = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(archived.thread.archivedAt);
      assert.equal(archived.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
      assert.equal(
        archived.attempts.find((attempt) => attempt.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.equal(archived.nodes.find((node) => node.runId === queuedRun.id)?.status, "cancelled");
      assert.equal(yield* orchestrator.resumeQueuedRuns, 0);

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("runtime-layer-archive-queued-promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: activeRun.id,
        })
        .pipe(Effect.flip);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");

      const afterPromotion = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterPromotion.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
    }),
  );

  it.effect.each([false, true])(
    "promotes only one queued run after each terminal run (notification: %s)",
    (automatic) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-serialized-queue-thread-${automatic}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-create-${automatic}`),
          threadId,
          projectId: ProjectId.make(`runtime-layer-serialized-queue-project-${automatic}`),
          title: "Serialized queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-active-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-active-${automatic}`),
          text: "Active",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: automatic ? "agent" : "user",
          creationSource: automatic ? "provider" : "web",
          ...(automatic
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Monitor updated",
                  detail: "Build is green",
                },
              }
            : {}),
          commandId: CommandId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          text: "First queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-second-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-second-${automatic}`),
          text: "Second queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRuns = before.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => left.ordinal - right.ordinal);
        const firstQueuedRun = queuedRuns[0];
        const secondQueuedRun = queuedRuns[1];
        assert.isDefined(activeRun);
        assert.isDefined(firstQueuedRun);
        assert.isDefined(secondQueuedRun);
        assert.isFalse(
          before.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              (item.messageId === firstQueuedRun.userMessageId ||
                item.messageId === secondQueuedRun.userMessageId),
          ),
          "queued messages must not exist as turn items before dispatch",
        );

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(promotedRunIds, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const activeCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-active-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              ...(activeRun.rootNodeId === null ? {} : { nodeId: activeRun.rootNodeId }),
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: activeCompletedAt,
              payload: {
                ...activeRun,
                status: "completed",
                completedAt: activeCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), firstQueuedRun.id);
        const afterFirstPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "starting",
        );
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "queued",
        );
        const promotedMessageItem = afterFirstPromotion.turnItems.find(
          (item) =>
            item.runId === firstQueuedRun.id &&
            (item.type === "user_message" || item.type === "notification"),
        );
        assert.isDefined(promotedMessageItem);
        if (automatic) {
          assert.equal(promotedMessageItem.type, "notification");
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.text,
            "First queued",
          );
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.notification?.summary,
            "Monitor updated",
          );
          assert.isFalse(
            afterFirstPromotion.turnItems.some(
              (item) =>
                item.type === "user_message" && item.messageId === firstQueuedRun.userMessageId,
            ),
          );
        } else {
          assert.equal(promotedMessageItem.type, "user_message");
        }
        assert.isTrue(
          promotedMessageItem.startedAt !== null &&
            DateTime.toEpochMillis(promotedMessageItem.startedAt) >=
              DateTime.toEpochMillis(activeCompletedAt),
        );

        const promotedFirst = afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id);
        assert.isDefined(promotedFirst);
        const firstCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-first-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: promotedFirst.id,
              ...(promotedFirst.rootNodeId === null ? {} : { nodeId: promotedFirst.rootNodeId }),
              providerInstanceId: promotedFirst.providerInstanceId,
              occurredAt: firstCompletedAt,
              payload: {
                ...promotedFirst,
                status: "completed",
                completedAt: firstCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), secondQueuedRun.id);
        const afterSecondPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "completed",
        );
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "starting",
        );
      }),
  );

  const preparePromotion = Effect.fn("queueTest.preparePromotion")(function* (
    fresh: string,
    timing: "before" | "after" = "before",
    reorder = false,
    alternateSecond = false,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(
      `queue-promotion:${timing}:${reorder}:${fresh.replace(/[^a-z]/gi, "")}`,
    );
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId: ProjectId.make(`${threadId}:project`),
      title: "Queue Promotion",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
      createdBy: "user",
      creationSource: "web",
    });
    const dispatch = (index: number, deliveryIntent?: "steer" | "restart") =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:dispatch:${index}`),
        threadId,
        messageId: MessageId.make(`${threadId}:message:${index}`),
        ...(deliveryIntent ? { deliveryIntent } : {}),
        ...(index === 2 && alternateSecond
          ? { modelSelection: { ...modelSelection, instanceId: alternateInstanceId } }
          : {}),
        text: index === 3 ? fresh : `Turn ${index}`,
        attachments: [],
        dispatchMode: { type: index === 0 ? "defer_start" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    for (const index of [0, 1, 2]) yield* dispatch(index);
    const [active, first, second] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    assert.isDefined(active);
    assert.isDefined(first);
    assert.isDefined(second);
    const priority = reorder ? second : first;
    if (reorder) {
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make(`${threadId}:reorder`),
        threadId,
        runId: priority.id,
        beforeRunId: first.id,
      });
    }
    const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
    const now = yield* DateTime.now;
    yield* events.write({
      // Reconciliation records the terminal state without waking the promotion worker.
      ...(timing === "before"
        ? { commandId: CommandId.make(`command:runtime-reconcile:${threadId}`) }
        : {}),
      events: [
        {
          id: EventId.make(`${threadId}:complete`),
          type: "run.updated",
          threadId,
          runId: active.id,
          occurredAt: now,
          payload: { ...active, status: "completed", completedAt: now },
        },
      ],
    });
    if (timing === "after") {
      yield* events.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          ({ event }) => event.type === "run.updated" && event.payload.status === "starting",
        ),
        Stream.runHead,
      );
    } else {
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
        ["completed", "queued", "queued"],
      );
    }
    return { orchestrator, events, threadId, dispatch, first, second, priority, now };
  });

  it.effect("holds queued work if its provider was disabled before promotion", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId } = yield* preparePromotion("Disabled before promotion");
      const disabled = ServerSettings.layerTest({ providers: { codex: { enabled: false } } });
      yield* orchestrator.startQueuedRuns(threadId).pipe(Effect.provide(disabled));
      const resume = (id: string) =>
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(id),
          threadId,
        });
      const error = yield* Effect.flip(resume("blocked-resume").pipe(Effect.provide(disabled)));
      assert.include(error.message, "Provider disabled.");
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        held.runs.slice(1).map((run) => [run.status, run.queueHeld]),
        [
          ["queued", true],
          ["queued", true],
        ],
      );
      yield* resume("enabled-resume");
      const resumed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        resumed.runs.map((run) => run.status),
        ["completed", "starting", "queued"],
      );
    }),
  );

  it.effect.each([
    { timing: "before", reorder: false, fresh: "Follow up" },
    { timing: "after", reorder: false, fresh: "Follow up" },
    { timing: "before", reorder: true, fresh: "Follow up" },
    { timing: "after", reorder: true, fresh: "Follow up" },
    { timing: "before", reorder: false, fresh: "/compact" },
    { timing: "before", reorder: false, fresh: "/logout" },
  ] as const)(
    "keeps queued work ahead of $fresh arriving $timing promotion (reorder: $reorder)",
    ({ timing, reorder, fresh }) =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { orchestrator, threadId, dispatch, priority } = yield* preparePromotion(
          fresh,
          timing,
          reorder,
        );
        yield* dispatch(3);
        const sequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* dispatch(3);
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          reorder
            ? ["completed", "queued", "starting", "queued"]
            : ["completed", "starting", "queued", "queued"],
        );
        assert.equal(after.runs.find((run) => run.status === "starting")?.id, priority.id);
        assert.isAbove(after.runs[3]!.queuePosition!, after.runs[reorder ? 1 : 2]!.queuePosition!);
        const starts = yield* outbox.listByCommandId(
          CommandId.make(`command:system:start-queued:${priority.id}`),
        );
        assert.deepEqual(
          starts.map((effect) => effect.request),
          [{ type: "provider-turn.start", runId: priority.id }],
        );
        assert.isEmpty(yield* outbox.listByCommandId(CommandId.make(`${threadId}:dispatch:3`)));
      }),
  );

  it.effect("keeps the next provider ahead of a fresh turn when the queue head cannot start", () =>
    Effect.gen(function* () {
      const { orchestrator, events, threadId, dispatch, first, second, now } =
        yield* preparePromotion("Failed start", "before", false, true);
      yield* events.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make(`${threadId}:missing-attempt`),
            threadId,
            runId: first.id,
            occurredAt: now,
            payload: { ...first, activeAttemptId: null },
          },
        ],
      });
      yield* dispatch(3);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        after.runs.map((run) => run.status),
        ["completed", "failed", "starting", "queued"],
      );
      assert.equal(after.runs[2]?.id, second.id);
    }),
  );

  it.effect.each(["steer", "restart"] as const)(
    "resolves %s against the newly starting run",
    (intent) =>
      Effect.gen(function* () {
        const { orchestrator, threadId, dispatch, first } = yield* preparePromotion(intent);
        const error = yield* dispatch(3, intent).pipe(Effect.flip);
        assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
        if (!isDispatchError(error)) {
          assert.fail("Expected an OrchestratorDispatchError");
        }
        assert.include(String(error.cause), `Target run ${first.id} is starting`);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          ["completed", "starting", "queued"],
        );
      }),
  );

  it.effect("preserves pending merge-back context when an older turn starts first", () =>
    Effect.gen(function* () {
      const { orchestrator, events, threadId, dispatch, now } =
        yield* preparePromotion("Merge back");
      const sourceThreadId = ThreadId.make(`${threadId}:fork`);
      yield* events.write({
        events: [
          {
            type: "context-transfer.created",
            id: EventId.make(`${threadId}:transfer`),
            threadId,
            occurredAt: now,
            payload: {
              id: ContextTransferId.make(`${threadId}:merge`),
              type: "merge_back",
              sourceThreadId,
              targetThreadId: threadId,
              sourcePoint: { threadId: sourceThreadId, runId: RunId.make(`${threadId}:source`) },
              basePoint: null,
              sourceProviderInstanceId: modelSelection.instanceId,
              targetProviderInstanceId: modelSelection.instanceId,
              targetRunId: null,
              status: "pending",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: null,
            },
          },
        ],
      });
      const error = yield* dispatch(3).pipe(Effect.flip);
      assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
      if (!isDispatchError(error)) {
        assert.fail("Expected an OrchestratorDispatchError");
      }
      assert.include(String(error.cause), "pending merge-back transfer");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        after.runs.map((run) => run.status),
        ["completed", "starting", "queued"],
      );
      assert.equal(after.contextTransfers[0]?.status, "pending");
    }),
  );

  it.effect.each([
    { failureClass: "usage_limit", timing: "worker" },
    { failureClass: "provider_error", timing: "worker" },
    { failureClass: "usage_limit", timing: "dispatch" },
    { failureClass: "provider_error", timing: "dispatch" },
    { failureClass: "usage_limit", timing: "expired" },
    { failureClass: "usage_limit", timing: "stale" },
    { failureClass: "provider_error", timing: "reordered" },
    { failureClass: "usage_limit", timing: "reordered" },
    { failureClass: "usage_limit", timing: "lower-ordinal" },
    { failureClass: "usage_limit", timing: "stale-resume" },
  ] as const)(
    "handles a queued message after a $failureClass failure ($timing)",
    ({ failureClass, timing }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-failed-queue-${failureClass}-${timing}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Failed queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const sendTurn = (index: number) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text: index === 0 ? "Active" : "Queued",
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        for (const index of [0, 1]) yield* sendTurn(index);
        const lowerOrdinal = timing === "lower-ordinal" || timing === "stale-resume";
        if (timing === "reordered" || lowerOrdinal) {
          yield* sendTurn(2);
          yield* sendTurn(3);
          const [initial, earlier, priority] = (yield* orchestrator.getThreadProjection(threadId))
            .runs;
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            threadId,
            commandId: CommandId.make(`${threadId}:reorder`),
            runId: priority!.id,
            beforeRunId: earlier!.id,
          });
          const order = lowerOrdinal ? [initial!, priority!] : [initial!];
          for (const expected of order) {
            const current = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "starting",
            )!;
            assert.equal(current.id, expected.id);
            const at = yield* DateTime.now;
            const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
            yield* eventSink.write({
              events: [
                {
                  type: "run.updated",
                  threadId,
                  id: EventId.make(`${threadId}:end:${current.id}`),
                  runId: current.id,
                  occurredAt: at,
                  payload: { ...current, status: "completed", completedAt: at },
                },
              ],
            });
            yield* eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(
                ({ event }) => event.type === "run.updated" && event.payload.status === "starting",
              ),
              Stream.runHead,
            );
          }
        }

        const previousResume = {
          type: "queue.resume" as const,
          commandId: CommandId.make(`${threadId}:previous-resume`),
          threadId,
        };
        if (timing === "stale-resume") yield* orchestrator.dispatch(previousResume);
        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRun = before.runs.find((run) => run.status === "queued");
        assert.isDefined(activeRun);
        assert.isDefined(queuedRun);
        assert.isNotNull(activeRun.rootNodeId);

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const heldRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type !== "run.updated"
              ? Effect.void
              : stored.event.payload.status === "starting"
                ? Queue.offer(promotedRunIds, stored.event.payload.id)
                : stored.event.payload.queueHeld === true
                  ? Queue.offer(heldRunIds, stored.event.payload.id)
                  : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const dispatchFirst = timing === "dispatch" || timing === "expired";
        const now = yield* DateTime.now;
        yield* eventSink.write({
          ...(dispatchFirst || timing === "stale-resume"
            ? { commandId: CommandId.make(`command:runtime-reconcile:${threadId}`) }
            : {}),
          events: [
            {
              id: EventId.make(`${threadId}:error`),
              type: "turn-item.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: activeRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: failureClass,
                  message: "Provider failed.",
                  code: "provider_failed",
                  retryable: null,
                  ...(failureClass === "usage_limit" && timing !== "lower-ordinal"
                    ? {
                        resetAt: DateTime.formatIso(
                          DateTime.add(now, { hours: timing === "stale" ? -1 : 1 }),
                        ),
                      }
                    : {}),
                },
              },
            },
            {
              id: EventId.make(`${threadId}:failed`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: { ...activeRun, status: "failed", completedAt: now },
            },
            // A delegated completion can update an older terminal run after this
            // failure. It must not become the most recent turn again.
            ...(timing === "reordered"
              ? [
                  {
                    type: "run.updated" as const,
                    id: EventId.make(`${threadId}:old-run-bookkeeping`),
                    threadId,
                    runId: before.runs[0]!.id,
                    occurredAt: now,
                    payload: before.runs[0]!,
                  },
                ]
              : []),
          ],
        });

        if (timing === "stale-resume") {
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          yield* orchestrator.dispatch(previousResume);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            after.runs.map((run) => run.status),
            ["completed", "failed", "completed", "queued"],
          );
          return;
        }
        if (dispatchFirst) {
          if (timing === "expired") yield* TestClock.adjust("2 hours");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:fresh`),
            threadId,
            messageId: MessageId.make(`${threadId}:fresh`),
            text: "Recover on another provider.",
            modelSelection: { ...modelSelection, instanceId: alternateInstanceId },
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const recovered = yield* orchestrator.getThreadProjection(threadId);
          if (timing === "expired") {
            assert.deepEqual(
              recovered.runs.map((run) => run.status),
              ["failed", "starting", "queued"],
            );
            assert.notEqual(recovered.runs[1]?.queueHeld, true);
            return;
          }
          assert.deepEqual(
            recovered.runs.map((run) => run.status),
            ["failed", failureClass === "provider_error" ? "cancelled" : "queued", "starting"],
          );
          assert.equal(recovered.runs[2]?.providerInstanceId, alternateInstanceId);
          assert.isFalse(recovered.turnItems.some((item) => item.runId === queuedRun.id));
          return;
        }
        if (timing === "lower-ordinal") {
          assert.equal(activeRun.id, before.runs[1]!.id);
          assert.equal(yield* Queue.take(heldRunIds), queuedRun.id);
          const resume = {
            type: "queue.resume" as const,
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          };
          yield* orchestrator.dispatch(resume);
          const startedAt = yield* orchestrator.getThreadEventSequence(threadId);
          yield* orchestrator.dispatch(resume);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), startedAt);
          const resumed = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            resumed.runs.map((run) => run.status),
            ["completed", "failed", "completed", "starting"],
          );
          return;
        }
        if (timing === "stale" || (timing === "reordered" && failureClass === "provider_error")) {
          const change = yield* eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.runId === queuedRun.id,
            ),
            Stream.runHead,
          );
          const event = Option.getOrThrow(change).event;
          assert.isTrue(event.type === "run.updated" && event.payload.queueHeld === true);
          if (timing === "stale") return;
        }
        if (failureClass === "provider_error") {
          assert.equal(yield* Queue.take(heldRunIds), queuedRun.id);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
          assert.equal(yield* Queue.take(promotedRunIds), queuedRun.id);
          if (timing === "reordered") {
            const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
            assert.equal(resumed.status, "starting");
            // Tied timestamps: only the event order tells us which run ended last.
            yield* eventSink.write({
              commandId: CommandId.make(`command:runtime-reconcile:${threadId}`),
              events: [
                {
                  type: "run.updated",
                  threadId,
                  id: EventId.make(`${threadId}:resumed-end`),
                  runId: resumed.id,
                  occurredAt: now,
                  payload: { ...resumed, status: "completed", completedAt: now },
                },
              ],
            });
            yield* sendTurn(4);
            const after = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              after.runs.map((run) => run.status),
              ["completed", "completed", "failed", "starting", "queued"],
            );
          }
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
        assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        assert.equal(shell?.latestRunId, activeRun.id);
        assert.equal(shell?.status, "failed");
        assert.equal(shell?.lastErrorClass, "usage_limit");
      }),
  );

  it.effect("keeps the queue after a user interrupts the active run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-interrupted-queue");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Interrupted queue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const [index, text] of ["Active", "Queued"].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${index}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs[0]!;
      const queuedRun = before.runs[1]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${threadId}:interrupt`),
        threadId,
        runId: activeRun.id,
        holdQueue: true,
      });

      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === activeRun.id)?.status, "interrupted");
      assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
      assert.isTrue(after.runs.find((run) => run.id === queuedRun.id)?.queueHeld);
      assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
    }),
  );

  it.effect("keeps the mark an agent's edit leaves on a queued message", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("queue-agent-edit");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Agent edit",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const [index, text] of ["Active", "Queued"].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${index}`),
          text,
          attachments: [],
          modelSelection,
          ownerSession: true,
          dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        });
      }
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      const edit = (step: string, byAgent: boolean) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make(`${threadId}:edit:${step}`),
            threadId,
            runId: queued.id,
            text: step,
            ...(byAgent ? { editedByAgent: true as const } : { ownerSession: true as const }),
          });
          const { messages } = yield* orchestrator.getThreadProjection(threadId);
          return messages.find((message) => message.id === queued.userMessageId);
        });
      const byOwner = yield* edit("by the owner", false);
      assert.isUndefined(byOwner?.editedByAgent);
      assert.deepEqual(byOwner?.ownerWroteAt, byOwner?.createdAt);
      const byAgent = yield* edit("by an agent", true);
      assert.isTrue(byAgent?.editedByAgent);
      assert.isUndefined(byAgent?.ownerWroteAt);
      const last = yield* edit("by the owner again", false);
      assert.equal(last?.text, "by the owner again");
      assert.isTrue(last?.editedByAgent);
      assert.isUndefined(last?.ownerWroteAt);
    }),
  );

  it.effect("remembers whose session wrote a message, and drops it when a guest edits", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("queue-guest-edit");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Guest edit",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const send = (
        name: string,
        owner: boolean,
        mode: "start_immediately" | "queue_after_active",
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${name}`),
          text: name,
          attachments: [],
          modelSelection,
          ...(owner ? { ownerSession: true as const } : {}),
          dispatchMode: { type: mode },
        });
      const read = Effect.fnUntraced(function* (name: string) {
        const { messages, runs } = yield* orchestrator.getThreadProjection(threadId);
        const message = messages.find((item) => item.id === `${threadId}:${name}`);
        return { message, run: runs.find((item) => item.userMessageId === message?.id) };
      });
      yield* send("first", true, "start_immediately");
      yield* send("owner", true, "queue_after_active");
      yield* send("guest", false, "queue_after_active");
      for (const name of ["first", "owner"]) {
        const { message } = yield* read(name);
        assert.isDefined(message?.ownerWroteAt);
        assert.deepEqual(message?.ownerWroteAt, message?.createdAt);
      }
      const guests = yield* read("guest");
      assert.isUndefined(guests.message?.ownerWroteAt);

      const edit = (name: string, runId: RunId, owner: boolean) =>
        orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${threadId}:edit:${name}`),
          threadId,
          runId,
          text: `${name}, changed`,
          ...(owner ? { ownerSession: true as const } : {}),
        });
      yield* edit("owner", (yield* read("owner")).run!.id, false);
      assert.isUndefined((yield* read("owner")).message?.ownerWroteAt);
      // Editing a guest's message does not turn it into the owner's.
      yield* edit("guest", guests.run!.id, true);
      assert.isUndefined((yield* read("guest")).message?.ownerWroteAt);
    }),
  );

  it.effect.each(["startup", "shutdown"] as const)(
    "preserves queued messages across %s and starts them when the server is back",
    (trigger) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = ThreadId.make(`queue-hold-${trigger}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Recover queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const [index, text] of ["Active", "First queued", "Second queued"].entries()) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }
        const before = yield* orchestrator.getThreadProjection(threadId);
        const queued = before.runs.filter((run) => run.status === "queued");
        assert.equal(queued.length, 2);
        yield* recovery.reconcile(trigger);
        yield* recovery.reconcile("startup");
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        assert.isTrue((yield* maintenance.rebuild).valid);
        const preserved = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          preserved.runs.map((run) => run.status),
          ["cancelled", "queued", "queued"],
        );
        for (const run of queued) {
          // Recovery keeps the queued run exactly as sent: no hold, same message.
          assert.deepEqual(
            preserved.runs.find((row) => row.id === run.id),
            run,
          );
          assert.deepEqual(
            preserved.messages.find((row) => row.id === run.userMessageId),
            before.messages.find((row) => row.id === run.userMessageId),
          );
          assert.equal(
            preserved.attempts.find((row) => row.id === run.activeAttemptId)?.status,
            "pending",
          );
          assert.equal(preserved.nodes.find((row) => row.id === run.rootNodeId)?.status, "pending");
        }
        // Edits and reorders made before the queue starts are kept.
        const first = queued[0]!;
        const second = queued[1]!;
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${threadId}:edit`),
          threadId,
          runId: second.id,
          text: "Edited second message",
        });
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make(`${threadId}:reorder`),
          threadId,
          runId: second.id,
          beforeRunId: first.id,
        });
        // Startup's resume step starts the queue without anyone resuming it.
        const candidates = yield* recovery.restartResumeCandidates;
        assert.include(candidates.queued, threadId);
        const resume = RestartContinuation.resumeAfterRestart(candidates).pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        const summary = yield* resume;
        assert.isAtLeast(summary.started, 1);
        // A second boot pass repeats nothing.
        yield* resume;
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(resumed.runs.find((run) => run.id === second.id)?.status, "starting");
        assert.equal(resumed.runs.find((run) => run.id === first.id)?.status, "queued");
        assert.equal(
          resumed.messages.find((row) => row.id === second.userMessageId)?.text,
          "Edited second message",
        );
        assert.equal(resumed.runs.length, 3, "resume retries must not duplicate messages or runs");
      }),
  );

  it.effect("starts messages queued behind a usage limit once its reset time passes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("runtime-layer-limit-reset-queue");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Limited queue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const index of [0, 1]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${index}`),
          text: index === 0 ? "Active" : "Queued behind the limit",
          attachments: [],
          modelSelection,
          dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs.find((run) => run.status === "starting")!;
      const queuedRun = before.runs.find((run) => run.status === "queued")!;
      const now = yield* DateTime.now;
      // The 2026-10-27 case: "You've hit your session limit · resets 5am (UTC)".
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 8 }));
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:error`),
            type: "turn-item.updated",
            threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:error`),
              type: "error",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerThreadId: activeRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Claude API rate limit reached. Try again later.",
                code: "api_error_429",
                retryable: true,
                resetAt,
              },
            },
          },
          {
            id: EventId.make(`${threadId}:failed`),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: { ...activeRun, status: "failed", completedAt: now },
          },
        ],
      });
      const read = threadManagement.getThreadRecords(
        threadId,
        ["runs", "turnItems", "providerSessions"],
        { turnItemTypes: ["error"] },
      );
      // Before the reset nothing is released and the message stays queued.
      assert.isNull(
        limitQueueReleaseCommand(yield* read, DateTime.toEpochMillis(yield* DateTime.now)),
      );
      yield* orchestrator.resumeQueuedRuns;
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === queuedRun.id,
        )?.status,
        "queued",
      );

      yield* TestClock.adjust("9 minutes");
      const release = limitQueueReleaseCommand(
        yield* read,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert.isNotNull(release);
      assert.equal(release!.type, "queue.resume");
      // The worker dispatches it; a repeated sweep reuses the same command id.
      yield* threadManagement.dispatch(release!);
      yield* threadManagement.dispatch(release!);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "starting");
      assert.lengthOf(after.runs, 2);
      assert.isNull(
        limitQueueReleaseCommand(yield* read, DateTime.toEpochMillis(yield* DateTime.now)),
      );
    }),
  );

  describe("restart stops", () => {
    const stoppedRun = Effect.fn("stoppedRun")(function* (input: {
      readonly name: string;
      readonly forServerRestart: boolean;
      readonly askedQuestion?: boolean;
    }) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(`runtime-layer-restart-stop-${input.name}`);
      const projectId = ProjectId.make(`${threadId}:project`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: "Restart stop",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:message`),
        threadId,
        messageId: MessageId.make(`${threadId}:message`),
        text: "Original work",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      // The release owner's MCP stop, or a person's stop from the composer.
      yield* threadManagement.interruptThread({
        projectId,
        commandId: CommandId.make(`${threadId}:interrupt`),
        threadId,
        reason: "Authorized release maintenance.",
        ...(input.forServerRestart ? { forServerRestart: true } : {}),
      });
      if (input.askedQuestion === true) {
        // An ask_user question the person has not answered yet; it survives restarts.
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:question`),
              type: "runtime-request.updated",
              threadId,
              nodeId: original.rootNodeId!,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make(`${threadId}:question`),
                nodeId: original.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
      }
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* recovery.prepareForShutdown;
      yield* recovery.reconcile("shutdown");
      yield* recovery.reconcile("startup");
      return { threadId, original };
    });

    it.effect(
      "continues a run the release owner stopped for the restart, once, with the note",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          const { threadId, original } = yield* stoppedRun({
            name: "release",
            forServerRestart: true,
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
            "interrupted",
          );
          const candidates = yield* recovery.restartResumeCandidates;
          assert.include(candidates.restartStopped, threadId);
          const resume = RestartContinuation.resumeAfterRestart(candidates).pipe(
            Effect.provide(ServerSettings.layerTest()),
          );
          assert.isAtLeast((yield* resume).continued, 1);
          // A second boot pass, or the next restart, does not continue it again.
          yield* resume;
          yield* resume.pipe(
            Effect.flatMap(() => recovery.restartResumeCandidates),
            Effect.flatMap((next) =>
              RestartContinuation.resumeAfterRestart(next).pipe(
                Effect.provide(ServerSettings.layerTest()),
              ),
            ),
          );
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(after.runs, 2);
          const continuation = after.runs[1]!;
          assert.equal(continuation.restartContinuationOfRunId, original.id);
          assert.equal(
            after.messages.find((message) => message.id === continuation.userMessageId)?.text,
            RESTART_CONTINUATION_NOTE,
          );
        }),
    );

    it.effect("never resumes a run a person stopped", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const { threadId, original } = yield* stoppedRun({
          name: "person",
          forServerRestart: false,
        });
        const candidates = yield* recovery.restartResumeCandidates;
        assert.notInclude(candidates.restartStopped, threadId);
        yield* RestartContinuation.resumeAfterRestart(candidates).pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        // Even a delivered continuation for it is turned away.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`command:restart-continuation:${original.id}`),
          threadId,
          messageId: MessageId.make(`${threadId}:forced-continuation`),
          text: RESTART_CONTINUATION_NOTE,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: original.id,
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 1);
        assert.equal(after.runs[0]?.status, "interrupted");
      }),
    );

    it.effect("resumes active work despite an open async question, and keeps the question", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const asked = yield* stoppedRun({
          name: "asked",
          forServerRestart: true,
          askedQuestion: true,
        });
        const sibling = yield* stoppedRun({ name: "sibling", forServerRestart: true });
        const candidates = yield* recovery.restartResumeCandidates;
        // An ask_user question does not block the turn, so it does not hold recovery.
        assert.include(candidates.restartStopped, asked.threadId);
        assert.include(candidates.restartStopped, sibling.threadId);
        yield* RestartContinuation.resumeAfterRestart(candidates).pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        const resumed = yield* orchestrator.getThreadProjection(asked.threadId);
        assert.equal(resumed.runs[1]?.restartContinuationOfRunId, asked.original.id);
        assert.isFalse(resumed.turnItems.some((item) => item.type === "system_notice"));
        // The question still waits for its answer and keeps the thread's attention.
        assert.equal(
          resumed.runtimeRequests.find((request) => request.nodeId === asked.original.rootNodeId)
            ?.status,
          "pending",
        );
        const other = yield* orchestrator.getThreadProjection(sibling.threadId);
        assert.equal(other.runs[1]?.restartContinuationOfRunId, sibling.original.id);
      }),
    );

    it.effect("keeps a person's stop and its held queue stopped across a restart", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = ThreadId.make("runtime-layer-restart-person-queue");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Person stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const [index, text] of ["Active", "Queued"].entries()) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }
        const [active, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        // The composer's stop: interrupt and hold what is queued.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${threadId}:interrupt`),
          threadId,
          runId: active!.id,
          holdQueue: true,
        });
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
        yield* recovery.reconcile("startup");
        const candidates = yield* recovery.restartResumeCandidates;
        assert.notInclude(candidates.queued, threadId);
        assert.notInclude(candidates.restartStopped, threadId);
        yield* RestartContinuation.resumeAfterRestart(candidates).pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 2);
        assert.equal(after.runs[0]?.status, "interrupted");
        assert.equal(after.runs.find((run) => run.id === queued!.id)?.status, "queued");
        assert.isTrue(after.runs.find((run) => run.id === queued!.id)?.queueHeld);
        const notices = after.turnItems.filter((item) => item.type === "system_notice");
        assert.lengthOf(notices, 1);
        assert.equal(
          notices[0]?.type === "system_notice" ? notices[0].message : null,
          RESTART_GATE_REASONS.stopped,
        );
      }),
    );

    it.effect("keeps a project's opt-out of continuing after a server update", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const { threadId } = yield* stoppedRun({ name: "opt-out", forServerRestart: true });
        yield* RestartContinuation.resumeAfterRestart(yield* recovery.restartResumeCandidates).pipe(
          Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
        );
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
      }),
    );
  });

  it.effect("edits and removes queued runs", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-queued-edit-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-queued-edit-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-queued-edit-project"),
        title: "Edit queued work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-queued-edit",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-queued-edit-active-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-queued-edit-active-message"),
        text: "Keep the provider occupied.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-queued-edit-queued-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-queued-edit-queued-message"),
        text: "Original queued text.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });

      const before = yield* orchestrator.getThreadProjection(threadId);
      const queuedRun = before.runs.find((run) => run.status === "queued");
      assert.isDefined(queuedRun);

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-edit"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text.",
      });

      const afterEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterEdit.messages.find((message) => message.id === queuedRun.userMessageId)?.text,
        "Updated queued text.",
      );
      const editedItem = afterEdit.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === queuedRun.userMessageId,
      );
      assert.isUndefined(editedItem, "editing queue state must not create a timeline turn item");

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-attachments"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text with an attachment.",
        attachments: [
          {
            type: "image",
            id: "runtime-layer-queued-edit-attachment",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      });
      const afterAttachmentEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterAttachmentEdit.messages
          .find((message) => message.id === queuedRun.userMessageId)
          ?.attachments.map((attachment) => attachment.id),
        ["runtime-layer-queued-edit-attachment"],
      );

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-text-only"),
        threadId,
        runId: queuedRun.id,
        text: "Text-only edit keeps attachments.",
      });
      const afterTextOnlyEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterTextOnlyEdit.messages
          .find((message) => message.id === queuedRun.userMessageId)
          ?.attachments.map((attachment) => attachment.id),
        ["runtime-layer-queued-edit-attachment"],
        "an edit without attachments must leave the stored attachments untouched",
      );

      const emptyEditError = yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("runtime-layer-queued-edit-empty"),
          threadId,
          runId: queuedRun.id,
          text: "   ",
        })
        .pipe(Effect.flip);
      assert.equal(emptyEditError._tag, "OrchestratorCommandRejectedError");

      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("runtime-layer-queued-edit-cancel"),
        threadId,
        runId: queuedRun.id,
      });

      const afterCancel = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterCancel.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
      assert.equal(
        afterCancel.attempts.find((attempt) => attempt.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.equal(
        afterCancel.nodes.find((node) => node.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.isFalse(
        afterCancel.visibleTurnItems.some(
          (row) => row.item.type === "user_message" && row.item.runId === queuedRun.id,
        ),
        "removed queued message must not surface as a transcript row",
      );
      // A removed queued run is never started again.
      assert.isFalse(yield* orchestrator.startQueuedRuns(threadId));

      const cancelAgainError = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("runtime-layer-queued-edit-cancel-again"),
          threadId,
          runId: queuedRun.id,
        })
        .pipe(Effect.flip);
      assert.equal(cancelAgainError._tag, "OrchestratorDispatchError");
    }),
  );
});

it.layer(SharedApplicationDataPlaneTestLayer)("pending provider interruption", (it) => {
  it.effect("interrupts a pending provider start without launching provider work", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projectId = ProjectId.make("runtime-layer-pending-interrupt-project");
      const threadId = ThreadId.make("runtime-layer-pending-interrupt-thread");

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-pending-interrupt-project-create"),
        projectId,
        title: "Pending interrupt project",
        workspaceRoot: "/tmp/runtime-layer-pending-interrupt-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-pending-interrupt-create"),
        threadId,
        projectId,
        title: "Pending interrupt",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-pending-interrupt-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-pending-interrupt-message"),
        text: "Do not reach the provider.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const starting = yield* orchestrator.getThreadProjection(threadId);
      const run = starting.runs[0];
      assert.isDefined(run);
      assert.equal(run.status, "starting");

      const interrupt = yield* threadManagement.interruptThread({
        projectId,
        commandId: CommandId.make("runtime-layer-pending-interrupt-command"),
        threadId,
        runId: run.id,
        reason: "Cancelled before provider start",
      });
      assert.equal(interrupt.type, "interrupt_requested");

      const interrupted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(interrupted.runs[0]?.status, "interrupted");
      assert.equal(interrupted.attempts[0]?.status, "interrupted");
      assert.equal(
        interrupted.nodes.find((node) => node.kind === "root_turn")?.status,
        "interrupted",
      );
      assert.deepEqual(
        interrupted.turnItems.filter((item) => item.runId === run.id).map((item) => item.type),
        ["user_message", "run_interrupt_request", "run_interrupt_result"],
      );
      assert.deepEqual(interrupted.providerTurns, []);
      assert.isFalse(yield* effectWorker.runOnce);
    }),
  );
});

it.layer(SharedApplicationDataPlaneTestLayer)("snooze projection", (it) => {
  it.effect("carries snooze state through the V2 shell projection", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("runtime-layer-snoozed-project");
      const threadId = ThreadId.make("runtime-layer-snoozed-thread");
      const snoozedUntil = "2099-07-25T09:00:00.000Z";

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-snoozed-project-create"),
        projectId,
        title: "Snoozed shell projection",
        workspaceRoot: "/tmp/runtime-layer-snoozed-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-snoozed-thread-create"),
        threadId,
        projectId,
        title: "Snoozed thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("runtime-layer-snoozed-thread-snooze"),
        threadId,
        snoozedUntil,
      });

      const firstProjection = yield* orchestrator.getThreadProjection(threadId);
      const firstSnoozedAt = firstProjection.thread.snoozedAt;
      const firstUpdatedAt = firstProjection.thread.updatedAt;
      assert.isNotNull(firstSnoozedAt);

      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("runtime-layer-snoozed-thread-snooze-again"),
        threadId,
        snoozedUntil,
      });

      const shell = yield* orchestrator.getShellSnapshot();
      const thread = shell.threads.find((candidate) => candidate.id === threadId);
      assert.isDefined(thread);
      assert.equal(DateTime.formatIso(thread.snoozedUntil!), snoozedUntil);
      assert.deepEqual(thread.snoozedAt, firstSnoozedAt);
      assert.deepEqual(thread.updatedAt, firstUpdatedAt);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-snoozed-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-snoozed-message"),
        text: "Wake this thread.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const awakened = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(awakened.thread.snoozedUntil);
      assert.isNull(awakened.thread.snoozedAt);
    }),
  );
});

it.layer(SharedApplicationDataPlaneTestLayer)("visited projection", (it) => {
  it.effect("carries the visited watermark through the V2 shell projection", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("runtime-layer-visited-project");
      const threadId = ThreadId.make("runtime-layer-visited-thread");
      const visitedAt = "2026-07-24T01:00:00.000Z";

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-visited-project-create"),
        projectId,
        title: "Visited shell projection",
        workspaceRoot: "/tmp/runtime-layer-visited-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-visited-thread-create"),
        threadId,
        projectId,
        title: "Visited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const created = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(created.thread.lastVisitedAt);
      const createdUpdatedAt = created.thread.updatedAt;

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-visited-thread-visit"),
        threadId,
        visitedAt,
      });
      const visited = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(visited.thread.lastVisitedAt);
      assert.equal(DateTime.formatIso(visited.thread.lastVisitedAt!), visitedAt);
      // Visiting records read state, not activity: updatedAt must not move.
      assert.deepEqual(visited.thread.updatedAt, createdUpdatedAt);

      // Monotonic: an older watermark (a replay or a stale device) cannot
      // rewind the marker.
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-visited-thread-visit-stale"),
        threadId,
        visitedAt: "2026-07-24T00:30:00.000Z",
      });
      const afterStaleVisit = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(DateTime.formatIso(afterStaleVisit.thread.lastVisitedAt!), visitedAt);

      const shell = yield* orchestrator.getShellSnapshot();
      const thread = shell.threads.find((candidate) => candidate.id === threadId);
      assert.isDefined(thread);
      assert.equal(DateTime.formatIso(thread!.lastVisitedAt!), visitedAt);
      assert.deepEqual(thread!.updatedAt, createdUpdatedAt);

      yield* orchestrator.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make("manual-unread"),
        threadId,
      });
      const unread = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(unread.thread.manualUnreadAt);
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("stale-auto-visit"),
        threadId,
        visitedAt,
      });
      const stillUnread = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(stillUnread.thread.manualUnreadAt, unread.thread.manualUnreadAt);
      // Two reminders created in one clock tick still have distinct tokens.
      yield* orchestrator.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make("newer-manual-unread"),
        threadId,
      });
      const newerUnread = yield* orchestrator.getThreadProjection(threadId);
      assert.notDeepEqual(newerUnread.thread.manualUnreadAt, unread.thread.manualUnreadAt);
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("stale-reminder-read"),
        threadId,
        visitedAt,
        manualUnreadAt: DateTime.formatIso(unread.thread.manualUnreadAt!),
      });
      const afterOldReminderRead = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterOldReminderRead.thread.manualUnreadAt,
        newerUnread.thread.manualUnreadAt,
      );
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("explicit-read"),
        threadId,
        visitedAt,
        manualUnreadAt: DateTime.formatIso(newerUnread.thread.manualUnreadAt!),
      });
      const read = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(read.thread.manualUnreadAt);

      // A read receipt must not decode any transcript, including inherited or
      // unreadable historical rows. It only advances the thread's watermark.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        'item:visited:unreadable-history', ${threadId}, 1, 'dynamic_tool', 'completed',
        ${visitedAt}, '{broken'
      )`;
      const nextVisitedAt = "2026-07-24T02:00:00.000Z";
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-visited-without-history"),
        threadId,
        visitedAt: nextVisitedAt,
      });
      const [watermark] = yield* sql<{ readonly visited_at: string; readonly updated_at: string }>`
        SELECT json_extract(payload_json, '$.lastVisitedAt') AS visited_at, updated_at
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(watermark!.visited_at, nextVisitedAt);
      assert.equal(watermark!.updated_at, DateTime.formatIso(createdUpdatedAt));
      const invalidVisit = yield* orchestrator
        .dispatch({
          type: "thread.visit",
          commandId: CommandId.make("runtime-layer-visited-invalid-timestamp"),
          threadId,
          visitedAt: "invalid-timestamp",
        })
        .pipe(Effect.flip);
      assert.instanceOf(invalidVisit, Orchestrator.OrchestratorDispatchError);
    }),
  );
});

it.layer(SharedApplicationDataPlaneTestLayer)("shared application data plane", (it) => {
  it.effect("orders retained project transactions and V2 thread transactions in one source", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("runtime-layer-shared-project");
      const threadId = ThreadId.make("runtime-layer-shared-thread");
      const projectInput = {
        commandId: CommandId.make("runtime-layer-shared-project-create"),
        projectId,
        title: "Shared application source",
        workspaceRoot: "/tmp/runtime-layer-shared-project",
      };

      const created = yield* projects.create(projectInput);
      const retried = yield* projects.create(projectInput);
      assert.deepEqual(retried, created);

      const delivered = yield* Queue.unbounded<ApplicationStoredEvent>();
      yield* applicationEvents.streamApplicationEvents().pipe(
        Stream.take(2),
        Stream.runForEach((event) => Queue.offer(delivered, event)),
        Effect.forkScoped,
      );

      const projectEvent = yield* Queue.take(delivered);
      assert.isTrue("aggregateKind" in projectEvent && projectEvent.aggregateId === projectId);

      const threadResult = yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-shared-thread-create"),
        threadId,
        projectId,
        title: "Shared thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const threadEvent = yield* Queue.take(delivered);

      assert.equal(threadEvent.sequence, threadResult.sequence);
      assert.isAbove(threadEvent.sequence, projectEvent.sequence);
      assert.isTrue("aggregateKind" in projectEvent);
      assert.isTrue("event" in threadEvent);
      assert.equal((yield* projects.getById(projectId))._tag, "Some");

      const retainedReceipts = yield* sql<{
        readonly aggregate_kind: string;
        readonly aggregate_id: string;
      }>`
        SELECT aggregate_kind, aggregate_id
        FROM orchestration_command_receipts
        ORDER BY result_sequence ASC
      `;
      assert.deepEqual(retainedReceipts, [
        { aggregate_kind: "project", aggregate_id: projectId },
        { aggregate_kind: "thread", aggregate_id: threadId },
      ]);

      const retiredWrites = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_v2_events) +
          (SELECT COUNT(*) FROM orchestration_v2_command_receipts) AS count
      `;
      assert.equal(retiredWrites[0]?.count, 0);
    }),
  );
});

it.layer(
  TestLayer.pipe(
    Layer.provideMerge(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
  ),
)("usage-limit recovery", (it) => {
  it.effect.each([
    "interrupted",
    "restart_cancelled",
    "provider_error",
    "usage_limit",
    "usage_limit_unknown",
    "usage_limit_switch",
    "usage_limit_switch_open_question",
    "usage_limit_thread_switch",
  ] as const)("manually resumes an %s run ahead of its queued message only once", (reason) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`manual-resume:${reason}`);
      const projectId = ProjectId.make(`manual-resume:project:${reason}`);
      const now = yield* DateTime.now;
      const createdAt = DateTime.formatIso(now);
      yield* seedProject({
        projectId,
        title: "Resume project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt,
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`manual-resume:create:${reason}`),
        threadId,
        projectId,
        title: "Interrupted thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`manual-resume:start:${reason}`),
        threadId,
        messageId: MessageId.make(`manual-resume:start:${reason}`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`manual-resume:queue:${reason}`),
        threadId,
        messageId: MessageId.make(`manual-resume:queue:${reason}`),
        text: "Follow up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const [source, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs as [
        OrchestrationV2Run,
        OrchestrationV2Run,
      ];
      // A user stop holds the queue as the run ends (thread.turn.interrupt with
      // holdQueue). Without the hold, the terminal-run worker may start the
      // queued run before the resume below, depending on fiber scheduling.
      yield* events.write({
        events: [
          {
            id: EventId.make(`manual-resume:hold:${reason}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...queued, queueHeld: true },
          },
          {
            id: EventId.make(`manual-resume:stop:${reason}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...source,
              ...(reason === "restart_cancelled"
                ? { status: "cancelled" as const, stoppedByRestart: true, startedAt: now }
                : { status: reason === "interrupted" ? "interrupted" : "failed" }),
              completedAt: now,
            },
          },
        ],
      });
      let scheduledResume: ReturnType<typeof limitRecoveryCommand> = null;
      if (reason !== "interrupted" && reason !== "restart_cancelled") {
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
        yield* events.write({
          events: [
            {
              id: EventId.make(`manual-resume:error:${reason}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`manual-resume:error:${reason}`),
                type: "error",
                threadId,
                runId: source.id,
                nodeId: source.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: reason === "provider_error" ? "Provider error" : "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  // Any failed run can be continued, not only one that hit a limit.
                  class: reason === "provider_error" ? "provider_error" : "usage_limit",
                  message: reason === "provider_error" ? "Overloaded." : "Plan limit reached.",
                  code: reason === "provider_error" ? null : "usageLimitExceeded",
                  retryable: null,
                  ...(reason === "usage_limit" ? { resetAt } : {}),
                },
              },
            },
          ],
        });
        if (reason === "usage_limit") {
          const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          yield* orchestrator.dispatch(
            limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now))!,
          );
          const armed = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          scheduledResume = limitRecoveryCommand(armed, true, Date.parse(resetAt));
          assert.isNotNull(scheduledResume);
        }
      }
      const resume = (suffix: string) => ({
        type: "message.dispatch" as const,
        commandId: CommandId.make(`manual-resume:${suffix}:${reason}`),
        threadId,
        messageId: MessageId.make(`manual-resume:${suffix}:${reason}`),
        manualContinuationOfRunId: source.id,
        ...(reason === "usage_limit_switch" || reason === "usage_limit_switch_open_question"
          ? { modelSelection: { ...modelSelection, instanceId: alternateInstanceId } }
          : {}),
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "user" as const,
        creationSource: "web" as const,
      });
      const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
      const quotaProvider = { instanceId: source.providerInstanceId } as ServerProvider;
      if (reason.startsWith("usage_limit_") && reason !== "usage_limit") {
        yield* quota.record(source.providerInstanceId);
        assert.isTrue((yield* quota.inspect(quotaProvider)).blocked);
      }
      if (reason === "usage_limit_switch_open_question") {
        // An `ask_user` question still waiting on the user must not refuse Continue.
        const questionNodeId = source.rootNodeId!;
        yield* events.write({
          events: [
            {
              id: EventId.make(`manual-resume:question:${reason}`),
              type: "runtime-request.updated",
              threadId,
              nodeId: questionNodeId,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make(`manual-resume:question:${reason}`),
                nodeId: questionNodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });
      }
      if (reason === "usage_limit_thread_switch") {
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`manual-resume:switch:${reason}`),
          threadId,
          modelSelection: { ...modelSelection, instanceId: alternateInstanceId },
        });
      }
      yield* orchestrator.dispatch(resume("first"));
      if (reason === "usage_limit_unknown")
        assert.isFalse((yield* quota.inspect(quotaProvider)).blocked);
      if (reason.startsWith("usage_limit_switch") || reason === "usage_limit_thread_switch")
        assert.isTrue((yield* quota.inspect(quotaProvider)).blocked);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.runs[2]?.providerInstanceId,
        reason.startsWith("usage_limit_switch") || reason === "usage_limit_thread_switch"
          ? alternateInstanceId
          : source.providerInstanceId,
      );
      assert.lengthOf(after.runs, 3);
      assert.equal(after.runs[1]?.status, "queued");
      assert.equal(after.runs[2]?.status, "starting");
      assert.equal(
        (yield* orchestrator.dispatch(resume("second")).pipe(Effect.exit))._tag,
        "Failure",
      );
      if (scheduledResume !== null) {
        yield* TestClock.adjust("1 minute");
        yield* orchestrator.dispatch(scheduledResume);
      }
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 3);
    }),
  );

  it.effect.each([
    "resume",
    "queued-resume",
    "cancel",
    "rearm",
    "snooze-race",
    "new-message",
    "archive",
    "settle",
    "replacement",
    "manual-snooze",
    "manual-snooze-after-recovery",
    "invalid-snooze",
    "snooze-only",
    "snooze-resume",
    "cancel-resume-keep-snooze",
    "wake-preserve-resume",
    "independent-patches",
    "expired-snooze",
    "wake",
  ] as const)("guards a scheduled usage-limit continuation against %s", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`recovery:${scenario}`);
      const projectId = ProjectId.make(`recovery:project:${scenario}`);
      yield* seedProject({
        projectId,
        title: "Recovery project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`recovery:create:${scenario}`),
        threadId,
        projectId,
        title: "Limited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`recovery:message:${scenario}`),
        threadId,
        messageId: MessageId.make(`recovery:message:${scenario}`),
        text: "Work on this.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      if (scenario === "queued-resume") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`recovery:queued:${scenario}`),
          threadId,
          messageId: MessageId.make(`recovery:queued:${scenario}`),
          text: "Run after recovery.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const resetAt =
        scenario === "invalid-snooze"
          ? "not-a-date"
          : DateTime.formatIso(DateTime.add(now, { minutes: 1 })).replace(
              "Z",
              scenario === "wake" ? "+00:00" : "Z",
            );
      yield* events.write({
        commandId: CommandId.make(`recovery:failure:${scenario}`),
        events: [
          {
            id: EventId.make(`recovery:run:${scenario}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          },
          {
            id: EventId.make(`recovery:error:${scenario}`),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`recovery:error:${scenario}`),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      if (scenario === "queued-resume") {
        const queuedRun = projection.runs[1]!;
        yield* events.write({
          events: [
            {
              id: EventId.make("recovery:held:queued-resume"),
              type: "run.updated",
              threadId,
              runId: queuedRun.id,
              occurredAt: now,
              payload: { ...queuedRun, queueHeld: true },
            },
          ],
        });
        const resumeHeldQueue = yield* orchestrator
          .dispatch({
            type: "queue.resume",
            commandId: CommandId.make("recovery:resume-held:queued-resume"),
            threadId,
          })
          .pipe(Effect.exit);
        assert.equal(resumeHeldQueue._tag, "Failure");
        assert.isTrue((yield* orchestrator.getThreadProjection(threadId)).runs[1]?.queueHeld);
      }
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      assert.isNull(limitRecoveryCommand(shell, false, DateTime.toEpochMillis(now)));
      if (scenario === "invalid-snooze") {
        const result = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("recovery:invalid-snooze"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, snooze: true },
          })
          .pipe(Effect.exit);
        assert.equal(result._tag, "Failure");
        const current = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(current.thread.limitRecovery ?? null);
        assert.isNull(current.thread.snoozedUntil);
        return;
      }
      const snooze = [
        "snooze-only",
        "manual-snooze-after-recovery",
        "snooze-resume",
        "wake",
        "cancel-resume-keep-snooze",
        "wake-preserve-resume",
      ].includes(scenario);
      const autoResume = scenario !== "snooze-only" && scenario !== "wake";
      const arm = limitRecoveryCommand(shell, autoResume, DateTime.toEpochMillis(now), snooze);
      assert.isNotNull(arm);
      yield* orchestrator.dispatch(arm!);
      let armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      assert.deepEqual(armedShell.limitRecovery, {
        runId: run.id,
        resetAt,
        autoResume,
        snooze,
        requestId: arm!.commandId,
      });
      if (snooze)
        assert.equal(DateTime.toEpochMillis(armedShell.snoozedUntil!), Date.parse(resetAt));
      if (scenario === "cancel-resume-keep-snooze" || scenario === "wake-preserve-resume") {
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:independent-choice:${scenario}`),
          threadId,
          limitRecovery: {
            runId: run.id,
            resetAt,
            autoResume: scenario === "wake-preserve-resume",
            snooze: scenario === "cancel-resume-keep-snooze",
          },
        });
        armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        if (scenario === "cancel-resume-keep-snooze") {
          assert.equal(DateTime.toEpochMillis(armedShell.snoozedUntil!), Date.parse(resetAt));
          // Failed runtime timestamps advance with metadata. Acknowledging the
          // same failed run must not turn cancellation into an early wake.
          assert.equal(
            DateTime.toEpochMillis(armedShell.snoozedAt!),
            DateTime.toEpochMillis(armedShell.updatedAt),
          );
          assert.isFalse(armedShell.limitRecovery!.autoResume);
        } else {
          assert.isNull(armedShell.snoozedUntil);
          assert.isNull(armedShell.snoozedAt);
          assert.isTrue(armedShell.limitRecovery!.autoResume);
        }
      }
      if (scenario === "independent-patches") {
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-snooze"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, snooze: true },
        });
        let current = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(current.thread.limitRecovery!.autoResume);
        assert.isTrue(current.thread.limitRecovery!.snooze);
        // This is also the payload an older auto-resume-only client sends.
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-cancel-resume"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false },
        });
        current = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(current.thread.limitRecovery!.autoResume);
        assert.isTrue(current.thread.limitRecovery!.snooze);
        assert.equal(DateTime.toEpochMillis(current.thread.snoozedUntil!), Date.parse(resetAt));
        assert.equal(
          DateTime.toEpochMillis(current.thread.snoozedAt!),
          DateTime.toEpochMillis(current.thread.updatedAt),
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-resume"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        assert.isTrue(armedShell.limitRecovery!.autoResume);
        assert.isTrue(armedShell.limitRecovery!.snooze);
      }
      if (scenario === "manual-snooze" || scenario === "manual-snooze-after-recovery") {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`recovery:manual-snooze:${scenario}`),
          threadId,
          snoozedUntil: resetAt,
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:manual-cancel:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: false },
        });
        assert.equal(
          DateTime.toEpochMillis(
            (yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil!,
          ),
          Date.parse(resetAt),
        );
        yield* orchestrator.dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(`recovery:manual-wake:${scenario}`),
          threadId,
          reason: "user",
        });
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
      }
      if (scenario === "wake") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:wake:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: false },
        });
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
      }
      assert.isNull(limitRecoveryCommand(armedShell, true, DateTime.toEpochMillis(now)));
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`recovery:early:${scenario}`),
        messageId: MessageId.make(`recovery:early:${scenario}`),
        threadId,
        usageLimitContinuationOfRunId: run.id,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).runs,
        scenario === "queued-resume" ? 2 : 1,
      );
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        armedShell,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      if (autoResume && scenario !== "cancel-resume-keep-snooze") assert.isNotNull(resume);
      else assert.isNull(resume);
      if (scenario === "snooze-race") {
        const wakeAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("recovery:raced-snooze"),
          threadId,
          snoozedUntil: wakeAt,
        });
        yield* orchestrator.dispatch(resume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
        yield* TestClock.adjust("1 minute");
        const current = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const freshResume = limitRecoveryCommand(
          current,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert.isNotNull(freshResume);
        assert.notEqual(freshResume!.commandId, resume!.commandId);
        yield* orchestrator.dispatch(freshResume!);
        yield* orchestrator.dispatch(freshResume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      }
      if (scenario === "expired-snooze") {
        const staleSnooze = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("recovery:expired-snooze"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, snooze: true },
          })
          .pipe(Effect.exit);
        assert.equal(staleSnooze._tag, "Failure");
        const current = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(current.thread.snoozedUntil);
        assert.isFalse(current.thread.limitRecovery!.snooze);
        assert.isTrue(current.thread.limitRecovery!.autoResume);
      }

      if (scenario === "cancel" || scenario === "rearm")
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:cancel:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false },
        });
      if (scenario === "archive")
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`recovery:archive:${scenario}`),
          threadId,
        });
      if (scenario === "new-message")
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`recovery:new-message:${scenario}`),
          threadId,
          messageId: MessageId.make(`recovery:new-message:${scenario}`),
          text: "I will continue manually.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
      if (scenario === "settle")
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`recovery:settle:${scenario}`),
          threadId,
        });
      if (scenario === "replacement") {
        const current = yield* orchestrator.getThreadProjection(threadId);
        const error = current.turnItems.find((item) => item.type === "error")!;
        if (error.type !== "error") throw new Error("Expected provider error");
        yield* events.write({
          commandId: CommandId.make(`recovery:replacement:${scenario}`),
          events: [
            {
              id: EventId.make(`recovery:replacement:${scenario}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...error,
                failure: {
                  ...error.failure,
                  class: "provider_error",
                  message: "A replacement failure.",
                },
              },
            },
          ],
        });
      }
      if (scenario === "rearm") {
        yield* orchestrator.dispatch(resume!);
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:rearm:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        yield* orchestrator.dispatch(resume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
        const rearmedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const freshResume = limitRecoveryCommand(
          rearmedShell,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert.isNotNull(freshResume);
        assert.notEqual(freshResume!.commandId, resume!.commandId);
        yield* orchestrator.dispatch(freshResume!);
        yield* orchestrator.dispatch(freshResume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      if (resume !== null) {
        yield* orchestrator.dispatch(resume);
        yield* orchestrator.dispatch(resume);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(
        after.runs,
        before.runs.length +
          (scenario === "resume" ||
          scenario === "queued-resume" ||
          scenario === "snooze-resume" ||
          scenario === "wake-preserve-resume" ||
          scenario === "independent-patches" ||
          scenario === "expired-snooze"
            ? 1
            : 0),
      );
      assert.lengthOf(
        after.messages,
        before.messages.length +
          (scenario === "resume" ||
          scenario === "queued-resume" ||
          scenario === "snooze-resume" ||
          scenario === "wake-preserve-resume" ||
          scenario === "independent-patches" ||
          scenario === "expired-snooze"
            ? 1
            : 0),
      );
      if (scenario === "queued-resume") {
        assert.equal(after.runs[1]?.status, "queued");
        assert.isTrue(after.runs[1]?.queueHeld);
        const continuation = after.runs[2]!;
        const completedAt = yield* DateTime.now;
        yield* events.write({
          events: [
            {
              id: EventId.make("recovery:continuation-completed:queued-resume"),
              type: "run.updated",
              threadId,
              runId: continuation.id,
              occurredAt: completedAt,
              payload: { ...continuation, status: "completed", completedAt },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("recovery:resume-held-after-limit:queued-resume"),
          threadId,
        });
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(resumed.runs[1]?.status, "starting");
        assert.isFalse(resumed.runs[1]?.queueHeld);
      }
    }),
  );
  it.effect(
    "admits an armed usage-limit continuation before resetAt once ProviderQuotaStore.release clears the hold",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
        const threadId = ThreadId.make("early-reset:thread");
        const projectId = ProjectId.make("early-reset:project");
        const now = yield* DateTime.now;
        yield* seedProject({
          projectId,
          title: "Early reset project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(now),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("early-reset:create"),
          threadId,
          projectId,
          title: "Waiting on reset",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("early-reset:turn-1"),
          threadId,
          messageId: MessageId.make("early-reset:msg-1"),
          text: "Do the work.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const resetAt = DateTime.formatIso(DateTime.add(now, { days: 6 }));
        yield* events.write({
          events: [
            {
              id: EventId.make("early-reset:error"),
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("early-reset:error-item"),
                type: "error",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Usage limit reached",
                  code: "usageLimitExceeded",
                  retryable: null,
                  resetAt,
                },
              },
            },
            {
              id: EventId.make("early-reset:failed"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "failed", completedAt: now },
            },
          ],
        });
        yield* quota.record(modelSelection.instanceId, resetAt);
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const arm = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now), true);
        assert.isNotNull(arm);
        yield* orchestrator.dispatch(arm!);

        const armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        // Auto-snoozed until resetAt.
        assert.isNotNull(armedShell.snoozedUntil);

        // Before quota release: a premature continuation command is rejected.
        const earlyCmd = limitRecoveryCommand(
          armedShell,
          true,
          DateTime.toEpochMillis(now),
          true,
          true,
        );
        assert.isNotNull(earlyCmd);
        yield* orchestrator.dispatch(earlyCmd!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);

        // Release quota hold (simulating reset credit redemption) and re-arm fresh requestId.
        yield* TestClock.adjust("5 seconds");
        yield* quota.release(modelSelection.instanceId);
        const refreshedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const freshCmd = limitRecoveryCommand(
          refreshedShell,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
          true,
          true,
        );
        assert.isNotNull(freshCmd);
        yield* orchestrator.dispatch(freshCmd!);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 2);
        assert.isNull(after.thread.snoozedUntil);
      }),
  );

  it.effect(
    "cancels held lower-ordinal queued runs when a fresh turn starts directly while preserving unheld queued runs",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("superseded-queue:project");
        yield* seedProject({
          projectId,
          title: "Superseded queue project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(now),
        });

        // Case 1: held queued run behind a failed turn is cancelled when a fresh turn starts directly.
        const heldThreadId = ThreadId.make("superseded-queue:held");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("superseded-queue:held:create"),
          threadId: heldThreadId,
          projectId,
          title: "Held queue superseded",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("superseded-queue:held:turn-1"),
          threadId: heldThreadId,
          messageId: MessageId.make("superseded-queue:held:msg-1"),
          text: "First turn.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("superseded-queue:held:turn-2"),
          threadId: heldThreadId,
          messageId: MessageId.make("superseded-queue:held:msg-2"),
          text: "Queued turn that becomes held.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const beforeHold = yield* orchestrator.getThreadProjection(heldThreadId);
        const run1 = beforeHold.runs[0]!;
        const run2 = beforeHold.runs[1]!;
        assert.equal(run2.status, "queued");
        yield* events.write({
          events: [
            {
              id: EventId.make("superseded-queue:held:fail-1"),
              type: "run.updated",
              threadId: heldThreadId,
              runId: run1.id,
              occurredAt: now,
              payload: { ...run1, status: "failed", completedAt: now },
            },
            {
              id: EventId.make("superseded-queue:held:hold-2"),
              type: "run.updated",
              threadId: heldThreadId,
              runId: run2.id,
              occurredAt: now,
              payload: { ...run2, queueHeld: true },
            },
          ],
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("superseded-queue:held:turn-3"),
          threadId: heldThreadId,
          messageId: MessageId.make("superseded-queue:held:msg-3"),
          text: "Fresh turn supersedes held queue.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });

        const afterFresh = yield* orchestrator.getThreadProjection(heldThreadId);
        assert.lengthOf(afterFresh.runs, 3);
        const reconciledRun2 = afterFresh.runs.find((run) => run.id === run2.id)!;
        const freshRun3 = afterFresh.runs[2]!;
        assert.equal(reconciledRun2.status, "cancelled");
        assert.isNull(reconciledRun2.queuePosition ?? null);
        assert.isFalse(reconciledRun2.queueHeld);
        assert.equal(freshRun3.status, "starting");

        // Case 2: an unheld live queued run is NOT cancelled by a direct dispatch.
        const unheldThreadId = ThreadId.make("superseded-queue:unheld");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("superseded-queue:unheld:create"),
          threadId: unheldThreadId,
          projectId,
          title: "Unheld live queue preserved",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("superseded-queue:unheld:turn-1"),
          threadId: unheldThreadId,
          messageId: MessageId.make("superseded-queue:unheld:msg-1"),
          text: "First turn.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("superseded-queue:unheld:turn-2"),
          threadId: unheldThreadId,
          messageId: MessageId.make("superseded-queue:unheld:msg-2"),
          text: "Live unheld queued turn.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const beforeUnheld = yield* orchestrator.getThreadProjection(unheldThreadId);
        const uRun1 = beforeUnheld.runs[0]!;
        const uRun2 = beforeUnheld.runs[1]!;
        yield* events.write({
          events: [
            {
              id: EventId.make("superseded-queue:unheld:complete-1"),
              type: "run.updated",
              threadId: unheldThreadId,
              runId: uRun1.id,
              occurredAt: now,
              payload: { ...uRun1, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("superseded-queue:unheld:turn-3"),
          threadId: unheldThreadId,
          messageId: MessageId.make("superseded-queue:unheld:msg-3"),
          text: "Concurrent dispatch while unheld queue awaits drain.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const afterUnheld = yield* orchestrator.getThreadProjection(unheldThreadId);
        assert.equal(afterUnheld.runs.find((run) => run.id === uRun2.id)?.status, "starting");
        assert.equal(afterUnheld.runs[2]?.status, "queued");
      }),
  );

  it.effect(
    "preserves held queued runs across recovery continuations, /compact, and background deliveries in live and restart paths",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("preserved-queue:project");
        const threadId = ThreadId.make("preserved-queue:thread");

        yield* seedProject({
          projectId,
          title: "Preserved queue",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(now),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("preserved-queue:create"),
          threadId,
          projectId,
          title: "Preserved held queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:turn-1"),
          threadId,
          messageId: MessageId.make("preserved-queue:msg-1"),
          text: "First turn.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:turn-2"),
          threadId,
          messageId: MessageId.make("preserved-queue:msg-2"),
          text: "Queued turn that becomes held.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const beforeHold = yield* orchestrator.getThreadProjection(threadId);
        const run1 = beforeHold.runs[0]!;
        const heldRun = beforeHold.runs[1]!;
        yield* events.write({
          events: [
            {
              id: EventId.make("preserved-queue:fail-1"),
              type: "run.updated",
              threadId,
              runId: run1.id,
              occurredAt: now,
              payload: { ...run1, status: "failed", completedAt: now },
            },
            {
              id: EventId.make("preserved-queue:hold-2"),
              type: "run.updated",
              threadId,
              runId: heldRun.id,
              occurredAt: now,
              payload: { ...heldRun, queueHeld: true },
            },
          ],
        });

        const completeLatestRun = (eventId: string) =>
          Effect.gen(function* () {
            const current = yield* orchestrator.getThreadProjection(threadId);
            const latest = current.runs[current.runs.length - 1]!;
            yield* events.write({
              events: [
                {
                  id: EventId.make(eventId),
                  type: "run.updated",
                  threadId,
                  runId: latest.id,
                  occurredAt: now,
                  payload: { ...latest, status: "completed", completedAt: now },
                },
              ],
            });
          });

        // 1. unsupported-history recovery continuation
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:unsupported-history"),
          threadId,
          messageId: MessageId.make(unsupportedHistoryRecoveryMessageId(run1.id)),
          text: "Continue after unsupported history.",
          attachments: [],
          continuationOfRunId: run1.id,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        });
        const afterHistory = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterHistory.runs.find((r) => r.id === heldRun.id)?.status, "queued");
        assert.isTrue(afterHistory.runs.find((r) => r.id === heldRun.id)?.queueHeld);
        assert.equal(afterHistory.runs[afterHistory.runs.length - 1]?.continuationOfRunId, run1.id);
        yield* completeLatestRun("preserved-queue:complete-history");

        // 2. prompt-too-long recovery continuation (even via legacy messageId alone)
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:ptl-retry"),
          threadId,
          messageId: MessageId.make(promptTooLongRecoveryMessageId("retry", run1.id)),
          text: "Continue after compaction.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        });
        const afterPtl = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterPtl.runs.find((r) => r.id === heldRun.id)?.status, "queued");
        assert.isTrue(afterPtl.runs.find((r) => r.id === heldRun.id)?.queueHeld);
        assert.equal(afterPtl.runs[afterPtl.runs.length - 1]?.continuationOfRunId, run1.id);
        yield* completeLatestRun("preserved-queue:complete-ptl");

        // 3. wake-retry recovery continuation
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:wake-retry"),
          threadId,
          messageId: MessageId.make(wakeRetryMessageId(run1.id)),
          text: "Retry silent wake.",
          attachments: [],
          continuationOfRunId: run1.id,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        });
        const afterWake = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterWake.runs.find((r) => r.id === heldRun.id)?.status, "queued");
        assert.isTrue(afterWake.runs.find((r) => r.id === heldRun.id)?.queueHeld);
        assert.equal(afterWake.runs[afterWake.runs.length - 1]?.continuationOfRunId, run1.id);
        yield* completeLatestRun("preserved-queue:complete-wake");

        // 4. Native maintenance command (/compact)
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:compact"),
          threadId,
          messageId: MessageId.make("preserved-queue:msg-compact"),
          text: "/compact",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const afterCompact = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterCompact.runs.find((r) => r.id === heldRun.id)?.status, "queued");
        assert.isTrue(afterCompact.runs.find((r) => r.id === heldRun.id)?.queueHeld);
        assert.isTrue(afterCompact.runs[afterCompact.runs.length - 1]?.preservesHeldQueue);
        yield* completeLatestRun("preserved-queue:complete-compact");

        // 5. Background notification delivery
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:notification"),
          threadId,
          messageId: MessageId.make("preserved-queue:msg-notification"),
          text: "Background notification.",
          attachments: [],
          notification: {
            source: { kind: "background_task" },
            outcome: "completed",
            summary: "Background task finished",
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const afterNotification = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterNotification.runs.find((r) => r.id === heldRun.id)?.status, "queued");
        assert.isTrue(afterNotification.runs.find((r) => r.id === heldRun.id)?.queueHeld);
        assert.isTrue(
          afterNotification.runs[afterNotification.runs.length - 1]?.preservesHeldQueue,
        );
        yield* completeLatestRun("preserved-queue:complete-notification");

        // 6. Scheduled task delivery
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("preserved-queue:scheduled"),
          threadId,
          messageId: MessageId.make("preserved-queue:msg-scheduled"),
          text: "Scheduled check-in.",
          attachments: [],
          scheduledTaskId: ScheduledTaskId.make("sched-1"),
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        });
        const afterScheduled = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterScheduled.runs.find((r) => r.id === heldRun.id)?.status, "queued");
        assert.isTrue(afterScheduled.runs.find((r) => r.id === heldRun.id)?.queueHeld);
        assert.isTrue(afterScheduled.runs[afterScheduled.runs.length - 1]?.preservesHeldQueue);
        yield* completeLatestRun("preserved-queue:complete-scheduled");

        // Startup reconciliation agrees with live dispatch: none of the recovery, maintenance, or
        // background runs supersede the held queued user turn.
        const finalProjection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(findSupersededQueuedRuns(finalProjection.runs), []);

        // Explicitly cancelling the held queued run clears queueHeld.
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("preserved-queue:cancel-held"),
          threadId,
          runId: heldRun.id,
        });
        const afterCancel = yield* orchestrator.getThreadProjection(threadId);
        const cancelledHeld = afterCancel.runs.find((r) => r.id === heldRun.id)!;
        assert.equal(cancelledHeld.status, "cancelled");
        assert.isFalse(cancelledHeld.queueHeld);
      }),
  );

  describe("a conversation that no longer fits the model", () => {
    // The server reacts to a terminal run on its own fibers, in real time.
    const realDelay = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    const setup = (name: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`prompt-too-long:${name}`);
        const projectId = ProjectId.make(`prompt-too-long:project:${name}`);
        yield* seedProject({
          projectId,
          title: "Long conversation",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`prompt-too-long:create:${name}`),
          threadId,
          projectId,
          title: "Long conversation",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`prompt-too-long:message:${name}`),
          threadId,
          messageId: MessageId.make(`prompt-too-long:message:${name}`),
          text: "Keep going.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        let ended = 0;
        const end = (
          runId: RunId,
          status: "completed" | "failed" | "interrupted",
          failure?: { readonly class: "provider_error" | "usage_limit"; readonly code: string },
          reply?: string,
        ) =>
          Effect.gen(function* () {
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (candidate) => candidate.id === runId,
            )!;
            const now = yield* DateTime.now;
            ended += 1;
            const id = `prompt-too-long:${name}:${ended}`;
            yield* events.write({
              events: [
                ...(failure === undefined
                  ? []
                  : [
                      {
                        id: EventId.make(`${id}:error`),
                        type: "turn-item.updated" as const,
                        threadId,
                        occurredAt: now,
                        payload: {
                          id: TurnItemId.make(`${id}:error`),
                          type: "error" as const,
                          threadId,
                          runId: run.id,
                          nodeId: run.rootNodeId,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: 2,
                          status: "failed" as const,
                          title: "Turn failed",
                          startedAt: now,
                          completedAt: now,
                          updatedAt: now,
                          failure: {
                            class: failure.class,
                            message: "failed",
                            code: failure.code,
                            retryable: null,
                          },
                        },
                      },
                    ]),
                ...(reply === undefined
                  ? []
                  : [
                      {
                        id: EventId.make(`${id}:reply`),
                        type: "turn-item.updated" as const,
                        threadId,
                        occurredAt: now,
                        payload: {
                          id: TurnItemId.make(`${id}:reply`),
                          type: "assistant_message" as const,
                          threadId,
                          runId: run.id,
                          nodeId: run.rootNodeId,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: 3,
                          status: "completed" as const,
                          title: null,
                          startedAt: now,
                          completedAt: now,
                          updatedAt: now,
                          messageId: MessageId.make(`${id}:reply`),
                          text: reply,
                          streaming: false,
                        },
                      },
                    ]),
                {
                  id: EventId.make(`${id}:run`),
                  type: "run.updated" as const,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status, completedAt: now },
                },
              ],
            });
          });
        const tooLong = { class: "provider_error", code: "prompt_too_long" } as const;
        let knownRuns = 1;
        const nextRun = Effect.gen(function* () {
          // Reactions to a terminal run are driven by the clock, so advance it while waiting.
          let projection = yield* orchestrator.getThreadProjection(threadId);
          for (
            let attempt = 0;
            attempt < 200 && projection.runs.length <= knownRuns;
            attempt += 1
          ) {
            yield* TestClock.adjust("1 second");
            yield* realDelay;
            projection = yield* orchestrator.getThreadProjection(threadId);
          }
          assert.isAbove(
            projection.runs.length,
            knownRuns,
            "the server did not start the next step",
          );
          const run = projection.runs[knownRuns]!;
          knownRuns += 1;
          return {
            run,
            message: projection.messages.find((message) => message.id === run.userMessageId)!,
          };
        });
        const settleReactions = Effect.gen(function* () {
          for (let attempt = 0; attempt < 10; attempt += 1) {
            yield* TestClock.adjust("1 second");
            yield* realDelay;
          }
        });
        const runCount = orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.runs.length));
        const firstRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        return { end, tooLong, nextRun, settleReactions, runCount, firstRun };
      });

    it.effect("compacts the conversation, then runs the request again once", () =>
      Effect.gen(function* () {
        const { end, tooLong, nextRun, settleReactions, runCount, firstRun } =
          yield* setup("compact-retry");
        yield* end(firstRun.id, "failed", tooLong);
        const compact = yield* nextRun;
        assert.equal(compact.message.text, "/compact");
        assert.equal(compact.message.id, `message:prompt-too-long-recovery:compact:${firstRun.id}`);
        yield* end(compact.run.id, "completed");
        const retry = yield* nextRun;
        assert.equal(retry.message.id, `message:prompt-too-long-recovery:retry:${firstRun.id}`);
        assert.include(retry.message.text, "Continue the request you were working on");
        yield* end(retry.run.id, "completed");
        yield* settleReactions;
        assert.equal(yield* runCount, 3);
      }),
    );

    it.effect("continues in a fresh session when compaction fails", () =>
      Effect.gen(function* () {
        const { end, tooLong, nextRun, settleReactions, runCount, firstRun } =
          yield* setup("compact-fails");
        yield* end(firstRun.id, "failed", tooLong);
        const compact = yield* nextRun;
        yield* end(compact.run.id, "failed", tooLong);
        const fresh = yield* nextRun;
        assert.equal(fresh.message.id, `message:prompt-too-long-recovery:fresh:${firstRun.id}`);
        yield* end(fresh.run.id, "completed");
        yield* settleReactions;
        assert.equal(yield* runCount, 3);
      }),
    );

    it.effect("tries a fresh session when the retry is still too long, then stops", () =>
      Effect.gen(function* () {
        const { end, tooLong, nextRun, settleReactions, runCount, firstRun } =
          yield* setup("retry-fails");
        yield* end(firstRun.id, "failed", tooLong);
        const compact = yield* nextRun;
        yield* end(compact.run.id, "completed");
        const retry = yield* nextRun;
        yield* end(retry.run.id, "failed", tooLong);
        const fresh = yield* nextRun;
        yield* end(fresh.run.id, "failed", tooLong);
        yield* settleReactions;
        // Original, compact, retry, fresh: no fifth run, however many times the failure repeats.
        assert.equal(yield* runCount, 4);
      }),
    );

    it.effect("recovers rejected native history once with the same model, then stops", () =>
      Effect.gen(function* () {
        const { end, nextRun, settleReactions, runCount, firstRun } =
          yield* setup("unsupported-history");
        const failure = { class: "provider_error", code: "codex_unsupported_history" } as const;
        yield* end(firstRun.id, "failed", failure);
        const fresh = yield* nextRun;
        assert.equal(fresh.message.id, `message:unsupported-history-recovery:${firstRun.id}`);
        assert.deepEqual(fresh.run.modelSelection, firstRun.modelSelection);
        assert.include(fresh.message.text, "do not repeat completed actions");
        yield* end(fresh.run.id, "failed", failure);
        yield* settleReactions;
        assert.equal(yield* runCount, 2);
      }),
    );

    it.effect("leaves a usage limit to its own recovery", () =>
      Effect.gen(function* () {
        const { end, settleReactions, runCount, firstRun } = yield* setup("usage-limit");
        yield* end(firstRun.id, "failed", { class: "usage_limit", code: "usageLimitExceeded" });
        yield* settleReactions;
        assert.equal(yield* runCount, 1);
      }),
    );

    it.effect("asks once to continue a run that ends saying work is still under way", () =>
      Effect.gen(function* () {
        const { end, nextRun, settleReactions, runCount, firstRun } =
          yield* setup("unfinished-turn");
        yield* end(
          firstRun.id,
          "completed",
          undefined,
          "The fix is pushed. CI is still running, and I'll merge it once the checks pass.",
        );
        const followup = yield* nextRun;
        assert.equal(followup.message.id, `message:unfinished-turn:${firstRun.id}`);
        assert.include(followup.message.text, "nothing is running that will bring you back");
        assert.deepEqual(followup.run.modelSelection, firstRun.modelSelection);
        // The follow-up's own run ends the same way: no second follow-up.
        yield* end(followup.run.id, "completed", undefined, "Review is underway.");
        yield* settleReactions;
        assert.equal(yield* runCount, 2);
      }),
    );

    it.effect("writes a guessed first title again once, when a run completes", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { end, settleReactions, runCount, firstRun } = yield* setup("title-refine");
        const threadId = firstRun.threadId;
        const guessId = CommandId.make("title-refine:guess");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: guessId,
          threadId,
          regenerateTitle: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.title.regeneration.complete",
          commandId: CommandId.make("title-refine:guess:complete"),
          threadId,
          requestId: guessId,
          title: "Look into link",
          needsRefinement: true,
        });
        const thread = orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread));
        assert.isTrue((yield* thread).titleNeedsRefinement);
        yield* end(firstRun.id, "completed", undefined, "Fixed the checkout total rounding.");
        // Reactions to a terminal run are driven by the clock, so advance it while waiting.
        for (let attempt = 0; attempt < 200 && (yield* thread).titleNeedsRefinement; attempt++) {
          yield* TestClock.adjust("1 second");
          yield* realDelay;
        }
        assert.isFalse((yield* thread).titleNeedsRefinement);
        yield* settleReactions;
        assert.equal(yield* runCount, 1);
      }),
    );

    it.effect("puts a wake-up's last reply in the conversation when its turn ends", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const { end, settleReactions, firstRun } = yield* setup("wake-reply");
        const threadId = firstRun.threadId;
        const now = yield* DateTime.now;
        const wakeId = MessageId.make("wake-reply:trigger");
        const write = (runId: RunId, name: string, text: string) =>
          events.write({
            events: [
              {
                id: EventId.make(`wake-reply:${name}:message`),
                type: "message.updated" as const,
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`wake-reply:${name}`),
                  threadId,
                  runId,
                  nodeId: null,
                  role: "assistant" as const,
                  text,
                  presentation: "activity" as const,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent" as const,
                  creationSource: "provider" as const,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`wake-reply:${name}:item`),
                type: "turn-item.updated" as const,
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`wake-reply:${name}`),
                  type: "assistant_message" as const,
                  threadId,
                  runId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 5,
                  status: "completed" as const,
                  title: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  messageId: MessageId.make(`wake-reply:${name}`),
                  text,
                  presentation: "activity" as const,
                  streaming: false,
                },
              },
            ],
          });
        yield* events.write({
          events: [
            {
              id: EventId.make("wake-reply:trigger"),
              type: "message.updated" as const,
              threadId,
              runId: firstRun.id,
              occurredAt: now,
              payload: {
                ...(yield* orchestrator.getThreadProjection(threadId)).messages[0]!,
                id: wakeId,
                presentation: "activity" as const,
              },
            },
            {
              id: EventId.make("wake-reply:run-trigger"),
              type: "run.updated" as const,
              threadId,
              runId: firstRun.id,
              occurredAt: now,
              payload: { ...firstRun, userMessageId: wakeId },
            },
          ],
        });
        yield* write(firstRun.id, "reply", "The film is ready for your look.");
        const seen: Array<OrchestrationV2StoredEvent> = [];
        yield* events.stream({ threadId, afterSequence: yield* events.latestSequence() }).pipe(
          Stream.runForEach((stored) => Effect.sync(() => seen.push(stored))),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        // `waiting` counts: a run parked on helpers has finished its turn.
        yield* events.write({
          events: [
            {
              id: EventId.make("wake-reply:waiting"),
              type: "run.updated" as const,
              threadId,
              runId: firstRun.id,
              occurredAt: now,
              payload: { ...firstRun, userMessageId: wakeId, status: "waiting" as const },
            },
          ],
        });
        yield* settleReactions;
        // The event log, because the snapshot read applies the same rule on its own.
        const relabels = (type: "message.updated" | "turn-item.updated") =>
          seen.filter(
            ({ event }) =>
              event.type === type &&
              "presentation" in event.payload &&
              event.payload.presentation === "conversation",
          ).length;
        assert.equal(relabels("message.updated"), 1);
        assert.equal(relabels("turn-item.updated"), 1);

        // The run's later `completed` update finds nothing left to change.
        yield* end(firstRun.id, "completed");
        yield* settleReactions;
        assert.equal(relabels("message.updated"), 1);
      }),
    );

    it.effect("leaves a finished reply, or one that asks the user, alone", () =>
      Effect.gen(function* () {
        const finished = yield* setup("finished-turn");
        yield* finished.end(
          finished.firstRun.id,
          "completed",
          undefined,
          "Merged #12. All 48 tests pass and nothing else is open.",
        );
        yield* finished.settleReactions;
        assert.equal(yield* finished.runCount, 1);

        const asks = yield* setup("asking-turn");
        yield* asks.end(
          asks.firstRun.id,
          "completed",
          undefined,
          "The deploy is queued. Should I release it now, or wait for tonight's window?",
        );
        yield* asks.settleReactions;
        assert.equal(yield* asks.runCount, 1);
      }),
    );

    it.effect("stops when the user interrupts the compaction", () =>
      Effect.gen(function* () {
        const { end, tooLong, nextRun, settleReactions, runCount, firstRun } =
          yield* setup("interrupted");
        yield* end(firstRun.id, "failed", tooLong);
        const compact = yield* nextRun;
        yield* end(compact.run.id, "interrupted");
        yield* settleReactions;
        assert.equal(yield* runCount, 2);
      }),
    );
  });
});

it.layer(TestLayer)("stuck starting run sweep", (it) => {
  const prepare = Effect.fn("stuckStartingTest.prepare")(function* (name: string) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`stuck-starting:${name}`);
    const projectId = ProjectId.make(`${threadId}:project`);
    yield* seedProject({
      projectId,
      title: name,
      workspaceRoot: `/workspace/stuck-starting/${name}`,
      defaultModelSelection: null,
      createdAt: "2026-11-18T00:00:00.000Z",
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      createdBy: "user",
      creationSource: "web",
      threadId,
      projectId,
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    for (const index of [0, 1]) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:message:${index}`),
        createdBy: "user",
        creationSource: "web",
        threadId,
        messageId: MessageId.make(`${threadId}:message:${index}`),
        text: index === 0 ? "First" : "Queued behind it",
        attachments: [],
        modelSelection,
        dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
      });
    }
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["starting", "queued"],
    );
    return { orchestrator, threadId, runs: projection.runs };
  });

  const sweep = Effect.flatten(StuckStartingRunSweep.makeSettleStuckStartingRuns).pipe(
    Effect.provide(IdAllocator.layer),
  );
  const afterThreshold = TestClock.adjust(
    `${StuckStartingRunSweep.STUCK_STARTING_RUN_AFTER_MS + 60_000} millis`,
  );

  it.effect("fails a starting run whose start job is gone and starts the queued run", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { orchestrator, threadId, runs } = yield* prepare("lost-start");
      // What startup recovery did to the delegated-completion wake run: its
      // start job was cancelled while the run stayed `starting`.
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "Cancelled because the server process ended before the effect completed.",
      });

      // Not yet past the threshold: nothing moves.
      assert.equal(yield* sweep, 0);
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status, "starting");

      yield* afterThreshold;
      assert.equal(yield* sweep, 1);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const [stuck, next] = projection.runs;
      assert.equal(stuck?.status, "failed");
      assert.isNotNull(stuck?.completedAt ?? null);
      assert.equal(
        projection.attempts.find((attempt) => attempt.id === runs[0]!.activeAttemptId)?.status,
        "failed",
      );
      assert.equal(
        projection.nodes.find((node) => node.id === runs[0]!.rootNodeId)?.status,
        "failed",
      );
      const notice = projection.turnItems.find(
        (item) => item.runId === runs[0]!.id && item.type === "system_notice",
      );
      assert.equal(
        notice?.type === "system_notice" ? notice.message : undefined,
        StuckStartingRunSweep.STUCK_STARTING_RUN_NOTICE,
      );
      // A notice is not a provider error, so the queue is not held.
      assert.equal(next?.status, "starting");
      assert.notEqual(next?.queueHeld, true);
      const nextStart = yield* outbox.get(
        `effect:command:system:start-queued:${runs[1]!.id}:provider-turn.start:${runs[1]!.id}`,
      );
      assert.equal(Option.getOrUndefined(nextStart)?.status, "pending");

      // Settling is idempotent: the next sweep finds nothing to do.
      assert.equal(yield* sweep, 0);
    }),
  );

  it.effect("leaves a run held for a free slot alone however long it waits", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { orchestrator, threadId, runs } = yield* prepare("held-for-slot");
      // Run admission keeps a slot-held run's start job pending and retries it,
      // so the job is still live however long the run waits.
      yield* afterThreshold;
      yield* afterThreshold;
      assert.equal(yield* sweep, 0);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["starting", "queued"],
      );
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.runId === runs[0]!.id && item.type === "system_notice",
        ),
      );
      const start = yield* outbox.get(
        `effect:${threadId}:message:0:provider-turn.start:${runs[0]!.id}`,
      );
      assert.equal(Option.getOrUndefined(start)?.status, "pending");
    }),
  );
});
