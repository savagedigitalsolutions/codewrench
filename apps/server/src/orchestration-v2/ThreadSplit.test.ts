import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { splitChildThreadId } from "../routing/threadSplit.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import type { ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { createSplitChildren, keepTogether, keepTogetherMessageId } from "./ThreadSplit.ts";
import { makeOrchestratorV2ReplayLayerWithRegistry } from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test must not execute a provider"),
} as ProviderAdapterV2Shape;

const tasks = [
  { title: "Fix the export", prompt: "Shared context. The CSV export drops the last row." },
  { title: "Remember dark mode", prompt: "Shared context. Dark mode resets on reload." },
  { title: "List merged PRs", prompt: "Shared context. The digest should list merged PRs." },
];
const seen: RoutingService.SelectInput[] = [];
// Splits any eligible message that starts with SPLIT, as the router does for a confident verdict.
const routing = Layer.succeed(
  RoutingService.RoutingService,
  RoutingService.RoutingService.of({
    select: (input) =>
      Effect.sync(() => {
        seen.push(input);
        return {
          selection: input.pinned ? input.current : { instanceId, model: "routed-model" },
          skill: null,
          ...(input.splitEligible === true && input.text.startsWith("SPLIT")
            ? { split: { confidence: 0.9, tasks } }
            : {}),
        };
      }),
    preview: () => Effect.die("unused"),
    judge: () => Effect.die("unused"),
    failoverTarget: () => Effect.die("unused"),
    scheduledRunAccount: () => Effect.succeed(null),
    admitTurn: () => Effect.succeed(null),
    configure: () => Effect.die("unused"),
    skillsAdmit: () => Effect.die("unused"),
    skillsAdmitStarters: Effect.die("unused"),
    skillsSyncLibrary: () => Effect.die("unused"),
    skillsSetEnabled: () => Effect.die("unused"),
    skillsList: Effect.die("unused"),
    skillsLoad: () => Effect.die("unused"),
  }),
);
const database = SqlitePersistenceMemory;
const orchestrator = makeOrchestratorV2ReplayLayerWithRegistry(
  { name: "thread-split" },
  ProviderAdapterRegistry.makeLayer([adapter]),
  { databaseLayer: database, runEffectWorker: false },
).pipe(Layer.provideMerge(routing));
const runtime = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(database)),
  ThreadManagement.layer.pipe(Layer.provide(orchestrator)),
).pipe(Layer.provideMerge(orchestrator));

