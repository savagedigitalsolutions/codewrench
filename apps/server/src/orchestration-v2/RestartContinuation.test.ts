import { RESTART_CONTINUATION_NOTE, RESTART_GATE_REASONS } from "./RestartStop.ts";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import {
  RESTART_CONTINUATION_STAGGER_MS,
  RestartResumePacer,
  restartResumePacerLayer,
  restartContinuationRun,
  continueRestartedRun,
  isProvenWakeOnlyThread,
  resumeAfterRestart,
} from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { CommandId, RESTART_CONTINUATION_MESSAGE_ID_PREFIX } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

it("requires matching saved native state for an unfinished root run", () => {
  const projection = makeProjection();
  assert.equal(restartContinuationRun(projection)?.id, runId);
  for (const invalid of [
    { ...projection, thread: { ...projection.thread, archivedAt: {} } },
    { ...projection, thread: { ...projection.thread, deletedAt: {} } },
    {
      ...projection,
      thread: { ...projection.thread, providerInstanceId: ProviderInstanceId.make("other") },
    },
    {
      ...projection,
      providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
    },
    {
      ...projection,
      providerSessions: [
        {
          ...projection.providerSessions[0]!,
          providerInstanceId: ProviderInstanceId.make("other"),
        },
      ],
    },
    { ...projection, providerTurns: [] },
    ...[
      "queued",
      "preparing",
      "starting",
      "waiting",
      "completed",
      "cancelled",
      "failed",
      "interrupted",
    ].map((status) => ({ ...projection, runs: [{ ...projection.runs[0]!, status }] })),
  ])
    assert.isUndefined(restartContinuationRun(invalid as OrchestrationV2ThreadProjection));
});

it("continues a live turn whose session the adapter never marked running", () => {
  const projection = makeProjection();
  // Codex, Claude, Cursor and ACP sessions stay "ready" for their whole life.
  const withSessionStatus = (status: string) =>
    ({
      ...projection,
      providerSessions: [{ ...projection.providerSessions[0]!, status }],
    }) as OrchestrationV2ThreadProjection;
  for (const status of ["starting", "ready", "running", "waiting"])
    assert.equal(restartContinuationRun(withSessionStatus(status))?.id, runId, status);
  for (const status of ["stopped", "error"])
    assert.isUndefined(restartContinuationRun(withSessionStatus(status)), status);
});

it("recovers an admitted continuation after another crash before provider start", () => {
  const projection = makeProjection();
  const starting = {
    ...projection,
    runs: [
      {
        ...projection.runs[0]!,
        status: "starting" as const,
        restartContinuationOfRunId: RunId.make("run:previous-crash"),
      },
    ],
    providerThreads: [{ ...projection.providerThreads[0]!, status: "idle" as const }],
    providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" as const }],
    providerTurns: [],
  };
  assert.equal(restartContinuationRun(starting)?.id, runId);
});

it("continues a settled root run only when the restart cancelled its background work", () => {
  const projection = makeProjection();
  const settled = {
    ...projection,
    runs: [{ ...projection.runs[0]!, status: "completed" as const }],
    providerThreads: [{ ...projection.providerThreads[0]!, status: "idle" as const }],
    providerSessions: [{ ...projection.providerSessions[0]!, status: "stopped" as const }],
    providerTurns: [],
  };
  const lostWork = new Set([providerThreadId]);
  assert.isUndefined(restartContinuationRun(settled));
  assert.equal(restartContinuationRun(settled, lostWork)?.id, runId);
  // Work an older provider thread launched (before a provider switch) is not
  // this run's: its provider was never told about it and cannot continue it.
  assert.isUndefined(
    restartContinuationRun(settled, new Set([ProviderThreadId.make("provider-thread:claude")])),
  );
  for (const invalid of [
    { ...settled, thread: { ...settled.thread, archivedAt: {} } },
    { ...settled, thread: { ...settled.thread, deletedAt: {} } },
    { ...settled, runs: [{ ...settled.runs[0]!, status: "failed" as const }] },
    {
      ...settled,
      providerThreads: [{ ...settled.providerThreads[0]!, nativeThreadRef: null }],
    },
  ])
    assert.isUndefined(
      restartContinuationRun(invalid as OrchestrationV2ThreadProjection, lostWork),
    );
});

it.effect("prompts a settled thread's continuation with the note of its lost work", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const work = [{ kind: "shell" as const, label: "sleep 25 && echo DONE" }];
    const projection = {
      ...base,
      runs: [{ ...base.runs[0]!, status: "completed", restartCancelledBackgroundWork: work }],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
    } as unknown as OrchestrationV2ThreadProjection;
    const commands: Parameters<
      ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            startQueuedRuns: () => Effect.succeed(false),
            dispatch: (command) => {
              commands.push(command);
              return Effect.succeed({} as never);
            },
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    assert.lengthOf(commands, 1);
    const command = commands[0]!;
    assert.equal(
      command.type === "message.dispatch" ? command.restartContinuationOfRunId : null,
      runId,
    );
    assert.include(
      command.type === "message.dispatch" ? command.text : "",
      "sleep 25 && echo DONE",
    );
    assert.notInclude(command.type === "message.dispatch" ? command.text : "", "Continue where");
  }),
);

it.effect("does not continue a failed run that lost background work", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const projection = {
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          status: "failed",
          restartCancelledBackgroundWork: [{ kind: "shell" as const, label: "sleep 25" }],
        },
      ],
      providerTurns: [{ ...base.providerTurns[0]!, status: "failed" }],
    } as unknown as OrchestrationV2ThreadProjection;
    const commands: Parameters<
      ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    const queueStarts: Array<string> = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            startQueuedRuns: (id) =>
              Effect.sync(() => {
                queueStarts.push(id);
                return false;
              }),
            dispatch: (command) => {
              commands.push(command);
              return Effect.succeed({} as never);
            },
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    assert.lengthOf(commands, 0);
    // Declining the continuation still lets messages queued behind it start.
    assert.deepEqual(queueStarts, [threadId]);
  }),
);

it.effect.each([
  [false, undefined],
  [true, undefined],
  [false, true],
  [true, false],
] as const)(
  "atomically records restart intent with cancellation when opt-in is %s and project override is %s",
  ([enabled, projectOverride]) =>
    Effect.gen(function* () {
      let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              continueThreadsAfterServerUpdate: enabled,
              projectSettingsOverrides:
                projectOverride === undefined
                  ? {}
                  : {
                      [ProjectId.make("restart-project")]: {
                        continueThreadsAfterServerUpdate: projectOverride,
                      },
                    },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(makeProjection()),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: (input) => {
                committed = input;
                return Effect.succeed({ committed: true, cancelledEffectCount: 1 } as never);
              },
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      yield* recovery.reconcile("startup");
      assert.isDefined(committed);
      assert.isTrue(
        committed!.events.some(
          (event) => event.type === "run.updated" && event.payload.status === "cancelled",
        ),
      );
      assert.lengthOf(committed!.effects, (projectOverride ?? enabled) ? 1 : 0);
      if (projectOverride ?? enabled)
        assert.deepEqual(committed!.effects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: runId,
        });
    }),
);

it.effect("does not duplicate delivery and yields to newer user work or opt-out", () =>
  Effect.gen(function* () {
    let projection = makeProjection();
    projection = { ...projection, runs: [{ ...projection.runs[0]!, status: "cancelled" }] };
    const commands: Parameters<
      ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () => Effect.succeed(projection),
      startQueuedRuns: () => Effect.succeed(false),
      dispatch: (command) => {
        commands.push(command);
        if (command.type === "message.dispatch")
          projection = { ...projection, messages: [{ id: command.messageId } as never] };
        return Effect.succeed({} as never);
      },
    });
    const enabled = Layer.merge(
      threads,
      ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
    );
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(enabled));
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(enabled));
    assert.lengthOf(commands, 1);
    assert.match(String(commands[0]!.commandId), /run:restart$/);
    if (commands[0]!.type === "message.dispatch")
      assert.equal(commands[0]!.restartContinuationOfRunId, runId);
    projection = {
      ...projection,
      messages: [],
      runs: [
        ...projection.runs,
        {
          ...projection.runs[0]!,
          id: RunId.make("run:user-newer"),
          ordinal: 2,
          status: "completed",
        },
      ],
    };
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(enabled));
    assert.lengthOf(commands, 1);
    projection = { ...projection, runs: [projection.runs[0]!] };
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(threads, ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      ),
    );
    assert.lengthOf(commands, 1);
  }),
);

