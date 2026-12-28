import type {
  OrchestratorMcpDelegateTaskInput,
  OrchestrationV2ThreadProjection,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { STUCK_RUN_QUIET_MS } from "../orchestration-v2/RunAdmission.ts";
import { STUCK_STARTING_RUN_NOTICE } from "../orchestration-v2/StuckStartingRunSweep.ts";

const briefs = {
  architect: "Map constraints, interfaces, alternatives and acceptance checks. Do not edit files.",
  builder:
    "Implement the agreed scope. Preserve unrelated changes and test success and failure paths.",
  design_reviewer:
    "Review rendered desktop and mobile states, accessibility and brand fit. Document reproducible issues without editing.",
  qa: "Exercise happy paths, failures and boundaries. Give exact reproduction steps and observed results.",
  independent_verifier:
    "Reproduce the claimed result independently from original evidence. Identify unverified assumptions. Do not change the implementation.",
};

export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  const role = input.role;
  if (!role || role === "general") return input.task;
  const brief =
    role in briefs
      ? briefs[role as keyof typeof briefs] +
        " Hand off the result, evidence (paths or commands), remaining risks and next owner. Stay within existing permissions.\n\n"
      : "";
  return `Act as the ${role} sub-agent for this task.\n\n${brief}${input.task}`;
}

export function quietCandidate(run: OrchestrationV2Run | undefined, now: number) {
  return (
    run?.status === "running" &&
    !!run.startedAt &&
    now - DateTime.toEpochMillis(run.startedAt) > STUCK_RUN_QUIET_MS
  );
}

export function taskHealth(
  run: OrchestrationV2Run | undefined,
  waiting: boolean,
  descendants: boolean,
  now: number,
  items: Pick<OrchestrationV2ThreadProjection["turnItems"][number], "updatedAt">[],
) {
  if (waiting || run?.status === "waiting") return { phase: "waiting" as const };
  if (descendants) return { phase: "waiting_for_children" as const };
  if (run?.status === "starting" && run.admissionHoldReason)
    return { phase: "held" as const, reason: run.admissionHoldReason };
  if (run?.status === "queued" || run?.status === "preparing" || run?.status === "starting")
    return { phase: run.status };
  if (
    quietCandidate(run, now) &&
    !items.some((item) => now - DateTime.toEpochMillis(item.updatedAt) <= STUCK_RUN_QUIET_MS)
  )
    return {
      phase: "quiet" as const,
      reason: "No recorded activity for over two hours. Inspect before intervening. Do not replay.",
    };
  return { phase: "working" as const };
}

export function lostStart(
  taskId: string,
  records: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "runtimeRequests" | "providerTurns" | "turnItems" | "subagents"
  >,
) {
  const [run] = records.runs;
  return (
    !taskId.includes("recover-lost-start") &&
    records.runs.length === 1 &&
    run?.status === "failed" &&
    records.providerTurns.length === 0 &&
    records.runtimeRequests.length === 0 &&
    records.subagents.length === 0 &&
    records.turnItems.some(
      (item) =>
        item.runId === run.id &&
        item.type === "system_notice" &&
        item.message === STUCK_STARTING_RUN_NOTICE,
    )
  );
}
