import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type AgentTaskItem,
  type AgentTaskSection,
  type AgentTasksLiveEvent,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type { ProviderAdapterV2Shape } from "../orchestration-v2/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { makeSubagentChildThread } from "../orchestration-v2/SubagentProjection.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeOrchestratorV2ReplayLayerWithRegistry } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as AgentApprovals from "./AgentApprovals.ts";
import * as AgentGoals from "./AgentGoals.ts";
import * as AgentTasks from "./AgentTasks.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const projectId = ProjectId.make("project:agent-tasks");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is started by these tests"),
} as ProviderAdapterV2Shape;

const database = SqlitePersistenceMemory;
const orchestration = makeOrchestratorV2ReplayLayerWithRegistry(
  { name: "agent-tasks" },
  ProviderAdapterRegistry.makeLayer([adapter]),
  { databaseLayer: database, runEffectWorker: false },
);
const base = Layer.mergeAll(
  orchestration,
  ThreadManagementService.layer.pipe(Layer.provide(orchestration)),
  // The same event log the orchestrator publishes to, so the stream sees every commit.
  OrchestrationEventStoreLive,
  AgentWorkspace.layer,
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  // No sign-in, spend or secret requests here; agentTaskSections.test covers their cards.
  Layer.mock(AgentApprovals.AgentApprovals)({
    list: Effect.succeed({ approvals: [] }),
    subscribe: Stream.never,
  }),
  NodeCrypto.layer,
  Scheduler.layer,
).pipe(Layer.provideMerge(database));
const TestLayer = AgentTasks.layer.pipe(
  Layer.provideMerge(AgentGoals.layer),
  Layer.provideMerge(ScheduledTaskService.layer),
  Layer.provideMerge(base),
);

const mainThread = ThreadId.make("thread:agent-tasks:main");
const approvalThread = ThreadId.make("thread:agent-tasks:approval");
const questionThread = ThreadId.make("thread:agent-tasks:question");
const helperThread = ThreadId.make("thread:agent-tasks:helper");

