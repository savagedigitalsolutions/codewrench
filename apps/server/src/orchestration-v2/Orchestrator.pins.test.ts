import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type { ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { makeOrchestratorV2ReplayLayerWithRegistry } from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for pins"),
} as ProviderAdapterV2Shape;
const database = SqlitePersistenceMemory;
const testLayer = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(database)),
  makeOrchestratorV2ReplayLayerWithRegistry(
    { name: "persistent-pins" },
    ProviderAdapterRegistry.makeLayer([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

it.effect(
  "preserves pins and their order through visit, unread, settle, snooze, archive and restore",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("persistent-pin");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("pins"),
        title: "Persistent pin",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const runId = RunId.make("completed-run");
      yield* store.apply({
        id: EventId.make("completed-run-created"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("user-message"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("pin"),
        threadId,
        orderKey: "m",
      });
      const pinnedAt = (yield* store.getThread(threadId)).pinnedAt;
      assert.ok(pinnedAt);
      yield* orchestrator.dispatch({
        type: "thread.pin.reorder",
        commandId: CommandId.make("reorder"),
        threadId,
        orderKey: "a",
      });
      const snoozedUntil = DateTime.formatIso(DateTime.add(now, { days: 1 }));
      const commands = [
        { type: "thread.visit", visitedAt: DateTime.formatIso(DateTime.add(now, { seconds: 1 })) },
        { type: "thread.mark-unread" },
        { type: "thread.settle" },
        { type: "thread.snooze", snoozedUntil },
        { type: "thread.archive" },
        { type: "thread.unarchive" },
      ] as const;
      for (const command of commands) {
        yield* orchestrator.dispatch({
          ...command,
          threadId,
          commandId: CommandId.make(command.type),
        });
        const thread = yield* store.getThread(threadId);
        assert.deepEqual(thread.pinnedAt, pinnedAt);
        assert.equal(thread.pinOrderKey, "a");
        const shell = yield* store.getThreadShell(threadId);
        assert.ok(shell);
        assert.deepEqual(shell.pinnedAt, pinnedAt);
        assert.equal(shell.pinOrderKey, "a");
        if (command.type === "thread.archive") assert.ok(thread.archivedAt);
        if (command.type === "thread.unarchive") assert.isNull(thread.archivedAt);
        if (command.type === "thread.visit") assert.ok(thread.lastVisitedAt);
        if (command.type === "thread.mark-unread") {
          assert.ok(thread.lastVisitedAt);
          assert.isBelow(DateTime.toEpochMillis(thread.lastVisitedAt), DateTime.toEpochMillis(now));
        }
      }
      const parked = yield* store.getThread(threadId);
      assert.equal(parked.settledOverride, "settled");
      assert.ok(parked.snoozedUntil);
      yield* orchestrator.dispatch({
        type: "thread.unpin",
        commandId: CommandId.make("unpin"),
        threadId,
      });
      const unpinned = yield* store.getThread(threadId);
      assert.isNull(unpinned.pinnedAt);
      assert.isNull(unpinned.pinOrderKey);
      assert.equal(unpinned.settledOverride, parked.settledOverride);
      assert.deepEqual(unpinned.settledAt, parked.settledAt);
      assert.deepEqual(unpinned.snoozedUntil, parked.snoozedUntil);
      assert.deepEqual(unpinned.snoozedAt, parked.snoozedAt);

      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("repin"),
        threadId,
        orderKey: "b",
      });
      const repinned = yield* store.getThread(threadId);
      assert.ok(repinned.pinnedAt);
      assert.equal(repinned.pinOrderKey, "b");
      assert.equal(repinned.settledOverride, parked.settledOverride);
      assert.deepEqual(repinned.settledAt, parked.settledAt);
      assert.deepEqual(repinned.snoozedUntil, parked.snoozedUntil);
      assert.deepEqual(repinned.snoozedAt, parked.snoozedAt);
      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("duplicate-pin"),
        threadId,
        orderKey: "z",
      });
      assert.deepEqual(yield* store.getThread(threadId), repinned);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-again"),
        threadId,
      });
      const settledAgain = yield* store.getThread(threadId);
      assert.deepEqual(settledAgain.pinnedAt, repinned.pinnedAt);
      assert.equal(settledAgain.pinOrderKey, "b");
      assert.deepEqual(settledAgain.settledAt, parked.settledAt);
      assert.deepEqual(settledAgain.snoozedUntil, parked.snoozedUntil);
    }).pipe(Effect.provide(testLayer)),
);

