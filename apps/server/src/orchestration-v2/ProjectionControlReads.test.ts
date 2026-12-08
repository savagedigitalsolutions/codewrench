import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";

const threadId = ThreadId.make("thread:control-reads");
const providerThreadId = ProviderThreadId.make("provider-thread:control-reads");
const providerTurnId = ProviderTurnId.make("provider-turn:control-reads");
const providerSessionId = ProviderSessionId.make("session:control-reads");
const attemptId = RunAttemptId.make("attempt:control-reads");
const runId = RunId.make("run:control-reads");
const messageId = MessageId.make("message:control-reads");
const requestId = RuntimeRequestId.make("request:control-reads");
const nodeId = NodeId.make("node:control-reads");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-6" };

function fixtureEvents(now: DateTime.Utc): ReadonlyArray<OrchestrationV2DomainEvent> {
  const common = { threadId, occurredAt: now };
  return [
    {
      ...common,
      id: EventId.make("control:thread"),
      type: "thread.created",
      payload: {
        id: threadId,
        projectId: ProjectId.make("project:control-reads"),
        title: "Control reads",
        providerInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/workspace",
        activeProviderThreadId: providerThreadId,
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
    },
    {
      ...common,
      id: EventId.make("control:provider-thread"),
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-control-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:attempt"),
      type: "run-attempt.created",
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:turn"),
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "native-control-turn", strength: "strong" },
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:message"),
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Use the smaller fix.",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:request"),
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "command",
        status: "resolved",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: now,
      },
    },
  ];
}

const storageCases = (["sqlite", "memory"] as const).map((storage) => ({
  storage,
  storeLayer:
    storage === "sqlite"
      ? ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory))
      : ProjectionStore.layerMemory,
}));