const setup = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${name}`),
      threadId,
      projectId,
      title: "Parent",
      modelSelection: { instanceId, model: "thread-model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (text: string, extra: object = {}, id = `send:${name}`) =>
      orchestrator.dispatch({
        type: "message.dispatch" as const,
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "user" as const,
        creationSource: "web" as const,
        ...extra,
      });
    const project = (id: ThreadId) => orchestrator.getThreadProjection(id);
    const child = (commandName: string, index: number) =>
      ThreadId.make(splitChildThreadId(`send:${commandName}`, index));
    const keep = (id: string) =>
      keepTogether({
        type: "thread.split.keep-together",
        commandId: CommandId.make(id),
        threadId,
      }).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads));
    return { orchestrator, threads, worker, threadId, send, project, child, keep };
  });

it.effect(
  "a first message with several problems is kept without a run and opens a thread each",
  () =>
    Effect.gen(function* () {
      const { threads, worker, threadId, send, project, child } = yield* setup("split");
      yield* send("SPLIT three things");
      expect(seen.at(-1)).toMatchObject({ newThread: true, splitEligible: true });

      const parent = yield* project(threadId);
      expect(parent.runs).toEqual([]);
      expect(parent.messages.filter((message) => message.role === "user")).toMatchObject([
        { text: "SPLIT three things", runId: null },
      ]);
      const cards = parent.turnItems.flatMap((item) =>
        item.type === "thread_created" ? [item] : [],
      );
      expect(cards.map((card) => [card.title, card.targetThreadId, card.split])).toEqual(
        tasks.map((task, index) => [
          task.title,
          child("split", index),
          { messageId: MessageId.make("send:split"), index, count: 3 },
        ]),
      );
      expect(parent.turnItems.some((item) => item.type === "assistant_message")).toBe(true);
      expect(parent.messages.find((message) => message.role === "assistant")?.text).toContain(
        "1. Fix the export",
      );

      // The threads are opened by the effect, not while the message is recorded.
      const exists = (id: ThreadId) =>
        threads.getThreadRecords(id, ["runs"]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      expect(yield* exists(child("split", 0))).toBe(false);
      expect(yield* worker.runOnce).toBe(true);

      for (const [index, task] of tasks.entries()) {
        const opened = yield* project(child("split", index));
        expect(opened.thread).toMatchObject({
          title: task.title,
          projectId,
          branch: null,
          worktreePath: null,
          archivedAt: null,
        });
        expect(opened.messages).toMatchObject([{ text: task.prompt, role: "user" }]);
        // Routed like any new thread's first message, and never offered for splitting again.
        expect(opened.runs).toMatchObject([{ modelSelection: { model: "routed-model" } }]);
      }
      expect(seen.filter((input) => input.text === tasks[0]!.prompt)).toMatchObject([
        { newThread: true, pinned: false, splitEligible: false },
      ]);

      // Running it again, or replaying the message, opens nothing twice.
      yield* createSplitChildren({
        threads,
        threadId,
        commandId: CommandId.make("send:split"),
        messageId: MessageId.make("send:split"),
        tasks,
      });
      yield* send("SPLIT three things");
      for (let index = 0; index < 3; index += 1)
        expect((yield* project(child("split", index))).runs).toHaveLength(1);
    }).pipe(Effect.provide(runtime)),
);

it.effect("Auto clears a previous model pin on an existing thread", () =>
  Effect.gen(function* () {
    const { send } = yield* setup("auto");
    yield* send("first", { modelSelection: { instanceId, model: "chosen" }, modelPinned: true });
    yield* send(
      "next",
      { modelSelection: { instanceId, model: "default" }, modelPinned: false },
      "auto-next",
    );
    expect(seen.at(-1)).toMatchObject({
      newThread: false,
      pinned: false,
      current: { model: "default" },
    });
  }).pipe(Effect.provide(runtime)),
);

it.effect(
  "Auto follow-up keeps the thread's active provider instead of switching to a stale default provider",
  () =>
    Effect.gen(function* () {
      const { send } = yield* setup("auto-keep-provider");
      const staleDefaultInstance = ProviderInstanceId.make("claudeAgent");
      yield* send(
        "first",
        {
          modelSelection: { instanceId, model: "routed-model" },
          modelPinned: false,
        },
        "auto-first",
      );
      yield* send(
        "yes lets do it",
        {
          modelSelection: { instanceId: staleDefaultInstance, model: "claude-opus-5-5" },
          modelPinned: false,
        },
        "auto-followup",
      );
      expect(seen.at(-1)).toMatchObject({
        newThread: false,
        pinned: false,
        current: { instanceId, model: "routed-model" },
      });
    }).pipe(Effect.provide(runtime)),
);

it.effect("only a person's own plain first message is offered for splitting", () =>
  Effect.gen(function* () {
    const { threadId, send, project, orchestrator } = yield* setup("excluded");
    const before = seen.length;
    // Not routed at all: a schedule, another agent, a worker's notice, or a limit-move carry-on.
    yield* send("SPLIT a", { scheduledTaskId: ScheduledTaskId.make("schedule") }, "scheduled");
    yield* send("SPLIT b", { senderThreadId: ThreadId.make("other") }, "sender");
    yield* send(
      "Continue where you left off.",
      { creationSource: "server", usageLimitMoveOfRunId: RunId.make("run-1") },
      "limit-move",
    );
    expect(seen).toHaveLength(before);
    expect(
      (yield* project(threadId)).turnItems.some((item) => item.type === "thread_created"),
    ).toBe(false);

    const thread = (name: string) =>
      Effect.gen(function* () {
        const id = ThreadId.make(`thread:excluded:${name}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:excluded:${name}`),
          threadId: id,
          projectId,
          title: name,
          modelSelection: { instanceId, model: "thread-model" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        return (extra: object, text = "SPLIT it") =>
          orchestrator.dispatch({
            type: "message.dispatch" as const,
            commandId: CommandId.make(`send:excluded:${name}`),
            threadId: id,
            messageId: MessageId.make(`send:excluded:${name}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" as const },
            createdBy: "user" as const,
            creationSource: "web" as const,
            ...extra,
          });
      });
    const cases: Array<[string, object]> = [
      ["kept", { noSplit: true }],
      ["pinned", { modelPinned: true }],
      ["agent", { createdBy: "agent", creationSource: "mcp" }],
      [
        "attachment",
        {
          attachments: [
            {
              type: "file",
              id: "attachment-1",
              name: "a.txt",
              mimeType: "text/plain",
              sizeBytes: 1,
            },
          ],
        },
      ],
    ];
    for (const [name, extra] of cases) {
      const sendIt = yield* thread(name);
      const routed = seen.length;
      yield* sendIt(extra);
      // Either never routed, or routed with splitting not offered; and it ran as written.
      expect(seen.slice(routed).every((input) => input.splitEligible !== true)).toBe(true);
      const view = yield* orchestrator.getThreadProjection(
        ThreadId.make(`thread:excluded:${name}`),
      );
      expect(view.turnItems.some((item) => item.type === "thread_created")).toBe(false);
      expect(view.runs).toHaveLength(1);
    }

    // A second message in a thread is never offered, even when the first one ran.
    const second = yield* thread("second");
    yield* second({}, "plain first message");
    const count = seen.length;
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:excluded:second:again"),
        threadId: ThreadId.make("thread:excluded:second"),
        messageId: MessageId.make("send:excluded:second:again"),
        text: "SPLIT again",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.ignore);
    expect(seen.slice(count).every((input) => input.splitEligible !== true)).toBe(true);
  }).pipe(Effect.provide(runtime)),
);

