import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  promptTooLongRecoveryMessageId,
  unsupportedHistoryRecoveryMessageId,
  wakeRetryMessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";
import { findSupersededQueuedRuns } from "./SupersededQueuedRuns.ts";

const TestLayer = Layer.mergeAll(ProjectionStore.layer, EffectOutbox.layer).pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:recovery:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:recovery"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = overrides.ordinal ?? 1;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

it.effect("selects unfinished recovery work without reading settled thread histories", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let index = 0; index < 600; index += 1) {
      yield* createRun(yield* createThread(`settled-${index}`), "completed");
    }
    const queued = yield* createThread("queued");
    const archived = yield* createThread("archived", { archivedAt: now });
    const deleted = yield* createThread("deleted", { deletedAt: now });
    const blocked = yield* createThread("blocked");
    yield* createRun(queued, "completed");
    yield* createRun(queued, "completed", { ordinal: 2 });
    for (const threadId of [queued, archived, deleted, blocked]) {
      yield* createRun(threadId, "queued", threadId === queued ? { ordinal: 3 } : {});
    }
    yield* createRun(blocked, "waiting", { ordinal: 2 });
    const background = yield* createThread("background");
    yield* createRun(background, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:background"),
      type: "turn-item.updated",
      threadId: background,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:background"),
        threadId: background,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        toolName: "background",
        input: null,
        output: null,
      },
    });
    const outboxOnly = yield* createThread("outbox-only");
    yield* outbox.enqueue([
      {
        id: "effect:recovery:outbox-only",
        commandId: CommandId.make("command:recovery:outbox-only"),
        threadId: outboxOnly,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-only") },
      },
    ]);
    const requestOnly = yield* createThread("request-only");
    yield* projections.apply({
      id: EventId.make("event:recovery:request-only"),
      type: "runtime-request.updated",
      threadId: requestOnly,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:recovery:pending"),
        nodeId: NodeId.make("node:recovery:request"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const delivery = yield* createThread("delivery", { archivedAt: now });
    yield* createRun(delivery, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("message:delivery"), taskIds: [] },
      },
    });

    // This valid JSON cannot be decoded as a run. Candidate discovery must not
    // materialize it while deciding which threads have work to reconcile.
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
      WHERE thread_id = ${ThreadId.make("thread:recovery:settled-599")}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
      WHERE thread_id = ${queued} AND ordinal = 1
    `;
    assert.deepEqual(yield* projections.getRecoveryThreadIds("queued-runs"), [queued]);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("runtime")),
      new Set([queued, archived, blocked, background, outboxOnly, requestOnly]),
    );
    assert.deepEqual(yield* projections.getRecoveryThreadIds("delegated-completions"), [delivery]);
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const recoveryState = yield* projections.getRuntimeRecoveryProjection(queued);
    // The newest settled run is read so a queued message cannot hide it from
    // restart continuation; older settled history stays unread.
    assert.deepEqual(
      recoveryState.runs.map((run) => run.id),
      [RunId.make(`run:${queued}:2`), RunId.make(`run:${queued}:3`)],
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), [
      queued,
      ThreadId.make("thread:recovery:settled-599"),
    ]);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("recovers terminal subagent results until their cross-thread transfer exists", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parent = yield* createThread("subagent-parent");
    const children: Array<ThreadId> = [];
    for (const name of ["terminal", "archived", "deleted", "running"]) {
      const child = yield* createThread(`subagent-${name}`, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        archivedAt: name === "archived" ? now : null,
        deletedAt: name === "deleted" ? now : null,
      });
      yield* createRun(child, name === "running" ? "running" : "completed");
      children.push(child);
    }
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set(children.slice(0, 2)),
    );
    const completed = children[0]!;
    const transferId = ContextTransferId.make("transfer:recovery:subagent-result");
    yield* projections.apply({
      id: EventId.make("event:recovery:subagent-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: transferId,
        type: "subagent_result",
        sourceThreadId: completed,
        targetThreadId: parent,
        sourcePoint: { threadId: completed },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    const archivedChild = children[1];
    assert.isDefined(archivedChild);
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), [archivedChild]);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_context_transfers SET payload_json = '{}'
      WHERE context_transfer_id = ${transferId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([parent, completed]),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("includes shared sessions and provider-owned background rosters in recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const first = yield* createThread("shared-first");
    const second = yield* createThread("shared-second", { archivedAt: now });
    const providerSessionId = ProviderSessionId.make("session:recovery:shared");
    for (const threadId of [first, second]) {
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const roster = yield* createThread("roster");
    yield* projections.apply({
      id: EventId.make("event:recovery:roster"),
      type: "provider-thread.updated",
      threadId: roster,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:roster"),
        appThreadId: roster,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "background", description: "Still running", kind: "command" },
        ],
      },
    });
    const prepared = yield* createThread("prepared-continuation");
    const preparedSessionId = ProviderSessionId.make("session:recovery:prepared");
    const preparedProviderThreadId = ProviderThreadId.make("provider-thread:recovery:prepared");
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-session"),
      type: "provider-session.attached",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedSessionId,
        driver,
        providerInstanceId,
        status: "stopped",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-thread"),
      type: "provider-thread.updated",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedProviderThreadId,
        appThreadId: prepared,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: preparedSessionId,
        nativeThreadRef: { driver, nativeId: "native:prepared", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const preparedRunId = yield* createRun(prepared, "starting", {
      providerThreadId: preparedProviderThreadId,
      restartContinuationOfRunId: RunId.make("run:recovery:source"),
    });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("runtime")),
      new Set([first, second, roster, prepared]),
    );
    // runtime-reconcile collapses shared non-stopped provider sessions to one representative thread,
    // while runtime-active excludes idle threads bound solely to a non-stopped session.
    const reconcileIds = yield* projections.getRecoveryThreadIds("runtime-reconcile");
    assert.deepEqual(
      new Set(reconcileIds),
      new Set([first < second ? first : second, roster, prepared]),
    );
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("runtime-active")),
      new Set([roster, prepared]),
    );
    const preparedState = yield* projections.getRuntimeRecoveryProjection(prepared);
    assert.deepEqual(
      preparedState.providerSessions.map((session) => session.id),
      [preparedSessionId],
    );
    assert.equal(restartContinuationRun(preparedState)?.id, preparedRunId);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{}'
      WHERE provider_session_id = ${providerSessionId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([first, second]),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("marks fork descendants unreadable when their source is missing or corrupt", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const source = yield* createThread("source");
    const sourceRun = yield* createRun(source, "completed");
    const fork = yield* createThread("fork", {
      forkedFrom: { type: "run", threadId: source, runId: sourceRun },
    });
    const descendant = yield* createThread("descendant", {
      forkedFrom: { type: "run", threadId: fork, runId: RunId.make("run:fork") },
    });
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
      WHERE run_id = ${sourceRun}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([source, fork, descendant]),
    );
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${source}`;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([fork, descendant]),
    );
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("selects a completed parent solely for its active app-owned child item", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("resumed-child-parent");
    const runId = yield* createRun(parent, "completed");
    const now = yield* DateTime.now;
    assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    for (const status of ["running", "waiting", "completed"] as const) {
      yield* projections.apply({
        id: EventId.make(`event:resumed-child-parent:${status}`),
        type: "turn-item.updated",
        threadId: parent,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:resumed-child-parent"),
          threadId: parent,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "subagent",
          subagentId: NodeId.make("node:resumed-child"),
          origin: "app_owned",
          driver,
          providerInstanceId,
          childThreadId: ThreadId.make("thread:resumed-child"),
          prompt: "Completed original task",
          result: null,
          status,
          title: null,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
          updatedAt: now,
        },
      });
      assert.deepEqual(
        yield* projections.getRecoveryThreadIds("runtime"),
        status === "completed" ? [] : [parent],
      );
    }
  }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "runtime-reconcile picks a live bound thread when another thread sharing the session is deleted",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const deletedThread = yield* createThread("shared-a-deleted");
      const liveThread = yield* createThread("shared-z-live");
      const sharedSessionId = ProviderSessionId.make("session:recovery:shared-deleted");
      for (const threadId of [deletedThread, liveThread]) {
        yield* projections.apply({
          id: EventId.make(`event:${threadId}:shared-deleted-session`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: sharedSessionId,
            driver,
            providerInstanceId,
            status: "ready",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
      }
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET deleted_at = ${DateTime.formatIso(now)}
      WHERE thread_id = ${deletedThread}
    `;
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime-reconcile"), [liveThread]);
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime-active"), []);
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "runtime-reconcile selects a thread with a stranded lower-ordinal queued run and loads its superseding non-continuation run",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread("stranded-behind-limit-move");
      yield* createRun(threadId, "failed", { ordinal: 31 });
      const queuedRunId = yield* createRun(threadId, "queued", {
        ordinal: 32,
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      });
      const fresh39Id = yield* createRun(threadId, "failed", { ordinal: 39 });
      yield* createRun(threadId, "completed", {
        ordinal: 40,
        userMessageId: MessageId.make(`limit-move:${threadId}:${fresh39Id}`),
      });

      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime-reconcile"), [threadId]);
      const recoveryProjection = yield* projections.getRuntimeRecoveryProjection(threadId);
      assert.deepEqual(
        findSupersededQueuedRuns(recoveryProjection.runs).map((run) => run.id),
        [queuedRunId],
      );
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "runtime-reconcile skips preservesHeldQueue and legacy recovery runs when loading the superseding run",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      // Case A: only preservesHeldQueue and legacy recovery runs follow a held queued run.
      const preservedThread = yield* createThread("held-behind-recovery-and-maintenance");
      const rootRunId = yield* createRun(preservedThread, "failed", { ordinal: 1 });
      yield* createRun(preservedThread, "queued", {
        ordinal: 2,
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      });
      yield* createRun(preservedThread, "completed", {
        ordinal: 3,
        preservesHeldQueue: true,
      });
      yield* createRun(preservedThread, "completed", {
        ordinal: 4,
        userMessageId: MessageId.make(promptTooLongRecoveryMessageId("retry", rootRunId)),
      });
      yield* createRun(preservedThread, "completed", {
        ordinal: 5,
        userMessageId: MessageId.make(unsupportedHistoryRecoveryMessageId(rootRunId)),
      });
      yield* createRun(preservedThread, "completed", {
        ordinal: 6,
        userMessageId: MessageId.make(wakeRetryMessageId(rootRunId)),
      });

      const preservedProjection = yield* projections.getRuntimeRecoveryProjection(preservedThread);
      assert.deepEqual(findSupersededQueuedRuns(preservedProjection.runs), []);

      // Case B: a genuine fresh run (ordinal 3) precedes preservesHeldQueue (ordinal 4) and
      // wake-retry (ordinal 5), so SQL recovery selects ordinal 3 as superseding.
      const supersededThread = yield* createThread("superseded-behind-fresh-then-maintenance");
      yield* createRun(supersededThread, "failed", { ordinal: 1 });
      const queuedRunId = yield* createRun(supersededThread, "queued", {
        ordinal: 2,
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      });
      const freshRunId = yield* createRun(supersededThread, "failed", { ordinal: 3 });
      yield* createRun(supersededThread, "completed", {
        ordinal: 4,
        preservesHeldQueue: true,
      });
      yield* createRun(supersededThread, "completed", {
        ordinal: 5,
        userMessageId: MessageId.make(wakeRetryMessageId(freshRunId)),
      });

      const supersededProjection =
        yield* projections.getRuntimeRecoveryProjection(supersededThread);
      assert.deepEqual(
        findSupersededQueuedRuns(supersededProjection.runs).map((run) => run.id),
        [queuedRunId],
      );
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "runtime-reconcile ignores unexecuted cancelled queued runs and preserves unheld reordered queues",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      // Case A: queued-run.cancel / promote-to-steer leaves status='cancelled', startedAt=null.
      const cancelledQueueThread = yield* createThread("held-before-cancelled-queued-run");
      yield* createRun(cancelledQueueThread, "failed", { ordinal: 1 });
      yield* createRun(cancelledQueueThread, "queued", {
        ordinal: 2,
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      });
      yield* createRun(cancelledQueueThread, "cancelled", {
        ordinal: 3,
        queuePosition: null,
        queueHeld: false,
        startedAt: null,
      });
      const cancelledProjection =
        yield* projections.getRuntimeRecoveryProjection(cancelledQueueThread);
      assert.deepEqual(findSupersededQueuedRuns(cancelledProjection.runs), []);

      // Case B: a genuine executed run (ordinal 3) precedes a later cancelled queued run (ordinal 4);
      // SQL recovery skips ordinal 4 and loads ordinal 3 so held ordinal 2 is reconciled.
      const supersededBeforeCancelThread = yield* createThread("held-before-fresh-then-cancelled");
      yield* createRun(supersededBeforeCancelThread, "failed", { ordinal: 1 });
      const heldId = yield* createRun(supersededBeforeCancelThread, "queued", {
        ordinal: 2,
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      });
      yield* createRun(supersededBeforeCancelThread, "completed", { ordinal: 3 });
      yield* createRun(supersededBeforeCancelThread, "cancelled", {
        ordinal: 4,
        queuePosition: null,
        queueHeld: false,
        startedAt: null,
      });
      const supersededProjection = yield* projections.getRuntimeRecoveryProjection(
        supersededBeforeCancelThread,
      );
      assert.deepEqual(
        findSupersededQueuedRuns(supersededProjection.runs).map((run) => run.id),
        [heldId],
      );

      // Case C: queued-run.reorder lets ordinal 3 run ahead of unheld ordinal 2; startup preserves ordinal 2.
      const reorderedThread = yield* createThread("unheld-reordered-queue");
      yield* createRun(reorderedThread, "completed", { ordinal: 1 });
      yield* createRun(reorderedThread, "queued", {
        ordinal: 2,
        queuePosition: 2,
        queueHeld: false,
        startedAt: null,
        completedAt: null,
      });
      yield* createRun(reorderedThread, "running", { ordinal: 3 });
      const reorderedProjection = yield* projections.getRuntimeRecoveryProjection(reorderedThread);
      assert.deepEqual(findSupersededQueuedRuns(reorderedProjection.runs), []);
    }).pipe(Effect.provide(TestLayer)),
);
