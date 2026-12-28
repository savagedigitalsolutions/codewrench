import { assert, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  CommandId,
  CheckpointId,
  CheckpointRef,
  ContextTransferId,
  CheckpointScopeId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_QUERY_BYTE_BUDGET,
  THREAD_INITIAL_QUERY_BYTE_BUDGET,
} from "./threadHistoryPaging.ts";

const TestLayer = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
  SqlitePersistenceMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const addRolledBackRecoveryCandidate = Effect.fn("addRolledBackRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:rolled-back`);
  const runId = RunId.make(`run:${suffix}:rolled-back`);
  const rootNodeId = NodeId.make(`node:${suffix}:rolled-back`);
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${suffix}:rolled-back`),
    rootNodeId,
    activeAttemptId: null,
    status: "running" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Rolled-back recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-created`),
    type: "run.created",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: run,
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:rolled-back`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "abandoned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-rolled-back`),
    type: "run.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: { ...run, status: "rolled_back", completedAt: now },
  });

  return threadId;
});

const addOrphanedRecoveryCandidate = Effect.fn("addOrphanedRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:orphaned`);
  const runId = RunId.make(`run:${suffix}:missing`);
  const rootNodeId = NodeId.make(`node:${suffix}:orphaned`);

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Orphaned recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:orphaned`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "orphaned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });

  return threadId;
});

it("includes imported runless history when selecting fork context through a run", () => {
  const firstRunId = RunId.make("run:projection-imported-fork:1");
  const secondRunId = RunId.make("run:projection-imported-fork:2");
  const runOrdinalById = new Map([
    [firstRunId, 1],
    [secondRunId, 2],
  ]);

  assert.isTrue(
    ProjectionStore.isTurnItemAtOrBeforeRun({
      historyOrigin: "v1_import",
      itemRunId: null,
      runOrdinalById,
      sourceRunOrdinal: 1,
    }),
  );
  assert.isFalse(
    ProjectionStore.isTurnItemAtOrBeforeRun({
      historyOrigin: undefined,
      itemRunId: null,
      runOrdinalById,
      sourceRunOrdinal: 1,
    }),
  );
  assert.isTrue(
    ProjectionStore.isTurnItemAtOrBeforeRun({
      historyOrigin: "v1_import",
      itemRunId: firstRunId,
      runOrdinalById,
      sourceRunOrdinal: 1,
    }),
  );
  assert.isFalse(
    ProjectionStore.isTurnItemAtOrBeforeRun({
      historyOrigin: "v1_import",
      itemRunId: secondRunId,
      runOrdinalById,
      sourceRunOrdinal: 1,
    }),
  );
});

// Recovery records the work, then a run.updated snapshot taken before it lands.
const restartCancelledWorkSurvivesStaleRunUpdate = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work-stale-update");
  const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:recorded"),
    type: "run.background-work-cancelled",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { runId: run.id, restartCancelledBackgroundWork: work },
  });
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:completed"),
    type: "run.updated",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { ...run, status: "completed", completedAt: now },
  });
  const updated = (yield* store.getThreadProjection(threadId)).runs[0];
  assert.equal(updated?.status, "completed");
  assert.deepEqual(updated?.restartCancelledBackgroundWork, work);
});

it.effect("memory projection keeps restart-cancelled work through a stale run.updated", () =>
  restartCancelledWorkSurvivesStaleRunUpdate.pipe(Effect.provide(ProjectionStore.layerMemory)),
);

it.effect("memory recovery selection ignores unfinished items from rolled-back runs", () =>
  Effect.gen(function* () {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("memory-recovery-candidates");

    assert.notInclude(yield* projectionStore.getRecoveryThreadIds("runtime"), threadId);
  }).pipe(Effect.provide(ProjectionStore.layerMemory)),
);

it.effect("memory recovery selection includes unfinished items from missing runs", () =>
  Effect.gen(function* () {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addOrphanedRecoveryCandidate("memory-recovery-candidates");

    assert.include(yield* projectionStore.getRecoveryThreadIds("runtime"), threadId);
  }).pipe(Effect.provide(ProjectionStore.layerMemory)),
);

it.layer(TestLayer)("ProjectionStoreV2", (it) => {
  it.effect(
    "keeps restart-cancelled work through a stale run.updated",
    () => restartCancelledWorkSurvivesStaleRunUpdate,
  );
  it.effect("records restart-cancelled work without regressing a run that completed since", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      // Recovery read the run as waiting; its checkpoint completed it before the commit.
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:recorded"),
        type: "run.background-work-cancelled",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { runId: run.id, restartCancelledBackgroundWork: work },
      });
      const recorded = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.equal(recorded?.status, "completed");
      assert.deepEqual(recorded?.restartCancelledBackgroundWork, work);
      const [recovery] = (yield* store.getThreadRecords(threadId, ["runs"], {
        runIds: [run.id],
      })).runs;
      assert.equal(recovery?.status, "completed");
      assert.deepEqual(recovery?.restartCancelledBackgroundWork, work);
    }),
  );
  it.effect(
    "filters nodes by nodeIds, nodeRunIds, and nodeStatuses in getThreadRecords and resolves getTurnStartContext",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = yield* addRolledBackRecoveryCandidate("node-filter-parity");
        const full = yield* store.getThreadProjection(threadId);
        const existingRun = full.runs[0]!;
        const now = yield* DateTime.now;
        const rootNodeId = existingRun.rootNodeId!;
        const extraNodeId = NodeId.make("node:node-filter-parity:extra-active");
        yield* store.apply({
          id: EventId.make("event:node-filter-parity:root-node"),
          type: "node.updated",
          threadId,
          runId: existingRun.id,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId: existingRun.id,
            rootNodeId,
            parentNodeId: null,
            kind: "root_turn",
            status: "completed",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* store.apply({
          id: EventId.make("event:node-filter-parity:extra-node"),
          type: "node.updated",
          threadId,
          runId: existingRun.id,
          nodeId: extraNodeId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: extraNodeId,
            threadId,
            runId: existingRun.id,
            rootNodeId,
            parentNodeId: rootNodeId,
            kind: "assistant_message",
            status: "running",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });

        const byId = yield* store.getThreadRecords(threadId, ["nodes"], {
          nodeIds: [extraNodeId],
        });
        assert.deepEqual(
          byId.nodes.map((node) => node.id),
          [extraNodeId],
        );

        const byRun = yield* store.getThreadRecords(threadId, ["nodes"], {
          nodeRunIds: [existingRun.id],
        });
        assert.sameMembers(
          byRun.nodes.map((node) => node.id),
          [rootNodeId, extraNodeId],
        );

        const byActiveStatus = yield* store.getThreadRecords(threadId, ["nodes"], {
          nodeStatuses: ["pending", "running", "waiting"],
        });
        assert.deepEqual(
          byActiveStatus.nodes.map((node) => node.id),
          [extraNodeId],
        );

        const empty = yield* store.getThreadRecords(threadId, ["nodes"], {
          nodeIds: [],
        });
        assert.deepEqual(empty.nodes, []);

        const turnStart = yield* store.getTurnStartContext(threadId, existingRun.id);
        assert.deepEqual(
          turnStart.nodes.map((node) => node.id),
          [existingRun.rootNodeId],
        );
      }),
  );
  it.effect("limits turn-start history to the requested runs, including an empty selection", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("selected-turn-start-history");
      const runId = (yield* store.getThreadProjection(threadId)).runs[0]!.id;
      const history = yield* store.getTurnStartHistory(threadId);
      assert.isNotEmpty(history);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [runId]), history);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, []), []);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [RunId.make("run:other")]), []);
    }),
  );
  it.effect("preserves stored provider usage when a terminal update omits it", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-usage-reload");
      const providerThreadId = ProviderThreadId.make("provider-thread:provider-usage-reload");
      const providerTurnId = ProviderTurnId.make("provider-turn:provider-usage-reload");
      const nodeId = NodeId.make("node:provider-usage-reload");
      const initialUsage = {
        usedTokens: 12_000,
        maxTokens: 200_000,
        inputTokens: 11_000,
        outputTokens: 1_000,
        updatedAt: "2026-08-29T12:00:00.000Z",
      } as const;
      const replacementUsage = {
        usedTokens: 18_000,
        maxTokens: 200_000,
        inputTokens: 16_000,
        outputTokens: 2_000,
        updatedAt: "2026-08-29T12:00:01.000Z",
      } as const;

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:provider-usage-reload"),
          title: "Provider usage reload",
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
        },
      });

      const providerTurn = {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:running"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, tokenUsage: initialUsage },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:completed"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, status: "completed", completedAt: now },
      });

      const reloaded = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(reloaded.providerTurns[0]?.tokenUsage, initialUsage);
      assert.strictEqual(reloaded.providerTurns[0]?.status, "completed");

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:replacement"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          ...providerTurn,
          status: "completed",
          completedAt: now,
          tokenUsage: replacementUsage,
        },
      });

      const replaced = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(replaced.providerTurns[0]?.tokenUsage, replacementUsage);
    }),
  );

  it.effect("pages user turns through SQL, capped by bytes, back to the first row", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:user-turn-pages");
      yield* projectionStore.apply({
        id: EventId.make("event:user-turn-pages:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:user-turn-pages"),
          title: "Bounded SQL history",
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
        },
      });

      const allIds: string[] = [];
      let lastToolPayload = "";
      for (let turn = 1; turn <= 45; turn += 1) {
        const rows = Array.from({ length: 102 }, (_, offset) => {
          const ordinal = (turn - 1) * 102 + offset + 1;
          const id = `item:user-turn-pages:${ordinal}`;
          allIds.push(id);
          const base = {
            id,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
          };
          const item =
            offset < 2
              ? {
                  ...base,
                  type: "user_message",
                  createdBy: "user",
                  creationSource: "web",
                  messageId: `message:${id}`,
                  inputIntent: offset === 0 ? "turn_start" : "steer",
                  text: `Turn ${turn}`,
                  attachments: [],
                }
              : {
                  ...base,
                  type: "command_execution",
                  input: "command",
                  output: "x".repeat(2048),
                  exitCode: 0,
                };
          const payloadJson = encodeUnknownJsonString(item);
          if (offset >= 2) lastToolPayload = payloadJson;
          return {
            turn_item_id: id,
            thread_id: threadId,
            run_id: null,
            node_id: null,
            provider_thread_id: null,
            provider_turn_id: null,
            parent_item_id: null,
            ordinal,
            type: item.type,
            status: "completed",
            updated_at: nowIso,
            payload_json: payloadJson,
          };
        });
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(rows)}`;
      }
      const initial = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(JSON, "parse")),
        (parse) =>
          projectionStore
            .getThreadSnapshotWindow(threadId, {
              rowLimit: 77,
              userTurnLimit: 10,
              byteBudget: THREAD_INITIAL_QUERY_BYTE_BUDGET,
            })
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  // Tool outputs must not be allocated again just to collect cohort IDs.
                  assert.lengthOf(
                    parse.mock.calls.filter(([input]) => input === lastToolPayload),
                    1,
                  );
                }),
              ),
            ),
        (parse) => Effect.sync(() => parse.mockRestore()),
      );
      // The initial query must avoid decoding a full history page. Scrolling
      // back still has to recover every row, including the proof row.
      assert.isTrue(initial.windowTruncated);
      assert.isBelow(initial.projection.turnItems.length, 512);
      const history = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: 77,
        userTurnLimit: 10,
        byteBudget: THREAD_HISTORY_QUERY_BYTE_BUDGET,
      });
      assert.isFalse(history.windowTruncated);
      assert.lengthOf(history.projection.turnItems, 12 * 102);
      const bounded = buildBoundedThreadProjection({
        projection: initial.projection,
        snapshotSequence: 0,
        windowTruncated: initial.windowTruncated,
      });
      assert.isBelow(bounded.projection.visibleTurnItems.length, 10 * 102);
      assert.isTrue(bounded.hasMoreHistory);
      const loaded = bounded.projection.visibleTurnItems.map((row) => String(row.sourceItemId));
      assert.strictEqual(loaded.at(-1), allIds.at(-1));
      let cursor = bounded.historyCursor;
      while (cursor !== null) {
        const anchor = decodeThreadHistoryCursor(cursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 77,
          userTurnLimit: 20,
          byteBudget: THREAD_HISTORY_QUERY_BYTE_BUDGET,
          anchorItemId: TurnItemId.make(anchor.si),
          anchorThreadId: ThreadId.make(anchor.st),
        });
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor,
          snapshotSequence: 0,
          windowTruncated: snapshot.windowTruncated,
        });
        assert.isAbove(page.items.length, 0);
        assert.isBelow(page.items.length, 20 * 102);
        loaded.unshift(...page.items.map((row) => String(row.sourceItemId)));
        cursor = page.nextCursor;
      }
      assert.deepEqual(loaded, allIds);
    }),
  );

  it.effect(
    "retains turn items backing old pending runtime requests on cold-open windows without breaking paging",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-old-pending-question");
        const now = DateTime.makeUnsafe("2026-04-12T00:00:00.000Z");
        const nowIso = DateTime.formatIso(now);
        const requestId = RuntimeRequestId.make("req-old-pending-question");
        const questionNodeId = NodeId.make("node-old-pending-question");
        const questionItemId = TurnItemId.make("item-old-pending-question");

        yield* projectionStore.apply({
          id: EventId.make("evt:old-pending-question:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:old-pending-question"),
            title: "Old Pending Question",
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
          },
        });
        yield* projectionStore.apply({
          id: EventId.make("evt:old-pending-question:request"),
          type: "runtime-request.updated",
          threadId,
          nodeId: questionNodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: questionNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });

        const allIds: string[] = [];
        const questionItem = {
          id: questionItemId,
          type: "user_input_request",
          threadId,
          runId: null,
          nodeId: questionNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: nowIso,
          completedAt: null,
          updatedAt: nowIso,
          requestId,
          responseMode: "message",
          questions: [
            {
              id: "confirm",
              header: "Confirm",
              question: "Still waiting on this decision?",
              options: [{ label: "Yes", description: "Proceed" }],
            },
          ],
        };
        allIds.push(String(questionItemId));
        const rows: Array<{
          readonly turn_item_id: TurnItemId;
          readonly thread_id: ThreadId;
          readonly run_id: null;
          readonly node_id: NodeId | null;
          readonly provider_thread_id: null;
          readonly provider_turn_id: null;
          readonly parent_item_id: null;
          readonly ordinal: number;
          readonly type: string;
          readonly status: string;
          readonly updated_at: string;
          readonly payload_json: string;
        }> = [
          {
            turn_item_id: questionItemId,
            thread_id: threadId,
            run_id: null,
            node_id: questionNodeId,
            provider_thread_id: null,
            provider_turn_id: null,
            parent_item_id: null,
            ordinal: 1,
            type: questionItem.type,
            status: "pending",
            updated_at: nowIso,
            payload_json: encodeUnknownJsonString(questionItem),
          },
        ];
        for (let turn = 1; turn <= 12; turn += 1) {
          const itemId = TurnItemId.make(`item-turn-${turn}`);
          allIds.push(String(itemId));
          const userItem = {
            id: itemId,
            type: "user_message",
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: turn + 1,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            messageId: MessageId.make(`msg-turn-${turn}`),
            inputIntent: "turn_start",
            text: `Turn ${turn}`,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          };
          rows.push({
            turn_item_id: itemId,
            thread_id: threadId,
            run_id: null,
            node_id: null,
            provider_thread_id: null,
            provider_turn_id: null,
            parent_item_id: null,
            ordinal: turn + 1,
            type: userItem.type,
            status: "completed",
            updated_at: nowIso,
            payload_json: encodeUnknownJsonString(userItem),
          });
        }
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(rows)}`;

        const initial = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 50,
          userTurnLimit: 4,
          byteBudget: THREAD_HISTORY_QUERY_BYTE_BUDGET,
        });
        assert.isTrue(
          initial.projection.turnItems.some(
            (item) => item.type === "user_input_request" && item.requestId === requestId,
          ),
        );
        assert.isFalse(
          initial.projection.visibleTurnItems.some(
            (row) => String(row.sourceItemId) === String(questionItemId),
          ),
        );

        const bounded = buildBoundedThreadProjection({
          projection: initial.projection,
          snapshotSequence: 0,
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: 4 },
          windowTruncated: initial.windowTruncated,
        });
        assert.isTrue(
          bounded.projection.turnItems.some(
            (item) => item.type === "user_input_request" && item.requestId === requestId,
          ),
        );
        assert.isTrue(bounded.hasMoreHistory);

        const loaded = bounded.projection.visibleTurnItems.map((row) => String(row.sourceItemId));
        let cursor = bounded.historyCursor;
        while (cursor !== null) {
          const anchor = decodeThreadHistoryCursor(cursor);
          const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
            rowLimit: 50,
            userTurnLimit: 4,
            byteBudget: THREAD_HISTORY_QUERY_BYTE_BUDGET,
            anchorItemId: TurnItemId.make(anchor.si),
            anchorThreadId: ThreadId.make(anchor.st),
          });
          const page = selectHistoryPageFromCursor({
            items: snapshot.projection.visibleTurnItems,
            cursor,
            snapshotSequence: 0,
            policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: 4 },
            windowTruncated: snapshot.windowTruncated,
          });
          loaded.unshift(...page.items.map((row) => String(row.sourceItemId)));
          cursor = page.nextCursor;
        }
        assert.deepEqual(loaded, allIds);
      }),
  );

  it.effect(
    "cuts a fork's byte window locally, then reaches the inherited history on later pages",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const projectId = ProjectId.make("project:byte-fork");
        const sourceId = ThreadId.make("thread:byte-fork:source");
        const forkId = ThreadId.make("thread:byte-fork:fork");
        const providerThreadId = ProviderThreadId.make("provider-thread:byte-fork");
        const runId = RunId.make("run:byte-fork:1");
        const nodeId = NodeId.make("node:byte-fork:1");
        const createThread = (
          id: ThreadId,
          forkedFrom: { type: "run"; threadId: ThreadId; runId: RunId } | null,
        ) =>
          projectionStore.apply({
            id: EventId.make(`event:byte-fork:${id}`),
            type: "thread.created",
            threadId: id,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id,
              projectId,
              title: "Byte fork",
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage:
                forkedFrom === null
                  ? { parentThreadId: null, relationshipToParent: null, rootThreadId: id }
                  : {
                      parentThreadId: sourceId,
                      relationshipToParent: "fork",
                      rootThreadId: sourceId,
                    },
              forkedFrom,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
        yield* createThread(sourceId, null);
        yield* createThread(forkId, { type: "run", threadId: sourceId, runId });
        yield* projectionStore.apply({
          id: EventId.make("event:byte-fork:run"),
          type: "run.created",
          threadId: sourceId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: sourceId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:byte-fork:run"),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        const insertRows = (
          threadIdForRows: ThreadId,
          prefix: string,
          count: number,
          firstOrdinal: number,
        ) =>
          sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(
            Array.from({ length: count }, (_, index) => {
              const id = `${prefix}:${index}`;
              const ordinal = firstOrdinal + index;
              return {
                turn_item_id: id,
                thread_id: threadIdForRows,
                run_id: null,
                node_id: null,
                provider_thread_id: null,
                provider_turn_id: null,
                parent_item_id: null,
                ordinal,
                type: "command_execution",
                status: "completed",
                updated_at: nowIso,
                payload_json: encodeUnknownJsonString({
                  id,
                  threadId: threadIdForRows,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal,
                  status: "completed",
                  title: null,
                  input: "command",
                  output: "x".repeat(4096),
                  exitCode: 0,
                  startedAt: nowIso,
                  completedAt: nowIso,
                  updatedAt: nowIso,
                  type: "command_execution",
                }),
              };
            }),
          )}`;
        yield* insertRows(sourceId, "item:byte-fork:source", 40, 1);
        yield* insertRows(forkId, "item:byte-fork:fork", 40, 1000);

        const budget = 64 * 1024;
        const first = yield* projectionStore.getThreadSnapshotWindow(forkId, {
          rowLimit: 77,
          userTurnLimit: 10,
          byteBudget: budget,
        });
        const firstRows = first.projection.visibleTurnItems;
        // Cut by bytes inside the fork's own rows: one proof row, no inherited rows read.
        assert.isTrue(first.windowTruncated);
        assert.isBelow(firstRows.length, 40);
        assert.isTrue(firstRows.every((row) => row.sourceThreadId === forkId));
        assert.strictEqual(String(firstRows.at(-1)?.sourceItemId), "item:byte-fork:fork:39");
        // Rows are charged by stored bytes, so the window stays near the budget.
        assert.isBelow(firstRows.length, Math.ceil(budget / 4096) + 3);

        // Paging back by byte-capped pages reaches the first fork row, then the source, with no gaps.
        const seen = firstRows.slice(1).map((row) => String(row.sourceItemId));
        let cursor: string | null = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: forkId,
          sourceItemId: firstRows[1]!.sourceItemId,
          position: 0,
        });
        for (let guard = 0; guard < 200 && cursor !== null; guard += 1) {
          const anchor = decodeThreadHistoryCursor(cursor);
          const snapshot = yield* projectionStore.getThreadSnapshotWindow(forkId, {
            rowLimit: 77,
            userTurnLimit: 20,
            byteBudget: budget,
            anchorItemId: TurnItemId.make(anchor.si),
            anchorThreadId: ThreadId.make(anchor.st),
          });
          const page = selectHistoryPageFromCursor({
            items: snapshot.projection.visibleTurnItems,
            cursor,
            snapshotSequence: 0,
            windowTruncated: snapshot.windowTruncated,
          });
          assert.isAbove(page.items.length, 0);
          seen.unshift(...page.items.map((row) => String(row.sourceItemId)));
          cursor = page.nextCursor;
        }
        assert.isNull(cursor);
        const forkOwn = seen.filter((id) => id.startsWith("item:byte-fork:fork:"));
        assert.deepEqual(
          forkOwn,
          Array.from({ length: 40 }, (_, index) => `item:byte-fork:fork:${index}`).slice(
            40 - forkOwn.length,
          ),
        );
        assert.lengthOf(forkOwn, 40);
        assert.lengthOf(new Set(seen), seen.length);
      }),
  );

  it.effect(
    "bounds completed nodes within one long run while preserving ancestry and live work",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:bounded-node-history");
        yield* projectionStore.apply({
          id: EventId.make("event:bounded-node-history:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:bounded-node-history"),
            title: "Bounded SQL history",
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
          },
        });
        const runId = RunId.make("run:bounded-node-history");
        const rootNodeId = NodeId.make("node:bounded-node-history:root");
        yield* projectionStore.apply({
          id: EventId.make("event:bounded-node-history:run"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message:bounded-node-history"),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        const parentNodeId = NodeId.make("node:bounded-node-history:parent");
        const liveNodeId = NodeId.make("node:bounded-node-history:live");
        for (let index = -3; index < 1000; index++) {
          const id =
            index === -3
              ? rootNodeId
              : index === -2
                ? parentNodeId
                : index === -1
                  ? liveNodeId
                  : NodeId.make(`node:bounded-node-history:${index}`);
          yield* projectionStore.apply({
            id: EventId.make(`event:bounded-node-history:node:${index}`),
            type: "node.updated",
            threadId,
            runId,
            nodeId: id,
            driver,
            occurredAt: now,
            payload: {
              id,
              threadId,
              runId,
              rootNodeId,
              parentNodeId: index === -3 ? null : index === -2 ? rootNodeId : parentNodeId,
              kind: index === -3 ? "root_turn" : "assistant_message",
              status: index === -1 ? "running" : "completed",
              countsForRun: index === -3,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: index === -1 ? null : now,
            },
          });
          if (index < 0) continue;
          yield* projectionStore.apply({
            id: EventId.make(`event:bounded-node-history:item:${index}`),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: id,
            driver,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:bounded-node-history:${index}`),
              threadId,
              runId,
              nodeId: id,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: index,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: `echo ${index}`,
              output: "ok",
              exitCode: 0,
            },
          });
        }
        const requestNodeId = NodeId.make("node:bounded-node-history:0");
        yield* projectionStore.apply({
          id: EventId.make("event:bounded-node-history:request"),
          type: "runtime-request.updated",
          threadId,
          runId,
          nodeId: requestNodeId,
          driver,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:bounded-node-history"),
            nodeId: requestNodeId,
            providerTurnId: ProviderTurnId.make("provider-turn:bounded-node-history"),
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("session:bounded-node-history"),
            },
            createdAt: now,
            resolvedAt: null,
          },
        });
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 75 });
        assert.lengthOf(snapshot.projection.visibleTurnItems, 75);
        assert.lengthOf(snapshot.projection.nodes, 79);
        const retained = new Set(snapshot.projection.nodes.map((node) => node.id));
        assert.isTrue(retained.has(rootNodeId));
        assert.isTrue(retained.has(parentNodeId));
        assert.isTrue(retained.has(liveNodeId));
        assert.isTrue(retained.has(requestNodeId));
        assert.lengthOf(snapshot.projection.runtimeRequests, 1);
        assert.isFalse(retained.has(NodeId.make("node:bounded-node-history:1")));
        for (const row of snapshot.projection.visibleTurnItems)
          assert.isTrue(retained.has(row.item.nodeId!));
        const older = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 75,
          anchorItemId: TurnItemId.make("item:bounded-node-history:925"),
        });
        assert.lengthOf(older.projection.nodes, 79);
        assert.isTrue(
          older.projection.nodes.some(
            (node) => node.id === NodeId.make("node:bounded-node-history:851"),
          ),
        );
        const full = yield* projectionStore.getThreadSnapshot(threadId);
        assert.lengthOf(full.projection.nodes, 1003);
      }),
  );

  it.effect("reads a fixed SQL turn-item window for long histories and repeated clients", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:bounded-sql-history");
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:bounded-sql-history"),
          title: "Bounded SQL history",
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
        },
      });

      for (let ordinal = 1; ordinal <= 1_000; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:${ordinal}`;
        const runId = `run:bounded-sql-history:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:bounded-sql-history:${ordinal}`,
              rootNodeId: `node:bounded-sql-history:${ordinal}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              checkpointId: null,
              contextHandoffId: null,
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const snapshots = yield* Effect.all(
        Array.from({ length: 4 }, () =>
          projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 }),
        ),
        { concurrency: 4 },
      );
      for (const snapshot of snapshots) {
        assert.lengthOf(snapshot.projection.turnItems, 76);
        assert.lengthOf(snapshot.projection.runs, 76);
        assert.lengthOf(snapshot.projection.visibleTurnItems, 76);
        assert.strictEqual(snapshot.projection.turnItems[0]?.ordinal, 925);
        assert.strictEqual(snapshot.projection.turnItems.at(-1)?.ordinal, 1_000);
      }
      const retainedRequestPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH selected AS (
          SELECT run_id, type
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 77
        )
        SELECT request.payload_json
        FROM orchestration_v2_projection_turn_items AS request
        WHERE request.run_id IN (
            SELECT run_id FROM selected
            WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
          )
          AND request.type = 'run_interrupt_request'
      `;
      assert.isTrue(
        retainedRequestPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_run_ordinal_idx"),
        ),
      );

      const older = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: 76,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:925"),
      });
      assert.lengthOf(older.projection.turnItems, 76);
      assert.lengthOf(older.projection.runs, 76);
      assert.strictEqual(older.projection.turnItems[0]?.ordinal, 850);
      assert.strictEqual(older.projection.turnItems.at(-1)?.ordinal, 925);

      const sqlPageLimit = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
      const initialSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      const initialPage = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: initialSnapshot.projection,
        snapshotSequence: initialSnapshot.snapshotSequence,
      });
      const loadedIds = initialPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let cursor = initialPage.historyCursor;
      let pageCount = 1;
      while (cursor !== null) {
        const anchorItemId = TurnItemId.make(decodeThreadHistoryCursor(cursor).si);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          anchorItemId,
        });
        const page = selectHistoryPageFromCursor({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          items: snapshot.projection.visibleTurnItems,
          cursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        loadedIds.push(...page.items.map((row) => String(row.sourceItemId)));
        pageCount += 1;
        cursor = page.nextCursor;
      }

      assert.isAtLeast(pageCount, 4);
      assert.lengthOf(loadedIds, 1_000);
      assert.strictEqual(new Set(loadedIds).size, 1_000);
      assert.deepEqual(
        loadedIds.toSorted(
          (left, right) => Number(left.split(":").at(-1)) - Number(right.split(":").at(-1)),
        ),
        Array.from({ length: 1_000 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      const hiddenRunId = RunId.make("run:bounded-sql-history:hidden-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${hiddenRunId}, ${threadId}, 1001, 'codex', NULL, 'rolled_back', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: hiddenRunId,
            threadId,
            ordinal: 1001,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:hidden-suffix",
            rootNodeId: "node:bounded-sql-history:hidden-suffix",
            activeAttemptId: null,
            status: "rolled_back",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 1_001; ordinal <= 1_100; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:hidden:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${hiddenRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: hiddenRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "rolled back",
              input: "echo hidden",
              output: "hidden",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const hiddenSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      const hiddenSuffixPage = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: hiddenSuffixSnapshot.projection,
        snapshotSequence: hiddenSuffixSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixPage.projection.visibleTurnItems, 75);
      assert.strictEqual(hiddenSuffixPage.latestLocalTurnOrdinal, 1_100);
      assert.isTrue(hiddenSuffixPage.hasMoreHistory);
      assert.isFalse(
        hiddenSuffixPage.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":hidden:"),
        ),
      );
      const hiddenSuffixCursor = hiddenSuffixPage.historyCursor;
      assert.isNotNull(hiddenSuffixCursor);
      const hiddenSuffixAnchor = TurnItemId.make(decodeThreadHistoryCursor(hiddenSuffixCursor!).si);
      const hiddenSuffixOlderSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        anchorItemId: hiddenSuffixAnchor,
      });
      const hiddenSuffixOlderPage = selectHistoryPageFromCursor({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        items: hiddenSuffixOlderSnapshot.projection.visibleTurnItems,
        cursor: hiddenSuffixCursor!,
        snapshotSequence: hiddenSuffixOlderSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixOlderPage.items, 75);
      assert.isTrue(hiddenSuffixOlderPage.hasMoreHistory);

      const cancelledRunId = RunId.make("run:bounded-sql-history:cancelled-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${cancelledRunId}, ${threadId}, 1002, 'codex', NULL, 'cancelled', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: cancelledRunId,
            threadId,
            ordinal: 1002,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:cancelled-suffix",
            rootNodeId: "node:bounded-sql-history:cancelled-suffix",
            activeAttemptId: null,
            status: "cancelled",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 1_101; ordinal <= 1_200; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:cancelled:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'user_message', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              createdBy: "user",
              creationSource: "web",
              id,
              threadId,
              runId: cancelledRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "cancelled queued message",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "user_message",
              messageId: `message:bounded-sql-history:cancelled:${ordinal}`,
              inputIntent: "queued_turn",
              text: "cancelled",
              attachments: [],
            })}
          )
        `;
      }
      const runlessQueuedId = "turn-item:bounded-sql-history:runless-queued";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${runlessQueuedId}, ${threadId}, NULL, NULL, NULL, NULL, NULL, 1201,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: runlessQueuedId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1201,
            status: "completed",
            title: "runless queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:runless-queued",
            inputIntent: "queued_turn",
            text: "still visible",
            attachments: [],
          })}
        )
      `;
      const laterCancelledId = "turn-item:bounded-sql-history:cancelled:1202";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${laterCancelledId}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, 1202,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: laterCancelledId,
            threadId,
            runId: cancelledRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1202,
            status: "completed",
            title: "later cancelled queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:cancelled:1202",
            inputIntent: "queued_turn",
            text: "cancelled",
            attachments: [],
          })}
        )
      `;
      const cancelledSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      const cancelledSuffixPage = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: cancelledSuffixSnapshot.projection,
        snapshotSequence: cancelledSuffixSnapshot.snapshotSequence,
      });
      assert.strictEqual(cancelledSuffixPage.latestLocalTurnOrdinal, 1_202);
      assert.lengthOf(cancelledSuffixPage.projection.visibleTurnItems, 75);
      assert.isFalse(
        cancelledSuffixPage.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":cancelled:"),
        ),
      );
      assert.isTrue(
        cancelledSuffixPage.projection.visibleTurnItems.some(
          (row) => row.sourceItemId === runlessQueuedId,
        ),
      );

      const interruptRunId = RunId.make("run:bounded-sql-history:interrupt");
      const interruptNodeId = NodeId.make("node:bounded-sql-history:interrupt");
      const interruptRequestId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-request");
      const interruptResultId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-result");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${interruptRunId}, ${threadId}, 1003, 'codex', 'provider-thread:interrupt', 'completed',
          ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: interruptRunId,
            threadId,
            ordinal: 1003,
            providerInstanceId,
            modelSelection,
            providerThreadId: "provider-thread:interrupt",
            userMessageId: "message:interrupt",
            rootNodeId: interruptNodeId,
            activeAttemptId: "attempt:bounded-sql-history:interrupt",
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:bounded-sql-history:interrupt', ${threadId}, ${interruptRunId}, 1,
          ${interruptNodeId}, 'codex', ${providerInstanceId}, 'provider-thread:interrupt', NULL,
          'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:bounded-sql-history:interrupt",
            runId: interruptRunId,
            attemptOrdinal: 1,
            rootNodeId: interruptNodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:interrupt",
            providerTurnId: null,
            reason: "initial",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      const insertInterruptItem = (input: {
        id: TurnItemId;
        ordinal: number;
        type: "run_interrupt_request" | "run_interrupt_result";
      }) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${input.id}, ${threadId}, ${interruptRunId}, ${interruptNodeId}, NULL, NULL, NULL,
          ${input.ordinal}, ${input.type}, 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: input.id,
            threadId,
            runId: interruptRunId,
            nodeId: interruptNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: input.ordinal,
            status: "completed",
            title: input.type,
            message: input.type === "run_interrupt_request" ? "Stopping" : "Stopped",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: input.type,
          })}
        )
      `;
      yield* insertInterruptItem({
        id: interruptRequestId,
        ordinal: 1_201,
        type: "run_interrupt_request",
      });
      for (let ordinal = 1_202; ordinal <= 1_281; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:interrupt-filler:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "filler",
              input: "echo filler",
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      yield* insertInterruptItem({
        id: interruptResultId,
        ordinal: 1_282,
        type: "run_interrupt_result",
      });

      const interruptSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        interruptSnapshot.projection.turnItems.some((item) => item.id === interruptRequestId),
      );
      assert.isTrue(
        interruptSnapshot.projection.visibleTurnItems.some(
          (row) => row.sourceItemId === interruptResultId,
        ),
      );
    }),
  );

  it.effect("scopes actionable provider state to the requested bounded thread", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:bounded-provider-scope");
      const targetThreadId = ThreadId.make("thread:bounded-provider-scope:target");
      const unrelatedThreadId = ThreadId.make("thread:bounded-provider-scope:unrelated");
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: String(threadId),
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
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
      });
      for (const threadId of [targetThreadId, unrelatedThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:thread:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
        const sessionId = ProviderSessionId.make(`provider-session:${threadId}`);
        const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:session:${threadId}`),
          type: "provider-session.attached",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver,
            providerInstanceId,
            status: "running",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:provider-thread:${threadId}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: sessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      const snapshot = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 10,
      });

      assert.deepEqual(
        snapshot.projection.providerSessions.map((session) => session.id),
        [ProviderSessionId.make(`provider-session:${targetThreadId}`)],
      );
      assert.deepEqual(
        snapshot.projection.providerThreads.map((thread) => thread.id),
        [ProviderThreadId.make(`provider-thread:${targetThreadId}`)],
      );
    }),
  );

  it.effect("projects root provider owners into the shell in first-use order", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:provider-history");
      const threadId = ThreadId.make("thread:provider-history");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Provider history",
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
        },
      });
      const providerThreads = [
        // The root Codex conversation, then a Claude subagent it delegated to
        // (owned by a node, so not a handoff), then the handoff target.
        { suffix: "codex", instanceId: providerInstanceId, ownerNodeId: null, seconds: 0 },
        {
          suffix: "claude-subagent",
          instanceId: claudeInstanceId,
          ownerNodeId: NodeId.make("node:provider-history"),
          seconds: 1,
        },
        { suffix: "claude", instanceId: claudeInstanceId, ownerNodeId: null, seconds: 2 },
        // A second Codex conversation after handing back: no duplicate entry.
        { suffix: "codex-again", instanceId: providerInstanceId, ownerNodeId: null, seconds: 3 },
      ] as const;
      for (const providerThread of providerThreads) {
        const createdAt = DateTime.add(now, { seconds: providerThread.seconds });
        yield* projectionStore.apply({
          id: EventId.make(`event:provider-history:${providerThread.suffix}`),
          type: "provider-thread.updated",
          threadId,
          driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
          occurredAt: createdAt,
          payload: {
            id: ProviderThreadId.make(`provider-thread:provider-history:${providerThread.suffix}`),
            driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
            providerInstanceId: providerThread.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: providerThread.ownerNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
          },
        });
      }

      const shell = (yield* projectionStore.getShellSnapshot({ projectId })).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(shell?.providerInstanceHistory, [providerInstanceId, claudeInstanceId]);
    }),
  );

  it.effect("does not treat visited or marked-unread state as thread activity", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const visitedOccurredAt = DateTime.add(createdAt, { seconds: 1 });
      const markedUnreadOccurredAt = DateTime.add(createdAt, { seconds: 2 });
      const threadId = ThreadId.make("thread:projection-read-state");
      const projectId = ProjectId.make("project:projection-read-state");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Projection read state",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:visited"),
        type: "thread.visited",
        threadId,
        occurredAt: visitedOccurredAt,
        payload: { ...thread, lastVisitedAt: createdAt },
      });

      const visited = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(visited.thread.lastVisitedAt, createdAt);
      assert.deepEqual(visited.thread.updatedAt, createdAt);

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:marked-unread"),
        type: "thread.marked-unread",
        threadId,
        occurredAt: markedUnreadOccurredAt,
        payload: thread,
      });

      const markedUnread = yield* projectionStore.getThreadProjection(threadId);
      assert.isNull(markedUnread.thread.lastVisitedAt);
      assert.deepEqual(markedUnread.thread.updatedAt, createdAt);
    }),
  );

  it.effect("preserves delegated completion ownership across stale run and task updates", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 1 });
      const threadId = ThreadId.make("thread:projection-delegated-completion");
      const projectId = ProjectId.make("project:projection-delegated-completion");
      const runId = RunId.make("run:projection-delegated-completion");
      const rootNodeId = NodeId.make("node:projection-delegated-completion-root");
      const taskId = NodeId.make("node:projection-delegated-completion-task");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Delegated completion projection",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:projection-delegated-completion"),
        rootNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        delegatedCompletion: {
          disposition: "stopped" as const,
          nextGeneration: 2,
          delivery: null,
        },
      };
      const task = {
        id: taskId,
        threadId,
        runId,
        parentNodeId: rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Inspect the stop barrier.",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: {
          state: "disposed" as const,
          observedByRunId: null,
        },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: run,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: task,
      });

      const { delegatedCompletion: _delegatedCompletion, ...staleRun } = run;
      const { completionDelivery: _completionDelivery, ...staleTask } = task;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: later,
        payload: { ...staleRun, status: "interrupted", completedAt: later },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleTask,
          status: "interrupted",
          completedAt: later,
          updatedAt: later,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(projection.runs[0]?.delegatedCompletion, run.delegatedCompletion);
      assert.deepEqual(projection.subagents[0]?.completionDelivery, task.completionDelivery);
    }),
  );

  it.effect("only exposes interruptible runs through the shell activeRunId", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-shell-interruptible");
      const projectId = ProjectId.make("project:projection-shell-interruptible");
      const runId = RunId.make("run:projection-shell-interruptible");
      const rootNodeId = NodeId.make("node:projection-shell-interruptible");
      const run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:projection-shell-interruptible"),
        rootNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Interruptible shell run",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:running"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: run,
      });

      let shell = (yield* projectionStore.getShellSnapshot({ projectId })).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "running");
      assert.equal(shell?.activeRunId, runId);
      assert.equal(
        shell?.latestRunRequestedAt && DateTime.toEpochMillis(shell.latestRunRequestedAt),
        DateTime.toEpochMillis(now),
      );
      assert.equal(
        shell?.latestRunStartedAt && DateTime.toEpochMillis(shell.latestRunStartedAt),
        DateTime.toEpochMillis(now),
      );
      assert.isNull(shell?.latestRunCompletedAt);

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:waiting"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: { ...run, status: "waiting" },
      });

      shell = (yield* projectionStore.getShellSnapshot({ projectId })).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "waiting");
      assert.isNull(shell?.activeRunId);
      const later = DateTime.add(now, { hours: 1 });
      for (const status of ["queued", "cancelled"] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:clock:newer:${status}`),
          type: "run.updated",
          threadId,
          occurredAt: later,
          payload: {
            ...run,
            id: RunId.make("run:clock:newer"),
            ordinal: 2,
            status,
            requestedAt: later,
            startedAt: null,
            completedAt: status === "cancelled" ? later : null,
          },
        });
        for (const activityStatus of ["preparing", "running", "waiting", "completed"] as const) {
          yield* projectionStore.apply({
            id: EventId.make(`event:clock:${status}:${activityStatus}`),
            type: "run.updated",
            threadId,
            occurredAt: later,
            payload: {
              ...run,
              status: activityStatus,
              startedAt: activityStatus === "preparing" ? null : now,
              completedAt: activityStatus === "completed" ? later : null,
            },
          });
          const projection = yield* projectionStore.getThreadProjection(threadId);
          const sqlShell = (yield* projectionStore.getShellSnapshot({ projectId })).threads.find(
            (row) => row.id === threadId,
          )!;
          const memoryShell = ProjectionStore.threadShellFromProjection(projection);
          const expected = activityStatus === "completed" ? null : DateTime.toEpochMillis(now);
          const timestamp = (value: DateTime.Utc | null | undefined) =>
            value == null ? null : DateTime.toEpochMillis(value);
          assert.equal(timestamp(sqlShell.activityRunStartedAt), expected);
          assert.equal(timestamp(memoryShell.activityRunStartedAt), expected);
          assert.equal(sqlShell.latestRunId, "run:clock:newer");
        }
      }

      // A held queue waits for the user, so both shells present the run before
      // it rather than reporting queued work.
      yield* projectionStore.apply({
        id: EventId.make("event:clock:newer:held"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: {
          ...run,
          id: RunId.make("run:clock:newer"),
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          requestedAt: later,
          startedAt: null,
          completedAt: null,
        },
      });
      const heldProjection = yield* projectionStore.getThreadProjection(threadId);
      const heldSqlShell = (yield* projectionStore.getShellSnapshot({ projectId })).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const heldShell of [
        heldSqlShell,
        ProjectionStore.threadShellFromProjection(heldProjection),
      ]) {
        assert.equal(heldShell.latestRunId, runId);
        assert.equal(heldShell.status, "completed");
      }

      // With only held runs, nothing has executed: both shells read idle.
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:held-first"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: { ...run, status: "queued", queueHeld: true, startedAt: null, completedAt: null },
      });
      const onlyHeldProjection = yield* projectionStore.getThreadProjection(threadId);
      const onlyHeldSqlShell = (yield* projectionStore.getShellSnapshot({
        projectId,
      })).threads.find((row) => row.id === threadId)!;
      for (const onlyHeldShell of [
        onlyHeldSqlShell,
        ProjectionStore.threadShellFromProjection(onlyHeldProjection),
      ]) {
        assert.isNull(onlyHeldShell.latestRunId);
        assert.equal(onlyHeldShell.status, "idle");
      }
    }),
  );

  it.effect("selects only threads with runtime state that needs recovery", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const settledThreadId = ThreadId.make("thread:recovery-candidates:settled");
      const runningThreadId = ThreadId.make("thread:recovery-candidates:running");
      const rolledBackThreadId = yield* addRolledBackRecoveryCandidate("recovery-candidates");
      const orphanedThreadId = yield* addOrphanedRecoveryCandidate("recovery-candidates");
      const projectId = ProjectId.make("project:recovery-candidates");
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Recovery candidate",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });

      for (const threadId of [settledThreadId, runningThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
      }

      const runId = RunId.make("run:recovery-candidates:running");
      const rootNodeId = NodeId.make("node:recovery-candidates:running");
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:run-created"),
        type: "run.created",
        threadId: runningThreadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: runningThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:recovery-candidates:running"),
          rootNodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const recoveryThreadIds = yield* projectionStore.getRecoveryThreadIds("runtime");
      assert.include(recoveryThreadIds, runningThreadId);
      assert.include(recoveryThreadIds, orphanedThreadId);
      assert.notInclude(recoveryThreadIds, settledThreadId);
      assert.notInclude(recoveryThreadIds, rolledBackThreadId);
    }),
  );

  it.effect("keeps native blocking input ahead of newer async questions in every shell path", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("question-blocking");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const native = {
        id: RuntimeRequestId.make("request:blocking"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("session:blocking"),
        },
        createdAt: now,
        resolvedAt: null,
      };
      const message = {
        ...native,
        id: RuntimeRequestId.make("request:async"),
        responseCapability: { type: "message" as const },
        createdAt: DateTime.add(now, { seconds: 1 }),
      };
      for (const request of [native, message])
        yield* store.apply({
          id: EventId.make(`event:${request.id}`),
          type: "runtime-request.updated",
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          occurredAt: now,
          payload: request,
        });
      const check = Effect.fnUntraced(function* (blocked: boolean) {
        const shells = [
          yield* store.getThreadShell(threadId),
          (yield* store.getShellSnapshot()).threads.find((thread) => thread.id === threadId),
          ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(threadId)),
        ];
        for (const shell of shells) {
          assert.equal(shell?.pendingRuntimeRequest?.id, blocked ? native.id : message.id);
          assert.equal(shell?.pendingRuntimeRequest?.executionBlocked, blocked);
        }
      });
      yield* check(true);
      yield* store.apply({
        id: EventId.make("event:blocking:answered"),
        type: "runtime-request.updated",
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        occurredAt: now,
        payload: { ...native, status: "resolved", resolvedAt: now },
      });
      yield* check(false);
    }),
  );

  it.effect("projects only the latest failed root turn's limit into SQL and memory shells", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("limit-shell");
      const otherThreadId = yield* addRolledBackRecoveryCandidate("other-limit-shell");
      const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const limitItem = {
        id: TurnItemId.make("limit-shell:error"),
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed" as const,
        title: "Usage limit reached",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error" as const,
        failure: {
          class: "usage_limit" as const,
          message: "Plan limit reached.",
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usageLimitExceeded",
          retryable: null,
        },
      };
      const applyRun = (status: typeof original.status, rootNodeId = original.rootNodeId) =>
        store.apply({
          id: EventId.make(`event:limit-shell:run:${status}:${rootNodeId}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...original, rootNodeId, status },
        });
      const assertSummary = Effect.fnUntraced(function* (
        lastError: string | null,
        lastErrorClass: string | null,
      ) {
        const projection = yield* store.getThreadProjection(threadId);
        const memoryShell = ProjectionStore.threadShellFromProjection(projection);
        const shells = yield* store.getShellSnapshot();
        const sqlShell = shells.threads.find((row) => row.id === threadId)!;
        for (const shell of [memoryShell, sqlShell]) {
          assert.equal(shell.lastError, lastError);
          assert.equal(shell.lastErrorClass, lastErrorClass);
          assert.equal(
            shell.usageLimitResetAt,
            lastErrorClass === "usage_limit" ? "2099-01-01T00:00:00.000Z" : null,
          );
        }
        assert.isNull(shells.threads.find((row) => row.id === otherThreadId)!.lastErrorClass);
        const candidates = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        });
        const candidate = candidates.find((row) => row.id === threadId);
        if (lastErrorClass === "usage_limit") {
          assert.deepEqual(candidate, {
            id: sqlShell.id,
            status: sqlShell.status,
            lastErrorClass: sqlShell.lastErrorClass,
            usageLimitResetAt: sqlShell.usageLimitResetAt,
            latestRunId: sqlShell.latestRunId,
            latestRunCompletedAt: sqlShell.latestRunCompletedAt,
            updatedAt: sqlShell.updatedAt,
            archivedAt: sqlShell.archivedAt,
            settledOverride: sqlShell.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: sqlShell.limitRecovery,
            snoozedUntil: sqlShell.snoozedUntil,
            modelSelection: sqlShell.modelSelection,
            lineage: sqlShell.lineage,
            ...(sqlShell.origin === undefined ? {} : { origin: sqlShell.origin }),
            createdBy: sqlShell.createdBy,
            creationSource: sqlShell.creationSource,
          });
        } else assert.isUndefined(candidate);
        assert.isUndefined(candidates.find((row) => row.id === otherThreadId));
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: limitItem,
      });
      yield* applyRun("failed");
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedRunId = RunId.make("run:limit-shell:queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:queued"),
        type: "run.created",
        threadId,
        runId: queuedRunId,
        nodeId: NodeId.make("node:limit-shell:queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: queuedRunId,
          ordinal: original.ordinal + 1,
          rootNodeId: NodeId.make("node:limit-shell:queued"),
          userMessageId: MessageId.make("message:limit-shell:queued"),
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedProjection = yield* store.getThreadProjection(threadId);
      const queuedMemoryShell = ProjectionStore.threadShellFromProjection(queuedProjection);
      const queuedSqlShell = (yield* store.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      assert.equal(queuedMemoryShell.status, "failed");
      assert.equal(queuedMemoryShell.latestRunId, original.id);
      assert.equal(queuedSqlShell.status, "failed");
      assert.equal(queuedSqlShell.latestRunId, original.id);
      assert.equal(queuedProjection.runs.find((run) => run.id === queuedRunId)?.status, "queued");
      const cancelledRunId = RunId.make("run:limit-shell:cancelled-queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued"),
        type: "run.created",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: cancelledRunId,
          ordinal: original.ordinal + 2,
          rootNodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          userMessageId: MessageId.make("message:limit-shell:cancelled-queued"),
          status: "cancelled",
          startedAt: null,
          completedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued-message"),
        type: "turn-item.updated",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: TurnItemId.make("limit-shell:cancelled-queued-message"),
          threadId,
          runId: cancelledRunId,
          nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: MessageId.make("message:limit-shell:cancelled-queued"),
          inputIntent: "turn_start",
          text: "cancelled before the provider started",
          attachments: [],
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const sql = yield* SqlClient.SqlClient;
      // The rest of this case treats the failed run as the latest run.
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${queuedRunId}`;
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${cancelledRunId}`;
      const [originalRow] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      for (const [field, value] of [
        ["archivedAt", DateTime.formatIso(now)],
        ["settledOverride", "settled"],
      ]) {
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, ${`$.${field}`}, ${value})
          WHERE thread_id = ${threadId}`;
        assert.isUndefined(
          (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
            (row) => row.id === threadId,
          ),
        );
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      }
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${threadId}`;
      const recoveryOptions = { now, autoResume: false, snooze: false };
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates(recoveryOptions)).find(
          (row) => row.id === threadId,
        ),
      );
      const reset = DateTime.makeUnsafe(limitItem.failure.resetAt);
      const recovery = {
        runId: original.id,
        resetAt: limitItem.failure.resetAt,
        autoResume: true,
        requestId: CommandId.make("recovery:choice"),
      };
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.limitRecovery', json(${encodeUnknownJsonString(recovery)}))
        WHERE thread_id = ${threadId}`;
      // Armed future retries need no state decoding until they become due.
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      // With failover on, a thread waiting for its reset stays on offer to Auto-Pilot.
      assert.isDefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          autoResume: true,
          failover: true,
        })).find((row) => row.id === threadId),
      );
      // With failover off, an early-cleared provider instance also surfaces armed threads before resetAt.
      assert.isDefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          autoResume: true,
          failover: false,
          clearedInstanceIds: [providerInstanceId],
        })).find((row) => row.id === threadId),
      );
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          autoResume: true,
          failover: false,
          clearedInstanceIds: [ProviderInstanceId.make("other-provider")],
        })).find((row) => row.id === threadId),
      );
      const due = (yield* store.getLimitRecoveryCandidates({
        ...recoveryOptions,
        now: reset,
      })).find((row) => row.id === threadId)!;
      assert.deepEqual(due.limitRecovery, recovery);
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('limit-shell:pending-request', ${threadId}, ${original.rootNodeId}, 'approval', 'pending', ${DateTime.formatIso(now)}, '{}')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = 'limit-shell:pending-request'`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', ${DateTime.formatIso(DateTime.add(reset, { minutes: 1 }))})
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', NULL, '$.limitRecovery.autoResume', json('false'))
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          now: reset,
          autoResume: true,
        })).find((row) => row.id === threadId),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      const session = {
        id: ProviderSessionId.make("session:limit-shell:shared"),
        driver,
        providerInstanceId,
        status: "ready" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      for (const boundThreadId of [threadId, otherThreadId]) {
        yield* store.apply({
          id: EventId.make(`event:limit-shell:bind:${boundThreadId}`),
          type: "provider-session.attached",
          threadId: boundThreadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-failed"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: { ...session, status: "error", lastError: "Provider process exited." },
      });
      yield* assertSummary("Provider process exited.", null);
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-recovered"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: session,
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      // A failed child is visible in history but does not replace the root's reason.
      yield* store.apply({
        id: EventId.make("event:limit-shell:child-error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:child-error"),
          nodeId: NodeId.make("child-node"),
          ordinal: 3,
          failure: { ...limitItem.failure, class: "provider_error", message: "Child failed." },
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      // A later ordinary root error replaces the limit classification.
      yield* store.apply({
        id: EventId.make("event:limit-shell:replacement"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:replacement"),
          ordinal: 4,
          failure: { ...limitItem.failure, class: "provider_error", message: "Provider failed." },
        },
      });
      yield* assertSummary("Provider failed.", "provider_error");
      for (const status of [
        "running",
        "completed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        yield* applyRun(status);
        yield* assertSummary(null, null);
      }
      // A new attempt's root cannot inherit an earlier attempt's limit.
      yield* applyRun("failed", NodeId.make("new-attempt-root"));
      yield* assertSummary(null, null);
    }),
  );

  it.effect("projects one shared provider session into multiple thread bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-shared-provider-session");
      const firstThreadId = ThreadId.make("thread:projection-shared-provider-session:first");
      const secondThreadId = ThreadId.make("thread:projection-shared-provider-session:second");
      const providerSessionId = ProviderSessionId.make(
        "provider-session:projection-shared-provider-session",
      );
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Shared provider session",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      const session = {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "error" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: "provider process exited",
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-thread"),
        type: "thread.created",
        threadId: firstThreadId,
        occurredAt: now,
        payload: makeThread(firstThreadId),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:second-thread"),
        type: "thread.created",
        threadId: secondThreadId,
        occurredAt: now,
        payload: makeThread(secondThreadId),
      });
      for (const [threadId, suffix] of [
        [firstThreadId, "first"],
        [secondThreadId, "second"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shared-provider-session:${suffix}-binding`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }

      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getShellSnapshot({ projectId })).threads
          .filter((thread) => thread.id === firstThreadId || thread.id === secondThreadId)
          .map((thread) => ({
            id: thread.id,
            lastError: thread.lastError,
          })),
        [
          { id: firstThreadId, lastError: "provider process exited" },
          { id: secondThreadId, lastError: "provider process exited" },
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-detached"),
        type: "provider-session.detached",
        threadId: firstThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now },
      });

      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions,
        0,
      );
      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions,
        1,
      );
    }),
  );

  it.effect(
    "reads checkpoint context without decoding transcript or checkpoint file payloads",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:checkpoint-context");
        const runId = RunId.make("run:checkpoint-context");
        const nodeId = NodeId.make("node:checkpoint-context");
        const scopeId = CheckpointScopeId.make("scope:checkpoint-context");
        const checkpointId = CheckpointId.make("checkpoint:checkpoint-context");
        const ref = CheckpointRef.make("refs/t3/checkpoint-context/1");
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-context:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:checkpoint-context"),
            title: "Checkpoint context",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: "/repo/worktree",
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
          },
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-context:run"),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message:checkpoint-context"),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId,
            contextHandoffId: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-context:scope"),
          type: "checkpoint-scope.created",
          threadId,
          occurredAt: now,
          payload: {
            id: scopeId,
            threadId,
            runId,
            nodeId,
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/repo/worktree",
            createdAt: now,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make("event:checkpoint-context:checkpoint"),
          type: "checkpoint.captured",
          threadId,
          occurredAt: now,
          payload: {
            id: checkpointId,
            threadId,
            scopeId,
            runId,
            nodeId,
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            ref,
            status: "ready",
            files: [],
            capturedAt: now,
          },
        });
        // Old transcript shapes must not make a metadata-only diff unreadable.
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          'turn-item:checkpoint-context:obsolete', ${threadId}, ${runId}, ${nodeId}, NULL, NULL,
          NULL, 1, 'assistant_message', 'completed', ${DateTime.formatIso(now)},
          ${encodeUnknownJsonString({ obsolete: "transcript shape" })}
        )
      `;
        assert.strictEqual(
          (yield* Effect.exit(projectionStore.getThreadProjection(threadId)))._tag,
          "Failure",
        );
        yield* sql`
        UPDATE orchestration_v2_projection_checkpoints
        SET payload_json = json_set(payload_json, '$.files', 'obsolete file summary')
        WHERE checkpoint_id = ${checkpointId}
      `;
        assert.deepEqual(yield* projectionStore.getCheckpointContext(threadId), {
          runs: [{ id: runId, ordinal: 1, status: "completed" }],
          checkpointScopes: [{ id: scopeId, runId, kind: "root_run", cwd: "/repo/worktree" }],
          checkpoints: [{ scopeId, runId, appRunOrdinal: 1, status: "ready", ref }],
        });
        const missing = yield* projectionStore
          .getCheckpointContext(ThreadId.make("thread:checkpoint-context:missing"))
          .pipe(Effect.flip);
        assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
      }),
  );

  it.effect("builds shell snapshots without decoding full turn item payloads", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:projection-shell-stale-item");
      const projectId = ProjectId.make("project:projection-shell");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Projection shell",
          providerInstanceId,
          modelSelection: modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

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
          ${"turn-item:stale-user-message"},
          ${threadId},
          ${null},
          ${null},
          ${null},
          ${null},
          ${null},
          ${0},
          ${"user_message"},
          ${"completed"},
          ${nowIso},
          ${encodeUnknownJsonString({
            id: "turn-item:stale-user-message",
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:stale-user-message",
            text: "stale user message",
            attachments: [],
          })}
        )
      `;

      const shell = yield* projectionStore.getShellSnapshot({ projectId });
      const fullProjectionExit = yield* Effect.exit(projectionStore.getThreadProjection(threadId));

      assert.deepEqual(
        shell.threads
          .filter((thread) => thread.id === threadId)
          .map((thread) => ({
            id: thread.id,
            itemCount: thread.itemCount,
            visibleItemCount: thread.visibleItemCount,
            status: thread.status,
          })),
        [
          {
            id: threadId,
            itemCount: 1,
            visibleItemCount: 1,
            status: "idle",
          },
        ],
      );
      assert.equal(fullProjectionExit._tag, "Failure");
    }),
  );

  it.effect("counts imported runless history inherited by fork shells", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-imported-fork-shell");
      const sourceThreadId = ThreadId.make("thread:projection-imported-fork-shell:source");
      const targetThreadId = ThreadId.make("thread:projection-imported-fork-shell:target");
      const sourceRunId = RunId.make("run:projection-imported-fork-shell:source");
      const rootNodeId = NodeId.make("node:projection-imported-fork-shell:source");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: {
          createdBy: "system",
          creationSource: "server",
          id: sourceThreadId,
          projectId,
          title: "Imported fork source",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: sourceThreadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:target-thread"),
        type: "thread.created",
        threadId: targetThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: targetThreadId,
          projectId,
          title: "Imported fork target",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: sourceThreadId,
            runId: sourceRunId,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-run"),
        type: "run.created",
        threadId: sourceThreadId,
        runId: sourceRunId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRunId,
          threadId: sourceThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-imported-fork-shell:run"),
          rootNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const applyAssistantItem = (suffix: string, runId: RunId | null, ordinal: number) =>
        projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:item:${suffix}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          ...(runId === null ? {} : { runId }),
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:projection-imported-fork-shell:${suffix}`),
            threadId: sourceThreadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:projection-imported-fork-shell:${suffix}`),
            text: suffix,
            streaming: false,
          },
        });

      yield* applyAssistantItem("imported-one", null, 1);
      yield* applyAssistantItem("imported-two", null, 2);
      yield* applyAssistantItem("native-run", sourceRunId, 3);

      const shell = yield* projectionStore.getShellSnapshot({ projectId });
      const targetShell = shell.threads.find((thread) => thread.id === targetThreadId);
      const targetProjection = yield* projectionStore.getThreadProjection(targetThreadId);

      assert.isDefined(targetShell);
      assert.equal(targetShell.itemCount, 0);
      assert.equal(targetShell.visibleItemCount, 4);
      assert.equal(targetProjection.visibleTurnItems.length, 4);
    }),
  );

  it.effect("removes rolled back runs from the active visible projection", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-rollback-prune");
      const projectId = ProjectId.make("project:projection-rollback-prune");
      const runId = RunId.make("run:projection-rollback-prune");
      const attemptId = RunAttemptId.make("attempt:projection-rollback-prune");
      const rootNodeId = NodeId.make("node:projection-rollback-prune:root");
      const assistantNodeId = NodeId.make("node:projection-rollback-prune:assistant");
      const providerThreadId = ProviderThreadId.make("provider-thread:projection-rollback-prune");
      const providerTurnId = ProviderTurnId.make("provider-turn:projection-rollback-prune");
      const userMessageId = MessageId.make("message:projection-rollback-prune:user");
      const assistantMessageId = MessageId.make("message:projection-rollback-prune:assistant");
      const userTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:user");
      const assistantTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:assistant");
      const backgroundTurnItemId = TurnItemId.make(
        "turn-item:projection-rollback-prune:background",
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Projection rollback prune",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        driver,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-created"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:attempt-created"),
        type: "run-attempt.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantNodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "assistant_message",
          status: "completed",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: userMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: "rolled back user",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "provider",
          id: assistantMessageId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          role: "assistant",
          text: "rolled back assistant",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: userTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: "rolled back user",
          attachments: [],
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantTurnItemId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 101,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: assistantMessageId,
          text: "rolled back assistant",
          streaming: false,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:background-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: backgroundTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 300,
          status: "running",
          title: "rolled back background command",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: "sleep 60",
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-rolled-back"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-rolled-back"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "rolled_back",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["rolled_back"],
      );
      assert.deepEqual(
        projection.nodes.map((node) => [node.id, node.status]),
        [
          [assistantNodeId, "completed"],
          [rootNodeId, "rolled_back"],
        ],
      );
      assert.lengthOf(projection.providerTurns, 1);
      assert.lengthOf(projection.messages, 2);
      assert.lengthOf(projection.turnItems, 3);
      assert.lengthOf(projection.visibleTurnItems, 0);

      // A rolled-back run's background item is abandoned, not pending. The
      // shell must not report it as Waiting, or the sidebar shows Waiting for
      // work nothing will ever finish.
      const shell = yield* projectionStore.getShellSnapshot({ projectId });
      const rolledBackShellThread = shell.threads.find((entry) => entry.id === threadId);
      assert.isDefined(rolledBackShellThread);
      assert.isNull(rolledBackShellThread.latestVisibleMessage);
      assert.deepEqual(rolledBackShellThread?.pendingBackgroundTasks ?? [], []);
    }),
  );

  it.effect("keeps fork visible items stable after a source run is rolled back", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-source-rollback");
      const sourceThreadId = ThreadId.make("thread:projection-fork-source-rollback:source");
      const targetThreadId = ThreadId.make("thread:projection-fork-source-rollback:target");
      const sourceProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:source",
      );
      const targetProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:target",
      );
      const sourceRun1Id = RunId.make("run:projection-fork-source-rollback:source:1");
      const sourceRun2Id = RunId.make("run:projection-fork-source-rollback:source:2");
      const sourceRun3Id = RunId.make("run:projection-fork-source-rollback:source:3");
      const sourceRun1NodeId = NodeId.make("node:projection-fork-source-rollback:source:1");
      const sourceRun2NodeId = NodeId.make("node:projection-fork-source-rollback:source:2");
      const sourceRun3NodeId = NodeId.make("node:projection-fork-source-rollback:source:3");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: sourceThreadId,
          projectId,
          title: "Projection fork source rollback source",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: sourceProviderThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: sourceThreadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-thread"),
        type: "thread.created",
        threadId: targetThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: targetThreadId,
          projectId,
          title: "Projection fork source rollback target",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: targetProviderThreadId,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: sourceThreadId,
            runId: sourceRun2Id,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      for (const [ordinal, runId, nodeId, promptText, responseText] of [
        [1, sourceRun1Id, sourceRun1NodeId, "source one", "one"],
        [2, sourceRun2Id, sourceRun2NodeId, "source two", "two"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: sourceThreadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId: sourceProviderThreadId,
            userMessageId: MessageId.make(
              `message:projection-fork-source-rollback:user:${ordinal}`,
            ),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:user-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:user:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: MessageId.make(`message:projection-fork-source-rollback:user:${ordinal}`),
            inputIntent: "turn_start",
            text: promptText,
            attachments: [],
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:assistant-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:assistant:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 + 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(
              `message:projection-fork-source-rollback:assistant:${ordinal}`,
            ),
            text: responseText,
            streaming: false,
          },
        });
      }

      const targetBeforeRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      assert.deepEqual(
        targetBeforeRollback.visibleTurnItems.map((row) => row.item.type),
        ["user_message", "assistant_message", "user_message", "assistant_message", "fork"],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-2-rolled-back"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun2Id,
        nodeId: sourceRun2NodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRun2Id,
          threadId: sourceThreadId,
          ordinal: 2,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:2"),
          rootNodeId: sourceRun2NodeId,
          activeAttemptId: null,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const sourceMessages = (yield* projectionStore.getThreadRecords(sourceThreadId, ["messages"]))
        .messages;
      assert.deepEqual(
        sourceMessages,
        (yield* projectionStore.getThreadProjection(sourceThreadId)).messages,
      );
      const targetAfterRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      const forwardPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
      });
      assert.deepEqual(forwardPage.items, targetAfterRollback.visibleTurnItems.slice(0, 2));
      assert.equal(forwardPage.totalItems, targetAfterRollback.visibleTurnItems.length);
      assert.isTrue(forwardPage.hasMore);
      const followingPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        afterPosition: 1,
      });
      assert.deepEqual(followingPage.items, targetAfterRollback.visibleTurnItems.slice(2));
      assert.isFalse(followingPage.hasMore);
      // Where the conversation left off, without paging to it.
      const latestPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
        latest: true,
      });
      assert.deepEqual(latestPage.items, targetAfterRollback.visibleTurnItems.slice(-2));
      assert.isFalse(latestPage.hasMore);

      assert.deepEqual(
        targetAfterRollback.visibleTurnItems.map((row) => [
          row.visibility,
          row.item.type,
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.title,
        ]),
        [
          ["inherited", "user_message", "source one"],
          ["inherited", "assistant_message", "one"],
          ["inherited", "user_message", "source two"],
          ["inherited", "assistant_message", "two"],
          ["synthetic", "fork", "Forked from conversation"],
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-3"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun3Id,
        nodeId: sourceRun3NodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRun3Id,
          threadId: sourceThreadId,
          ordinal: 4,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:3"),
          rootNodeId: sourceRun3NodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const nowIso = DateTime.formatIso(now);
      for (let index = 0; index < 300; index += 1) {
        const id = `turn-item:projection-fork-source-rollback:post-fork:${index}`;
        const ordinal = index < 10 ? 190 + index : 300 + index;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun3Id}, ${sourceRun3NodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'command_execution',
            'completed', ${nowIso}, ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun3Id,
              nodeId: sourceRun3NodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "post fork",
              input: "echo later",
              output: "later",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const boundedFork = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.lengthOf(boundedFork.projection.turnItems, 0);
      assert.deepEqual(
        boundedFork.projection.visibleTurnItems.map((row) => [row.visibility, row.item.type]),
        [
          ["inherited", "user_message"],
          ["inherited", "assistant_message"],
          ["synthetic", "fork"],
        ],
      );
      const parentPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
        anchorItemId: TurnItemId.make("turn-item:projection-fork-source-rollback:assistant:1"),
      });
      assert.deepEqual(
        parentPage.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source one", "one", "fork"],
      );

      const emptyBoundaryRunId = RunId.make(
        "run:projection-fork-source-rollback:source:empty-boundary",
      );
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-boundary-run"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: emptyBoundaryRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
        driver,
        occurredAt: now,
        payload: {
          id: emptyBoundaryRunId,
          threadId: sourceThreadId,
          ordinal: 3,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make(
            "message:projection-fork-source-rollback:user:empty-boundary",
          ),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const emptyBoundaryFork = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        emptyBoundaryFork.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source two", "two", "fork"],
      );
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${sourceRun2Id})
        WHERE thread_id = ${targetThreadId}
      `;

      const targetRunId = RunId.make("run:projection-fork-source-rollback:target:1");
      const targetNodeId = NodeId.make("node:projection-fork-source-rollback:target:1");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-run"),
        type: "run.updated",
        threadId: targetThreadId,
        runId: targetRunId,
        nodeId: targetNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: targetRunId,
          threadId: targetThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: targetProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:target:1"),
          rootNodeId: targetNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      for (let ordinal = 1; ordinal <= 102; ordinal += 1) {
        const id = `turn-item:projection-fork-source-rollback:target:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${targetThreadId}, ${targetRunId}, ${targetNodeId}, ${targetProviderThreadId},
            NULL, NULL, ${ordinal}, 'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: targetThreadId,
              runId: targetRunId,
              nodeId: targetNodeId,
              providerThreadId: targetProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `target ${ordinal}`,
              input: `echo target ${ordinal}`,
              output: "target",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const nestedThreadId = ThreadId.make("thread:projection-fork-source-rollback:nested");
      for (const ordinal of [
        ...Array.from({ length: 99 }, (_, index) => index + 1),
        ...Array.from({ length: 99 }, (_, index) => index + 101),
      ]) {
        const runId = ordinal < 100 ? sourceRun1Id : sourceRun2Id;
        const id = `turn-item:projection-fork-source-rollback:lineage:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `lineage ${ordinal}`,
              input: "echo lineage",
              output: "lineage",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const inheritedSupersededNodeId = NodeId.make(
        "node:projection-fork-source-rollback:inherited-superseded",
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:projection-fork-source-rollback:inherited-superseded',
          ${sourceThreadId}, ${sourceRun2Id}, 2, ${inheritedSupersededNodeId}, 'codex',
          ${providerInstanceId}, ${sourceProviderThreadId}, NULL, 'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:projection-fork-source-rollback:inherited-superseded",
            runId: sourceRun2Id,
            attemptOrdinal: 2,
            rootNodeId: inheritedSupersededNodeId,
            providerInstanceId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            reason: "retry",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      for (let ordinal = 201; ordinal <= 300; ordinal += 1) {
        const id = `turn-item:projection-fork-source-rollback:hidden-interrupt:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun2Id}, ${inheritedSupersededNodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'run_interrupt_result',
            'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun2Id,
              nodeId: inheritedSupersededNodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "Stopped",
              message: "Stopped",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "run_interrupt_result",
            })}
          )
        `;
      }
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:nested-thread"),
        type: "thread.created",
        threadId: nestedThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: nestedThreadId,
          projectId,
          title: "Nested bounded fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: targetThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: targetThreadId, runId: targetRunId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const boundedNested = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        boundedNested.projection.visibleTurnItems.map((row) => row.item.type),
        [
          "user_message",
          "assistant_message",
          "fork",
          "command_execution",
          "command_execution",
          "fork",
        ],
      );

      const nestedInitial = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: yield* projectionStore
          .getThreadSnapshotWindow(nestedThreadId, {
            rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          })
          .pipe(Effect.map((snapshot) => snapshot.projection)),
        snapshotSequence: 1,
      });
      const expectedNestedIds = (yield* projectionStore.getThreadProjection(
        nestedThreadId,
      )).visibleTurnItems.map((row) => String(row.sourceItemId));
      const nestedIds = nestedInitial.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let nestedCursor = nestedInitial.historyCursor;
      let nestedPages = 1;
      while (nestedCursor !== null) {
        const decoded = decodeThreadHistoryCursor(nestedCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          anchorItemId: TurnItemId.make(decoded.si),
          anchorThreadId: ThreadId.make(decoded.st),
        });
        const page = selectHistoryPageFromCursor({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          items: snapshot.projection.visibleTurnItems,
          cursor: nestedCursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        nestedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        nestedCursor = page.nextCursor;
        nestedPages += 1;
      }
      assert.isAtLeast(nestedPages, 3);
      assert.lengthOf(nestedIds, expectedNestedIds.length);
      assert.deepEqual(nestedIds, expectedNestedIds);

      const nestedTurnWindow = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 77,
        userTurnLimit: 10,
      });
      const nestedTurnPage = buildBoundedThreadProjection({
        projection: nestedTurnWindow.projection,
        snapshotSequence: 1,
      });
      const turnPagedIds = nestedTurnPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let turnCursor = nestedTurnPage.historyCursor;
      while (turnCursor !== null) {
        const anchor = decodeThreadHistoryCursor(turnCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: 77,
          userTurnLimit: 20,
          anchorItemId: TurnItemId.make(anchor.si),
          anchorThreadId: ThreadId.make(anchor.st),
        });
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor: turnCursor,
          snapshotSequence: 1,
        });
        turnPagedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        turnCursor = page.nextCursor;
      }
      assert.deepEqual(turnPagedIds, expectedNestedIds);
      const fullNested = yield* projectionStore.getThreadProjection(nestedThreadId);
      const nestedForward = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "activity",
        limit: expectedNestedIds.length + 1,
      });
      assert.deepEqual(nestedForward.items, fullNested.visibleTurnItems);
      // A restricted grandparent must not consume the whole first page or leave a gap in positions.
      const restricted = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "activity",
        limit: 1,
        canReadSource: (id) => Effect.succeed(id !== sourceThreadId),
      });
      assert.deepEqual(
        restricted.items.map((row) => [row.position, row.sourceThreadId]),
        [[0, targetThreadId]],
      );
      assert.isTrue(restricted.hasMore);
      assert.equal(
        restricted.totalItems,
        fullNested.visibleTurnItems.filter((row) => row.sourceThreadId !== sourceThreadId).length,
      );
      const messagePage = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "messages",
        limit: 2,
      });
      assert.deepEqual(
        messagePage.items,
        fullNested.visibleTurnItems
          .filter((row) =>
            ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type),
          )
          .slice(0, 2),
      );

      const emptyMiddleThreadId = ThreadId.make(
        "thread:projection-fork-source-rollback:empty-middle",
      );
      const emptyMiddleRunId = RunId.make("run:projection-fork-source-rollback:empty-middle");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-thread"),
        type: "thread.created",
        threadId: emptyMiddleThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: emptyMiddleThreadId,
          projectId,
          title: "Empty middle fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: sourceThreadId, runId: sourceRun2Id },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-run"),
        type: "run.updated",
        threadId: emptyMiddleThreadId,
        runId: emptyMiddleRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
        driver,
        occurredAt: now,
        payload: {
          id: emptyMiddleRunId,
          threadId: emptyMiddleThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:empty-middle"),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const emptyLeafThreadId = ThreadId.make("thread:projection-fork-source-rollback:empty-leaf");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-leaf-thread"),
        type: "thread.created",
        threadId: emptyLeafThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: emptyLeafThreadId,
          projectId,
          title: "Leaf after empty fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: emptyMiddleThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: emptyMiddleThreadId,
            runId: emptyMiddleRunId,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const emptyMiddleSnapshot = yield* projectionStore.getThreadSnapshotWindow(
        emptyLeafThreadId,
        { rowLimit: 2 },
      );
      assert.deepEqual(
        emptyMiddleSnapshot.projection.visibleTurnItems.map((row) => [
          row.sourceThreadId,
          row.item.type,
        ]),
        [
          [sourceThreadId, "user_message"],
          [sourceThreadId, "assistant_message"],
          [sourceThreadId, "fork"],
          [emptyMiddleThreadId, "fork"],
        ],
      );

      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE run_id IN (${sourceRun1Id}, ${sourceRun2Id})
      `;
      const importedItemId = "turn-item:projection-fork-source-rollback:legacy-import";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${importedItemId}, ${sourceThreadId}, NULL, NULL, NULL, NULL, NULL, 50,
          'assistant_message', 'completed', ${nowIso}, ${encodeUnknownJsonString({
            id: importedItemId,
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 50,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "assistant_message",
            messageId: MessageId.make("message:projection-fork-source-rollback:legacy-import"),
            text: "legacy import before empty fork",
            streaming: false,
            historyOrigin: "v1_import",
          })}
        )
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
        WHERE thread_id = ${sourceThreadId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const importedEmptyBoundary = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        importedEmptyBoundary.projection.visibleTurnItems.map((row) => [
          row.visibility,
          row.sourceThreadId,
          row.item.type === "assistant_message" ? row.item.text : row.item.type,
        ]),
        [
          ["inherited", sourceThreadId, "legacy import before empty fork"],
          ["synthetic", sourceThreadId, "fork"],
          ["local", targetThreadId, "command_execution"],
          ["local", targetThreadId, "command_execution"],
        ],
      );
    }),
  );

  it.effect("dates a completion released by held background work at the release", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:held-completion");
      const runId = RunId.make("run:held-completion");
      const providerThreadId = ProviderThreadId.make("provider-thread:held-completion");
      const completedAt = DateTime.makeUnsafe("2026-09-28T12:00:00.000Z");
      const releasedAt = DateTime.makeUnsafe("2026-09-28T12:05:00.000Z");
      const providerThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor" as const }],
        createdAt: completedAt,
        updatedAt: completedAt,
      };
      yield* store.apply({
        id: EventId.make("event:held-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: completedAt,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:held-completion"),
          title: "Watch the build",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: completedAt,
          updatedAt: completedAt,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:held-completion"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: completedAt,
          startedAt: completedAt,
          completedAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-running"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: providerThread,
      });
      const project = { title: "Project" };
      const environmentId = EnvironmentId.make("environment:held-completion");
      const held = yield* store.getThreadShell(threadId);
      assert.equal(
        held && projectThreadAwarenessV2({ environmentId, project, thread: held })?.phase,
        "running",
      );

      // The monitor ends five minutes after the run: the push must not look stale.
      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-ended"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...providerThread, pendingBackgroundTasks: [], updatedAt: releasedAt },
      });
      const released = yield* store.getThreadShell(threadId);
      const state =
        released && projectThreadAwarenessV2({ environmentId, project, thread: released });
      assert.equal(state?.phase, "completed");
      assert.equal(state?.updatedAt, DateTime.formatIso(releasedAt));
    }),
  );

  {
    const seedExcerptThread = Effect.fn("seedExcerptThread")(function* (input: {
      readonly suffix: string;
      readonly runStatus: "running" | "completed" | "failed" | "cancelled";
      readonly stoppedByRestart?: boolean;
      readonly messages: ReadonlyArray<{
        readonly role: "user" | "assistant";
        readonly text: string;
        readonly streaming?: boolean;
        readonly at: number;
        /** Makes this an agent-to-agent message sent from that thread. */
        readonly agentSender?: ThreadId;
      }>;
      /** The id of the message the run starts from; defaults to the first message. */
      readonly starterMessageId?: string;
      readonly pendingRequest?: boolean;
    }) {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const base = yield* DateTime.now;
      const at = (offsetMs: number) => DateTime.add(base, { milliseconds: offsetMs });
      const threadId = ThreadId.make(`thread:excerpt:${input.suffix}`);
      const runId = RunId.make(`run:excerpt:${input.suffix}`);
      const rootNodeId = NodeId.make(`node:excerpt:${input.suffix}`);
      yield* store.apply({
        id: EventId.make(`event:excerpt:${input.suffix}:thread`),
        type: "thread.created",
        threadId,
        occurredAt: base,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make(`project:excerpt:${input.suffix}`),
          title: "Excerpt thread",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: base,
          updatedAt: base,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:excerpt:${input.suffix}:run`),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: base,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(
            input.starterMessageId ?? `message:excerpt:${input.suffix}:0`,
          ),
          rootNodeId,
          activeAttemptId: null,
          status: input.runStatus,
          requestedAt: base,
          startedAt: base,
          completedAt: input.runStatus === "running" ? null : at(5_000),
          ...(input.stoppedByRestart === undefined
            ? {}
            : { stoppedByRestart: input.stoppedByRestart }),
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      for (const [index, message] of input.messages.entries()) {
        yield* store.apply({
          id: EventId.make(`event:excerpt:${input.suffix}:message:${index}`),
          type: "message.updated",
          threadId,
          runId,
          driver,
          occurredAt: at(message.at),
          payload: {
            createdBy:
              message.role === "user" && message.agentSender === undefined ? "user" : "agent",
            creationSource: message.role === "user" ? "web" : "provider",
            ...(message.agentSender === undefined ? {} : { senderThreadId: message.agentSender }),
            id: MessageId.make(
              index === 0 && input.starterMessageId !== undefined
                ? input.starterMessageId
                : `message:excerpt:${input.suffix}:${index}`,
            ),
            threadId,
            runId,
            nodeId: null,
            role: message.role,
            text: message.text,
            attachments: [],
            streaming: message.streaming ?? false,
            createdAt: at(message.at),
            updatedAt: at(message.at),
          },
        });
      }
      if (input.pendingRequest === true) {
        yield* store.apply({
          id: EventId.make(`event:excerpt:${input.suffix}:request`),
          type: "runtime-request.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          occurredAt: at(4_000),
          payload: {
            id: RuntimeRequestId.make(`request:excerpt:${input.suffix}`),
            nodeId: rootNodeId,
            providerTurnId: ProviderTurnId.make(`provider-turn:excerpt:${input.suffix}`),
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make(`session:excerpt:${input.suffix}`),
            },
            createdAt: at(4_000),
            resolvedAt: null,
          },
        });
      }
      // Every read path must agree: the live per-thread shell, the snapshot and the replay shell.
      const live = yield* store.getThreadShell(threadId);
      const snapshot = (yield* store.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const replay = ProjectionStore.threadShellFromProjection(
        yield* store.getThreadProjection(threadId),
      );
      return {
        live: live?.latestVisibleMessage ?? null,
        snapshot: snapshot?.latestVisibleMessage ?? null,
        replay: replay.latestVisibleMessage,
        requestedBy: {
          live: live?.activeRunRequestedBy,
          snapshot: snapshot?.activeRunRequestedBy,
          replay: replay.activeRunRequestedBy,
        },
        stoppedByRestart: [
          live?.stoppedByRestart,
          snapshot?.stoppedByRestart,
          replay.stoppedByRestart,
        ],
      };
    });

    it.effect("shell restart stop: set only while the latest run is the cancelled one", () =>
      Effect.gen(function* () {
        const cut = yield* seedExcerptThread({
          suffix: "restart-cut",
          runStatus: "cancelled",
          stoppedByRestart: true,
          messages: [{ role: "user", text: "Ship it.", at: 100 }],
        });
        assert.deepEqual(cut.stoppedByRestart, [true, true, true]);
        const finished = yield* seedExcerptThread({
          suffix: "restart-finished",
          runStatus: "completed",
          stoppedByRestart: true,
          messages: [{ role: "user", text: "Ship it.", at: 100 }],
        });
        assert.deepEqual(finished.stoppedByRestart, [undefined, undefined, undefined]);
      }),
    );

    it.effect("shell requester: names the agent thread whose message started the run", () =>
      Effect.gen(function* () {
        const asker = ThreadId.make("thread:excerpt:asker");
        const excerpt = yield* seedExcerptThread({
          suffix: "asked",
          runStatus: "running",
          messages: [
            { role: "user", text: "Please check the build.", at: 100, agentSender: asker },
          ],
        });
        for (const requestedBy of Object.values(excerpt.requestedBy)) {
          assert.deepEqual(requestedBy, { threadId: asker });
        }
      }),
    );

    it.effect("shell requester: stays absent when a person started the run", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "asked-by-person",
          runStatus: "running",
          messages: [{ role: "user", text: "Fix the build", at: 100 }],
        });
        for (const requestedBy of Object.values(excerpt.requestedBy)) {
          assert.isUndefined(requestedBy);
        }
      }),
    );

    it.effect("shell requester: an automatic reply is not a request", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "reply-started",
          runStatus: "running",
          starterMessageId: "agent-reply:message:ask",
          messages: [
            {
              role: "user",
              text: "Reply from agent Beta: done.",
              at: 100,
              agentSender: ThreadId.make("thread:excerpt:beta"),
            },
          ],
        });
        for (const requestedBy of Object.values(excerpt.requestedBy)) {
          assert.isUndefined(requestedBy);
        }
      }),
    );

    it.effect("shell excerpt: carries the assistant's last message once the run completed", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "completed",
          runStatus: "completed",
          messages: [
            { role: "user", text: "Fix the build", at: 100 },
            { role: "assistant", text: "Looking at the lockfile.", at: 1_000 },
            { role: "assistant", text: "The build passes again.", at: 2_000 },
          ],
        });
        for (const message of [excerpt.live, excerpt.snapshot, excerpt.replay]) {
          assert.equal(message?.role, "assistant");
          assert.equal(message?.text, "The build passes again.");
          assert.equal(message?.id, MessageId.make("message:excerpt:completed:2"));
        }
      }),
    );

    it.effect("shell excerpt: carries the question while the run waits on a runtime request", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "waiting",
          runStatus: "running",
          pendingRequest: true,
          messages: [{ role: "assistant", text: "Which database should I use?", at: 1_000 }],
        });
        for (const message of [excerpt.live, excerpt.snapshot, excerpt.replay]) {
          assert.equal(message?.text, "Which database should I use?");
        }
      }),
    );

    it.effect("shell excerpt: carries nothing while the run is still working", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "running",
          runStatus: "running",
          messages: [
            { role: "assistant", text: "Done with step one.", at: 1_000 },
            { role: "assistant", text: "Streaming the next", streaming: true, at: 2_000 },
          ],
        });
        assert.isNull(excerpt.live);
        assert.isNull(excerpt.snapshot);
        assert.isNull(excerpt.replay);
      }),
    );

    it.effect("shell excerpt: skips a message that is still streaming even on a settled run", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "streaming-tail",
          runStatus: "completed",
          messages: [
            { role: "assistant", text: "Finished message.", at: 1_000 },
            { role: "assistant", text: "Half a sen", streaming: true, at: 2_000 },
          ],
        });
        for (const message of [excerpt.live, excerpt.snapshot, excerpt.replay]) {
          assert.equal(message?.text, "Finished message.");
        }
      }),
    );

    it.effect("shell excerpt: caps the excerpt length", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "capped",
          runStatus: "completed",
          messages: [{ role: "assistant", text: "word ".repeat(2_000), at: 1_000 }],
        });
        for (const message of [excerpt.live, excerpt.snapshot, excerpt.replay]) {
          assert.equal(message?.text.length, ProjectionStore.SHELL_MESSAGE_EXCERPT_LIMIT);
          assert.isTrue("word ".repeat(2_000).startsWith(message?.text ?? "?"));
        }
      }),
    );

    it.effect("shell excerpt: only ever carries the assistant's words", () =>
      Effect.gen(function* () {
        const excerpt = yield* seedExcerptThread({
          suffix: "user-only",
          runStatus: "completed",
          messages: [
            { role: "user", text: "Please fix the build", at: 100 },
            { role: "assistant", text: "   ", at: 1_000 },
          ],
        });
        assert.isNull(excerpt.live);
        assert.isNull(excerpt.snapshot);
        assert.isNull(excerpt.replay);
      }),
    );

    it.effect(
      "listOtherThreadWorkspacePaths collects active, archived, scope, and live-session paths while excluding self, deleted, stopped, and shared sessions",
      () =>
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const selfThreadId = ThreadId.make("thread:ws-self");
          const worktreeThreadId = ThreadId.make("thread:ws-worktree");
          const archivedThreadId = ThreadId.make("thread:ws-archived");
          const rootThreadId = ThreadId.make("thread:ws-root");
          const deletedThreadId = ThreadId.make("thread:ws-deleted");

          const makeCreate = (options: {
            readonly suffix: string;
            readonly threadId: ThreadId;
            readonly projectId: ProjectId;
            readonly worktreePath: string | null;
            readonly archivedAt?: typeof now | null;
            readonly deletedAt?: typeof now | null;
          }) =>
            projectionStore.apply({
              id: EventId.make(`evt:ws:create:${options.suffix}`),
              type: "thread.created",
              threadId: options.threadId,
              occurredAt: now,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: options.threadId,
                projectId: options.projectId,
                title: options.threadId,
                providerInstanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: options.worktreePath === null ? null : "feature",
                worktreePath: options.worktreePath,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: options.threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: options.archivedAt ?? null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: options.deletedAt ?? null,
              },
            });

          yield* makeCreate({
            suffix: "self",
            threadId: selfThreadId,
            projectId: ProjectId.make("proj:self"),
            worktreePath: "/tmp/ws-self",
          });
          yield* makeCreate({
            suffix: "worktree",
            threadId: worktreeThreadId,
            projectId: ProjectId.make("proj:wt"),
            worktreePath: "/tmp/ws-worktree",
          });
          yield* makeCreate({
            suffix: "archived",
            threadId: archivedThreadId,
            projectId: ProjectId.make("proj:arch"),
            worktreePath: "/tmp/ws-archived",
            archivedAt: now,
          });
          yield* makeCreate({
            suffix: "root",
            threadId: rootThreadId,
            projectId: ProjectId.make("proj:root"),
            worktreePath: null,
          });
          yield* makeCreate({
            suffix: "deleted",
            threadId: deletedThreadId,
            projectId: ProjectId.make("proj:del"),
            worktreePath: "/tmp/ws-deleted",
            deletedAt: now,
          });

          yield* projectionStore.apply({
            id: EventId.make("evt:ws:scope"),
            type: "checkpoint-scope.created",
            threadId: worktreeThreadId,
            occurredAt: now,
            payload: {
              id: CheckpointScopeId.make("scope:ws:1"),
              threadId: worktreeThreadId,
              runId: null,
              nodeId: NodeId.make("node:ws:1"),
              parentScopeId: null,
              providerThreadId: null,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd: "/tmp/ws-scope-cwd",
              createdAt: now,
            },
          });

          // Running single-thread session -> MUST be included
          yield* projectionStore.apply({
            id: EventId.make("evt:ws:ps-running"),
            type: "provider-session.attached",
            threadId: worktreeThreadId,
            driver,
            occurredAt: now,
            payload: {
              id: ProviderSessionId.make("ps:ws:running"),
              driver,
              providerInstanceId,
              status: "running",
              cwd: "/tmp/ws-running-session",
              model: modelSelection.model,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                sessions: {
                  ...CodexProviderCapabilitiesV2.sessions,
                  supportsMultipleProviderThreadsPerSession: false,
                },
              },
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });

          // Stopped session -> MUST be excluded
          yield* projectionStore.apply({
            id: EventId.make("evt:ws:ps-stopped"),
            type: "provider-session.attached",
            threadId: worktreeThreadId,
            driver,
            occurredAt: now,
            payload: {
              id: ProviderSessionId.make("ps:ws:stopped"),
              driver,
              providerInstanceId,
              status: "stopped",
              cwd: "/tmp/ws-stopped-session",
              model: modelSelection.model,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                sessions: {
                  ...CodexProviderCapabilitiesV2.sessions,
                  supportsMultipleProviderThreadsPerSession: false,
                },
              },
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });

          // Shared multi-thread session -> MUST be excluded
          yield* projectionStore.apply({
            id: EventId.make("evt:ws:ps-shared"),
            type: "provider-session.attached",
            threadId: worktreeThreadId,
            driver,
            occurredAt: now,
            payload: {
              id: ProviderSessionId.make("ps:ws:shared"),
              driver,
              providerInstanceId,
              status: "running",
              cwd: "/tmp/ws-shared-session",
              model: modelSelection.model,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                sessions: {
                  ...CodexProviderCapabilitiesV2.sessions,
                  supportsMultipleProviderThreadsPerSession: true,
                },
              },
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });

          const listOther = projectionStore.listOtherThreadWorkspacePaths;
          assert.isDefined(listOther);
          const result = yield* listOther!(selfThreadId);
          assert.deepStrictEqual(
            result.paths.filter((candidate) => candidate.startsWith("/tmp/ws-")).sort(),
            [
              "/tmp/ws-archived",
              "/tmp/ws-running-session",
              "/tmp/ws-scope-cwd",
              "/tmp/ws-worktree",
            ],
          );
          assert.deepStrictEqual(
            result.rootProjectIds.filter((projectId) => projectId.startsWith("proj:")),
            [ProjectId.make("proj:root")],
          );
        }),
    );

    it.effect(
      "countThreads, listProjectThreadIds, and project-scoped getShellSnapshot match parity",
      () =>
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = yield* DateTime.now;
          const p1 = ProjectId.make("proj:wave11:a");
          const p2 = ProjectId.make("proj:wave11:b");
          const activeP1 = ThreadId.make("thread:wave11:active-p1");
          const archivedP1 = ThreadId.make("thread:wave11:archived-p1");
          const deletedP1 = ThreadId.make("thread:wave11:deleted-p1");
          const activeP2 = ThreadId.make("thread:wave11:active-p2");

          const createThread = (
            id: ThreadId,
            projectId: ProjectId,
            opts?: { archivedAt?: typeof now | null; deletedAt?: typeof now | null },
          ) =>
            projectionStore.apply({
              id: EventId.make(`evt:wave11:create:${id}`),
              type: "thread.created",
              threadId: id,
              occurredAt: now,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id,
                projectId,
                title: id,
                providerInstanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: id,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: opts?.archivedAt ?? null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: opts?.deletedAt ?? null,
              },
            });

          const countBefore = yield* projectionStore.countThreads();

          yield* createThread(activeP1, p1);
          yield* createThread(archivedP1, p1, { archivedAt: now });
          yield* createThread(deletedP1, p1, { deletedAt: now });
          yield* createThread(activeP2, p2);

          assert.strictEqual(yield* projectionStore.countThreads(), countBefore + 3);
          assert.deepStrictEqual(
            [...(yield* projectionStore.listProjectThreadIds(p1))].toSorted(),
            [activeP1, archivedP1].toSorted(),
          );
          assert.deepStrictEqual(yield* projectionStore.listProjectThreadIds(p2), [activeP2]);

          const p1All = yield* projectionStore.getShellSnapshot({ projectId: p1 });
          assert.deepStrictEqual(
            p1All.threads.map((t) => t.id),
            [activeP1],
          );
          assert.deepStrictEqual(
            p1All.archivedThreads.map((t) => t.id),
            [archivedP1],
          );

          const p1Active = yield* projectionStore.getShellSnapshot({
            location: "active",
            projectId: p1,
          });
          assert.deepStrictEqual(
            p1Active.threads.map((t) => t.id),
            [activeP1],
          );
          assert.deepStrictEqual(p1Active.archivedThreads, []);
        }),
    );

    it.effect(
      "getThreadShell reuses warm shellCache incrementally across updates and deletions",
      () =>
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
          const later = DateTime.makeUnsafe("2026-11-30T00:01:00.000Z");
          const projectId = ProjectId.make("project:shell-cache-get-thread");
          const t1 = ThreadId.make("thread:shell-cache-get-thread:1");
          const t2 = ThreadId.make("thread:shell-cache-get-thread:2");
          const providerInstanceId = ProviderInstanceId.make("codex");
          const modelSelection = {
            instanceId: providerInstanceId,
            model: "gpt-5.4",
          } as const;

          const mkPayload = (
            id: ThreadId,
            title: string,
            updatedAt: DateTime.Utc = now,
            deletedAt: DateTime.Utc | null = null,
          ) => ({
            createdBy: "user" as const,
            creationSource: "web" as const,
            id,
            projectId,
            title,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: id,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt,
          });

          yield* projectionStore.apply({
            id: EventId.make("evt:shell-cache:t1:create"),
            type: "thread.created",
            threadId: t1,
            occurredAt: now,
            payload: mkPayload(t1, "Thread One"),
          });
          yield* projectionStore.apply({
            id: EventId.make("evt:shell-cache:t2:create"),
            type: "thread.created",
            threadId: t2,
            occurredAt: now,
            payload: mkPayload(t2, "Thread Two"),
          });

          // Warm shellCache via getShellSnapshot.
          const warmSnapshot = yield* projectionStore.getShellSnapshot({ projectId });
          assert.deepStrictEqual(warmSnapshot.threads.map((t) => t.title).toSorted(), [
            "Thread One",
            "Thread Two",
          ]);

          // Clean warm hits for both threads.
          assert.strictEqual((yield* projectionStore.getThreadShell(t1))?.title, "Thread One");
          assert.strictEqual((yield* projectionStore.getThreadShell(t2))?.title, "Thread Two");

          // Update t1 and verify getThreadShell refreshes incrementally without breaking t2.
          yield* projectionStore.apply({
            id: EventId.make("evt:shell-cache:t1:update"),
            type: "thread.metadata-updated",
            threadId: t1,
            occurredAt: later,
            payload: mkPayload(t1, "Thread One Renamed", later),
          });
          assert.strictEqual(
            (yield* projectionStore.getThreadShell(t1))?.title,
            "Thread One Renamed",
          );
          assert.strictEqual((yield* projectionStore.getThreadShell(t2))?.title, "Thread Two");

          // Delete t1 and verify both getThreadShell and getShellSnapshot observe removal.
          yield* projectionStore.apply({
            id: EventId.make("evt:shell-cache:t1:delete"),
            type: "thread.deleted",
            threadId: t1,
            occurredAt: later,
            payload: mkPayload(t1, "Thread One Renamed", later, later),
          });
          assert.strictEqual(yield* projectionStore.getThreadShell(t1), null);
          const afterDelete = yield* projectionStore.getShellSnapshot({ projectId });
          assert.deepStrictEqual(
            afterDelete.threads.map((t) => t.id),
            [t2],
          );
        }),
    );

    it.effect(
      "updates activeProviderThreadId and updatedAt via SQL json_set in both columns and payload_json",
      () =>
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const projectId = ProjectId.make("project:json-set-test");
          const threadId = ThreadId.make("thread:json-set-test");
          const providerThreadId = ProviderThreadId.make("pt:json-set-test");
          const t0 = DateTime.makeUnsafe("2026-11-30T01:00:00.000Z");
          const t1 = DateTime.makeUnsafe("2026-11-30T01:05:00.000Z");
          const t2 = DateTime.makeUnsafe("2026-11-30T01:10:00.000Z");

          yield* projectionStore.apply({
            id: EventId.make("evt:json-set:thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: t0,
            payload: {
              createdBy: "user" as const,
              creationSource: "web" as const,
              id: threadId,
              projectId,
              title: "JSON Set Thread",
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: t0,
              updatedAt: t0,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });

          yield* projectionStore.apply({
            id: EventId.make("evt:json-set:provider-thread"),
            type: "provider-thread.updated",
            threadId,
            driver,
            occurredAt: t1,
            payload: {
              id: providerThreadId,
              driver,
              providerInstanceId,
              providerSessionId: ProviderSessionId.make("ps:json-set"),
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: t1,
              updatedAt: t1,
            },
          });

          const afterProviderThread = (yield* sql<{
            readonly active_provider_thread_id: string | null;
            readonly updated_at: string;
          }>`
            SELECT active_provider_thread_id, updated_at
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `)[0]!;
          assert.strictEqual(afterProviderThread.active_provider_thread_id, providerThreadId);
          assert.strictEqual(afterProviderThread.updated_at, "2026-11-30T01:05:00.000Z");
          const projAfterProviderThread = yield* projectionStore.getThreadProjection(threadId);
          assert.strictEqual(
            projAfterProviderThread?.thread.activeProviderThreadId,
            providerThreadId,
          );
          assert.strictEqual(
            DateTime.formatIso(projAfterProviderThread!.thread.updatedAt),
            "2026-11-30T01:05:00.000Z",
          );

          // Non-thread event touches updated_at and payload_json.$.updatedAt atomically.
          yield* projectionStore.apply({
            id: EventId.make("evt:json-set:turn-item"),
            type: "turn-item.updated",
            threadId,
            driver,
            occurredAt: t2,
            payload: {
              id: TurnItemId.make("item:json-set"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "echo ok",
              startedAt: t2,
              completedAt: t2,
              updatedAt: t2,
              type: "command_execution",
              input: "echo ok",
            },
          });

          const afterTurnItem = (yield* sql<{ readonly updated_at: string }>`
            SELECT updated_at
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `)[0]!;
          assert.strictEqual(afterTurnItem.updated_at, "2026-11-30T01:10:00.000Z");
          const projAfterTurnItem = yield* projectionStore.getThreadProjection(threadId);
          assert.strictEqual(
            DateTime.formatIso(projAfterTurnItem!.thread.updatedAt),
            "2026-11-30T01:10:00.000Z",
          );
          assert.strictEqual(projAfterTurnItem?.thread.activeProviderThreadId, providerThreadId);
        }),
    );

    it.effect(
      `batch-reads multiple thread shells and refreshes dirty threads in one pass (${driver})`,
      () =>
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const t0 = DateTime.makeUnsafe("2026-11-30T02:00:00.000Z");
          const t1 = DateTime.makeUnsafe("2026-11-30T02:05:00.000Z");
          const t2 = DateTime.makeUnsafe("2026-11-30T02:10:00.000Z");
          const projectId = ProjectId.make("project:batch-shells");
          const threadA = ThreadId.make("thread:batch-a");
          const threadB = ThreadId.make("thread:batch-b");
          const threadC = ThreadId.make("thread:batch-c");
          const missing = ThreadId.make("thread:batch-missing");

          const makeThread = (id: ThreadId, title: string, createdAt: DateTime.Utc) => ({
            createdBy: "user" as const,
            creationSource: "web" as const,
            id,
            projectId,
            title,
            modelSelection: {
              provider: "codex" as const,
              instanceId: ProviderInstanceId.make("codex-default"),
              model: "gpt-5.4",
            },
            providerInstanceId: ProviderInstanceId.make("codex-default"),
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: id,
            },
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          });

          for (const [id, title] of [
            [threadA, "Thread A"],
            [threadB, "Thread B"],
            [threadC, "Thread C"],
          ] as const) {
            yield* projectionStore.apply({
              id: EventId.make(`evt:batch:create:${id}`),
              type: "thread.created",
              threadId: id,
              driver,
              occurredAt: t0,
              payload: makeThread(id, title, t0),
            });
          }

          // Cold cache batch read (including duplicate and missing IDs).
          const cold = yield* projectionStore.getThreadShells([threadA, threadB, threadA, missing]);
          assert.strictEqual(cold.get(threadA)?.title, "Thread A");
          assert.strictEqual(cold.get(threadB)?.title, "Thread B");
          assert.strictEqual(cold.get(missing), null);
          assert.strictEqual((yield* projectionStore.getThreadShells([])).size, 0);

          // Warm shellCache via getShellSnapshot, then mutate multiple threads + delete one.
          const initialSnapshot = yield* projectionStore.getShellSnapshot({ projectId });
          assert.strictEqual(initialSnapshot.threads.length, 3);

          yield* projectionStore.apply({
            id: EventId.make("evt:batch:rename:a"),
            type: "thread.metadata-updated",
            threadId: threadA,
            driver,
            occurredAt: t1,
            payload: makeThread(threadA, "Thread A Updated", t1),
          });
          yield* projectionStore.apply({
            id: EventId.make("evt:batch:rename:b"),
            type: "thread.metadata-updated",
            threadId: threadB,
            driver,
            occurredAt: t1,
            payload: makeThread(threadB, "Thread B Updated", t1),
          });
          yield* projectionStore.apply({
            id: EventId.make("evt:batch:delete:c"),
            type: "thread.deleted",
            threadId: threadC,
            driver,
            occurredAt: t2,
            payload: {
              ...makeThread(threadC, "Thread C", t0),
              updatedAt: t2,
              deletedAt: t2,
            },
          });

          // Warm cache batch read triggers batched tryRefreshShellCacheIncremental.
          const warm = yield* projectionStore.getThreadShells([threadA, threadB, threadC, missing]);
          assert.strictEqual(warm.get(threadA)?.title, "Thread A Updated");
          assert.strictEqual(warm.get(threadB)?.title, "Thread B Updated");
          assert.strictEqual(warm.get(threadC), null);
          assert.strictEqual(warm.get(missing), null);

          const updatedSnapshot = yield* projectionStore.getShellSnapshot({ projectId });
          assert.deepStrictEqual(
            updatedSnapshot.threads.map((shell) => [shell.id, shell.title]),
            [
              [threadA, "Thread A Updated"],
              [threadB, "Thread B Updated"],
            ],
          );
        }),
    );
  }
});

const runSubagentResultsRecoveryScenario = Effect.fn("runSubagentResultsRecoveryScenario")(
  function* (prefix: string) {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const t0 = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-12-01T00:01:00.000Z");
    const t2 = DateTime.makeUnsafe("2026-12-01T00:02:00.000Z");
    const projectId = ProjectId.make(`project:${prefix}`);

    const parentThreadId = ThreadId.make(`thread:${prefix}:parent`);
    const nonSubagentThreadId = ThreadId.make(`thread:${prefix}:standalone`);
    const pendingInitialId = ThreadId.make(`thread:${prefix}:pending-initial`);
    const pendingFollowupId = ThreadId.make(`thread:${prefix}:pending-followup`);
    const settledInitialId = ThreadId.make(`thread:${prefix}:settled-initial`);
    const settledFollowupId = ThreadId.make(`thread:${prefix}:settled-followup`);
    const runningSubagentId = ThreadId.make(`thread:${prefix}:running`);
    const deletedSubagentId = ThreadId.make(`thread:${prefix}:deleted`);

    let eventCounter = 0;
    const nextEventId = (label: string) =>
      EventId.make(`event:${prefix}:${++eventCounter}:${label}`);

    const createThread = (
      threadId: ThreadId,
      opts?: {
        readonly parent?: ThreadId;
        readonly forkedFromNode?: boolean;
        readonly updatedAt?: DateTime.Utc;
        readonly deletedAt?: DateTime.Utc | null;
      },
    ) =>
      projectionStore.apply({
        id: nextEventId(`thread:${threadId}`),
        type: "thread.created",
        threadId,
        driver,
        occurredAt: opts?.updatedAt ?? t0,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: threadId,
          modelSelection,
          providerInstanceId,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: opts?.parent
            ? {
                parentThreadId: opts.parent,
                relationshipToParent: "subagent",
                rootThreadId: opts.parent,
              }
            : {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
          forkedFrom: opts?.forkedFromNode
            ? { type: "node", nodeId: NodeId.make(`node:${threadId}:fork`) }
            : null,
          createdAt: t0,
          updatedAt: opts?.updatedAt ?? t0,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: opts?.deletedAt ?? null,
        },
      });

    const createRun = (
      threadId: ThreadId,
      runId: RunId,
      ordinal: number,
      status: "running" | "completed" | "failed",
    ) =>
      projectionStore.apply({
        id: nextEventId(`run:${runId}`),
        type: "run.created",
        threadId,
        runId,
        providerInstanceId,
        occurredAt: t0,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:${runId}:user`),
          rootNodeId: NodeId.make(`node:${runId}:root`),
          activeAttemptId: null,
          status,
          requestedAt: t0,
          startedAt: t0,
          completedAt: status === "running" ? null : t1,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

    const createSubagentResultTransfer = (
      transferId: ContextTransferId,
      sourceThreadId: ThreadId,
      sourceRunId?: RunId,
    ) =>
      projectionStore.apply({
        id: nextEventId(`transfer:${transferId}`),
        type: "context-transfer.created",
        threadId: parentThreadId,
        occurredAt: t1,
        payload: {
          id: transferId,
          type: "subagent_result",
          sourceThreadId,
          targetThreadId: parentThreadId,
          sourcePoint:
            sourceRunId === undefined
              ? { threadId: sourceThreadId }
              : { threadId: sourceThreadId, runId: sourceRunId },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status: "pending",
          resolution: null,
          createdBy: "system",
          error: null,
          createdAt: t1,
          updatedAt: t1,
          consumedAt: null,
        },
      });

    const createDelegatedFollowupMessage = (
      threadId: ThreadId,
      runId: RunId,
      messageId: MessageId,
    ) =>
      projectionStore.apply({
        id: nextEventId(`msg:${messageId}`),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: t1,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: messageId,
          threadId,
          runId,
          nodeId: null,
          role: "user",
          text: "Follow up on the earlier result",
          attachments: [],
          streaming: false,
          createdAt: t1,
          updatedAt: t1,
          delegatedFollowup: {
            parentRunId: RunId.make(`run:${prefix}:parent:1`),
            taskId: NodeId.make(`node:${threadId}:task`),
          },
        },
      });

    // Non-subagent threads with completed runs must be excluded.
    yield* createThread(parentThreadId);
    yield* createRun(parentThreadId, RunId.make(`run:${prefix}:parent:1`), 1, "completed");
    yield* createThread(nonSubagentThreadId);
    yield* createRun(nonSubagentThreadId, RunId.make(`run:${prefix}:standalone:1`), 1, "completed");

    // 1. Pending initial subagent result (terminal latest run, no transfer) -> included.
    yield* createThread(pendingInitialId, {
      parent: parentThreadId,
      forkedFromNode: true,
      updatedAt: t1,
    });
    const pendingInitialRunId = RunId.make(`run:${prefix}:pending-initial:1`);
    yield* createRun(pendingInitialId, pendingInitialRunId, 1, "completed");

    // 2. Pending delegated followup result (initial transfer exists, second completed run has
    // delegatedFollowup message with no matching sourcePoint.runId transfer) -> included.
    yield* createThread(pendingFollowupId, {
      parent: parentThreadId,
      forkedFromNode: true,
      updatedAt: t2,
    });
    const pendingFollowupRun1 = RunId.make(`run:${prefix}:pending-followup:1`);
    const pendingFollowupRun2 = RunId.make(`run:${prefix}:pending-followup:2`);
    yield* createRun(pendingFollowupId, pendingFollowupRun1, 1, "completed");
    yield* createSubagentResultTransfer(
      ContextTransferId.make(`transfer:${prefix}:pending-followup:1`),
      pendingFollowupId,
      pendingFollowupRun1,
    );
    yield* createRun(pendingFollowupId, pendingFollowupRun2, 2, "failed");
    yield* createDelegatedFollowupMessage(
      pendingFollowupId,
      pendingFollowupRun2,
      MessageId.make(`msg:${prefix}:pending-followup:2`),
    );

    // 3. Settled initial subagent -> excluded.
    yield* createThread(settledInitialId, {
      parent: parentThreadId,
      forkedFromNode: true,
    });
    const settledInitialRun1 = RunId.make(`run:${prefix}:settled-initial:1`);
    yield* createRun(settledInitialId, settledInitialRun1, 1, "completed");
    yield* createSubagentResultTransfer(
      ContextTransferId.make(`transfer:${prefix}:settled-initial:1`),
      settledInitialId,
      settledInitialRun1,
    );

    // 4. Settled delegated followup subagent -> excluded.
    yield* createThread(settledFollowupId, {
      parent: parentThreadId,
      forkedFromNode: true,
    });
    const settledFollowupRun1 = RunId.make(`run:${prefix}:settled-followup:1`);
    const settledFollowupRun2 = RunId.make(`run:${prefix}:settled-followup:2`);
    yield* createRun(settledFollowupId, settledFollowupRun1, 1, "completed");
    yield* createSubagentResultTransfer(
      ContextTransferId.make(`transfer:${prefix}:settled-followup:1`),
      settledFollowupId,
      settledFollowupRun1,
    );
    yield* createRun(settledFollowupId, settledFollowupRun2, 2, "completed");
    yield* createDelegatedFollowupMessage(
      settledFollowupId,
      settledFollowupRun2,
      MessageId.make(`msg:${prefix}:settled-followup:2`),
    );
    yield* createSubagentResultTransfer(
      ContextTransferId.make(`transfer:${prefix}:settled-followup:2`),
      settledFollowupId,
      settledFollowupRun2,
    );

    // 5. Subagent with active latest run -> excluded.
    yield* createThread(runningSubagentId, {
      parent: parentThreadId,
      forkedFromNode: true,
    });
    yield* createRun(runningSubagentId, RunId.make(`run:${prefix}:running:1`), 1, "completed");
    yield* createRun(runningSubagentId, RunId.make(`run:${prefix}:running:2`), 2, "running");

    // 6. Soft-deleted subagent -> excluded.
    yield* createThread(deletedSubagentId, {
      parent: parentThreadId,
      forkedFromNode: true,
      deletedAt: t1,
    });
    yield* createRun(deletedSubagentId, RunId.make(`run:${prefix}:deleted:1`), 1, "completed");

    const beforeSettle = yield* projectionStore.getRecoveryThreadIds("subagent-results");
    assert.deepStrictEqual(beforeSettle, [pendingInitialId, pendingFollowupId]);

    // Settling both pending subagents removes them immediately.
    yield* createSubagentResultTransfer(
      ContextTransferId.make(`transfer:${prefix}:pending-initial:1`),
      pendingInitialId,
      pendingInitialRunId,
    );
    assert.deepStrictEqual(yield* projectionStore.getRecoveryThreadIds("subagent-results"), [
      pendingFollowupId,
    ]);

    yield* createSubagentResultTransfer(
      ContextTransferId.make(`transfer:${prefix}:pending-followup:2`),
      pendingFollowupId,
      pendingFollowupRun2,
    );
    assert.deepStrictEqual(yield* projectionStore.getRecoveryThreadIds("subagent-results"), []);
  },
);

it.effect("memory and SQLite getRecoveryThreadIds('subagent-results') maintain exact parity", () =>
  Effect.gen(function* () {
    yield* runSubagentResultsRecoveryScenario("memory-subagent-results").pipe(
      Effect.provide(ProjectionStore.layerMemory),
    );
    yield* runSubagentResultsRecoveryScenario("sqlite-subagent-results").pipe(
      Effect.provide(TestLayer),
    );
  }),
);

it.effect(
  "SQLite getRecoveryThreadIds('subagent-results') avoids full-table SCAN child on projection threads",
  () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      const projectId = ProjectId.make("project:subagent-plan");
      const parentThreadId = ThreadId.make("thread:subagent-plan:parent");
      const childThreadId = ThreadId.make("thread:subagent-plan:child");

      yield* projectionStore.apply({
        id: EventId.make("event:subagent-plan:parent"),
        type: "thread.created",
        threadId: parentThreadId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: parentThreadId,
          projectId,
          title: "Parent",
          modelSelection,
          providerInstanceId,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: parentThreadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:subagent-plan:child"),
        type: "thread.created",
        threadId: childThreadId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: childThreadId,
          projectId,
          title: "Child",
          modelSelection,
          providerInstanceId,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
          forkedFrom: { type: "node", nodeId: NodeId.make("node:subagent-plan:fork") },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:subagent-plan:run"),
        type: "run.created",
        threadId: childThreadId,
        runId: RunId.make("run:subagent-plan:1"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: RunId.make("run:subagent-plan:1"),
          threadId: childThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg:subagent-plan:1"),
          rootNodeId: NodeId.make("node:subagent-plan:root"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });

      const recovered = yield* projectionStore
        .getRecoveryThreadIds("subagent-results")
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));
      assert.deepStrictEqual(recovered, [childThreadId]);

      const recoveryQuery = queries.find(([query]) =>
        query.includes("orchestration_v2_projection_pending_subagent_results"),
      );
      assert.isDefined(recoveryQuery);

      const assertIndexedPlan = Effect.gen(function* () {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${recoveryQuery![0]}`,
          recoveryQuery![1],
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.match(
          details,
          /SCAN pending/,
          `Expected pending lookup table to drive join, got:\n${details}`,
        );
        assert.match(
          details,
          /SEARCH t USING INDEX sqlite_autoindex_orchestration_v2_projection_threads_1 \(thread_id=\?\)/,
          `Expected PK seek on orchestration_v2_projection_threads, got:\n${details}`,
        );
        assert.ok(
          !/\bSCAN (?:child|t|orchestration_v2_projection_threads)\b/.test(details),
          `Unexpected full-table scan in query plan:\n${details}`,
        );
      });

      // Verify both without sqlite_stat1 (production default) and after ANALYZE.
      yield* assertIndexedPlan;
      yield* sql`ANALYZE`;
      yield* assertIndexedPlan;
    }).pipe(Effect.provide(TestLayer)),
);

const runRestartStoppedRecoveryScenario = Effect.fn("runRestartStoppedRecoveryScenario")(function* (
  prefix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const t0 = DateTime.makeUnsafe("2026-12-12T00:00:00.000Z");
  const t1 = DateTime.makeUnsafe("2026-12-12T00:01:00.000Z");
  const t2 = DateTime.makeUnsafe("2026-12-12T00:02:00.000Z");
  const projectId = ProjectId.make(`project:${prefix}`);

  const eligibleFirstId = ThreadId.make(`thread:${prefix}:eligible-first`);
  const eligibleWithQueuedLaterId = ThreadId.make(`thread:${prefix}:eligible-queued-later`);
  const manualInterruptId = ThreadId.make(`thread:${prefix}:manual-interrupt`);
  const resumedLaterId = ThreadId.make(`thread:${prefix}:resumed-later`);
  const archivedId = ThreadId.make(`thread:${prefix}:archived`);
  const deletedId = ThreadId.make(`thread:${prefix}:deleted`);

  let seq = 0;
  const nextEventId = (label: string) => EventId.make(`event:${prefix}:${++seq}:${label}`);

  const createThread = (
    threadId: ThreadId,
    opts?: {
      readonly updatedAt?: DateTime.Utc;
      readonly archivedAt?: DateTime.Utc | null;
      readonly deletedAt?: DateTime.Utc | null;
    },
  ) =>
    projectionStore.apply({
      id: nextEventId(`thread:${threadId}`),
      type: "thread.created",
      threadId,
      driver,
      occurredAt: t0,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: `Thread ${threadId}`,
        modelSelection,
        providerInstanceId,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: t0,
        updatedAt: opts?.updatedAt ?? t0,
        archivedAt: opts?.archivedAt ?? null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: opts?.deletedAt ?? null,
      },
    });

  const createRun = (
    threadId: ThreadId,
    runId: RunId,
    ordinal: number,
    status: "queued" | "running" | "completed" | "interrupted",
    occurredAt: DateTime.Utc = t0,
  ) =>
    projectionStore.apply({
      id: nextEventId(`run:${runId}`),
      type: "run.created",
      threadId,
      runId,
      providerInstanceId,
      occurredAt,
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${runId}:user`),
        rootNodeId: NodeId.make(`node:${runId}:root`),
        activeAttemptId: null,
        status,
        requestedAt: t0,
        startedAt: status === "queued" ? null : t0,
        completedAt: status === "running" || status === "queued" ? null : t1,
        checkpointId: null,
        contextHandoffId: null,
      },
    });

  const createInterruptRequest = (threadId: ThreadId, runId: RunId, forServerRestart: boolean) =>
    projectionStore.apply({
      id: nextEventId(`interrupt:${runId}`),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId: NodeId.make(`node:${runId}:root`),
      driver,
      occurredAt: t1,
      payload: {
        id: TurnItemId.make(`item:${runId}:interrupt-req`),
        threadId,
        runId,
        nodeId: NodeId.make(`node:${runId}:root`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "run_interrupt_request",
        message: forServerRestart ? "Stopping for restart" : "Stopping",
        startedAt: t1,
        completedAt: t1,
        updatedAt: t1,
        type: "run_interrupt_request",
        ...(forServerRestart ? { forServerRestart: true } : {}),
      },
    });

  // 1. Eligible restart-stopped thread (latest non-queued run is interrupted for server restart).
  yield* createThread(eligibleFirstId, { updatedAt: t1 });
  const eligibleFirstRun = RunId.make(`run:${prefix}:eligible-first:1`);
  yield* createRun(eligibleFirstId, eligibleFirstRun, 1, "interrupted");
  yield* createInterruptRequest(eligibleFirstId, eligibleFirstRun, true);

  // 2. Eligible restart-stopped thread with only a later queued run -> still eligible.
  yield* createThread(eligibleWithQueuedLaterId, { updatedAt: t2 });
  const eligibleQueuedRun1 = RunId.make(`run:${prefix}:eligible-queued:1`);
  yield* createRun(eligibleWithQueuedLaterId, eligibleQueuedRun1, 1, "interrupted");
  yield* createInterruptRequest(eligibleWithQueuedLaterId, eligibleQueuedRun1, true);
  yield* createRun(
    eligibleWithQueuedLaterId,
    RunId.make(`run:${prefix}:eligible-queued:2`),
    2,
    "queued",
    t2,
  );

  // 3. Interrupted manually (forServerRestart absent) -> excluded.
  yield* createThread(manualInterruptId, { updatedAt: t1 });
  const manualRun = RunId.make(`run:${prefix}:manual:1`);
  yield* createRun(manualInterruptId, manualRun, 1, "interrupted");
  yield* createInterruptRequest(manualInterruptId, manualRun, false);

  // 4. Restart-stopped run superseded by later non-queued run -> excluded.
  yield* createThread(resumedLaterId, { updatedAt: t1 });
  const resumedRun1 = RunId.make(`run:${prefix}:resumed:1`);
  yield* createRun(resumedLaterId, resumedRun1, 1, "interrupted");
  yield* createInterruptRequest(resumedLaterId, resumedRun1, true);
  yield* createRun(resumedLaterId, RunId.make(`run:${prefix}:resumed:2`), 2, "completed");

  // 5. Archived thread -> excluded.
  yield* createThread(archivedId, { updatedAt: t0, archivedAt: t1 });
  const archivedRun = RunId.make(`run:${prefix}:archived:1`);
  yield* createRun(archivedId, archivedRun, 1, "interrupted");
  yield* createInterruptRequest(archivedId, archivedRun, true);

  // 6. Soft-deleted thread -> excluded.
  yield* createThread(deletedId, { updatedAt: t0, deletedAt: t1 });
  const deletedRun = RunId.make(`run:${prefix}:deleted:1`);
  yield* createRun(deletedId, deletedRun, 1, "interrupted");
  yield* createInterruptRequest(deletedId, deletedRun, true);

  assert.deepStrictEqual(yield* projectionStore.getRecoveryThreadIds("restart-stopped"), [
    eligibleFirstId,
    eligibleWithQueuedLaterId,
  ]);
});