it.effect("leaves a pre-tool scheduled cancellation to the scheduler's retry", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const projection = {
      ...base,
      runs: [
        {
          ...base.runs[0]!,
          status: "cancelled" as const,
          userMessageId: MessageId.make("scheduled-task-message:task:123:scheduled"),
        },
      ],
    };
    let releasedQueue = false;
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            startQueuedRuns: () => Effect.sync(() => (releasedQueue = true)),
            dispatch: () => Effect.die("Duplicate restart continuation"),
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    assert.isTrue(releasedQueue);
  }),
);

it.effect("prepares no continuation for background work another provider thread launched", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const claudeThreadId = ProviderThreadId.make("provider-thread:claude");
    // A Claude turn left a background subagent open, then the thread switched
    // to Codex and its turn settled. Recovery would cancel Claude's work.
    const projection = {
      ...base,
      runs: [{ ...base.runs[0]!, status: "completed" }],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      turnItems: [
        {
          id: "turn-item:claude-subagent",
          runId: RunId.make("run:claude"),
          providerThreadId: claudeThreadId,
          type: "subagent",
          status: "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    assert.lengthOf(writes, 0);
    // The same work on the Codex run's own provider thread is continued.
    const ownWork = {
      ...projection,
      turnItems: [{ ...projection.turnItems[0]!, providerThreadId }],
    } as OrchestrationV2ThreadProjection;
    const ownRecovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(ownWork),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({}),
        ),
      ),
    );
    yield* ownRecovery.prepareForShutdown;
    assert.deepEqual(
      writes.map((write) => write.effects[0]?.request),
      [{ type: "provider-runtime.continue", sourceRunId: runId }],
    );
  }),
);

it.effect("does not cancel or resume a run that completes while shutdown intent commits", () =>
  Effect.gen(function* () {
    let projection = makeProjection();
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.sync(() => projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            writeWithEffects: (input) =>
              Effect.sync(() => {
                assert.lengthOf(input.events, 0);
                assert.equal(input.effects[0]?.request.type, "provider-runtime.continue");
                projection = {
                  ...projection,
                  runs: [{ ...projection.runs[0]!, status: "completed" }],
                };
                return [];
              }),
            commitCommand: (input) =>
              Effect.sync(() => {
                commits.push(input);
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    yield* recovery.reconcile("shutdown");
    assert.isFalse(
      commits.some((commit) => commit.events.some((event) => event.type === "run.updated")),
    );
    let dispatched = false;
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            startQueuedRuns: () => Effect.succeed(false),
            dispatch: () =>
              Effect.sync(() => {
                dispatched = true;
                return {} as never;
              }),
          }),
        ),
      ),
    );
    assert.isFalse(dispatched);
  }),
);

it("is not hidden by a message queued behind the interrupted run", () => {
  const projection = makeProjection();
  const queuedRun = (ordinal: number, queueHeld: boolean) => ({
    ...projection.runs[0]!,
    id: RunId.make(`run:queued-${ordinal}`),
    ordinal,
    status: "queued" as const,
    queueHeld,
  });
  // A queued run belongs to another provider instance when the owner switched
  // models before sending it; it still has not started anything.
  const otherInstance = {
    ...queuedRun(3, false),
    providerInstanceId: ProviderInstanceId.make("other"),
  };
  for (const runs of [
    [projection.runs[0]!, queuedRun(2, false)],
    [projection.runs[0]!, queuedRun(2, true)],
    [projection.runs[0]!, queuedRun(2, true), queuedRun(3, true)],
    [projection.runs[0]!, queuedRun(2, false), otherInstance],
  ])
    assert.equal(
      restartContinuationRun({ ...projection, runs } as OrchestrationV2ThreadProjection)?.id,
      runId,
    );
  // Nothing interrupted: queued messages alone are never a continuation.
  assert.isUndefined(
    restartContinuationRun({
      ...projection,
      runs: [{ ...projection.runs[0]!, status: "completed" as const }, queuedRun(2, true)],
    } as OrchestrationV2ThreadProjection),
  );
  // A newer run that really started still wins over the older interrupted one.
  assert.isUndefined(
    restartContinuationRun({
      ...projection,
      runs: [
        { ...projection.runs[0]!, status: "cancelled" as const },
        { ...projection.runs[0]!, id: RunId.make("run:newer"), ordinal: 2, status: "failed" },
        queuedRun(3, true),
      ],
    } as OrchestrationV2ThreadProjection),
  );
});

it.effect("continues the interrupted run once while its queued message waits behind it", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    let projection = {
      ...base,
      runs: [
        base.runs[0]!,
        {
          ...base.runs[0]!,
          id: RunId.make("run:queued"),
          ordinal: 2,
          status: "queued",
          queueHeld: false,
          userMessageId: "message:queued",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
    const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.sync(() => projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            writeWithEffects: (input) =>
              Effect.sync(() => {
                writes.push(input);
                return [];
              }),
            commitCommand: (input) =>
              Effect.sync(() => {
                commits.push(input);
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    // Shutdown records the intent while the run is live.
    yield* recovery.prepareForShutdown;
    assert.deepEqual(
      writes.map((write) => write.effects[0]?.request),
      [{ type: "provider-runtime.continue", sourceRunId: runId }],
    );
    // Shutdown reconciliation cancels the run and leaves the queued message as sent.
    yield* recovery.reconcile("shutdown");
    const events = commits.flatMap((commit) => commit.events);
    assert.isTrue(
      events.some(
        (event) =>
          event.type === "run.updated" &&
          event.runId === runId &&
          event.payload.status === "cancelled",
      ),
    );
    assert.isFalse(
      events.some(
        (event) => event.type === "run.updated" && event.runId === RunId.make("run:queued"),
      ),
    );
    projection = {
      ...projection,
      runs: [{ ...projection.runs[0]!, status: "cancelled" }, projection.runs[1]!],
    } as OrchestrationV2ThreadProjection;
    // The delivered effect dispatches one continuation, and only one.
    const commands: Parameters<
      ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    const delivery = Layer.mergeAll(
      ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.sync(() => projection),
        startQueuedRuns: () => Effect.succeed(false),
        dispatch: (command) =>
          Effect.sync(() => {
            commands.push(command);
            if (command.type === "message.dispatch")
              projection = { ...projection, messages: [{ id: command.messageId } as never] };
            return {} as never;
          }),
      }),
    );
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(delivery));
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(Effect.provide(delivery));
    assert.lengthOf(commands, 1);
    if (commands[0]!.type === "message.dispatch") {
      assert.equal(commands[0]!.restartContinuationOfRunId, runId);
      assert.deepEqual(commands[0]!.dispatchMode, { type: "start_immediately" });
      assert.equal(commands[0]!.text, RESTART_CONTINUATION_NOTE);
    }
  }),
);

it.effect.each([
  ["an approval", "permission", RESTART_GATE_REASONS.request],
  ["a native question", "user_input", RESTART_GATE_REASONS.question],
] as const)(
  "leaves a turn waiting on %s stopped across a restart, and says why",
  ([, kind, reason]) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const projection = {
        ...base,
        nodes: [{ id: "node:restart-root", runId, status: "waiting" }],
        runtimeRequests: [
          {
            id: "request:restart",
            nodeId: "node:restart-root",
            status: "pending",
            kind,
            responseCapability: { type: "live", providerSessionId: "session:restart" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const writes: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] = [];
      const commits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([threadId]),
              getRuntimeRecoveryProjection: () => Effect.succeed(projection),
              getNextTurnItemOrdinal: () => Effect.succeed(9),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.sync(() => {
                  writes.push(input);
                  return [];
                }),
              commitCommand: (input) =>
                Effect.sync(() => {
                  commits.push(input);
                  return { committed: true, cancelledEffectCount: 0 } as never;
                }),
            }),
            IdAllocator.layer,
            Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
              runRecoveryOnce: Effect.succeed(false),
            }),
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
      );
      // Neither shutdown nor startup schedules a continuation for it.
      yield* recovery.prepareForShutdown;
      // A graceful shutdown records why now: after it, nothing reads the run as cut.
      assert.deepEqual(
        writes.flatMap((write) => write.effects),
        [],
      );
      const shutdownNotices = writes
        .flatMap((write) => write.events)
        .flatMap((event) =>
          event.type === "turn-item.updated" && event.payload.type === "system_notice"
            ? [event.payload]
            : [],
        );
      assert.lengthOf(shutdownNotices, 1);
      assert.equal(shutdownNotices[0]!.message, reason);
      yield* recovery.reconcile("startup");
      assert.deepEqual(
        commits.flatMap((commit) => commit.effects),
        [],
      );
      const notices = commits
        .flatMap((commit) => commit.events)
        .flatMap((event) =>
          event.type === "turn-item.updated" && event.payload.type === "system_notice"
            ? [event.payload]
            : [],
        );
      assert.lengthOf(notices, 1);
      assert.equal(notices[0]!.message, reason);
      // A continuation delivered anyway (an older pending effect) is refused, and
      // the queue behind the waiting turn is not started either.
      const commands: Array<unknown> = [];
      const queueStarts: Array<unknown> = [];
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  ...projection,
                  runs: [{ ...projection.runs[0]!, status: "cancelled" }],
                } as OrchestrationV2ThreadProjection),
              startQueuedRuns: (id) =>
                Effect.sync(() => {
                  queueStarts.push(id);
                  return false;
                }),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {} as never;
                }),
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      );
      assert.lengthOf(commands, 0);
      assert.lengthOf(queueStarts, 0);
    }),
);

