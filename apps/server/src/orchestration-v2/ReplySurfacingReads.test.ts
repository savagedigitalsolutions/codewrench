import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2MessagePresentation,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const databaseLayer = Layer.mergeAll(
  SqlitePersistenceMemory,
  ProjectionStore.layer.pipe(Layer.provide(SqlitePersistenceMemory)),
);

const seed = (name: string, relationshipToParent: "subagent" | null) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const start = yield* DateTime.now;
    const at = (minutes: number) => DateTime.add(start, { minutes });
    const threadId = ThreadId.make(`thread:${name}`);
    const instanceId = ProviderInstanceId.make("codex");
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Wake replies",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: relationshipToParent === null ? null : ThreadId.make("thread:parent"),
        relationshipToParent,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: start,
      updatedAt: start,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    yield* store.apply({
      id: EventId.make(`event:thread:${name}`),
      type: "thread.created",
      threadId,
      occurredAt: start,
      payload: thread,
    });
    let events = 0;
    const apply = (
      event: Parameters<ProjectionStore.ProjectionStoreV2Shape["apply"]>[0] extends infer E
        ? E extends { readonly type: infer T }
          ? Omit<E, "id" | "threadId" | "occurredAt"> & { readonly type: T }
          : never
        : never,
    ) =>
      store.apply({
        ...event,
        id: EventId.make(`event:${name}:${(events += 1)}`),
        threadId,
        occurredAt: start,
      } as Parameters<ProjectionStore.ProjectionStoreV2Shape["apply"]>[0]);
    const addRun = (input: {
      readonly ordinal: number;
      readonly status: OrchestrationV2Run["status"];
      readonly wake: boolean;
      readonly replies: ReadonlyArray<{ readonly minute: number; readonly text: string }>;
    }) =>
      Effect.gen(function* () {
        const runId = RunId.make(`run:${name}:${input.ordinal}`);
        const triggerId = MessageId.make(`trigger:${name}:${input.ordinal}`);
        const requestedAt = at(input.ordinal);
        yield* apply({
          type: "run.updated",
          runId,
          payload: {
            id: runId,
            threadId,
            ordinal: input.ordinal,
            providerInstanceId: instanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: triggerId,
            rootNodeId: null,
            activeAttemptId: null,
            status: input.status,
            requestedAt,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* apply({
          type: "message.updated",
          runId,
          payload: {
            id: triggerId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: input.wake ? 'Background command "Watch" completed (exit code 0)' : "go",
            attachments: [],
            streaming: false,
            createdBy: input.wake ? "agent" : "user",
            creationSource: input.wake ? "provider" : "web",
            ...(input.wake ? { presentation: "activity" as const } : {}),
            createdAt: requestedAt,
            updatedAt: requestedAt,
          },
        });
        for (const [index, reply] of input.replies.entries()) {
          const messageId = MessageId.make(`reply:${name}:${input.ordinal}:${index}`);
          const presentation: OrchestrationV2MessagePresentation = input.wake
            ? "activity"
            : "conversation";
          yield* apply({
            type: "message.updated",
            runId,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              role: "assistant",
              text: reply.text,
              presentation,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: at(reply.minute),
              updatedAt: at(reply.minute),
            },
          });
          yield* apply({
            type: "turn-item.updated",
            runId,
            payload: {
              id: TurnItemId.make(`item:${name}:${input.ordinal}:${index}`),
              type: "assistant_message",
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: input.ordinal * 10 + index,
              status: "completed",
              title: null,
              startedAt: at(reply.minute),
              completedAt: at(reply.minute),
              updatedAt: at(reply.minute),
              messageId,
              text: reply.text,
              presentation,
              streaming: false,
            },
          });
        }
      });
    return { store, threadId, addRun };
  });

const shown = (
  items: ReadonlyArray<{ readonly item: { readonly type: string } }>,
): ReadonlyArray<string> =>
  items.flatMap(({ item }) =>
    item.type === "assistant_message" &&
    "presentation" in item &&
    item.presentation === "conversation" &&
    "text" in item
      ? [item.text as string]
      : [],
  );

