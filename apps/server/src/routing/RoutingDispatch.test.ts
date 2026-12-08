import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type { ProviderAdapterV2Shape } from "../orchestration-v2/ProviderAdapter.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { makeOrchestratorV2ReplayLayerWithRegistry } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RoutingService from "./RoutingService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test must not execute a provider"),
} as ProviderAdapterV2Shape;
const seen: RoutingService.SelectInput[] = [];
const unexpected = () => Effect.die("Dispatch only selects");
const routing = Layer.succeed(
  RoutingService.RoutingService,
  RoutingService.RoutingService.of({
    select: (input) =>
      Effect.sync(() => {
        seen.push(input);
        return {
          selection: input.pinned ? input.current : { instanceId, model: "routed-model" },
          skill: null,
        };
      }),
    preview: unexpected,
    judge: unexpected,
    failoverTarget: unexpected,
    scheduledRunAccount: () => Effect.succeed(null),
    admitTurn: () => Effect.succeed(null),
    configure: unexpected,
    skillsAdmit: unexpected,
    skillsAdmitStarters: Effect.die("Dispatch only selects"),
    skillsSyncLibrary: unexpected,
    skillsSetEnabled: unexpected,
    skillsList: Effect.die("Dispatch only selects"),
    skillsLoad: unexpected,
  }),
);
const database = SqlitePersistenceMemory;
const runtime = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(database)),
  makeOrchestratorV2ReplayLayerWithRegistry(
    { name: "routing-dispatch" },
    ProviderAdapterRegistry.makeLayer([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
).pipe(Layer.provideMerge(routing));

it.effect("a sent message runs on the router's pick; pinned and scheduled sends do not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("routed");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project"),
      title: "Routed",
      modelSelection: { instanceId, model: "thread-model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (id: string, extra: object = {}) =>
      orchestrator.dispatch({
        type: "message.dispatch" as const,
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: "Do the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "user" as const,
        creationSource: "web" as const,
        ...extra,
      });
    const models = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.runs.map((run) => run.modelSelection.model),
    );
    yield* send("first");
    expect(seen.at(-1)).toMatchObject({
      pinned: false,
      newThread: true,
      attachmentMetadata: [],
      projectContext: expect.stringContaining("project"),
      latestTaskSummary: expect.any(String),
    });
    expect(yield* models).toEqual(["routed-model"]);

    // The picker moved since the thread's last selection: the user chose this model.
    yield* send("second", { modelSelection: { instanceId, model: "hand-picked" } });
    expect(seen.at(-1)).toMatchObject({ pinned: true, newThread: false });
    expect((yield* models).at(-1)).toBe("hand-picked");

    const routedSends = seen.length;
    yield* send("third", { scheduledTaskId: ScheduledTaskId.make("schedule") });
    expect(seen).toHaveLength(routedSends);

    // A notice the agent posts to its own thread is not something a person typed.
    yield* send("fourth", {
      text: "Background command completed (exit code 0): wait for checks",
      createdBy: "agent",
      creationSource: "provider",
    });
    expect(seen).toHaveLength(routedSends);
  }).pipe(Effect.provide(runtime)),
);

it.effect("a first message that arrives with another model is a pick, not a default", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("picked-at-launch");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-picked"),
      threadId,
      projectId: ProjectId.make("project-picked"),
      title: "Picked",
      modelSelection: { instanceId, model: "thread-model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("picked"),
      threadId,
      messageId: MessageId.make("picked"),
      text: "Do the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId, model: "hand-picked" },
    });
    // The client always sends a selection, so a first message's own differs from the
    // thread's only when the person picked one.
    expect(seen.at(-1)).toMatchObject({ pinned: true, newThread: true });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    expect(projection.runs[0]?.modelSelection.model).toBe("hand-picked");
  }).pipe(Effect.provide(runtime)),
);

it.effect("a message carries the time the provider last finished compacting the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("compacted");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-compacted"),
      threadId,
      projectId: ProjectId.make("project"),
      title: "Compacted",
      modelSelection: { instanceId, model: "thread-model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (id: string) =>
      orchestrator.dispatch({
        type: "message.dispatch" as const,
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: "Do the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "user" as const,
        creationSource: "web" as const,
      });
    const compaction = (id: string, status: "running" | "completed", ordinal: number) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make(id),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt: now,
            completedAt: status === "completed" ? now : null,
            updatedAt: now,
            type: "compaction",
            driver: null,
          },
        });
        return DateTime.formatIso(now);
      });
    yield* send("first-compacted");
    expect(seen.at(-1)).toMatchObject({ newThread: true });
    expect(seen.at(-1)?.compactedAt).toBeUndefined();
    // Still compacting is not compacted.
    yield* compaction("compaction-running", "running", 500);
    yield* send("second-compacted");
    expect(seen.at(-1)).toMatchObject({ newThread: false });
    expect(seen.at(-1)?.compactedAt).toBeUndefined();
    const done = yield* compaction("compaction-done", "completed", 501);
    yield* send("third-compacted");
    expect(seen.at(-1)?.compactedAt).toBe(done);
  }).pipe(Effect.provide(runtime)),
);
