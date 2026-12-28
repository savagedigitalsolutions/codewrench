import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2Run, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { STUCK_STARTING_RUN_NOTICE } from "../orchestration-v2/StuckStartingRunSweep.ts";
import { taskHealth, taskPrompt, lostStart } from "./DelegationHealth.ts";

const now = 10_000_000;
const run = {
  id: "run",
  status: "running",
  startedAt: DateTime.makeUnsafe(0),
} as OrchestrationV2Run;
describe("delegation evidence", () => {
  it("retains existing prompts and specializes handoffs", () => {
    assert.equal(taskPrompt({ task: "scope" }), "scope");
    for (const role of [
      "architect",
      "builder",
      "qa",
      "design_reviewer",
      "independent_verifier",
    ] as const)
      assert.include(taskPrompt({ task: "scope", role }), "evidence");
  });
  it("distinguishes admission, user and child waits from inactivity", () => {
    const held = {
      ...run,
      status: "starting" as const,
      admissionHoldReason: "Waiting for a free slot (16 running)",
    };
    assert.deepEqual(taskHealth(held, false, false, now, []), {
      phase: "held",
      reason: held.admissionHoldReason,
    });
    assert.equal(taskHealth(run, true, false, now, []).phase, "waiting");
    assert.equal(taskHealth(run, false, true, now, []).phase, "waiting_for_children");
    assert.equal(taskHealth(run, false, false, now, []).phase, "quiet");
    assert.equal(
      taskHealth({ ...run, admissionHoldReason: "stale" }, false, false, now, [
        { updatedAt: DateTime.makeUnsafe(now - 1) },
      ]).phase,
      "working",
    );
  });
  it("permits only one replacement for a sweep-confirmed lost start", () => {
    const records = {
      runs: [{ ...run, status: "failed" }],
      turnItems: [{ type: "system_notice", runId: "run", message: STUCK_STARTING_RUN_NOTICE }],
      runtimeRequests: [],
      providerTurns: [],
      subagents: [],
    } as unknown as OrchestrationV2ThreadProjection;
    assert.isTrue(lostStart("original", records));
    assert.isFalse(lostStart("node:command%3Arecover-lost-start", records));
    for (const changes of [
      { runs: [run] },
      { runs: [...records.runs, run] },
      { turnItems: [] },
      { runtimeRequests: [{ status: "pending" }] },
      { providerTurns: [{}] },
      { subagents: [{}] },
    ])
      assert.isFalse(
        lostStart("original", { ...records, ...changes } as OrchestrationV2ThreadProjection),
      );
  });
});
