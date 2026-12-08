import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { EXECUTOR_THREAD_TITLE_PREFIX } from "../orchestration-v2/PlannerExecutor.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const now = DateTime.makeUnsafe("2026-12-03T04:00:00.000Z");
const projectId = ProjectId.make("project:pe");
const parentThreadId = ThreadId.make("thread:planner");
const parentRunId = RunId.make("run:planner:1");
const parentRootNodeId = NodeId.make("node:planner:root");
const executorThreadId = ThreadId.make("thread:executor:warm");
const executorTaskId = NodeId.make("node:subagent:executor");
const plannerInstanceId = ProviderInstanceId.make("claudeAgent");
const executorInstanceId = ProviderInstanceId.make("antigravity");

const plannerScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env:pe"),
  threadId: parentThreadId,
  providerSessionId: "session:planner",
  providerInstanceId: plannerInstanceId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: plannerInstanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "claude-opus-4-6", name: "Claude Opus", isCustom: false }],
  } as unknown as ServerProvider,
  {
    instanceId: executorInstanceId,
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", isCustom: false }],
  } as unknown as ServerProvider,
];

function makeParentProjection(
  subagents: ReadonlyArray<OrchestrationV2Subagent> = [],
): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: parentThreadId,
      projectId,
      title: "Refactor auth middleware",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: plannerInstanceId, model: "claude-opus-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: parentThreadId,
      },
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: plannerInstanceId,
      createdAt: now,
      updatedAt: now,
    },
    runs: [
      {
        id: parentRunId,
        threadId: parentThreadId,
        rootNodeId: parentRootNodeId,
        providerInstanceId: plannerInstanceId,
        status: "running",
        ordinal: 1,
      },
    ],
    visibleTurnItems: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents,
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("OrchestratorMcpService planner-executor", () => {
  it.effect("refuses executor_step when disabled and reports disabled status", () =>
    Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const status = yield* service.executorStatus(plannerScope);
      expect(status).toMatchObject({
        enabled: false,
        planner: null,
        executor: null,
        activeExecutorThreadId: null,
        roundsCompleted: 0,
      });

      const failure = yield* Effect.flip(
        service.executorStep(plannerScope, { task: "Inspect auth.ts" }),
      );
      expect(failure.code).toBe("invalid_request");
    }).pipe(
      Effect.provide(
        OrchestratorMcpService.layer.pipe(
          Layer.provide(ServerSettings.layerTest({})),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () => Effect.succeed(makeParentProjection()),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([plannerInstanceId, executorInstanceId]),
              }),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("blocks recursive executor_step calls from an Executor child thread", () =>
    Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const failure = yield* Effect.flip(
        service.executorStep(
          {
            ...plannerScope,
            threadId: executorThreadId,
            providerInstanceId: executorInstanceId,
          },
          { task: "Spawn another executor" },
        ),
      );
      expect(failure.code).toBe("capability_denied");
      expect(failure.message).toContain("NEEDS_REPLAN");
    }).pipe(
      Effect.provide(
        OrchestratorMcpService.layer.pipe(
          Layer.provide(
            ServerSettings.layerTest({
              plannerExecutor: {
                enabled: true,
                planner: null,
                executor: { instanceId: executorInstanceId, model: "gemini-4-hydrogen" },
                maxRoundsPerTurn: 8,
              },
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: () =>
                  Effect.succeed({
                    ...makeParentProjection(),
                    thread: {
                      ...makeParentProjection().thread,
                      id: executorThreadId,
                      title: `${EXECUTOR_THREAD_TITLE_PREFIX}Refactor auth middleware`,
                      lineage: {
                        parentThreadId,
                        relationshipToParent: "subagent",
                        rootThreadId: parentThreadId,
                      },
                    },
                  } as unknown as OrchestrationV2ThreadProjection),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([plannerInstanceId, executorInstanceId]),
              }),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "spawns Executor on round 1 with NEEDS_REPLAN handback and reuses warm session on round 2",
    () =>
      Effect.gen(function* () {
        let dispatchedSpawnCount = 0;
        let sentWarmMessages: Array<{ threadId: string; text: string }> = [];
        let subagents: Array<OrchestrationV2Subagent> = [];

        const round1Run = {
          id: RunId.make("run:executor:1"),
          threadId: executorThreadId,
          rootNodeId: NodeId.make("node:executor:r1"),
          providerInstanceId: executorInstanceId,
          status: "completed",
          ordinal: 1,
        } as unknown as OrchestrationV2Run;
        const round2Run = {
          id: RunId.make("run:executor:2"),
          threadId: executorThreadId,
          rootNodeId: NodeId.make("node:executor:r2"),
          providerInstanceId: executorInstanceId,
          status: "completed",
          ordinal: 2,
        } as unknown as OrchestrationV2Run;

        let childRuns: Array<OrchestrationV2Run> = [];
        let childMessages: Array<Record<string, unknown>> = [];

        const testLayer = OrchestratorMcpService.layer.pipe(
          Layer.provide(
            ServerSettings.layerTest({
              plannerExecutor: {
                enabled: true,
                planner: { instanceId: plannerInstanceId, model: "claude-opus-4-6" },
                executor: { instanceId: executorInstanceId, model: "gemini-4-hydrogen" },
                maxRoundsPerTurn: 8,
              },
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadProjection: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? makeParentProjection(subagents)
                      : ({
                          ...makeParentProjection(),
                          thread: {
                            ...makeParentProjection().thread,
                            id: executorThreadId,
                            title: `${EXECUTOR_THREAD_TITLE_PREFIX}Refactor auth middleware`,
                            modelSelection: {
                              instanceId: executorInstanceId,
                              model: "gemini-4-hydrogen",
                            },
                            providerInstanceId: executorInstanceId,
                          },
                          runs: childRuns,
                          messages: childMessages,
                          turnItems: [],
                          contextTransfers: [],
                          subagents: [],
                          providerThreads: [],
                        } as unknown as OrchestrationV2ThreadProjection),
                  ),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? makeParentProjection(subagents)
                      : ({
                          runs: childRuns,
                          messages: childMessages,
                          turnItems: [],
                          contextTransfers: [],
                          subagents: [],
                          providerThreads: [],
                        } as unknown as OrchestrationV2ThreadProjection),
                  ),
                dispatch: (command) => {
                  if (command.type === "delegated_task.request") {
                    dispatchedSpawnCount += 1;
                    const createdSubagent: OrchestrationV2Subagent = {
                      id: executorTaskId,
                      threadId: parentThreadId,
                      runId: parentRunId,
                      parentNodeId: parentRootNodeId,
                      origin: "app_owned",
                      createdBy: "agent",
                      driver: ProviderDriverKind.make("antigravity"),
                      providerInstanceId: executorInstanceId,
                      providerThreadId: null,
                      childThreadId: executorThreadId,
                      nativeTaskRef: null,
                      prompt: command.task,
                      title:
                        command.title ?? `${EXECUTOR_THREAD_TITLE_PREFIX}Refactor auth middleware`,
                      model: command.modelSelection.model,
                      completionWake: "settled_only",
                      status: "completed",
                      result: "NEEDS_REPLAN: Session token schema is shared with mobile client.",
                      startedAt: now,
                      completedAt: now,
                      updatedAt: now,
                    };
                    subagents = [createdSubagent];
                    childRuns = [round1Run];
                    childMessages = [
                      {
                        id: MessageId.make("msg:exec:1"),
                        threadId: executorThreadId,
                        runId: round1Run.id,
                        role: "assistant",
                        text: "NEEDS_REPLAN: Session token schema is shared with mobile client.",
                        createdAt: now,
                      },
                    ];
                    return Effect.succeed({
                      storedEvents: [
                        {
                          event: {
                            type: "subagent.updated",
                            payload: createdSubagent,
                          },
                        },
                      ],
                    } as never);
                  }
                  return Effect.succeed({ storedEvents: [] } as never);
                },
                sendToThread: (input) => {
                  sentWarmMessages.push({ threadId: input.threadId, text: input.text });
                  childRuns = [round1Run, round2Run];
                  childMessages = [
                    ...childMessages,
                    {
                      id: MessageId.make("msg:exec:2"),
                      threadId: executorThreadId,
                      runId: round2Run.id,
                      role: "assistant",
                      text: "Updated both server and mobile token schemas. All tests pass.",
                      createdAt: now,
                    },
                  ];
                  return Effect.succeed({
                    run: round2Run,
                    delivery: "started",
                  } as never);
                },
                waitForThread: () =>
                  Effect.succeed({
                    threadId: executorThreadId,
                    run: round2Run,
                    timedOut: false,
                  }),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () => Effect.succeed([plannerInstanceId, executorInstanceId]),
              }),
              Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
              NodeCrypto.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // Round 1: spawns fresh warm Executor, receives NEEDS_REPLAN mid-turn!
          const round1 = yield* service.executorStep(plannerScope, {
            task: "Update session token parser",
            files: ["apps/server/src/auth.ts"],
            clientRequestId: "pe-round-1",
          });
          expect(dispatchedSpawnCount).toBe(1);
          expect(round1).toMatchObject({
            executorThreadId,
            taskId: executorTaskId,
            round: 1,
            reusedSession: false,
            status: "needs_replan",
            replanReason: "Session token schema is shared with mobile client.",
            providerInstanceId: executorInstanceId,
            model: "gemini-4-hydrogen",
            waitTimedOut: false,
          });

          // Round 2: Planner replanned mid-turn and reuses the SAME warm Executor session!
          const round2 = yield* service.executorStep(plannerScope, {
            task: "Update both server and mobile token schemas to v2",
            verify: "vp test run auth.test.ts",
            clientRequestId: "pe-round-2",
          });
          expect(dispatchedSpawnCount).toBe(1); // Did NOT spawn a second thread!
          expect(sentWarmMessages).toHaveLength(1);
          expect(sentWarmMessages[0]?.threadId).toBe(executorThreadId);
          expect(sentWarmMessages[0]?.text).toContain('round="2" session="warm_reuse"');
          expect(round2).toMatchObject({
            executorThreadId,
            taskId: executorTaskId,
            runId: round2Run.id,
            round: 2,
            reusedSession: true,
            status: "completed",
            replanReason: null,
            summary: "Updated both server and mobile token schemas. All tests pass.",
            waitTimedOut: false,
          });

          // Status reflects active warm Executor and 2 completed rounds.
          const status = yield* service.executorStatus(plannerScope);
          expect(status).toEqual({
            enabled: true,
            planner: { providerInstanceId: plannerInstanceId, model: "claude-opus-4-6" },
            executor: { providerInstanceId: executorInstanceId, model: "gemini-4-hydrogen" },
            activeExecutorThreadId: executorThreadId,
            roundsCompleted: 2,
            maxRoundsPerTurn: 8,
          });
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
