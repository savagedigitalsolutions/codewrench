import type {
  ModelSelection,
  OrchestrationV2Subagent,
  OrchestrationV2AppThread,
  PlannerExecutorSettings,
  ServerSettings,
} from "@t3tools/contracts";

export const EXECUTOR_THREAD_TITLE_PREFIX = "[Executor] ";

const NEEDS_REPLAN_LINE_PATTERN = /^NEEDS_REPLAN\s*:\s*(.*)$/i;

export interface EffectivePlannerExecutor {
  readonly planner: ModelSelection | null;
  readonly executor: ModelSelection;
  readonly maxRoundsPerTurn: number;
}

export function resolveEffectivePlannerExecutor(
  settings: Partial<Pick<ServerSettings, "plannerExecutor">> | null | undefined,
): EffectivePlannerExecutor | null {
  const config: PlannerExecutorSettings | undefined = settings?.plannerExecutor;
  if (!config?.enabled || config.executor === null) {
    return null;
  }
  return {
    planner: config.planner,
    executor: config.executor,
    maxRoundsPerTurn: config.maxRoundsPerTurn,
  };
}

export function isExecutorChildThread(thread: {
  readonly title?: string | null;
  readonly lineage?: OrchestrationV2AppThread["lineage"] | null;
}): boolean {
  return (
    thread.lineage?.relationshipToParent === "subagent" &&
    typeof thread.title === "string" &&
    thread.title.startsWith(EXECUTOR_THREAD_TITLE_PREFIX)
  );
}

export function buildExecutorThreadTitle(parentTitle: string): string {
  const trimmed = parentTitle.trim();
  const base = trimmed.length > 0 ? trimmed : "Task";
  const maxBaseLength = 80 - EXECUTOR_THREAD_TITLE_PREFIX.length;
  return `${EXECUTOR_THREAD_TITLE_PREFIX}${base.slice(0, maxBaseLength)}`;
}

/**
 * Finds the most recently updated warm app-owned Executor subagent on the parent thread
 * matching the configured Executor instance and model. Switching the configured Executor
 * model automatically misses this lookup and spawns a fresh warm Executor session.
 */
export function findWarmExecutorSubagent(input: {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly modelSelection: Pick<ModelSelection, "instanceId" | "model">;
}): OrchestrationV2Subagent | null {
  const matches = input.subagents.filter(
    (subagent) =>
      subagent.origin === "app_owned" &&
      subagent.childThreadId !== null &&
      subagent.title !== null &&
      subagent.title.startsWith(EXECUTOR_THREAD_TITLE_PREFIX) &&
      subagent.providerInstanceId === input.modelSelection.instanceId &&
      subagent.model === input.modelSelection.model,
  );
  if (matches.length === 0) return null;
  return (
    matches.toSorted(
      (left, right) => right.updatedAt.epochMilliseconds - left.updatedAt.epochMilliseconds,
    )[0] ?? null
  );
}

export function buildPlannerOrchestratorInstructions(input: {
  readonly plannerLabel: string;
  readonly executorLabel: string;
  readonly maxRoundsPerTurn: number;
}): string {
  return [
    "<planner_executor_orchestrator>",
    `You are operating as the **Planner** (${input.plannerLabel}) with a warm, persistent **Executor** (${input.executorLabel}) sharing this exact workspace checkout.`,
    "",
    "How to collaborate mid-turn:",
    "- Stay focused on architecture, diagnosis, tradeoffs, task decomposition, reviewing results, and communicating clearly with the user.",
    "- Delegate concrete codebase searches, repetitive file edits, builds, lints, and test runs to `executor_step` in focused, self-contained batches.",
    "- `executor_step` reuses the same warm Executor session across calls (preserving its working context and cache). Pass `resetSession: true` only when starting an unrelated task.",
    '- Bidirectional replanning: if `executor_step` returns `status: "needs_replan"`, read `replanReason`, adjust the plan yourself, and issue the next `executor_step` (or ask the user if a product decision is needed) — all within this turn.',
    `- Aim for concise handoffs (recommended limit: ${input.maxRoundsPerTurn} rounds per user turn). Verify final results before reporting completion.`,
    "</planner_executor_orchestrator>",
  ].join("\n");
}

export function buildExecutorStepPrompt(input: {
  readonly task: string;
  readonly files?: ReadonlyArray<string>;
  readonly verify?: string;
  readonly round: number;
  readonly reusedSession: boolean;
}): string {
  const sections: Array<string> = [
    `<executor_step round="${input.round}" session="${input.reusedSession ? "warm_reuse" : "fresh"}">`,
    "You are the **Executor** collaborating mid-turn with a Planner on this shared checkout.",
    "Execute ONLY the scoped batch below quickly and accurately.",
    "",
    "Task:",
    input.task.trim(),
  ];
  if (input.files !== undefined && input.files.length > 0) {
    sections.push("", "Focus files:", ...input.files.map((file) => `- ${file}`));
  }
  if (input.verify !== undefined && input.verify.trim().length > 0) {
    sections.push("", "Verification to run before reporting back:", input.verify.trim());
  }
  sections.push(
    "",
    "Reporting contract:",
    "- Do NOT spawn subagents or call `executor_step`.",
    "- If you hit an architectural ambiguity, unexpected conflict, missing requirement, or blocking failure outside this batch, STOP immediately and start your final message with:",
    "  NEEDS_REPLAN: <concise reason and what the Planner needs to decide>",
    "- Otherwise, report concisely: what changed (files/symbols), verification command results, and any concrete caveats.",
    "</executor_step>",
  );
  return sections.join("\n");
}

export interface ExecutorOutcome {
  readonly needsReplan: boolean;
  readonly replanReason: string | null;
}

export function parseExecutorOutcome(summary: string | null): ExecutorOutcome {
  if (summary === null) {
    return { needsReplan: false, replanReason: null };
  }
  const lines = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    const match = NEEDS_REPLAN_LINE_PATTERN.exec(line);
    if (match !== null) {
      const reason = match[1]?.trim() ?? "";
      return {
        needsReplan: true,
        replanReason: reason.length > 0 ? reason : "Executor requested replanning.",
      };
    }
  }
  return { needsReplan: false, replanReason: null };
}