const createThread = (threadId: ThreadId, createdBy: "user" | "agent" = "user") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("pins"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy,
      creationSource: "web",
    });
  });

const applyRun = (threadId: ThreadId, runId: RunId, status: OrchestrationV2Run["status"]) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make(`run-created:${runId}`),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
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
      },
    });
  });

it.effect("unpinning a thread clears the pins its descendants copied from it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parentId = ThreadId.make("cascade-parent");
    yield* createThread(parentId);
    yield* orchestrator.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("cascade-pin"),
      threadId: parentId,
      orderKey: "m",
    });
    const parent = yield* store.getThread(parentId);
    assert.ok(parent.pinnedAt);
    // Threads made before children started unpinned carry the parent's pin.
    const copyPin = (threadId: ThreadId, parentThreadId: ThreadId) =>
      store.apply({
        id: EventId.make(`created:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: parent.createdAt,
        payload: {
          ...parent,
          id: threadId,
          createdBy: "agent",
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          },
        },
      });
    const childId = ThreadId.make("cascade-child");
    const grandchildId = ThreadId.make("cascade-grandchild");
    const ownPinId = ThreadId.make("cascade-own-pin");
    yield* copyPin(childId, parentId);
    yield* copyPin(grandchildId, childId);
    yield* copyPin(ownPinId, parentId);
    yield* orchestrator.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("cascade-own-unpin"),
      threadId: ownPinId,
    });
    yield* TestClock.adjust("1 second");
    yield* orchestrator.dispatch({
      type: "thread.pin",
      commandId: CommandId.make("cascade-own-repin"),
      threadId: ownPinId,
      orderKey: "n",
    });
    assert.ok((yield* store.getThread(childId)).pinnedAt);
    assert.ok((yield* store.getThread(grandchildId)).pinnedAt);

    yield* orchestrator.dispatch({
      type: "thread.unpin",
      commandId: CommandId.make("cascade-unpin"),
      threadId: parentId,
    });

    assert.isNull((yield* store.getThread(parentId)).pinnedAt);
    assert.isNull((yield* store.getThread(childId)).pinnedAt);
    assert.isNull((yield* store.getThread(grandchildId)).pinnedAt);
    // A pin the user placed on the child itself has its own timestamp and stays.
    assert.ok((yield* store.getThread(ownPinId)).pinnedAt);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("refuses to archive a thread whose run is active until it is told to stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("archive-guard");
    const runId = RunId.make("archive-guard-run");
    yield* createThread(threadId);
    yield* applyRun(threadId, runId, "running");

    const refused = yield* orchestrator
      .dispatch({ type: "thread.archive", commandId: CommandId.make("guard-archive"), threadId })
      .pipe(Effect.flip);
    assert.include(String(refused.cause), "cannot be archived");
    assert.isNull((yield* store.getThread(threadId)).archivedAt);

    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make("archive-guard-stop"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("archive-guard-stop"),
        type: "run_interrupt_request",
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Stop",
        message: "Stopping",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("guard-archive-after-stop"),
      threadId,
    });
    assert.ok((yield* store.getThread(threadId)).archivedAt);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("auto-archives a settled thread only while its snapshot still holds", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("auto-archive");
    yield* createThread(threadId, "agent");
    yield* applyRun(threadId, RunId.make("auto-archive-run"), "completed");
    const autoArchive = (commandId: string, snapshotAt: DateTime.Utc) =>
      orchestrator.dispatch({
        type: "thread.auto-archive",
        commandId: CommandId.make(commandId),
        threadId,
        snapshotAt,
      });

    const open = yield* store.getThread(threadId);
    const unsettled = yield* autoArchive("auto-archive-unsettled", open.updatedAt).pipe(
      Effect.flip,
    );
    assert.include(String(unsettled.cause), "changed before automatic archive");

    yield* TestClock.adjust("1 second");
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("auto-archive-settle"),
      threadId,
    });
    const stale = yield* autoArchive("auto-archive-stale", open.updatedAt).pipe(Effect.flip);
    assert.include(String(stale.cause), "changed before automatic archive");
    assert.isNull((yield* store.getThread(threadId)).archivedAt);

    const settled = yield* store.getThread(threadId);
    yield* autoArchive("auto-archive-current", settled.updatedAt);
    assert.ok((yield* store.getThread(threadId)).archivedAt);
  }).pipe(Effect.provide(testLayer)),
);