it.effect.each(storageCases)(
  "$storage: finds the active root turn without an attempt reverse link",
  ({ storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now).map((event) =>
        event.type === "run-attempt.created"
          ? { ...event, payload: { ...event.payload, providerTurnId: null } }
          : event,
      );
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      const running = yield* store.getRunningTurnContext(threadId);
      assert.equal(running.providerTurn?.id, providerTurnId);
      const turnEvent = events.find((event) => event.type === "provider-turn.updated")!;
      yield* store.apply({
        ...turnEvent,
        payload: { ...turnEvent.payload, status: "completed", completedAt: now },
      });
      assert.isUndefined((yield* store.getRunningTurnContext(threadId)).providerTurn);
    }).pipe(Effect.provide(storeLayer)),
);
it.effect.each(storageCases)(
  "$storage: controls and replies read only their exact durable targets",
  ({ storage, storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now);
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('message:unrelated-obsolete', ${threadId}, ${runId}, ${nodeId}, 'assistant', 0,
          ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":"transcript"}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
        const queryPlan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${nodeId}
            AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
        assert.isTrue(queryPlan.some((row) => row.detail.includes("turn_items_node_ordinal_idx")));
      }
      const running = yield* store.getRunningTurnContext(threadId);
      assert.equal(running.run?.id, runId);
      assert.equal(running.providerThread?.id, providerThreadId);
      assert.equal(running.providerTurn?.id, providerTurnId);
      const providerContext = yield* store.getThreadProviderContext(threadId, providerInstanceId);
      assert.equal(providerContext.thread.id, threadId);
      assert.deepEqual(
        providerContext.providerThreads.map((thread) => thread.id),
        [providerThreadId],
      );
      const responseContext = yield* store.getRuntimeResponseContext(threadId, requestId);
      assert.equal(responseContext.request?.id, requestId);
      const target = { providerThreadId, providerTurnId, attemptId, messageId };
      const context = yield* store.getProviderControlContext(threadId, target);
      assert.equal(context.providerThread?.id, providerThreadId);
      assert.equal(context.providerTurn?.id, providerTurnId);
      assert.equal(context.attempt?.id, attemptId);
      assert.equal(context.message?.text, "Use the smaller fix.");
      assert.equal(context.run?.id, runId);
      assert.equal((yield* store.getRuntimeRequest(threadId, requestId))?.status, "resolved");
      assert.isUndefined(
        yield* store.getRuntimeRequest(threadId, RuntimeRequestId.make("request:missing")),
      );
      const absent = yield* store.getProviderControlContext(threadId, {
        providerThreadId: ProviderThreadId.make("provider-thread:missing"),
        providerTurnId: ProviderTurnId.make("provider-turn:missing"),
      });
      assert.isUndefined(absent.providerThread);
      assert.isUndefined(absent.providerTurn);
      const missingThread = yield* store
        .getRuntimeRequest(ThreadId.make("thread:missing"), requestId)
        .pipe(Effect.flip);
      assert.instanceOf(missingThread, ProjectionStore.ProjectionStoreThreadNotFoundError);

      const calls: string[] = [];
      const sessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeed(
            Option.some({
              interruptTurn: () =>
                Effect.sync(() => {
                  calls.push("interrupt");
                }),
              steerTurn: (input: { message: { text: string }; runId: RunId }) =>
                Effect.sync(() => {
                  assert.equal(input.runId, runId);
                  calls.push(input.message.text);
                }),
              respondToRuntimeRequest: () =>
                Effect.sync(() => {
                  calls.push("reply");
                }),
            } as never),
          ),
      });
      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const reply = yield* RuntimeRequestService.RuntimeRequestServiceV2;
        yield* control.interrupt({ threadId, providerThreadId, providerTurnId, providerSessionId });
        yield* control.steer({
          threadId,
          providerThreadId,
          providerTurnId,
          providerSessionId,
          messageId,
        });
        yield* reply.respond({ threadId, providerSessionId, requestId, decision: "accept" });
        assert.deepEqual(calls, ["interrupt", "Use the smaller fix.", "reply"]);
        const wrongSession = ProviderSessionId.make("session:wrong");
        assert.equal(
          (yield* Effect.exit(
            control.interrupt({
              threadId,
              providerThreadId,
              providerTurnId,
              providerSessionId: wrongSession,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            reply.respond({
              threadId,
              providerSessionId: wrongSession,
              requestId,
              decision: "accept",
            }),
          ))._tag,
          "Failure",
        );
        assert.lengthOf(calls, 3);
        const turn = context.providerTurn!;
        yield* store.apply({
          id: EventId.make("control:turn-completed"),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: { ...turn, status: "completed", completedAt: now },
        });
        // A settled turn's Stop still reaches the adapter, which alone knows
        // whether it runs background work for the thread.
        yield* control.interrupt({ threadId, providerThreadId, providerTurnId, providerSessionId });
        assert.deepEqual(calls, ["interrupt", "Use the smaller fix.", "reply", "interrupt"]);
      }).pipe(
        Effect.provide(
          Layer.merge(ProviderTurnControlService.layer, RuntimeRequestService.layer).pipe(
            Layer.provide(sessions),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.merge(storeLayer, SqlitePersistenceMemory))),
);