it.effect("leaves a person's stop and what it left queued alone when delivery runs", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const projection = {
      ...base,
      runs: [
        { ...base.runs[0]!, status: "cancelled" },
        { ...base.runs[0]!, id: RunId.make("run:queued"), ordinal: 2, status: "queued" },
      ],
      turnItems: [{ runId, type: "run_interrupt_request", message: "Stop" }],
    } as unknown as OrchestrationV2ThreadProjection;
    const commands: Array<unknown> = [];
    const queueStarts: Array<unknown> = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            startQueuedRuns: (id) =>
              Effect.sync(() => {
                queueStarts.push(id);
                return false;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {} as never;
              }),
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    assert.lengthOf(commands, 0);
    assert.lengthOf(queueStarts, 0);
  }),
);

it.effect("keeps a run recovery left stopped held after teardown withdrew its request", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    // Graceful shutdown wrote the notice, then provider teardown cancelled the
    // pending approval with its live capability (it now looks dismissed).
    const projection = {
      ...base,
      runs: [
        { ...base.runs[0]!, status: "cancelled" },
        { ...base.runs[0]!, id: RunId.make("run:queued"), ordinal: 2, status: "queued" },
      ],
      nodes: [{ id: "node:restart-root", runId, status: "cancelled" }],
      runtimeRequests: [
        {
          id: "request:restart",
          nodeId: "node:restart-root",
          status: "cancelled",
          kind: "permission",
          responseCapability: { type: "live", providerSessionId: "session:restart" },
        },
      ],
      turnItems: [
        { runId, type: "system_notice", title: "Not resumed after restart", message: "" },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const commands: Array<unknown> = [];
    const queueStarts: Array<unknown> = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            startQueuedRuns: (id) =>
              Effect.sync(() => {
                queueStarts.push(id);
                return false;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {} as never;
              }),
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    assert.lengthOf(commands, 0);
    assert.lengthOf(queueStarts, 0);
  }),
);

it.effect("resumeAfterRestart staggers dispatches when staggerMs is configured", () =>
  Effect.gen(function* () {
    const started: Array<ThreadId> = [];
    const t1 = ThreadId.make("thread:stagger-1");
    const t2 = ThreadId.make("thread:stagger-2");
    const t3 = ThreadId.make("thread:stagger-3");
    const fiber = yield* Effect.forkChild(
      resumeAfterRestart(
        { restartStopped: [], queued: [t1, t2, t3] },
        { staggerMs: RESTART_CONTINUATION_STAGGER_MS },
      ).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              startQueuedRuns: (id) =>
                Effect.sync(() => {
                  started.push(id);
                  return true;
                }),
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      ),
    );
    yield* TestClock.adjust(0);
    assert.deepEqual(started, [t1]);
    yield* TestClock.adjust(RESTART_CONTINUATION_STAGGER_MS - 1);
    assert.deepEqual(started, [t1]);
    yield* TestClock.adjust(1);
    assert.deepEqual(started, [t1, t2]);
    yield* TestClock.adjust(RESTART_CONTINUATION_STAGGER_MS);
    const summary = yield* Fiber.join(fiber);
    assert.deepEqual(started, [t1, t2, t3]);
    assert.deepEqual(summary, { continued: 0, started: 3, queuedBehindContinuation: 0 });
  }),
);

it.effect("resumeAfterRestart does not sleep or count already-dispatched restartStopped runs", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const tAlready = ThreadId.make("thread:stagger-already");
    const tFresh1 = ThreadId.make("thread:stagger-fresh-1");
    const tFresh2 = ThreadId.make("thread:stagger-fresh-2");
    const runAlready = RunId.make("run:stagger-already");
    const runFresh1 = RunId.make("run:stagger-fresh-1");
    const runFresh2 = RunId.make("run:stagger-fresh-2");
    const dispatched: Array<ThreadId> = [];
    const queuedStarted: Array<ThreadId> = [];

    const makeRestartStoppedProjection = (
      id: ThreadId,
      sourceRunId: RunId,
      alreadyDispatched: boolean,
    ): OrchestrationV2ThreadProjection =>
      ({
        ...makeProjection(),
        thread: {
          ...makeProjection().thread,
          id,
        },
        messages: alreadyDispatched
          ? [{ id: MessageId.make(`${RESTART_CONTINUATION_MESSAGE_ID_PREFIX}${sourceRunId}`) }]
          : [],
        runs: [
          {
            ...makeProjection().runs[0]!,
            id: sourceRunId,
            status: "cancelled",
            completedAt: now,
          },
        ],
        turnItems: [{ runId: sourceRunId, type: "run_interrupt_request", forServerRestart: true }],
      }) as unknown as OrchestrationV2ThreadProjection;

    const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
      [tAlready, makeRestartStoppedProjection(tAlready, runAlready, true)],
      [tFresh1, makeRestartStoppedProjection(tFresh1, runFresh1, false)],
      [tFresh2, makeRestartStoppedProjection(tFresh2, runFresh2, false)],
    ]);

    const env = Layer.merge(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
        startQueuedRuns: (id) =>
          Effect.sync(() => {
            queuedStarted.push(id);
            return true;
          }),
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") {
              dispatched.push(command.threadId);
            }
            return {} as never;
          }),
      }),
      ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
    );

    // Leading already-dispatched candidate must not delay tFresh1, and middle
    // already-dispatched candidate must not add an extra sleep before tFresh2.
    // Also verify tAlready stays out of queued starts.
    const fiber = yield* Effect.forkChild(
      resumeAfterRestart(
        {
          restartStopped: [tAlready, tFresh1, tAlready, tFresh2],
          queued: [tAlready],
        },
        { staggerMs: RESTART_CONTINUATION_STAGGER_MS },
      ).pipe(Effect.provide(env)),
    );

    yield* TestClock.adjust(0);
    assert.deepEqual(dispatched, [tFresh1]);
    yield* TestClock.adjust(RESTART_CONTINUATION_STAGGER_MS - 1);
    assert.deepEqual(dispatched, [tFresh1]);
    yield* TestClock.adjust(1);
    const summary = yield* Fiber.join(fiber);
    assert.deepEqual(dispatched, [tFresh1, tFresh2]);
    assert.deepEqual(queuedStarted, []);
    assert.deepEqual(summary, { continued: 2, started: 0, queuedBehindContinuation: 0 });
  }),
);

