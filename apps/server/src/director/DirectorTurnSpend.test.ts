import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2Run, WorkspaceAgent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import type { ModelRate } from "../usage/usagePricing.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as DirectorTurnSpend from "./DirectorTurnSpend.ts";

const time = "2026-11-17T09:00:00.000Z";
const agent = (id: string, goalId?: string): WorkspaceAgent => ({
  profile: {
    id,
    name: id,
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
  primaryThreadId: null,
  archivedAt: null,
  updatedAt: time,
  ...(goalId === undefined
    ? {}
    : {
        goals: [
          {
            id: goalId,
            title: "Fill the pipeline",
            outcome: "Ten booked calls a week.",
            schedule: { type: "interval", everyMs: 86_400_000 },
            autonomy: "propose",
            status: "active",
            scheduledTaskId: null,
            createdAt: time,
            updatedAt: time,
          },
        ],
      }),
});

// $1 per million input tokens and $2 per million output tokens.
const rate = {
  inputCostPerToken: 0.000_001,
  outputCostPerToken: 0.000_002,
  cacheReadCostPerToken: 0,
  cacheCreationCostPerToken: 0,
  fastMultiplier: 1,
} as ModelRate;

/** One thread holding one run per message: the message carries the run's provenance. */
const userMessages: Record<string, { id: string; scheduledTaskId?: string }> = {
  "run-wake": {
    id: "scheduled-task-message:agent-goal:goal-1:1:scheduled",
    scheduledTaskId: "agent-goal:goal-1",
  },
  "run-plan": { id: "director-planner:initiative-1" },
  "run-chat": { id: "message-chat" },
};

const run = (id: string, status: OrchestrationV2Run["status"] = "completed") =>
  ({
    id,
    threadId: `thread-${id}`,
    userMessageId: userMessages[id]!.id,
    status,
  }) as unknown as OrchestrationV2Run;

const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadRecords: (threadId: unknown, _fields: unknown, filter?: unknown) => {
    const runId = String(threadId).replace(/^thread-/, "");
    const wanted = (filter as { messageIds?: ReadonlyArray<string> } | undefined)?.messageIds;
    const message = userMessages[runId];
    return Effect.succeed({
      messages:
        message !== undefined && wanted?.includes(message.id)
          ? [{ ...message, role: "user", runId, text: "", streaming: false }]
          : [],
      runs: [{ id: runId, modelSelection: { model: "priced" } }],
      attempts: [{ id: `attempt-${runId}`, runId }],
      providerTurns: [
        {
          runAttemptId: `attempt-${runId}`,
          answeringModel: "priced",
          turnTokenUsage: { inputTokens: 10_000, outputTokens: 5_000 },
        },
      ],
    } as never);
  },
});

const layer = DirectorTurnSpend.layer.pipe(
  Layer.provideMerge(DirectorStore.layer),
  Layer.provideMerge(AgentWorkspace.layer),
  Layer.provide(threads),
  Layer.provide(Layer.mock(UsageService.UsageService)({ modelRates: Effect.succeed(() => rate) })),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
);

describe("DirectorTurnSpend", () => {
  it.effect("charges a goal wake to its agent and a planner turn to the Director, once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(time));
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.saveGoals({ agent: agent("sales", "goal-1"), expectedRevision: 0 });
      yield* agents.save({ agent: agent("director"), expectedRevision: 0 });
      const store = yield* DirectorStore.DirectorStore;
      yield* store.command({ _tag: "board.update", directorAgentId: "director" }, "owner");
      for (const agentId of ["sales", "director"]) {
        yield* store.command({ _tag: "lane.update", agentId, dailyCapUsd: 1 }, "owner");
      }
      const spend = yield* DirectorTurnSpend.DirectorTurnSpend;

      // A turn still running is not charged yet.
      assert.isFalse(yield* spend.handleRunUpdate(run("run-wake", "running")));
      // 10,000 input tokens at $1/M plus 5,000 output at $2/M: $0.02.
      assert.isTrue(yield* spend.handleRunUpdate(run("run-wake")));
      assert.isFalse(yield* spend.handleRunUpdate(run("run-wake")));
      assert.isTrue(yield* spend.handleRunUpdate(run("run-plan")));
      // An ordinary conversation turn is nobody's lane spend.
      assert.isFalse(yield* spend.handleRunUpdate(run("run-chat")));

      const board = yield* store.board;
      assert.equal(board.spentTodayUsd, 0.04);
      const lanes = new Map(board.lanes.map((lane) => [lane.agentId, lane.spentTodayUsd]));
      assert.equal(lanes.get("sales"), 0.02);
      assert.equal(lanes.get("director"), 0.02);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("charges $0 for subscription goal wakes when ServerSettingsService is provided", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(time));
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.saveGoals({ agent: agent("sales", "goal-1"), expectedRevision: 0 });
      const store = yield* DirectorStore.DirectorStore;
      yield* store.command({ _tag: "lane.update", agentId: "sales", dailyCapUsd: 0.01 }, "owner");
      const spend = yield* DirectorTurnSpend.DirectorTurnSpend;

      assert.isTrue(yield* spend.handleRunUpdate(run("run-wake")));

      const board = yield* store.board;
      assert.equal(board.spentTodayUsd, 0);
      assert.equal(board.lanes.find((lane) => lane.agentId === "sales")?.spentTodayUsd, 0);
    }).pipe(
      Effect.provide(
        DirectorTurnSpend.layer.pipe(
          Layer.provideMerge(DirectorStore.layer),
          Layer.provideMerge(AgentWorkspace.layer),
          Layer.provide(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (threadId, _kinds, filter) => {
                const runId = threadId.replace(/^thread-/, "");
                const wanted = (filter as { messageIds?: ReadonlyArray<string> } | undefined)
                  ?.messageIds;
                const message = userMessages[runId];
                return Effect.succeed({
                  messages:
                    message !== undefined && wanted?.includes(message.id)
                      ? [{ ...message, role: "user", runId, text: "", streaming: false }]
                      : [],
                  runs: [
                    {
                      id: runId,
                      providerInstanceId: "codex",
                      modelSelection: { instanceId: "codex", model: "priced" },
                    },
                  ],
                  attempts: [{ id: `attempt-${runId}`, runId }],
                  providerTurns: [
                    {
                      runAttemptId: `attempt-${runId}`,
                      answeringModel: "priced",
                      turnTokenUsage: { inputTokens: 10_000, outputTokens: 5_000 },
                    },
                  ],
                } as never);
              },
            }),
          ),
          Layer.provide(
            Layer.mock(UsageService.UsageService)({ modelRates: Effect.succeed(() => rate) }),
          ),
          Layer.provide(ServerSettingsService.layerTest({})),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
        ),
      ),
    ),
  );
});