const agent: WorkspaceAgent = {
  profile: {
    id: "agent-ops",
    name: "Ops",
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: null,
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId: mainThread,
  threadIds: [approvalThread, questionThread],
  updatedAt: "2026-10-24T00:00:00.000Z",
};

type Sections = Record<AgentTaskSection, ReadonlyArray<AgentTaskItem>>;

/** Folds the stream the way a client does: the first message is everything, the rest are changes. */
function fold(state: Map<string, AgentTaskItem>, event: AgentTasksLiveEvent): Sections {
  if (event.reset) state.clear();
  for (const key of event.removed) state.delete(key);
  for (const item of event.upserts) state.set(item.key, item);
  const pick = (keys: ReadonlyArray<string>) =>
    keys.flatMap((key) => {
      const item = state.get(key);
      return item ? [item] : [];
    });
  return {
    "needs-you": pick(event.order["needs-you"]),
    working: pick(event.order.working),
    ready: pick(event.order.ready),
    scheduled: pick(event.order.scheduled),
    completed: pick(event.order.completed),
  };
}

const createThread = (threadId: ThreadId, title: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

/** A pending request the way a provider raises one: its node, the request, and the turn item. */
const raiseRequest = (input: {
  readonly threadId: ThreadId;
  readonly kind: "command" | "user_input";
  readonly live: boolean;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const tag = `${input.threadId}:${input.kind}`;
    const requestId = RuntimeRequestId.make(`request:${tag}`);
    const nodeId = NodeId.make(`node:${tag}`);
    const sessionId = ProviderSessionId.make(`session:${tag}`);
    const itemBase = {
      id: TurnItemId.make(`item:${tag}`),
      threadId: input.threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "waiting" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* sink.write({
      commandId: CommandId.make(`raise:${tag}`),
      events: [
        ...(input.live
          ? [
              {
                id: EventId.make(`session:${tag}`),
                type: "provider-session.attached" as const,
                threadId: input.threadId,
                occurredAt: now,
                payload: {
                  id: sessionId,
                  driver: adapter.driver,
                  providerInstanceId: instanceId,
                  status: "ready" as const,
                  cwd: "/repo",
                  model: modelSelection.model,
                  capabilities: CodexProviderCapabilitiesV2,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
              },
            ]
          : []),
        {
          id: EventId.make(`node:${tag}`),
          type: "node.updated",
          threadId: input.threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: input.threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: input.kind === "user_input" ? "user_input_request" : "approval_request",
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
          id: EventId.make(`request:${tag}`),
          type: "runtime-request.updated",
          threadId: input.threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: input.kind,
            status: "pending",
            responseCapability: input.live
              ? { type: "live", providerSessionId: sessionId }
              : { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
        {
          id: EventId.make(`item-event:${tag}`),
          type: "turn-item.updated",
          threadId: input.threadId,
          nodeId,
          occurredAt: now,
          payload:
            input.kind === "user_input"
              ? {
                  ...itemBase,
                  type: "user_input_request" as const,
                  requestId,
                  responseMode: "message" as const,
                  questions: [
                    {
                      id: "color",
                      header: "Color",
                      question: "Which color should the button be?",
                      options: [],
                    },
                  ],
                }
              : {
                  ...itemBase,
                  type: "approval_request" as const,
                  requestId,
                  requestKind: "command" as const,
                  prompt: "pnpm run deploy --dry-run",
                },
        },
      ],
    });
    return requestId;
  });

// Live clock: the stream gathers bursts of events over real time before rebuilding.
it.live(
  "builds Tasks on the server and answers, approves, stops and completes through existing paths",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const workspace = yield* AgentWorkspace.AgentWorkspace;
      const goals = yield* AgentGoals.AgentGoals;
      const tasks = yield* AgentTasks.AgentTasks;
      const now = yield* DateTime.now;

      yield* createThread(mainThread, "Ops main");
      yield* workspace.save({ agent, expectedRevision: 0 });
      const { goal } = yield* goals.upsertGoal({
        agentId: agent.profile.id,
        title: "Keep the inbox clear",
        outcome: "No unanswered client email older than a day.",
        schedule: { type: "interval", everyMs: 86_400_000 },
        autonomy: "propose",
      });

      const events = yield* Queue.unbounded<AgentTasksLiveEvent>();
      yield* tasks.live({}).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const state = new Map<string, AgentTaskItem>();
      // Each stream message is the receipt that the server rebuilt the list after a change.
      const until = (predicate: (sections: Sections) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const sections = fold(state, yield* Queue.take(events));
            if (predicate(sections)) return sections;
          }
        }).pipe(
          // Fails with a message instead of hanging the run when an expected change never comes.
          Effect.timeoutOrElse({
            duration: Duration.seconds(20),
            orElse: () => Effect.die(new Error("The Tasks stream never showed the change")),
          }),
        );
      const has = (list: ReadonlyArray<AgentTaskItem>, key: string) =>
        list.some((item) => item.key === key);

      const initial = yield* until((sections) => sections.scheduled.length > 0);
      assert.equal(initial.scheduled[0]?.title, "Keep the inbox clear");
      assert.equal(initial.scheduled[0]?.agentId, agent.profile.id);
      assert.equal(initial.scheduled[0]?.schedule?.state, "on");

      // A pending approval, a pending question, and a delegated helper whose run is under way.
      yield* createThread(approvalThread, "Deploy check");
      const approvalId = yield* raiseRequest({
        threadId: approvalThread,
        kind: "command",
        live: true,
      });
      yield* createThread(questionThread, "Button colour");
      const questionId = yield* raiseRequest({
        threadId: questionThread,
        kind: "user_input",
        live: false,
      });
      const parent = yield* orchestrator.getThreadProjection(mainThread);
      yield* sink.write({
        commandId: CommandId.make("create:helper"),
        events: [
          {
            id: EventId.make("helper:created"),
            type: "thread.created",
            threadId: helperThread,
            occurredAt: now,
            payload: makeSubagentChildThread({
              parentThread: parent.thread,
              childThreadId: helperThread,
              parentNodeId: NodeId.make("node:helper-parent"),
              activeProviderThreadId: null,
              providerInstanceId: instanceId,
              modelSelection,
              title: "Delivery outcomes",
              now,
              createdBy: "agent",
              creationSource: "server",
            }),
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("helper:start"),
        threadId: helperThread,
        messageId: MessageId.make("helper:prompt"),
        text: "Check the delivery outcomes.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* goals.fileCheckIn({
        goalId: goal.id,
        threadId: mainThread,
        runId: null,
        summary: "Two client emails are waiting.",
        needsFromOwner: "Approve the reply to Harbor.",
      });

      const loaded = yield* until(
        (sections) =>
          sections["needs-you"].length === 3 && has(sections.working, `thread:${helperThread}`),
      );
      const approval = loaded["needs-you"].find((item) => item.need === "approval");
      assert.equal(approval?.threadId, approvalThread);
      assert.equal(approval?.agentId, agent.profile.id);
      assert.equal(approval?.request?.detail, "pnpm run deploy --dry-run");
      assert.equal(approval?.request?.respondable, true);
      const question = loaded["needs-you"].find((item) => item.need === "input");
      assert.equal(
        question?.request?.questions?.[0]?.question,
        "Which color should the button be?",
      );
      assert.equal(question?.request?.respondable, true);
      const checkIn = loaded["needs-you"].find((item) => item.need === "check-in");
      assert.equal(checkIn?.detail, "Approve the reply to Harbor.");
      assert.equal(checkIn?.title, "Keep the inbox clear");
      // The phone's icon number is the same list's length.
      assert.equal(yield* tasks.needsYouCount, 3);
      const helper = loaded.working.find((item) => item.key === `thread:${helperThread}`);
      // A helper counts for the agent whose conversation started it.
      assert.equal(helper?.agentId, agent.profile.id);
      assert.equal(helper?.title, "Delivery outcomes");

      // Approve: the same command the chat sends.
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("approve"),
        threadId: approvalThread,
        requestId: approvalId,
        decision: "accept",
      });
      yield* until((sections) => !has(sections["needs-you"], `thread:${approvalThread}`));

      // Answer: the same command the chat's question panel sends.
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId: questionThread,
        requestId: questionId,
        answers: { color: "Teal" },
      });
      yield* until((sections) => !has(sections["needs-you"], `thread:${questionThread}`));

      // Check-in: the existing review.
      yield* goals.reviewCheckIn({ id: checkIn!.checkInId!, action: "approve" });
      yield* until((sections) => !has(sections["needs-you"], checkIn!.key));
      assert.equal(yield* tasks.needsYouCount, 0);

      // Stop: the clients' interrupt of the helper's own active run, never its parent's.
      const helperRun = (yield* orchestrator.getThreadProjection(helperThread)).runs.findLast(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      );
      assert.isDefined(helperRun);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop-helper"),
        threadId: helperThread,
        runId: helperRun!.id,
        holdQueue: true,
      });
      const parentRuns = (yield* orchestrator.getThreadProjection(mainThread)).runs;
      assert.isFalse(parentRuns.some((run) => run.status === "interrupted"));
      // A stopped helper leaves Working; it reported to its conversation, so it is not Ready.
      yield* until((sections) => !has(sections.working, `thread:${helperThread}`));

      // Finished work waits for the owner: Main's own run, stopped here, is Ready for the OK.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("main:start"),
        threadId: mainThread,
        messageId: MessageId.make("main:prompt"),
        text: "Sort the inbox.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const mainRun = (yield* orchestrator.getThreadProjection(mainThread)).runs.at(-1);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop-main"),
        threadId: mainThread,
        runId: mainRun!.id,
        holdQueue: true,
      });
      const finished = (yield* until((sections) =>
        has(sections.ready, `thread:${mainThread}`),
      )).ready.find((item) => item.key === `thread:${mainThread}`);
      assert.deepEqual(finished?.completion, { kind: "thread", id: mainThread, completedAt: null });

      // Mark complete moves it to Completed; Reopen brings it back for another look.
      const completed = yield* tasks.complete({ kind: "thread", id: mainThread });
      assert.isNotNull(completed.completedAt);
      yield* until((sections) => has(sections.completed, `thread:${mainThread}`));
      yield* tasks.reopen({ kind: "thread", id: mainThread });
      const reopened = yield* until((sections) => has(sections.ready, `thread:${mainThread}`));
      assert.isFalse(has(reopened.completed, `thread:${mainThread}`));
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live(
  "shows a thread that keeps starting itself in Needs you, but not one a person keeps using",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* AgentTasks.AgentTasks;
      const looping = ThreadId.make("thread:agent-tasks:looping");
      const chatty = ThreadId.make("thread:agent-tasks:chatty");
      const send = (threadId: ThreadId, index: number, by: "agent" | "user") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: by,
          creationSource: by === "agent" ? "provider" : "web",
          commandId: CommandId.make(`${threadId}:wake:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:wake:${index}`),
          text: by === "agent" ? "Background work finished." : "One more thing.",
          attachments: [],
          dispatchMode: { type: index === 0 ? "defer_start" : "queue_after_active" },
        });
      for (const [threadId, by] of [
        [looping, "agent"],
        [chatty, "user"],
      ] as const) {
        yield* createThread(threadId, by === "agent" ? "Loop" : "Chat");
        for (let index = 0; index < 11; index++) yield* send(threadId, index, by);
      }

      const first = yield* tasks.live({ sections: ["needs-you"] }).pipe(Stream.runHead);
      const needsYou = Option.getOrThrow(first).upserts.filter(
        (item) => item.section === "needs-you",
      );
      const loop = needsYou.find((item) => item.key === `thread:${looping}`);
      assert.equal(loop?.need, "uncertain");
      assert.equal(loop?.detail, "Started itself 11 times in 6 hours");
      assert.isUndefined(needsYou.find((item) => item.key === `thread:${chatty}`));
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);