it.effect(
  "EffectWorker staggers recovery-scheduled provider-runtime.continue via outbox deferral and shares pacing with resumeAfterRestart",
  () =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      const t1 = ThreadId.make("thread:outbox-continue-1");
      const t2 = ThreadId.make("thread:outbox-continue-2");
      const tAlready = ThreadId.make("thread:outbox-continue-already");
      const tQueued = ThreadId.make("thread:outbox-queued");
      const r1 = RunId.make("run:outbox-continue-1");
      const r2 = RunId.make("run:outbox-continue-2");
      const rAlready = RunId.make("run:outbox-continue-already");

      const makeCancelledProjection = (
        id: ThreadId,
        sourceRunId: RunId,
        alreadyDispatched: boolean,
      ): OrchestrationV2ThreadProjection =>
        ({
          ...makeProjection(),
          thread: { ...makeProjection().thread, id },
          messages: alreadyDispatched
            ? [{ id: MessageId.make(`${RESTART_CONTINUATION_MESSAGE_ID_PREFIX}${sourceRunId}`) }]
            : [],
          runs: [{ ...makeProjection().runs[0]!, id: sourceRunId, status: "cancelled" }],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;

      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [t1, makeCancelledProjection(t1, r1, false)],
        [t2, makeCancelledProjection(t2, r2, false)],
        [tAlready, makeCancelledProjection(tAlready, rAlready, true)],
      ]);

      const makeContinueEffect = (
        id: string,
        targetThreadId: ThreadId,
        sourceRunId: RunId,
      ): EffectOutbox.OrchestrationEffectV2 => ({
        id,
        commandId: CommandId.make(`command:${id}`),
        threadId: targetThreadId,
        request: { type: "provider-runtime.continue", sourceRunId },
        status: "running",
        attemptCount: 1,
        availableAt: now,
        leaseOwner: "continue-worker",
        leaseExpiresAt: now,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        lastError: null,
      });

      const pending = [
        makeContinueEffect("effect:continue:1", t1, r1),
        makeContinueEffect("effect:continue:2", t2, r2),
        makeContinueEffect("effect:continue:already", tAlready, rAlready),
      ];
      let claimIndex = 0;
      const dispatched: Array<ThreadId> = [];
      const queuedStarted: Array<ThreadId> = [];
      const retried = yield* Ref.make<
        ReadonlyArray<Parameters<EffectOutbox.EffectOutboxV2["Service"]["retry"]>[0]>
      >([]);
      const succeeded = yield* Ref.make<ReadonlyArray<string>>([]);

      const outbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
        claimNext: () =>
          Effect.sync(() => {
            const next = pending[claimIndex];
            if (next === undefined) return Option.none();
            claimIndex += 1;
            return Option.some(next);
          }),
        get: (id) => Effect.succeed(Option.fromNullishOr(pending.find((e) => e.id === id))),
        awaitCancellation: () => Effect.never,
        clearCancellation: () => Effect.void,
        succeed: ({ effectId }) =>
          Ref.update(succeeded, (ids) => [...ids, effectId]).pipe(Effect.as(true)),
        retry: (input) => Ref.update(retried, (all) => [...all, input]).pipe(Effect.as(true)),
      });

      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
        startQueuedRuns: (id) =>
          Effect.sync(() => {
            queuedStarted.push(id);
            return true;
          }),
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") {
              dispatched.push(command.threadId);
            }
            return {} as never;
          }),
      });
      const settings = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true });

      const executor = EffectWorker.executorLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(RunFinalizationService.RunFinalizationService)({}),
            Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
            Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
            Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
            Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
            threads,
            settings,
          ),
        ),
      );
      const workerLayer = Layer.mergeAll(
        EffectWorker.layerWithOptions({ workerId: "continue-worker" }).pipe(
          Layer.provide(Layer.merge(outbox, executor)),
        ),
        threads,
        settings,
      ).pipe(Layer.provideMerge(restartResumePacerLayer(RESTART_CONTINUATION_STAGGER_MS)));

      yield* Effect.gen(function* () {
        const { runOnce } = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const pacer = yield* RestartResumePacer;

        // First recovery continuation dispatches immediately at t=0.
        assert.isTrue(yield* runOnce);
        assert.deepEqual(dispatched, [t1]);
        assert.deepEqual(yield* Ref.get(succeeded), ["effect:continue:1"]);

        // Second recovery continuation claimed at t=0 is deferred untried without blocking.
        assert.isTrue(yield* runOnce);
        assert.deepEqual(dispatched, [t1]);
        assert.deepEqual(yield* Ref.get(retried), [
          {
            effectId: "effect:continue:2",
            workerId: "continue-worker",
            error: "Deferred by restart continuation stagger.",
            delayMs: RESTART_CONTINUATION_STAGGER_MS,
            notAttempted: true,
          },
        ]);

        // Advance past the first stagger window: already-dispatched no-op runs
        // and succeeds without consuming the window, so t2 runs immediately after it!
        yield* TestClock.adjust(RESTART_CONTINUATION_STAGGER_MS);
        assert.isTrue(yield* runOnce);
        assert.deepEqual(yield* Ref.get(succeeded), [
          "effect:continue:1",
          "effect:continue:already",
        ]);
        assert.deepEqual(dispatched, [t1]);

        // Re-offer t2 at the same timestamp (t = RESTART_CONTINUATION_STAGGER_MS):
        // because tAlready was a no-op, t2 dispatches immediately without waiting again.
        pending.push(makeContinueEffect("effect:continue:2-retry", t2, r2));
        assert.isTrue(yield* runOnce);
        assert.deepEqual(dispatched, [t1, t2]);
        assert.deepEqual(yield* Ref.get(succeeded), [
          "effect:continue:1",
          "effect:continue:already",
          "effect:continue:2-retry",
        ]);

        // Now resumeAfterRestart using the shared pacer waits one stagger window
        // after t2 before starting tQueued.
        const resumeFiber = yield* Effect.forkChild(
          resumeAfterRestart({ restartStopped: [], queued: [tQueued] }).pipe(
            Effect.provideService(RestartResumePacer, pacer),
          ),
        );
        yield* TestClock.adjust(RESTART_CONTINUATION_STAGGER_MS - 1);
        assert.deepEqual(queuedStarted, []);
        yield* TestClock.adjust(1);
        const summary = yield* Fiber.join(resumeFiber);
        assert.deepEqual(queuedStarted, [tQueued]);
        assert.deepEqual(summary, { continued: 0, started: 1, queuedBehindContinuation: 0 });
      }).pipe(Effect.provide(workerLayer));
    }),
);