it.effect("shows a stored activity reply once its turn ends, without rewriting it", () =>
  Effect.gen(function* () {
    const { store, threadId, addRun } = yield* seed("old-runs", null);
    // ANIMATIONS run 180 and Lead Nurture runs 89 and 90, reduced to their shape.
    yield* addRun({
      ordinal: 1,
      status: "completed",
      wake: true,
      replies: [
        { minute: 1, text: "I'm waiting on the run status instead." },
        { minute: 2, text: "An agent is fixing #2902." },
      ],
    });
    yield* addRun({
      ordinal: 2,
      status: "completed",
      wake: true,
      replies: [{ minute: 41, text: "The film is ready." }],
    });
    yield* addRun({ ordinal: 3, status: "completed", wake: true, replies: [] });

    const { projection: snapshot } = yield* store.getThreadSnapshot(threadId);
    const texts = snapshot.messages.flatMap((message) =>
      message.role === "assistant" && message.presentation === "conversation" ? [message.text] : [],
    );
    assert.deepEqual(texts, ["An agent is fixing #2902.", "The film is ready."]);
    assert.deepEqual(
      snapshot.turnItems.flatMap((item) =>
        item.type === "assistant_message" && item.presentation === "conversation"
          ? [item.text]
          : [],
      ),
      texts,
    );

    const page = yield* store.getTimelinePage(threadId, { limit: 20 });
    assert.deepEqual(shown(page.items), texts);

    // The rule is applied on read: the record itself still says what it said.
    const stored = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
    });
    assert.isTrue(stored.messages.every((message) => message.presentation === "activity"));
  }).pipe(Effect.provide(databaseLayer)),
);

it.effect("folds a burst on read, even when the replacing run is outside the page", () =>
  Effect.gen(function* () {
    const { store, threadId, addRun } = yield* seed("burst", null);
    yield* addRun({
      ordinal: 1,
      status: "completed",
      wake: true,
      replies: [{ minute: 1, text: "Watching the merge." }],
    });
    yield* addRun({
      ordinal: 2,
      status: "completed",
      wake: true,
      replies: [{ minute: 3, text: "Merged." }],
    });
    const labels = yield* store.getReplyLabels(threadId, [RunId.make("run:burst:1")]);
    assert.deepEqual(Object.fromEntries(labels), {
      "reply:burst:1:0": "activity",
      "reply:burst:2:0": "conversation",
    });
  }).pipe(Effect.provide(databaseLayer)),
);

it.effect("leaves a subagent thread's labels alone", () =>
  Effect.gen(function* () {
    const { store, threadId, addRun } = yield* seed("helper", "subagent");
    yield* addRun({
      ordinal: 1,
      status: "completed",
      wake: true,
      replies: [{ minute: 1, text: "Helper's private note." }],
    });
    const { projection: snapshot } = yield* store.getThreadSnapshot(threadId);
    const reply = snapshot.messages.find((message) => message.role === "assistant");
    assert.equal(reply?.presentation, "activity");
    assert.equal((yield* store.getReplyLabels(threadId, [RunId.make("run:helper:1")])).size, 0);
  }).pipe(Effect.provide(databaseLayer)),
);

it.effect("keeps a running turn's reply in Activity, and reads nothing for no runs", () =>
  Effect.gen(function* () {
    const { store, threadId, addRun } = yield* seed("running", null);
    yield* addRun({
      ordinal: 1,
      status: "running",
      wake: true,
      replies: [{ minute: 1, text: "Partway through." }],
    });
    const { projection: snapshot } = yield* store.getThreadSnapshot(threadId);
    const reply = snapshot.messages.find((message) => message.role === "assistant");
    assert.equal(reply?.presentation, "activity");
    assert.equal((yield* store.getReplyLabels(threadId, [])).size, 0);
  }).pipe(Effect.provide(databaseLayer)),
);

it.effect("does not take a server notice for the turn's reply", () =>
  Effect.gen(function* () {
    const { store, threadId, addRun } = yield* seed("notice", null);
    yield* addRun({
      ordinal: 1,
      status: "completed",
      wake: false,
      replies: [{ minute: 1, text: "The real reply." }],
    });
    const runId = RunId.make("run:notice:1");
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make("event:notice"),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: MessageId.make("notice"),
        threadId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "Starts when the helper finishes.",
        presentation: "activity",
        attachments: [],
        streaming: false,
        createdBy: "system",
        creationSource: "server",
        createdAt: DateTime.add(now, { hours: 1 }),
        updatedAt: DateTime.add(now, { hours: 1 }),
      },
    });
    assert.deepEqual(Object.fromEntries(yield* store.getReplyLabels(threadId, [runId])), {
      "reply:notice:1:0": "conversation",
    });
  }).pipe(Effect.provide(databaseLayer)),
);

it.effect("applies the same rule in the in-memory store", () =>
  Effect.gen(function* () {
    const { store, threadId, addRun } = yield* seed("memory", null);
    yield* addRun({
      ordinal: 1,
      status: "waiting",
      wake: true,
      replies: [{ minute: 1, text: "Parked on helpers." }],
    });
    assert.deepEqual(
      Object.fromEntries(yield* store.getReplyLabels(threadId, [RunId.make("run:memory:1")])),
      { "reply:memory:1:0": "conversation" },
    );
  }).pipe(Effect.provide(Layer.merge(SqlitePersistenceMemory, ProjectionStore.layerMemory))),
);
