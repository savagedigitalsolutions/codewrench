import {
  DEFAULT_SERVER_SETTINGS,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  EXECUTOR_THREAD_TITLE_PREFIX,
  buildExecutorStepPrompt,
  buildExecutorThreadTitle,
  buildPlannerOrchestratorInstructions,
  findWarmExecutorSubagent,
  isExecutorChildThread,
  parseExecutorOutcome,
  resolveEffectivePlannerExecutor,
} from "./PlannerExecutor.ts";

function makeSubagent(overrides: Partial<OrchestrationV2Subagent>): OrchestrationV2Subagent {
  return {
    id: NodeId.make("node:subagent:1"),
    threadId: ThreadId.make("thread:parent"),
    runId: null,
    parentNodeId: NodeId.make("node:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    providerThreadId: null,
    childThreadId: ThreadId.make("thread:executor:1"),
    nativeTaskRef: null,
    prompt: "Run step",
    title: `${EXECUTOR_THREAD_TITLE_PREFIX}Parent task`,
    model: "gemini-4-hydrogen",
    status: "completed",
    result: "Done",
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-12-03T01:00:00.000Z"),
    ...overrides,
  };
}

describe("PlannerExecutor", () => {
  it("resolves effective config only when enabled with an executor model", () => {
    expect(resolveEffectivePlannerExecutor(DEFAULT_SERVER_SETTINGS)).toBeNull();

    const enabledWithoutExecutor = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      plannerExecutor: {
        enabled: true,
        planner: null,
        executor: null,
        maxRoundsPerTurn: 8,
      },
    });
    expect(resolveEffectivePlannerExecutor(enabledWithoutExecutor)).toBeNull();

    const enabledWithExecutor = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      plannerExecutor: {
        enabled: true,
        planner: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        executor: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-hydrogen",
        },
        maxRoundsPerTurn: 6,
      },
    });
    const effective = resolveEffectivePlannerExecutor(enabledWithExecutor);
    expect(effective).toEqual({
      planner: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      executor: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-hydrogen",
      },
      maxRoundsPerTurn: 6,
    });

    // Clearing planner back to null replaces whole without leaving stale keys.
    const clearedPlanner = applyServerSettingsPatch(enabledWithExecutor, {
      plannerExecutor: {
        enabled: true,
        planner: null,
        executor: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-hydrogen",
        },
        maxRoundsPerTurn: 6,
      },
    });
    expect(clearedPlanner.plannerExecutor.planner).toBeNull();
  });

  it("identifies executor child threads and prevents false positives", () => {
    expect(
      isExecutorChildThread({
        title: `${EXECUTOR_THREAD_TITLE_PREFIX}Fix auth`,
        lineage: {
          rootThreadId: ThreadId.make("thread-root"),
          parentThreadId: ThreadId.make("thread:parent"),
          relationshipToParent: "subagent",
        },
      }),
    ).toBe(true);

    expect(
      isExecutorChildThread({
        title: `${EXECUTOR_THREAD_TITLE_PREFIX}Top level`,
        lineage: {
          rootThreadId: ThreadId.make("thread-root"),
          parentThreadId: null,
          relationshipToParent: null,
        },
      }),
    ).toBe(false);

    expect(
      isExecutorChildThread({
        title: "Regular subagent",
        lineage: {
          rootThreadId: ThreadId.make("thread-root"),
          parentThreadId: ThreadId.make("thread:parent"),
          relationshipToParent: "subagent",
        },
      }),
    ).toBe(false);
  });

  it("finds the most recently updated warm executor matching providerInstanceId and model", () => {
    const older = makeSubagent({
      id: NodeId.make("node:subagent:older"),
      childThreadId: ThreadId.make("thread:executor:older"),
      updatedAt: DateTime.makeUnsafe("2026-12-03T01:00:00.000Z"),
    });
    const newer = makeSubagent({
      id: NodeId.make("node:subagent:newer"),
      childThreadId: ThreadId.make("thread:executor:newer"),
      updatedAt: DateTime.makeUnsafe("2026-12-03T02:00:00.000Z"),
    });
    const differentModel = makeSubagent({
      id: NodeId.make("node:subagent:other"),
      childThreadId: ThreadId.make("thread:executor:other"),
      model: "claude-sonnet-4-6",
      updatedAt: DateTime.makeUnsafe("2026-12-03T03:00:00.000Z"),
    });

    const warm = findWarmExecutorSubagent({
      subagents: [older, differentModel, newer],
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-hydrogen",
      },
    });
    expect(warm?.childThreadId).toBe(ThreadId.make("thread:executor:newer"));

    const missed = findWarmExecutorSubagent({
      subagents: [older, newer],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      },
    });
    expect(missed).toBeNull();
  });

  it("parses NEEDS_REPLAN handback markers accurately", () => {
    expect(parseExecutorOutcome(null)).toEqual({ needsReplan: false, replanReason: null });
    expect(parseExecutorOutcome("Updated auth.ts and tests passed.")).toEqual({
      needsReplan: false,
      replanReason: null,
    });
    expect(parseExecutorOutcome("NEEDS_REPLAN: Token schema is shared with apps/mobile.")).toEqual({
      needsReplan: true,
      replanReason: "Token schema is shared with apps/mobile.",
    });
    expect(parseExecutorOutcome("Found conflict.\nneeds_replan:   ")).toEqual({
      needsReplan: true,
      replanReason: "Executor requested replanning.",
    });
  });

  it("builds concise planner instructions, executor prompts, and bounded titles", () => {
    const title = buildExecutorThreadTitle("   ");
    expect(title).toBe(`${EXECUTOR_THREAD_TITLE_PREFIX}Task`);

    const plannerPrompt = buildPlannerOrchestratorInstructions({
      plannerLabel: "gemini-4-neon",
      executorLabel: "gemini-4-hydrogen (antigravity)",
      maxRoundsPerTurn: 8,
    });
    expect(plannerPrompt).toContain("<planner_executor_orchestrator>");
    expect(plannerPrompt).toContain("executor_step");
    expect(plannerPrompt).toContain("needs_replan");

    const stepPrompt = buildExecutorStepPrompt({
      task: "Implement validation helper",
      files: ["packages/contracts/src/settings.ts"],
      verify: "vp test run PlannerExecutor.test.ts",
      round: 2,
      reusedSession: true,
    });
    expect(stepPrompt).toContain('round="2" session="warm_reuse"');
    expect(stepPrompt).toContain("packages/contracts/src/settings.ts");
    expect(stepPrompt).toContain("vp test run PlannerExecutor.test.ts");
    expect(stepPrompt).toContain("NEEDS_REPLAN:");
  });
});