it("restartContinuationRun preserves System Auditor wake candidates for gate evaluation before wake-only exclusion", () => {
  const lostWork = new Set([providerThreadId]);
  const makeWakeProjection = (wakeThreadId: ThreadId, settled: boolean) => {
    const base = makeProjection();
    return {
      ...base,
      thread: { ...base.thread, id: wakeThreadId },
      runs: [
        {
          ...base.runs[0]!,
          status: settled ? "completed" : "running",
        },
      ],
      providerThreads: [{ ...base.providerThreads[0]!, appThreadId: wakeThreadId }],
      providerTurns: [
        {
          ...base.providerTurns[0]!,
          status: settled ? "completed" : "running",
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
  };

  for (const suffix of ["scheduled", "manual"] as const) {
    const auditorThreadId = ThreadId.make(
      `director-worker:wake:agent-goal:org:system-auditor:1798279558670:${suffix}`,
    );
    assert.equal(
      restartContinuationRun(makeWakeProjection(auditorThreadId, false))?.id,
      runId,
      suffix,
    );
    assert.equal(
      restartContinuationRun(makeWakeProjection(auditorThreadId, true), lostWork)?.id,
      runId,
      `${suffix} settled`,
    );

    const platformThreadId = ThreadId.make(
      `director-worker:wake:agent-goal:org:platform-engineering:1798279558670:${suffix}`,
    );
    assert.equal(
      restartContinuationRun(makeWakeProjection(platformThreadId, false))?.id,
      runId,
      suffix,
    );
    assert.equal(
      restartContinuationRun(makeWakeProjection(platformThreadId, true), lostWork)?.id,
      runId,
      `${suffix} settled`,
    );
  }
});

const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class TestSqlLookupError extends Schema.TaggedError<TestSqlLookupError>()("TestSqlLookupError", {
  message: Schema.String,
}) {}

const seedAuditorGoalBindings = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const auditorDoc = yield* encodeUnknownJson({
      profile: { id: "org:system-auditor" },
      primaryThreadId: "agent:org:system-auditor",
      // Goal-only auditor binding: threadIds is intentionally empty so
      // AgentWorkspace.threadAgent returns null for the wake thread.
      threadIds: [],
      archivedAt: null,
      goals: [
        {
          id: "custom-audit-sweep",
          scheduledTaskId: "agent-goal:custom-audit-sweep",
          status: "active",
        },
      ],
    });
    yield* sql`
      INSERT INTO workbench_agents (id, revision, document)
      VALUES (${"org:system-auditor"}, 1, ${auditorDoc})
    `;
    const platformDoc = yield* encodeUnknownJson({
      profile: { id: "org:platform-engineering" },
      primaryThreadId: "agent:org:platform-engineering",
      threadIds: [],
      archivedAt: null,
      goals: [
        {
          id: "org:platform-engineering",
          scheduledTaskId: "agent-goal:org:platform-engineering",
          status: "active",
        },
      ],
    });
    yield* sql`
      INSERT INTO workbench_agents (id, revision, document)
      VALUES (${"org:platform-engineering"}, 1, ${platformDoc})
    `;
    const now = "2026-11-12T10:00:00.000Z";
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, thread_id, run_thread_id,
        workspace_strategy_json, model_selection_json, job_kind, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
        last_run_status, last_run_error, run_count, precheck_json, execution_json
      ) VALUES (
        ${"agent-goal:scheduled-audit-check"},
        'Scheduled Audit Check',
        'Audit secondary task',
        1,
        '{"kind":"interval","everyMinutes":60}',
        ${ProjectId.make("restart-project")},
        ${"agent:org:system-auditor"},
        NULL,
        '{"type":"project"}',
        '{"instanceId":"codex","model":"gpt-6"}',
        NULL,
        'full-access',
        'default',
        'system',
        'system',
        ${now},
        ${now},
        ${now},
        ${now},
        'running',
        NULL,
        1,
        NULL,
        NULL
      )
    `;
  });

it.effect(
  "continueRestartedRun declines primary and SQLite goal-only System Auditor wakes while continuing regular department and chat threads",
  () =>
    Effect.gen(function* () {
      const primaryScheduled = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558670:scheduled",
      );
      const primaryManual = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558671:manual",
      );
      const secondaryGoalOnly = ThreadId.make(
        "director-worker:wake:agent-goal:custom-audit-sweep:1798279558672:scheduled",
      );
      const secondaryTaskOnly = ThreadId.make(
        "director-worker:wake:agent-goal:scheduled-audit-check:1798279558674:scheduled",
      );
      const regularDept = ThreadId.make(
        "director-worker:wake:agent-goal:org:platform-engineering:1798279558673:scheduled",
      );
      const normalChat = ThreadId.make("thread:normal-chat");

      const makeCancelledWake = (id: ThreadId): OrchestrationV2ThreadProjection =>
        ({
          ...makeProjection(),
          thread: { ...makeProjection().thread, id },
          runs: [{ ...makeProjection().runs[0]!, status: "cancelled" }],
          providerThreads: [{ ...makeProjection().providerThreads[0]!, appThreadId: id }],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;

      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [primaryScheduled, makeCancelledWake(primaryScheduled)],
        [primaryManual, makeCancelledWake(primaryManual)],
        [secondaryGoalOnly, makeCancelledWake(secondaryGoalOnly)],
        [secondaryTaskOnly, makeCancelledWake(secondaryTaskOnly)],
        [regularDept, makeCancelledWake(regularDept)],
        [normalChat, makeCancelledWake(normalChat)],
      ]);
      const dispatched: Array<ThreadId> = [];

      const env = Layer.mergeAll(
        SqlitePersistenceMemory,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
          startQueuedRuns: () => Effect.succeed(false),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") {
                dispatched.push(command.threadId);
              }
              return {} as never;
            }),
        }),
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);

        for (const auditorId of [
          primaryScheduled,
          primaryManual,
          secondaryGoalOnly,
          secondaryTaskOnly,
        ]) {
          const outcome = yield* continueRestartedRun({
            threadId: auditorId,
            sourceRunId: runId,
          });
          assert.equal(outcome, "declined", auditorId);
        }
        assert.deepEqual(dispatched, []);

        assert.equal(
          yield* continueRestartedRun({ threadId: regularDept, sourceRunId: runId }),
          "dispatched",
        );
        assert.equal(
          yield* continueRestartedRun({ threadId: normalChat, sourceRunId: runId }),
          "dispatched",
        );
        assert.deepEqual(dispatched, [regularDept, normalChat]);
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "isProvenWakeOnlyThread and continueRestartedRun fail closed when SQL is absent or lookup fails",
  () =>
    Effect.gen(function* () {
      const secondaryGoal = ThreadId.make(
        "director-worker:wake:agent-goal:org:platform-engineering:1798279558673:scheduled",
      );
      const normalChat = ThreadId.make("thread:normal-chat-no-sql");

      const makeCancelledWake = (id: ThreadId): OrchestrationV2ThreadProjection =>
        ({
          ...makeProjection(),
          thread: { ...makeProjection().thread, id },
          runs: [{ ...makeProjection().runs[0]!, status: "cancelled" }],
          providerThreads: [{ ...makeProjection().providerThreads[0]!, appThreadId: id }],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;

      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [secondaryGoal, makeCancelledWake(secondaryGoal)],
        [normalChat, makeCancelledWake(normalChat)],
      ]);
      const dispatched: Array<ThreadId> = [];

      const baseEnv = Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
          startQueuedRuns: () => Effect.succeed(false),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") {
                dispatched.push(command.threadId);
              }
              return {} as never;
            }),
        }),
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      );

      // Absent SqlClient fails closed for goal wakes, while normal chat still continues.
      assert.isTrue(yield* isProvenWakeOnlyThread(secondaryGoal));
      assert.isFalse(yield* isProvenWakeOnlyThread(normalChat));
      assert.equal(
        yield* continueRestartedRun({ threadId: secondaryGoal, sourceRunId: runId }).pipe(
          Effect.provide(baseEnv),
        ),
        "declined",
      );
      assert.equal(
        yield* continueRestartedRun({ threadId: normalChat, sourceRunId: runId }).pipe(
          Effect.provide(baseEnv),
        ),
        "dispatched",
      );
      assert.deepEqual(dispatched, [normalChat]);

      // Broken SqlClient (query failure) also fails closed for goal wakes.
      const failingSql = (() =>
        Effect.fail(
          new TestSqlLookupError({ message: "sqlite unavailable" }),
        )) as unknown as SqlClient.SqlClient;
      assert.isTrue(yield* isProvenWakeOnlyThread(secondaryGoal, { sql: failingSql }));
      assert.equal(
        yield* continueRestartedRun({ threadId: secondaryGoal, sourceRunId: runId }).pipe(
          Effect.provide(Layer.mergeAll(baseEnv, Layer.succeed(SqlClient.SqlClient, failingSql))),
        ),
        "declined",
      );
      assert.deepEqual(dispatched, [normalChat]);
    }),
);

it.effect(
  "replayed continueRestartedRun on System Auditor wake preserves person-stop and persisted-hold/request queue holds while allowing ungated queue control",
  () =>
    Effect.gen(function* () {
      const personStoppedAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558680:scheduled",
      );
      const heldAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:custom-audit-sweep:1798279558681:scheduled",
      );
      const openRequestAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558682:scheduled",
      );
      const ungatedAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558683:scheduled",
      );

      const base = makeProjection();
      const makeWake = (
        id: ThreadId,
        overrides: Partial<OrchestrationV2ThreadProjection>,
      ): OrchestrationV2ThreadProjection =>
        ({
          ...base,
          thread: { ...base.thread, id },
          runs: [{ ...base.runs[0]!, status: "cancelled" }],
          providerThreads: [{ ...base.providerThreads[0]!, appThreadId: id }],
          nodes: [{ id: "node:1", runId }],
          runtimeRequests: [],
          turnItems: [],
          ...overrides,
        }) as unknown as OrchestrationV2ThreadProjection;

      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          personStoppedAuditor,
          makeWake(personStoppedAuditor, {
            runs: [{ ...base.runs[0]!, status: "interrupted" }] as never,
            turnItems: [{ runId, type: "run_interrupt_request", forServerRestart: false }] as never,
          }),
        ],
        [
          heldAuditor,
          makeWake(heldAuditor, {
            turnItems: [
              {
                runId,
                type: "system_notice",
                title: "Not resumed after restart",
              },
            ] as never,
          }),
        ],
        [
          openRequestAuditor,
          makeWake(openRequestAuditor, {
            runtimeRequests: [
              {
                nodeId: "node:1",
                status: "pending",
                kind: "approval",
                responseCapability: { type: "native" },
              },
            ] as never,
          }),
        ],
        [ungatedAuditor, makeWake(ungatedAuditor, {})],
      ]);

      const dispatched: Array<ThreadId> = [];
      const queuedStarted: Array<ThreadId> = [];

      const env = Layer.mergeAll(
        SqlitePersistenceMemory,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
          startQueuedRuns: (id) =>
            Effect.sync(() => {
              queuedStarted.push(id);
              return true;
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") {
                dispatched.push(command.threadId);
              }
              return {} as never;
            }),
        }),
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);

        assert.equal(
          yield* continueRestartedRun({ threadId: personStoppedAuditor, sourceRunId: runId }),
          "stopped",
        );
        assert.equal(
          yield* continueRestartedRun({ threadId: heldAuditor, sourceRunId: runId }),
          "gated",
        );
        assert.equal(
          yield* continueRestartedRun({ threadId: openRequestAuditor, sourceRunId: runId }),
          "gated",
        );
        assert.deepEqual(queuedStarted, []);
        assert.deepEqual(dispatched, []);

        // Ungated auditor wake declines continuation and still releases its queued run.
        assert.equal(
          yield* continueRestartedRun({ threadId: ungatedAuditor, sourceRunId: runId }),
          "queued_started",
        );
        assert.deepEqual(queuedStarted, [ungatedAuditor]);
        assert.deepEqual(dispatched, []);
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "resumeAfterRestart skips primary and SQLite goal-only System Auditor wake threads while continuing regular department wakes",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const primaryAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558670:scheduled",
      );
      const secondaryAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:custom-audit-sweep:1798279558672:scheduled",
      );
      const regularDept = ThreadId.make(
        "director-worker:wake:agent-goal:org:platform-engineering:1798279558673:scheduled",
      );
      const runPrimary = RunId.make("run:auditor-primary");
      const runSecondary = RunId.make("run:auditor-secondary");
      const runRegular = RunId.make("run:platform-regular");

      const makeStoppedWake = (id: ThreadId, sourceRunId: RunId): OrchestrationV2ThreadProjection =>
        ({
          ...makeProjection(),
          thread: { ...makeProjection().thread, id },
          runs: [
            {
              ...makeProjection().runs[0]!,
              id: sourceRunId,
              status: "interrupted",
              completedAt: now,
            },
          ],
          providerThreads: [{ ...makeProjection().providerThreads[0]!, appThreadId: id }],
          turnItems: [
            { runId: sourceRunId, type: "run_interrupt_request", forServerRestart: true },
          ],
        }) as unknown as OrchestrationV2ThreadProjection;

      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [primaryAuditor, makeStoppedWake(primaryAuditor, runPrimary)],
        [secondaryAuditor, makeStoppedWake(secondaryAuditor, runSecondary)],
        [regularDept, makeStoppedWake(regularDept, runRegular)],
      ]);
      const dispatched: Array<ThreadId> = [];

      const env = Layer.mergeAll(
        SqlitePersistenceMemory,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
          startQueuedRuns: () => Effect.succeed(false),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") {
                dispatched.push(command.threadId);
              }
              return {} as never;
            }),
        }),
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);

        const summary = yield* resumeAfterRestart({
          restartStopped: [primaryAuditor, secondaryAuditor, regularDept],
          queued: [],
        });

        assert.deepEqual(dispatched, [regularDept]);
        assert.deepEqual(summary, { continued: 1, started: 0, queuedBehindContinuation: 0 });
      }).pipe(Effect.provide(env));
    }),
);

it.effect(
  "ProviderRuntimeRecovery uses SQLite WakeGuard across startup, shutdown, and restartStopped and fails closed without SQL",
  () =>
    Effect.gen(function* () {
      const primaryAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558670:scheduled",
      );
      const secondaryGoalOnly = ThreadId.make(
        "director-worker:wake:agent-goal:custom-audit-sweep:1798279558672:scheduled",
      );
      const secondaryTaskOnly = ThreadId.make(
        "director-worker:wake:agent-goal:scheduled-audit-check:1798279558674:scheduled",
      );
      const regularDept = ThreadId.make(
        "director-worker:wake:agent-goal:org:platform-engineering:1798279558673:scheduled",
      );

      const allThreads = [primaryAuditor, secondaryGoalOnly, secondaryTaskOnly, regularDept];
      const makeActiveWake = (id: ThreadId) => {
        const base = makeProjection();
        return {
          ...base,
          thread: { ...base.thread, id },
          providerThreads: [{ ...base.providerThreads[0]!, appThreadId: id }],
        };
      };

      const projections = new Map(allThreads.map((id) => [id, makeActiveWake(id)]));

      const buildRecoveryMocks = (
        startupContinuedThreads: Array<ThreadId>,
        shutdownContinuedThreads: Array<ThreadId>,
      ) =>
        Layer.mergeAll(
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: (kind) =>
              Effect.succeed(kind === "queued-runs" ? [] : allThreads),
            getRuntimeRecoveryProjection: (id) => Effect.succeed(projections.get(id)!),
            getThreadRecords: (id) =>
              Effect.succeed({
                runs: [{ ...projections.get(id)!.runs[0]!, status: "interrupted" as const }],
                runtimeRequests: [],
                turnItems: [
                  { runId, type: "run_interrupt_request" as const, forServerRestart: true },
                ],
              } as never),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) =>
              Effect.sync(() => {
                for (const effect of input.effects) {
                  if (effect.request.type === "provider-runtime.continue") {
                    startupContinuedThreads.push(effect.threadId);
                  }
                }
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
            writeWithEffects: (input) =>
              Effect.sync(() => {
                for (const effect of input.effects) {
                  if (effect.request.type === "provider-runtime.continue") {
                    shutdownContinuedThreads.push(effect.threadId);
                  }
                }
                return { committed: true } as never;
              }),
          }),
          IdAllocator.layer,
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        );

      // With SQLite wired through ProviderRuntimeRecovery.layer, goal-only & scheduled-task
      // auditor bindings are blocked across startup, shutdown, and restartStopped while regular
      // department wakes continue normally.
      const startupWithSql: Array<ThreadId> = [];
      const shutdownWithSql: Array<ThreadId> = [];
      const recoveryLayerWithSql = ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(buildRecoveryMocks(startupWithSql, shutdownWithSql)),
        Layer.provideMerge(SqlitePersistenceMemory),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

        yield* recovery.reconcile("startup");
        assert.deepEqual(startupWithSql, [regularDept]);

        yield* recovery.prepareForShutdown;
        assert.deepEqual(shutdownWithSql, [regularDept]);

        const candidates = yield* recovery.restartResumeCandidates;
        assert.deepEqual(candidates.restartStopped, [regularDept]);
      }).pipe(Effect.provide(recoveryLayerWithSql));

      // Without SQLite, goal wakes fail closed across startup, shutdown, and restartStopped.
      const startupWithoutSql: Array<ThreadId> = [];
      const shutdownWithoutSql: Array<ThreadId> = [];
      const recoveryWithoutSql = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(buildRecoveryMocks(startupWithoutSql, shutdownWithoutSql)),
      );

      yield* recoveryWithoutSql.reconcile("startup");
      assert.deepEqual(startupWithoutSql, []);

      yield* recoveryWithoutSql.prepareForShutdown;
      assert.deepEqual(shutdownWithoutSql, []);

      const candidatesWithoutSql = yield* recoveryWithoutSql.restartResumeCandidates;
      assert.deepEqual(candidatesWithoutSql.restartStopped, []);
    }),
);

it.effect(
  "EffectWorker.executorLayer passes SqlClient into provider-runtime.continue so goal-only auditor wakes decline and person-stopped wakes keep their queue held",
  () =>
    Effect.gen(function* () {
      const secondaryGoalOnly = ThreadId.make(
        "director-worker:wake:agent-goal:custom-audit-sweep:1798279558672:scheduled",
      );
      const personStoppedAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558680:scheduled",
      );
      const regularDept = ThreadId.make(
        "director-worker:wake:agent-goal:org:platform-engineering:1798279558673:scheduled",
      );

      const base = makeProjection();
      const makeWake = (
        id: ThreadId,
        overrides: Partial<OrchestrationV2ThreadProjection> = {},
      ): OrchestrationV2ThreadProjection =>
        ({
          ...base,
          thread: { ...base.thread, id },
          runs: [{ ...base.runs[0]!, status: "cancelled" }],
          providerThreads: [{ ...base.providerThreads[0]!, appThreadId: id }],
          turnItems: [],
          ...overrides,
        }) as unknown as OrchestrationV2ThreadProjection;

      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [secondaryGoalOnly, makeWake(secondaryGoalOnly)],
        [
          personStoppedAuditor,
          makeWake(personStoppedAuditor, {
            runs: [{ ...base.runs[0]!, status: "interrupted" }] as never,
            turnItems: [{ runId, type: "run_interrupt_request", forServerRestart: false }] as never,
          }),
        ],
        [regularDept, makeWake(regularDept)],
      ]);

      const dispatched: Array<ThreadId> = [];
      const queuedStarted: Array<ThreadId> = [];

      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: (id) => Effect.succeed(projections.get(id)!),
        startQueuedRuns: (id) =>
          Effect.sync(() => {
            queuedStarted.push(id);
            return false;
          }),
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") {
              dispatched.push(command.threadId);
            }
            return {} as never;
          }),
      });
      const settings = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true });

      const executorWithSql = EffectWorker.executorLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(RunFinalizationService.RunFinalizationService)({}),
            Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
            Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
            Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
            Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
            threads,
            settings,
          ),
        ),
        Layer.provideMerge(restartResumePacerLayer(0)),
        Layer.provideMerge(SqlitePersistenceMemory),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;

        const runEffect = (id: string, targetThreadId: ThreadId) =>
          executor.execute({
            id,
            commandId: CommandId.make(`command:${id}`),
            threadId: targetThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: runId },
            status: "running",
            attemptCount: 1,
            maxAttempts: 3,
            leaseOwner: "worker",
            leaseExpiresAt: null,
            nextAttemptAt: null,
            lastError: null,
            createdAt: "2026-11-12T10:00:00.000Z",
            updatedAt: "2026-11-12T10:00:00.000Z",
          } as unknown as EffectOutbox.OrchestrationEffectV2);

        yield* runEffect("effect:auditor-secondary", secondaryGoalOnly);
        yield* runEffect("effect:auditor-person-stopped", personStoppedAuditor);
        yield* runEffect("effect:regular-dept", regularDept);

        assert.deepEqual(dispatched, [regularDept]);
        // Ungated secondary auditor declined -> startQueuedRuns checked once for it;
        // person-stopped auditor returned "stopped" -> startQueuedRuns NOT called for it.
        assert.deepEqual(queuedStarted, [secondaryGoalOnly]);
      }).pipe(Effect.provide(executorWithSql));
    }),
);

it.effect.each([
  ["a pending permission request", "permission", RESTART_GATE_REASONS.request],
  ["a pending native user_input question", "user_input", RESTART_GATE_REASONS.question],
] as const)(
  "primary scheduled auditor wake persists gate notice before exclusion and holds its queued run after teardown withdraws %s",
  ([, kind, reason]) =>
    Effect.gen(function* () {
      const primaryAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558670:scheduled",
      );
      const base = makeProjection();
      const queuedRun = {
        ...base.runs[0]!,
        id: RunId.make("run:queued"),
        ordinal: 2,
        status: "queued" as const,
        queueHeld: false,
        userMessageId: "message:queued",
      };
      const initialProjection = {
        ...base,
        thread: { ...base.thread, id: primaryAuditor },
        runs: [base.runs[0]!, queuedRun],
        providerThreads: [{ ...base.providerThreads[0]!, appThreadId: primaryAuditor }],
        nodes: [{ id: "node:restart-root", runId, status: "waiting" }],
        runtimeRequests: [
          {
            id: "request:restart",
            nodeId: "node:restart-root",
            status: "pending",
            kind,
            responseCapability: { type: "live", providerSessionId: "session:restart" },
          },
        ],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;

      let projection = initialProjection;
      const shutdownWrites: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] =
        [];
      const startupCommits: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0][] = [];

      const recoveryLayer = ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: (recoveryKind) =>
                Effect.succeed(
                  recoveryKind === "runtime-active" ||
                    recoveryKind === "runtime-reconcile" ||
                    recoveryKind === "queued-runs"
                    ? [primaryAuditor]
                    : [],
                ),
              getRuntimeRecoveryProjection: () => Effect.sync(() => projection),
              getThreadRecords: () => Effect.sync(() => projection),
              getNextTurnItemOrdinal: () => Effect.succeed(9),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.sync(() => {
                  shutdownWrites.push(input);
                  const addedItems = input.events.flatMap((event) =>
                    event.type === "turn-item.updated" ? [event.payload] : [],
                  );
                  if (addedItems.length > 0) {
                    projection = {
                      ...projection,
                      turnItems: [...projection.turnItems, ...addedItems],
                    };
                  }
                  return [];
                }),
              commitCommand: (input) =>
                Effect.sync(() => {
                  startupCommits.push(input);
                  return { committed: true, cancelledEffectCount: 0 } as never;
                }),
            }),
            IdAllocator.layer,
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
              get: () => Effect.succeedNone,
            }),
          ),
        ),
        Layer.provideMerge(SqlitePersistenceMemory),
      );

      const dispatched: Array<ThreadId> = [];
      const queuedStarted: Array<ThreadId> = [];

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

        // 1. Graceful shutdown evaluates and persists the gate notice with zero continuations.
        yield* recovery.prepareForShutdown;
        assert.deepEqual(
          shutdownWrites.flatMap((write) => write.effects),
          [],
        );
        const shutdownNotices = shutdownWrites
          .flatMap((write) => write.events)
          .flatMap((event) =>
            event.type === "turn-item.updated" && event.payload.type === "system_notice"
              ? [event.payload]
              : [],
          );
        assert.lengthOf(shutdownNotices, 1);
        assert.equal(shutdownNotices[0]!.message, reason);

        // 2. Model provider teardown cancelling the run and withdrawing the request
        // while preserving its live capability (same cancelled/live state as teardown).
        projection = {
          ...projection,
          runs: [{ ...base.runs[0]!, status: "cancelled" }, queuedRun],
          nodes: [{ id: "node:restart-root", runId, status: "cancelled" }],
          runtimeRequests: [
            {
              id: "request:restart",
              nodeId: "node:restart-root",
              status: "cancelled",
              kind,
              responseCapability: { type: "live", providerSessionId: "session:restart" },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;

        // 3. Startup candidate selection and resume must hold the queued run (0 started).
        const candidates = yield* recovery.restartResumeCandidates;
        assert.deepEqual(candidates, {
          restartStopped: [],
          queued: [],
          behindContinuation: [],
        });

        const summary = yield* resumeAfterRestart(candidates).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () => Effect.sync(() => projection),
                startQueuedRuns: (id) =>
                  Effect.sync(() => {
                    queuedStarted.push(id);
                    return true;
                  }),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "message.dispatch") {
                      dispatched.push(command.threadId);
                    }
                    return {} as never;
                  }),
              }),
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            ),
          ),
        );
        assert.deepEqual(dispatched, []);
        assert.deepEqual(queuedStarted, []);
        assert.deepEqual(summary, { continued: 0, started: 0, queuedBehindContinuation: 0 });

        // 4. Ungraceful crash startup reconciliation also persists the notice with 0 continuations.
        projection = initialProjection;
        yield* recovery.reconcile("startup");
        assert.deepEqual(
          startupCommits.flatMap((commit) => commit.effects),
          [],
        );
        const startupNotices = startupCommits
          .flatMap((commit) => commit.events)
          .flatMap((event) =>
            event.type === "turn-item.updated" && event.payload.type === "system_notice"
              ? [event.payload]
              : [],
          );
        assert.lengthOf(startupNotices, 1);
        assert.equal(startupNotices[0]!.message, reason);
      }).pipe(Effect.provide(recoveryLayer));
    }),
);

it.effect(
  "ungated primary scheduled auditor wake writes no shutdown notice or continuation and still starts its queued run after restart",
  () =>
    Effect.gen(function* () {
      const primaryAuditor = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558670:scheduled",
      );
      const base = makeProjection();
      const queuedRun = {
        ...base.runs[0]!,
        id: RunId.make("run:queued"),
        ordinal: 2,
        status: "queued" as const,
        queueHeld: false,
        userMessageId: "message:queued",
      };
      let projection = {
        ...base,
        thread: { ...base.thread, id: primaryAuditor },
        runs: [base.runs[0]!, queuedRun],
        providerThreads: [{ ...base.providerThreads[0]!, appThreadId: primaryAuditor }],
        nodes: [{ id: "node:restart-root", runId, status: "running" }],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;

      const shutdownWrites: Parameters<EventSink.EventSinkV2["Service"]["writeWithEffects"]>[0][] =
        [];

      const recoveryLayer = ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: (recoveryKind) =>
                Effect.succeed(
                  recoveryKind === "runtime-active" ||
                    recoveryKind === "runtime-reconcile" ||
                    recoveryKind === "queued-runs"
                    ? [primaryAuditor]
                    : [],
                ),
              getRuntimeRecoveryProjection: () => Effect.sync(() => projection),
              getThreadRecords: () => Effect.sync(() => projection),
              getNextTurnItemOrdinal: () => Effect.succeed(9),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.sync(() => {
                  shutdownWrites.push(input);
                  return [];
                }),
              commitCommand: () =>
                Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never),
            }),
            IdAllocator.layer,
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
              get: () => Effect.succeedNone,
            }),
          ),
        ),
        Layer.provideMerge(SqlitePersistenceMemory),
      );

      const dispatched: Array<ThreadId> = [];
      const queuedStarted: Array<ThreadId> = [];

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

        yield* recovery.prepareForShutdown;
        assert.deepEqual(shutdownWrites, []);

        projection = {
          ...projection,
          runs: [{ ...base.runs[0]!, status: "cancelled" }, queuedRun],
          nodes: [{ id: "node:restart-root", runId, status: "cancelled" }],
        } as unknown as OrchestrationV2ThreadProjection;

        const candidates = yield* recovery.restartResumeCandidates;
        assert.deepEqual(candidates, {
          restartStopped: [],
          queued: [primaryAuditor],
          behindContinuation: [],
        });

        const summary = yield* resumeAfterRestart(candidates).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () => Effect.sync(() => projection),
                startQueuedRuns: (id) =>
                  Effect.sync(() => {
                    queuedStarted.push(id);
                    return true;
                  }),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "message.dispatch") {
                      dispatched.push(command.threadId);
                    }
                    return {} as never;
                  }),
              }),
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            ),
          ),
        );
        assert.deepEqual(dispatched, []);
        assert.deepEqual(queuedStarted, [primaryAuditor]);
        assert.deepEqual(summary, { continued: 0, started: 1, queuedBehindContinuation: 0 });
      }).pipe(Effect.provide(recoveryLayer));
    }),
);

it.effect(
  "ProviderRuntimeRecovery excludes settled primary auditor wakes with lost background work while keeping regular department wakes",
  () =>
    Effect.gen(function* () {
      const primaryScheduled = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558670:scheduled",
      );
      const primaryManual = ThreadId.make(
        "director-worker:wake:agent-goal:org:system-auditor:1798279558671:manual",
      );
      const regularDept = ThreadId.make(
        "director-worker:wake:agent-goal:org:platform-engineering:1798279558673:scheduled",
      );
      const allThreads = [primaryScheduled, primaryManual, regularDept];

      const makeSettledWithOpenWork = (id: ThreadId) => {
        const base = makeProjection();
        return {
          ...base,
          thread: { ...base.thread, id },
          runs: [{ ...base.runs[0]!, status: "completed" as const }],
          providerThreads: [{ ...base.providerThreads[0]!, appThreadId: id }],
          providerTurns: [{ ...base.providerTurns[0]!, status: "completed" as const }],
          turnItems: [
            {
              id: "item:bg-1",
              threadId: id,
              runId,
              nodeId: null,
              providerThreadId,
              type: "subagent" as const,
              subagentId: "subagent:1",
              status: "running" as const,
            },
          ],
          subagents: [
            {
              id: "subagent:1",
              runId,
              driver,
              providerInstanceId: instanceId,
              status: "running" as const,
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
      };

      const projections = new Map(allThreads.map((id) => [id, makeSettledWithOpenWork(id)]));
      const startupContinued: Array<ThreadId> = [];
      const shutdownContinued: Array<ThreadId> = [];

      const recoveryLayer = ProviderRuntimeRecovery.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: (recoveryKind) =>
                Effect.succeed(
                  recoveryKind === "runtime-active" || recoveryKind === "runtime-reconcile"
                    ? allThreads
                    : [],
                ),
              getRuntimeRecoveryProjection: (id) => Effect.succeed(projections.get(id)!),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: (input) =>
                Effect.sync(() => {
                  for (const effect of input.effects) {
                    if (effect.request.type === "provider-runtime.continue") {
                      startupContinued.push(effect.threadId);
                    }
                  }
                  return { committed: true, cancelledEffectCount: 0 } as never;
                }),
              writeWithEffects: (input) =>
                Effect.sync(() => {
                  for (const effect of input.effects) {
                    if (effect.request.type === "provider-runtime.continue") {
                      shutdownContinued.push(effect.threadId);
                    }
                  }
                  return [];
                }),
            }),
            IdAllocator.layer,
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              reconcileAfterProcessLoss: () => Effect.succeed({ requeued: 0, cancelled: 0 }),
            }),
          ),
        ),
        Layer.provideMerge(SqlitePersistenceMemory),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedAuditorGoalBindings(sql);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

        yield* recovery.reconcile("startup");
        assert.deepEqual(startupContinued, [regularDept]);

        yield* recovery.prepareForShutdown;
        assert.deepEqual(shutdownContinued, [regularDept]);
      }).pipe(Effect.provide(recoveryLayer));
    }),
);