it.effect(
  "Keep together archives the threads and runs the message once, however often it is sent",
  () =>
    Effect.gen(function* () {
      const { worker, threadId, send, project, child, keep } = yield* setup("keep");
      yield* send("SPLIT three things");
      yield* worker.runOnce;

      const first = yield* keep("keep:1");
      const again = yield* keep("keep:2");
      const together = yield* Effect.all([keep("keep:3"), keep("keep:4")], { concurrency: 2 });
      expect(again.sequence).toBe(first.sequence);
      expect(together.map((result) => result.sequence)).toEqual([first.sequence, first.sequence]);

      const parent = yield* project(threadId);
      const keptId = keepTogetherMessageId("send:keep");
      // The message runs here, as if it had never been split: routed, and not offered again.
      expect(parent.runs).toHaveLength(1);
      expect(parent.runs[0]?.userMessageId).toBe(keptId);
      expect(parent.messages.find((message) => message.id === keptId)?.text).toBe(
        "SPLIT three things",
      );
      expect(seen.filter((input) => input.messageId === keptId)).toMatchObject([
        { newThread: true, splitEligible: false },
      ]);
      expect(parent.runs[0]?.modelSelection.model).toBe("routed-model");
      for (let index = 0; index < 3; index += 1)
        expect((yield* project(child("keep", index))).thread.archivedAt).not.toBeNull();
    }).pipe(Effect.provide(runtime)),
);

it.effect("Keep together before the threads exist leaves none to open", () =>
  Effect.gen(function* () {
    const { threads, worker, threadId, send, project, child, keep } = yield* setup("early");
    yield* send("SPLIT three things");
    yield* keep("early:keep");
    expect((yield* project(threadId)).runs).toHaveLength(1);
    yield* worker.runOnce;
    const opened = yield* threads.getThreadRecords(child("early", 0), ["runs"]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    expect(opened).toBe(false);
  }).pipe(Effect.provide(runtime)),
);

it.effect(
  "Keep together is refused once a split thread finished a turn, and for a thread never split",
  () =>
    Effect.gen(function* () {
      const { orchestrator, worker, threadId, send, project, child, keep } = yield* setup("done");
      const unsplit = yield* keep("done:none").pipe(Effect.flip);
      expect(unsplit).toBeInstanceOf(Orchestrator.OrchestratorCommandRejectedError);
      expect(String(unsplit.cause)).toContain("not split");

      yield* send("SPLIT three things");
      yield* worker.runOnce;
      const finished = (yield* project(child("done", 1))).runs[0]!;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projections.apply({
        id: EventId.make("done:run-completed"),
        type: "run.updated",
        threadId: finished.threadId,
        runId: finished.id,
        occurredAt: yield* DateTime.now,
        payload: { ...finished, status: "completed" },
      });
      const refused = yield* keep("done:keep").pipe(Effect.flip);
      expect(String(refused.cause)).toContain("Remember dark mode");
      expect(String(refused.cause)).toContain("already finished a turn");
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);
      expect((yield* project(child("done", 0))).thread.archivedAt).toBeNull();
    }).pipe(Effect.provide(runtime)),
);
