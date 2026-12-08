import {
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  turnItemIsRoutineCoordination,
  turnItemIsWorkspacePreparation,
} from "./turnItemPresentation.ts";

function command(input: string): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-08-03T00:00:00.000Z");
  return {
    id: TurnItemId.make("item-command"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: "Workspace ready",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input,
    output: "Workspace preparation completed.",
    exitCode: 0,
  };
}

describe("turnItemIsWorkspacePreparation", () => {
  it("identifies the synthetic workspace preparation command", () => {
    expect(turnItemIsWorkspacePreparation(command("Preparing workspace"))).toBe(true);
    expect(turnItemIsWorkspacePreparation(command("prepare workspace"))).toBe(false);
  });
});

it.each(["delegated_task", "subagent", "command", "background_task", "monitor"] as const)(
  "classifies %s notifications using source and outcome, never their summary",
  (kind) => {
    const base = command("test");
    if (base.type !== "command_execution") throw new Error("fixture");
    const notification: OrchestrationV2TurnItem = {
      ...base,
      type: "notification",
      source: kind === "delegated_task" ? { kind, taskIds: [NodeId.make("task")] } : { kind },
      outcome: "completed",
      summary: "Please review this human-looking text",
    };
    expect(turnItemIsRoutineCoordination(notification)).toBe(true);
    expect(turnItemIsRoutineCoordination({ ...notification, outcome: "failed" })).toBe(false);
  },
);
it("routes internal standalone lifecycle events but preserves a human stop result", () => {
  const base = command("test");
  if (base.type !== "command_execution") throw new Error("fixture");
  const event: OrchestrationV2TurnItem = {
    ...base,
    type: "run_interrupt_result",
    message: "Stopped",
  };
  expect(turnItemIsRoutineCoordination(event)).toBe(false);
  expect(
    turnItemIsRoutineCoordination(event, {
      runs: [{ id: String(event.runId), userMessageId: "agent-input" }],
      messages: [{ id: "agent-input", role: "user", createdBy: "agent", creationSource: "mcp" }],
    }),
  ).toBe(true);
  expect(turnItemIsRoutineCoordination({ ...event, type: "run_interrupt_request" })).toBe(true);
});