it.effect("memory and SQLite getRecoveryThreadIds('restart-stopped') maintain exact parity", () =>
  Effect.gen(function* () {
    yield* runRestartStoppedRecoveryScenario("memory-restart-stopped").pipe(
      Effect.provide(ProjectionStore.layerMemory),
    );
    yield* runRestartStoppedRecoveryScenario("sqlite-restart-stopped").pipe(
      Effect.provide(TestLayer),
    );
  }),
);

it.effect(
  "SQLite getRecoveryThreadIds('restart-stopped') uses partial covering indexes without scanning runs or threads",
  () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-12-12T00:00:00.000Z");
      const projectId = ProjectId.make("project:restart-plan");
      const threadId = ThreadId.make("thread:restart-plan:1");
      const runId = RunId.make("run:restart-plan:1");
      const rootNodeId = NodeId.make("node:restart-plan:root");

      yield* projectionStore.apply({
        id: EventId.make("event:restart-plan:thread"),
        type: "thread.created",
        threadId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Restart Plan",
          modelSelection,
          providerInstanceId,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:restart-plan:run"),
        type: "run.created",
        threadId,
        runId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg:restart-plan:1"),
          rootNodeId,
          activeAttemptId: null,
          status: "interrupted",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:restart-plan:interrupt"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:restart-plan:interrupt"),
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "run_interrupt_request",
          message: "Stopping for restart",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_request",
          forServerRestart: true,
        },
      });

      // Seed non-matching background threads/runs so SQLite's ANALYZE cardinality stats
      // reflect realistic non-degenerate tables instead of 1-row table scans.
      for (let i = 0; i < 20; i += 1) {
        const bgThreadId = ThreadId.make(`thread:restart-plan:bg-${i}`);
        const bgRunId = RunId.make(`run:restart-plan:bg-${i}`);
        const bgNodeId = NodeId.make(`node:restart-plan:bg-${i}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:restart-plan:bg-thread-${i}`),
          type: "thread.created",
          threadId: bgThreadId,
          driver,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: bgThreadId,
            projectId,
            title: `Background ${i}`,
            modelSelection,
            providerInstanceId,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: bgThreadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:restart-plan:bg-run-${i}`),
          type: "run.created",
          threadId: bgThreadId,
          runId: bgRunId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: bgRunId,
            threadId: bgThreadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:restart-plan:bg-${i}`),
            rootNodeId: bgNodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
      }

      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });

      const recovered = yield* projectionStore
        .getRecoveryThreadIds("restart-stopped")
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));
      assert.deepStrictEqual(recovered, [threadId]);

      const recoveryQuery = queries.find(([query]) => query.includes("restart_threads"));
      assert.isDefined(recoveryQuery);

      const assertIndexedPlan = Effect.gen(function* () {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${recoveryQuery![0]}`,
          recoveryQuery![1],
        );
        const details = plan.map((row) => row.detail).join("\n");
        assert.isTrue(
          details.includes(
            "USING COVERING INDEX orchestration_v2_projection_runs_interrupted_recovery_idx",
          ),
          `Expected interrupted partial covering index, got:\n${details}`,
        );
        assert.match(
          details,
          /USING (?:COVERING )?INDEX orchestration_v2_projection_turn_items_restart_interrupt_idx/,
          `Expected restart interrupt partial index, got:\n${details}`,
        );
        assert.match(
          details,
          /SEARCH t USING INDEX sqlite_autoindex_orchestration_v2_projection_threads_1 \(thread_id=\?\)/,
          `Expected PK seek on orchestration_v2_projection_threads, got:\n${details}`,
        );
        assert.ok(
          !/\bSCAN run\b(?! USING COVERING INDEX orchestration_v2_projection_runs_interrupted_recovery_idx)/.test(
            details,
          ),
          `Unexpected full-table scan on orchestration_v2_projection_runs:\n${details}`,
        );
        assert.match(
          details,
          /SEARCH later USING (?:COVERING )?INDEX /,
          `Expected index seek on later runs, got:\n${details}`,
        );
        assert.ok(
          !/\bSCAN (?:later|t|orchestration_v2_projection_threads)\b/.test(details),
          `Unexpected full-table scan on later runs or orchestration_v2_projection_threads:\n${details}`,
        );
      });

      // Verify both without sqlite_stat1 (production default) and after ANALYZE.
      yield* assertIndexedPlan;
      yield* sql`ANALYZE`;
      yield* assertIndexedPlan;
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "serves getShellSnapshot active and archive queries from thread_item_counts and archived_at partial indexes",
  () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:shell-item-counts-plan");

      const activeThreadId = ThreadId.make("thread:shell-item-counts:active");
      const archivedThreadId = ThreadId.make("thread:shell-item-counts:archived");
      const activeRunId = RunId.make("run:shell-item-counts:active:1");
      const rollbackRunId = RunId.make("run:shell-item-counts:active:2");
      const archivedRunId = RunId.make("run:shell-item-counts:archived:1");

      const createThread = (
        id: ThreadId,
        archivedAt: DateTime.Utc | null,
        updatedAt: DateTime.Utc,
      ) =>
        projectionStore.apply({
          id: EventId.make(`event:shell-counts:thread:${id}`),
          type: "thread.created",
          threadId: id,
          driver,
          occurredAt: updatedAt,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id,
            projectId,
            title: `Thread ${id}`,
            modelSelection,
            providerInstanceId,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdAt: updatedAt,
            updatedAt,
            archivedAt,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });

      const createRun = (
        threadId: ThreadId,
        runId: RunId,
        ordinal: number,
        status: "completed" | "rolled_back",
      ) =>
        projectionStore.apply({
          id: EventId.make(`event:shell-counts:run:${runId}:${status}`),
          type: status === "rolled_back" ? "run.updated" : "run.created",
          threadId,
          runId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:shell-counts:${runId}`),
            rootNodeId: NodeId.make(`node:shell-counts:${runId}`),
            activeAttemptId: null,
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

      const createItem = (
        threadId: ThreadId,
        turnItemId: TurnItemId,
        runId: RunId | null,
        ordinal: number,
      ) =>
        projectionStore.apply({
          id: EventId.make(`event:shell-counts:item:${turnItemId}`),
          type: "turn-item.updated",
          threadId,
          ...(runId === null ? {} : { runId }),
          occurredAt: now,
          payload: {
            id: turnItemId,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`msg:item:${turnItemId}`),
            text: "hello",
            streaming: false,
          },
        });

      yield* createThread(activeThreadId, null, now);
      yield* createThread(archivedThreadId, now, now);
      yield* createRun(activeThreadId, activeRunId, 1, "completed");
      yield* createRun(activeThreadId, rollbackRunId, 2, "completed");
      yield* createRun(archivedThreadId, archivedRunId, 1, "completed");

      yield* createItem(activeThreadId, TurnItemId.make("item:shell-counts:a1"), activeRunId, 1);
      yield* createItem(activeThreadId, TurnItemId.make("item:shell-counts:a2"), rollbackRunId, 2);
      yield* createItem(activeThreadId, TurnItemId.make("item:shell-counts:a3"), null, 3);
      yield* createItem(
        archivedThreadId,
        TurnItemId.make("item:shell-counts:z1"),
        archivedRunId,
        1,
      );

      // Seed background active and archived threads for realistic ANALYZE stats.
      for (let i = 0; i < 20; i += 1) {
        const ts = DateTime.add(now, { seconds: i + 1 });
        yield* createThread(ThreadId.make(`thread:shell-item-counts:bg-active-${i}`), null, ts);
        yield* createThread(ThreadId.make(`thread:shell-item-counts:bg-archive-${i}`), ts, ts);
      }

      // Transition rollbackRunId -> rolled_back and verify itemCount drops from 3 to 2.
      const beforeRollback = yield* projectionStore.getThreadShell(activeThreadId);
      assert.equal(beforeRollback?.itemCount, 3);
      yield* createRun(activeThreadId, rollbackRunId, 2, "rolled_back");
      const afterRollback = yield* projectionStore.getThreadShell(activeThreadId);
      assert.equal(afterRollback?.itemCount, 2);

      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });

      const activeSnapshot = yield* projectionStore
        .getShellSnapshot({ location: "active" })
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));
      const archiveSnapshot = yield* projectionStore
        .getShellSnapshot({ location: "archive" })
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));

      const activeRow = activeSnapshot.threads.find((thread) => thread.id === activeThreadId);
      const archivedRow = archiveSnapshot.archivedThreads.find(
        (thread) => thread.id === archivedThreadId,
      );
      assert.equal(activeRow?.itemCount, 2);
      assert.equal(archivedRow?.itemCount, 1);
      assert.equal(activeSnapshot.archivedThreads.length, 0);
      assert.equal(archiveSnapshot.threads.length, 0);
      assert.isUndefined(activeSnapshot.threads.find((thread) => thread.id === archivedThreadId));
      assert.isUndefined(
        archiveSnapshot.archivedThreads.find((thread) => thread.id === activeThreadId),
      );

      const shellQuery = queries.find(
        ([query]) =>
          query.includes("FROM orchestration_v2_projection_threads t") &&
          query.includes("orchestration_v2_projection_thread_item_counts"),
      );
      assert.isDefined(shellQuery);

      const assertShellPlans = Effect.gen(function* () {
        const coldPlan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${shellQuery![0]}`,
          shellQuery![1],
        );
        const coldDetails = coldPlan.map((row) => row.detail).join("\n");
        assert.isTrue(
          coldDetails.includes("SEARCH item_counts USING PRIMARY KEY (thread_id=?)"),
          `Expected thread_item_counts PK lookup in cold shell query, got:\n${coldDetails}`,
        );
        assert.isFalse(
          coldDetails.includes("orchestration_v2_projection_turn_items_thread_run_idx") ||
            /\b(?:SCAN|SEARCH) i\b/.test(coldDetails),
          `Unexpected turn_items count scan in cold shell plan:\n${coldDetails}`,
        );

        // Also check the location = "active" predicate (t.archived_at IS NULL) uses the partial index.
        const activeSql = shellQuery![0].replace(
          "WHERE t.deleted_at IS NULL",
          "WHERE t.deleted_at IS NULL AND t.archived_at IS NULL",
        );
        const activePlan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${activeSql}`,
          shellQuery![1],
        );
        const activeDetails = activePlan.map((row) => row.detail).join("\n");
        assert.isTrue(
          activeDetails.includes("orchestration_v2_projection_threads_search_active_idx"),
          `Expected active partial index, got:\n${activeDetails}`,
        );
        assert.isTrue(
          activeDetails.includes("SEARCH item_counts USING PRIMARY KEY (thread_id=?)"),
          `Expected thread_item_counts PK lookup, got:\n${activeDetails}`,
        );
        assert.isFalse(
          activeDetails.includes("orchestration_v2_projection_turn_items_thread_run_idx") ||
            /\b(?:SCAN|SEARCH) i\b/.test(activeDetails),
          `Unexpected turn_items count scan in active shell plan:\n${activeDetails}`,
        );
      });

      yield* assertShellPlans;
      yield* sql`ANALYZE`;
      yield* assertShellPlans;
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "persists thread.pull-request-synced UPSERTs when two repositories share the same PR number",
  () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const linkedAt = DateTime.formatIso(now);
      const projectId = ProjectId.make("project:multi-repo-pr-collision");
      const threadId = ThreadId.make("thread:multi-repo-pr-collision");

      const basePayload = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Multi-Repo PR Collision",
        modelSelection,
        providerInstanceId,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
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
      };

      yield* projectionStore.apply({
        id: EventId.make("event:multi-repo-pr-collision:created"),
        type: "thread.created",
        threadId,
        driver,
        occurredAt: now,
        payload: {
          ...basePayload,
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo-a",
              number: 1719,
              url: "https://github.com/org/repo-a/pull/1719",
              source: "manual",
              linkedAt,
              snapshot: null,
              stack: null,
            },
          ],
        },
      });

      const updatedAt = DateTime.add(now, { seconds: 5 });
      yield* projectionStore.apply({
        id: EventId.make("event:multi-repo-pr-collision:synced"),
        type: "thread.pull-request-synced",
        threadId,
        driver,
        occurredAt: updatedAt,
        payload: {
          ...basePayload,
          updatedAt,
          pullRequests: [
            {
              host: "github.com",
              repository: "org/repo-a",
              number: 1719,
              url: "https://github.com/org/repo-a/pull/1719",
              source: "manual",
              linkedAt,
              snapshot: null,
              stack: null,
            },
            {
              host: "github.com",
              repository: "org/repo-b",
              number: 1719,
              url: "https://github.com/org/repo-b/pull/1719",
              source: "created",
              linkedAt: DateTime.formatIso(updatedAt),
              snapshot: null,
              stack: null,
            },
          ],
        },
      });

      const indexRows = yield* sql<{ readonly number: number; readonly thread_id: string }>`
        SELECT number, thread_id
        FROM orchestration_v2_projection_thread_pull_request_numbers
        WHERE thread_id = ${threadId}
        ORDER BY number ASC, thread_id ASC
      `;
      assert.deepStrictEqual(indexRows, [{ number: 1719, thread_id: threadId }]);
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "uses partial index and preserves MIN(ordinal) for unbounded messageOrdinals reads alongside non-message turn items",
  () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:unbounded-message-ordinals");
      const threadId = ThreadId.make("thread:unbounded-message-ordinals");
      const otherThreadId = ThreadId.make("thread:unbounded-message-ordinals-other");
      const run1Id = RunId.make("run:unbounded-message-ordinals:1");
      const run2Id = RunId.make("run:unbounded-message-ordinals:2");
      const msg1Id = MessageId.make("message:unbounded-message-ordinals:1");
      const msg2Id = MessageId.make("message:unbounded-message-ordinals:2");
      const msg3Id = MessageId.make("message:unbounded-message-ordinals:3");
      const otherMsgId = MessageId.make("message:unbounded-message-ordinals:other");
      const scopeId = CheckpointScopeId.make("scope:unbounded-message-ordinals");

      const createThread = (id: ThreadId) =>
        projectionStore.apply({
          id: EventId.make(`event:thread:${id}`),
          type: "thread.created",
          threadId: id,
          driver,
          occurredAt: now,
          payload: {
            id,
            projectId,
            title: "Unbounded Message Ordinals",
            modelSelection,
            providerInstanceId,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });

      yield* createThread(threadId);
      yield* createThread(otherThreadId);

      // Deliberately invert createdAt order (msg3 < msg2 < msg1) relative to MIN(ordinal)
      // order (msg1=10 < msg2=20 < msg3=30) and MAX(ordinal) order (msg3=30 < msg1=40 < msg2=60).
      const putMessage = (
        targetThreadId: ThreadId,
        id: MessageId,
        runId: RunId | null,
        role: "user" | "assistant",
        offsetSeconds: number,
      ) => {
        const ts = DateTime.add(now, { seconds: offsetSeconds });
        return projectionStore.apply({
          id: EventId.make(`event:msg:${id}`),
          type: "message.updated",
          threadId: targetThreadId,
          ...(runId === null ? {} : { runId }),
          driver,
          occurredAt: ts,
          payload: {
            id,
            threadId: targetThreadId,
            runId,
            nodeId: null,
            role,
            text: `Body for ${id}`,
            attachments: [],
            streaming: false,
            createdBy: role === "user" ? ("user" as const) : ("agent" as const),
            creationSource: role === "user" ? ("web" as const) : ("provider" as const),
            createdAt: ts,
            updatedAt: ts,
          },
        });
      };

      yield* putMessage(threadId, msg3Id, run2Id, "user", 1);
      yield* putMessage(threadId, msg2Id, run1Id, "assistant", 2);
      yield* putMessage(threadId, msg1Id, run1Id, "user", 3);
      yield* putMessage(otherThreadId, otherMsgId, null, "user", 1);

      const baseItem = (
        targetThreadId: ThreadId,
        id: string,
        runId: RunId | null,
        ordinal: number,
      ) => ({
        id: TurnItemId.make(id),
        threadId: targetThreadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: id,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });

      // Seed message turn items with duplicate messageIds at higher ordinals to verify MIN(ordinal).
      const messageTurnItems = [
        {
          ...baseItem(threadId, "item:umo:msg1:min", run1Id, 10),
          type: "user_message" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          messageId: msg1Id,
          inputIntent: "turn_start" as const,
          text: "msg1 first",
          attachments: [],
        },
        {
          ...baseItem(threadId, "item:umo:msg2:min", run1Id, 20),
          type: "assistant_message" as const,
          messageId: msg2Id,
          text: "msg2 first",
          streaming: false,
        },
        {
          ...baseItem(threadId, "item:umo:msg3:min", run2Id, 30),
          type: "user_message" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          messageId: msg3Id,
          inputIntent: "turn_start" as const,
          text: "msg3 only",
          attachments: [],
        },
        {
          ...baseItem(threadId, "item:umo:msg1:later", run1Id, 40),
          type: "user_message" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          messageId: msg1Id,
          inputIntent: "turn_start" as const,
          text: "msg1 later",
          attachments: [],
        },
        {
          ...baseItem(threadId, "item:umo:msg2:later", run1Id, 60),
          type: "assistant_message" as const,
          messageId: msg2Id,
          text: "msg2 later",
          streaming: false,
        },
        {
          ...baseItem(otherThreadId, "item:umo:other:msg", null, 5),
          type: "user_message" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          messageId: otherMsgId,
          inputIntent: "turn_start" as const,
          text: "other thread msg",
          attachments: [],
        },
      ];

      for (const item of messageTurnItems) {
        yield* projectionStore.apply({
          id: EventId.make(`event:item:${item.id}`),
          type: "turn-item.updated",
          threadId: item.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          driver,
          occurredAt: now,
          payload: item,
        });
      }

      // Seed high-volume non-message turn items across all four types excluded from
      // orchestration_v2_projection_turn_items_thread_type_ordinal_idx so ANALYZE reflects
      // realistic selectivity and non-message items are verified not to disturb MIN(ordinal).
      for (let i = 0; i < 15; i += 1) {
        const baseOrd = i === 0 ? 1 : 100 + i * 4;
        const nonMessageItems = [
          {
            ...baseItem(threadId, `item:umo:cmd:${i}`, run1Id, baseOrd),
            type: "command_execution" as const,
            input: `echo ${i}`,
            output: `ok ${i}`,
          },
          {
            ...baseItem(threadId, `item:umo:reason:${i}`, run1Id, baseOrd + 1),
            type: "reasoning" as const,
            text: `thinking ${i}`,
            streaming: false,
          },
          {
            ...baseItem(threadId, `item:umo:tool:${i}`, run2Id, baseOrd + 2),
            type: "dynamic_tool" as const,
            toolName: "read_file",
            input: { index: i },
            output: { ok: true },
          },
          {
            ...baseItem(threadId, `item:umo:ckpt:${i}`, run2Id, baseOrd + 3),
            type: "checkpoint" as const,
            checkpointId: CheckpointId.make(`ckpt:umo:${i}`),
            scopeId,
            files: [],
          },
        ];
        for (const item of nonMessageItems) {
          yield* projectionStore.apply({
            id: EventId.make(`event:item:${item.id}`),
            type: "turn-item.updated",
            threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            driver,
            occurredAt: now,
            payload: item,
          });
        }
      }

      const unboundedQueries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recordUnbounded: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          unboundedQueries.push(statement.compile());
          return statement;
        });

      const unboundedRecords = yield* projectionStore
        .getThreadRecords(threadId, ["messages"])
        .pipe(Effect.provideService(Statement.CurrentTransformer, recordUnbounded));

      assert.deepStrictEqual(
        unboundedRecords.messages.map((message) => message.id),
        [msg1Id, msg2Id, msg3Id],
      );

      const unboundedOrdinalQuery = unboundedQueries.find(
        ([query]) =>
          query.includes("MIN(ordinal)") &&
          query.includes("orchestration_v2_projection_turn_items"),
      );
      assert.isDefined(unboundedOrdinalQuery);

      const rawOrdinalRows = yield* sql.unsafe<{
        readonly message_id: string;
        readonly ordinal: number;
      }>(unboundedOrdinalQuery![0], unboundedOrdinalQuery![1]);
      assert.deepStrictEqual(
        [...rawOrdinalRows].toSorted((a, b) => a.ordinal - b.ordinal),
        [
          { message_id: msg1Id, ordinal: 10 },
          { message_id: msg2Id, ordinal: 20 },
          { message_id: msg3Id, ordinal: 30 },
        ],
      );

      const boundedQueries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recordBounded: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          boundedQueries.push(statement.compile());
          return statement;
        });

      const boundedRecords = yield* projectionStore
        .getThreadRecords(threadId, ["messages"], { messageRunIds: [run1Id] })
        .pipe(Effect.provideService(Statement.CurrentTransformer, recordBounded));

      assert.deepStrictEqual(
        boundedRecords.messages.map((message) => message.id),
        [msg1Id, msg2Id],
      );

      const boundedOrdinalQuery = boundedQueries.find(
        ([query]) =>
          query.includes("MIN(ordinal)") &&
          query.includes("orchestration_v2_projection_turn_items"),
      );
      assert.isDefined(boundedOrdinalQuery);

      const assertPlans = Effect.gen(function* () {
        const unboundedPlan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${unboundedOrdinalQuery![0]}`,
          unboundedOrdinalQuery![1],
        );
        const unboundedDetails = unboundedPlan.map((row) => row.detail).join("\n");
        assert.isTrue(
          unboundedDetails.includes(
            "orchestration_v2_projection_turn_items_thread_type_ordinal_idx",
          ),
          `Expected unbounded messageOrdinals query to use thread_type_ordinal_idx, got:\n${unboundedDetails}`,
        );
        assert.isFalse(
          unboundedDetails.includes("orchestration_v2_projection_turn_items_timeline_covering_idx"),
          `Unexpected timeline_covering_idx full-thread scan in unbounded messageOrdinals plan:\n${unboundedDetails}`,
        );

        const boundedPlan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${boundedOrdinalQuery![0]}`,
          boundedOrdinalQuery![1],
        );
        const boundedDetails = boundedPlan.map((row) => row.detail).join("\n");
        assert.isTrue(
          boundedDetails.includes("orchestration_v2_projection_turn_items_thread_run_idx") &&
            boundedDetails.includes("orchestration_v2_projection_turn_items_run_ordinal_idx"),
          `Expected bounded messageOrdinals query to keep thread_run_idx and run_ordinal_idx, got:\n${boundedDetails}`,
        );
      });

      yield* assertPlans;
      yield* sql`ANALYZE`;
      yield* assertPlans;
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "counts active runs per provider instance via orchestration_v2_projection_runs_recovery_idx with SQLite and memory parity",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-12-21T10:00:00.000Z");
      const projectId = ProjectId.make("project:active-run-counts");
      const codex = ProviderInstanceId.make("codex");
      const claude = ProviderInstanceId.make("claude");

      const makeEvents = (
        index: number,
        targetInstanceId: ProviderInstanceId,
        status: "queued" | "preparing" | "starting" | "running" | "completed" | "failed",
      ) => {
        const threadId = ThreadId.make(`thread:active-run-counts:${index}`);
        const runId = RunId.make(`run:active-run-counts:${index}`);
        const rootNodeId = NodeId.make(`node:active-run-counts:${index}`);
        const targetSelection = { instanceId: targetInstanceId, model: "gpt-5.4" };
        return [
          {
            id: EventId.make(`event:active-run-counts:thread:${index}`),
            type: "thread.created" as const,
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user" as const,
              creationSource: "web" as const,
              id: threadId,
              projectId,
              title: `Active run count ${index}`,
              providerInstanceId: targetInstanceId,
              modelSelection: targetSelection,
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          {
            id: EventId.make(`event:active-run-counts:run:${index}`),
            type: "run.created" as const,
            threadId,
            runId,
            nodeId: rootNodeId,
            driver,
            providerInstanceId: targetInstanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: targetInstanceId,
              modelSelection: targetSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:active-run-counts:${index}`),
              rootNodeId,
              activeAttemptId: null,
              status,
              requestedAt: now,
              startedAt: status === "queued" ? null : now,
              completedAt: status === "completed" || status === "failed" ? now : null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ] as const;
      };

      const seededEvents = [
        ...makeEvents(1, codex, "preparing"),
        ...makeEvents(2, codex, "starting"),
        ...makeEvents(3, codex, "running"),
        ...makeEvents(4, codex, "queued"),
        ...makeEvents(5, codex, "failed"),
        ...makeEvents(6, claude, "running"),
        ...makeEvents(7, claude, "completed"),
      ];

      for (const event of seededEvents) {
        yield* store.apply(event);
      }

      const sqliteCounts = yield* store.getActiveRunCountsByProviderInstanceId();
      assert.equal(sqliteCounts.get(codex), 3);
      assert.equal(sqliteCounts.get(claude), 1);
      assert.equal(sqliteCounts.size, 2);

      const memoryCounts = yield* Effect.gen(function* () {
        const memStore = yield* ProjectionStore.ProjectionStoreV2;
        for (const event of seededEvents) {
          yield* memStore.apply(event);
        }
        return yield* memStore.getActiveRunCountsByProviderInstanceId();
      }).pipe(Effect.provide(ProjectionStore.layerMemory));
      assert.deepEqual([...memoryCounts.entries()].sort(), [...sqliteCounts.entries()].sort());

      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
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
      const details = plan.map((row) => row.detail).join("\n");
      assert.isTrue(
        details.includes("orchestration_v2_projection_runs_recovery_idx"),
        `Expected active run count query to use orchestration_v2_projection_runs_recovery_idx, got:\n${details}`,
      );
    }).pipe(Effect.provide(TestLayer)),
);