it.effect("legacy cold pages derive assistant presentation from a trigger outside the page", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const events = fixtureEvents(now).map((event) =>
      event.type === "message.updated"
        ? {
            ...event,
            payload: {
              ...event.payload,
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
            },
          }
        : event.type === "run.created"
          ? {
              ...event,
              payload: { ...event.payload, status: "completed" as const, completedAt: now },
            }
          : event,
    );
    yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
    const assistantId = MessageId.make("legacy-assistant-final");
    const itemId = TurnItemId.make("legacy-assistant-item");
    yield* store.apply({
      id: EventId.make("legacy-assistant-message"),
      threadId,
      occurredAt: now,
      type: "message.updated",
      payload: {
        id: assistantId,
        threadId,
        runId,
        nodeId,
        role: "assistant",
        text: "SEO result",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* store.apply({
      id: EventId.make("legacy-assistant-item-event"),
      threadId,
      occurredAt: now,
      type: "turn-item.updated",
      payload: {
        id: itemId,
        threadId,
        runId,
        nodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 200,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "assistant_message",
        messageId: assistantId,
        text: "SEO result",
        streaming: false,
      },
    });
    // A bounded page must never hydrate unrelated message bodies, even for legacy enrichment.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      SELECT 'unrelated-cold-message', thread_id, 'unrelated-cold-run', node_id, role, streaming,
        created_at, updated_at, 'not valid json'
      FROM orchestration_v2_projection_messages WHERE message_id = ${assistantId}`;
    // A later reply ends the turn; once a turn ends, only its last reply joins the conversation.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      SELECT 'legacy-assistant-last', thread_id, run_id, node_id, role, streaming,
        '9999-01-01T00:00:00.000Z', updated_at, payload_json
      FROM orchestration_v2_projection_messages WHERE message_id = ${assistantId}`;
    const page = yield* store.getTimelinePage(threadId, { itemId, limit: 1 });
    assert.equal(page.items.length, 1);
    const item = page.items[0]!.item;
    assert.equal(item.type, "assistant_message");
    if (item.type === "assistant_message") assert.equal(item.presentation, "activity");
    const snapshot = yield* store.getThreadSnapshotWindow(threadId, {
      rowLimit: 1,
      userTurnLimit: 1,
    });
    assert.equal(
      snapshot.projection.messages.find((m) => m.id === assistantId)?.presentation,
      "activity",
    );
    assert.isFalse(
      snapshot.projection.messages.some((m) => m.id === messageId),
      "the trigger is outside the returned cold snapshot",
    );
    // Display enrichment leaves stored legacy data and provider-visible text untouched.
    const rows = yield* sql<{
      presentation: string | null;
    }>`SELECT json_extract(payload_json, '$.presentation') AS presentation FROM orchestration_v2_projection_messages WHERE message_id = ${assistantId}`;
    assert.isNull(rows[0]!.presentation);
    assert.equal((yield* store.getRunMessage(threadId, runId))?.text, "Use the smaller fix.");
    // A cached run needs no query on each token flush. Changing storage without an event
    // cannot affect that cache; applying the human steer event must invalidate it.
    assert.equal(yield* store.getRunPresentation(threadId, runId), "activity");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.createdBy', 'user') WHERE message_id = ${messageId}`;
    for (let index = 0; index < 20; index++)
      assert.equal(yield* store.getRunPresentation(threadId, runId), "activity");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.createdBy', 'agent') WHERE message_id = ${messageId}`;
    const humanId = MessageId.make("legacy-human-steer");
    const humanItemId = TurnItemId.make("legacy-human-steer-item");
    for (const [id, message, ordinal, createdBy, creationSource] of [
      [TurnItemId.make("legacy-agent-input-item"), messageId, 0, "agent", "mcp"],
      [humanItemId, humanId, 100, "user", "web"],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:${id}`),
        threadId,
        occurredAt: now,
        type: "turn-item.updated",
        payload: {
          id,
          messageId: message,
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          text: "Original input",
          attachments: [],
          inputIntent: "steer",
          createdBy,
          creationSource,
        },
      });
    }
    // Even without its standalone message row, the user item's own human provenance
    // must win when an assistant in the same page loads the original agent trigger.
    for (const options of [
      { itemId: humanItemId, limit: 1 },
      { afterPosition: 0, limit: 2 },
    ]) {
      const page = yield* store.getTimelinePage(threadId, options);
      const human = page.items.find((row) => row.item.id === humanItemId)?.item;
      assert.equal(human?.type === "user_message" && human.presentation, "conversation");
    }
    yield* store.apply({
      id: EventId.make("legacy-human-steer-event"),
      threadId,
      occurredAt: now,
      type: "message.updated",
      payload: {
        id: humanId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "What should I do next?",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    });
    assert.equal(yield* store.getRunPresentation(threadId, runId), "conversation");
    for (const options of [
      { itemId: humanItemId, limit: 1 },
      { limit: 3 },
      { afterPosition: 0, limit: 2 },
    ]) {
      const page = yield* store.getTimelinePage(threadId, options);
      const human = page.items.find((row) => row.item.id === humanItemId)?.item;
      assert.equal(human?.type === "user_message" && human.presentation, "conversation");
      const agent = page.items.find(
        (row) => row.item.type === "user_message" && row.item.messageId === messageId,
      )?.item;
      if (agent?.type === "user_message") assert.equal(agent.presentation, "activity");
      const answer = page.items.find((row) => row.item.type === "assistant_message")?.item;
      if (answer?.type === "assistant_message") assert.equal(answer.presentation, "conversation");
    }
    const coldAfterSteer = yield* store.getThreadSnapshotWindow(threadId, {
      rowLimit: 1,
      userTurnLimit: 0,
    });
    assert.equal(
      coldAfterSteer.projection.messages.find((message) => message.id === assistantId)
        ?.presentation,
      "conversation",
    );
    assert.isFalse(coldAfterSteer.projection.messages.some((message) => message.id === humanId));
  }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory)))),
);
