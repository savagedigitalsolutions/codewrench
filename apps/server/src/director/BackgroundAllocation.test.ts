// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import type { DirectorItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import cases from "./BackgroundAllocation.cases.json" with { type: "json" };
import {
  balanceBackground,
  canStart,
  dispatchCounts,
  weights,
  workCategory,
} from "./BackgroundAllocation.ts";
import { decide, type KernelItem, type KernelState } from "./DirectorDecide.ts";
import { LANE_QUESTION_HOLD_THRESHOLD } from "./DirectorUrgency.ts";

// claude-config keeps the same file as org/director5/work-mix-cases.json and tests its report
// against it with this same hash. Change the rule, both files and both hashes together.
const CASES_SHA256 = "539d840bfffb7ca1b4f99b307765444636983e380d1427873c3341b60c578f29";

describe("work mix categories", () => {
  it("uses the table the Director report is tested against", () => {
    const text = NodeFS.readFileSync(new URL("./BackgroundAllocation.cases.json", import.meta.url));
    expect(NodeCrypto.createHash("sha256").update(text).digest("hex")).toBe(CASES_SHA256);
    expect(weights).toEqual(cases.weights);
  });

  it.each(cases.cases)("$name: $after", (job) => {
    expect(workCategory(job)).toBe(job.after);
  });

  it("counts launches by department and outcome, and leaves the private lane out", () => {
    const row = { job_kind: "review", goal_id: null, checks_work: 0 };
    expect(
      dispatchCounts(
        [
          { ...row, lane_agent_id: "org:growth-sales", launches: 3 },
          { ...row, lane_agent_id: "org:growth-sales", checks_work: 1, launches: 2 },
          { ...row, lane_agent_id: "org:engineering", goal_id: "leads", launches: 4 },
          { ...row, lane_agent_id: "org:engineering", goal_id: "gone", launches: 5 },
          { ...row, lane_agent_id: "org:finance-admin", goal_id: "leads", launches: 9 },
        ],
        new Map([["leads", "org:acme-marketing"]]),
      ),
    ).toEqual({ revenue: 7, engineering: 0, operations: 0, quality: 7, growth: 0 });
  });

  it("moves a job under a sales outcome forward, but never a held one", () => {
    const item = (id: string, extra: Partial<KernelItem> = {}) =>
      ({
        id: id as DirectorItemId,
        laneAgentId: "org:engineering",
        jobKind: "build",
        origin: "director",
        priority: "normal",
        attempts: 0,
        dependsOn: [],
        createdAt: "2026-12-24T00:00:00.000Z",
        ...extra,
      }) as unknown as KernelItem;
    const order = (sales: Partial<KernelItem>) => {
      const items = [item("a"), item("b", { initiativeId: "leads" as never, ...sales })];
      balanceBackground(
        items,
        new Map(items.map((i) => [i.id, 0])),
        { revenue: 0, engineering: 9, operations: 0, quality: 0, growth: 0 },
        Date.parse("2026-12-24T01:00:00.000Z"),
        new Map([["leads", { ownerAgentId: "org:growth-sales" }]]),
      );
      return items.map((i) => i.id);
    };
    expect(order({})).toEqual(["b", "a"]);
    expect(order({ holdReason: "provider_limit" })).toEqual(["a", "b"]);
    expect(order({ ownerApprovedAt: "2026-12-24T00:30:00.000Z" })).toEqual(["a", "b"]);
  });
});

describe("ready to start", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const at = (when: string | null) =>
    when === null
      ? null
      : when === "past"
        ? "2026-12-24T11:00:00.000Z"
        : "2026-12-24T12:05:00.000Z";
  type Case = (typeof cases.ready)[number];
  const itemOf = (c: Case) =>
    ({
      id: "it" as DirectorItemId,
      title: "Compare the open estimates",
      spec: "Read the export",
      acceptance: [{ kind: "file", target: "/tmp/estimates" }],
      jobKind: "build",
      origin: "director",
      priority: "normal",
      initiativeId: c.outcome === "none" ? null : "leads",
      laneAgentId: c.lane === "none" ? null : "org:growth-sales",
      state: c.state,
      holdReason: c.hold,
      nextAttemptAt: at(c.next),
      attempts: c.attempts,
      maxAttempts: 3,
      dependsOn: c.dependencies.map((_, i) => `dep-${i}`),
      ownerApprovedAt: c.approved ? "2026-12-24T10:00:00.000Z" : null,
      sourceClearedAt: c.sourceCleared ? "2026-12-24T10:00:00.000Z" : null,
      ...(c.handling ? { handlingReason: "final_failure" } : {}),
      plannerRequestedAt: null,
      hardStopApprovedAt: null,
      runId: null,
      threadId: null,
      question: null,
      questionKind: null,
      lastError: null,
      startedAt: null,
      lastProgressAt: null,
      leaseExpiresAt: null,
      costUsd: 0,
      budgetCapUsd: null,
      createdAt: "2026-12-24T09:00:00.000Z",
      updatedAt: "2026-12-24T09:00:00.000Z",
      revision: 0,
    }) as unknown as KernelItem;

  it.each(cases.ready)("$name: $ready", (c) => {
    const item = itemOf(c);
    expect(
      canStart(
        item,
        {
          outcome: c.outcome === "none" ? null : c.outcome,
          dependencies: c.dependencies,
          approved: c.approved,
          lanePaused: c.lane === "paused",
        },
        now,
      ),
    ).toBe(c.ready);
  });

  // The same table through the real dispatcher, with a free slot everywhere.
  it.each(cases.ready)("the kernel agrees: $name", (c) => {
    const item = itemOf(c);
    const isOpen = (state: string) => ["queued", "running", "verifying"].includes(state);
    const dependencies = item.dependsOn.map((id, i) => ({ id, state: c.dependencies[i]! }));
    const state = {
      paused: false,
      hold: null,
      limits: { globalConcurrency: 4, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
      spentTodayUsd: 0,
      hostMemoryUsedPercent: 40,
      initiatives:
        c.outcome === "none"
          ? []
          : [
              {
                id: "leads",
                status: c.outcome,
                budgetCapUsd: c.hold === "initiative_budget" ? 1 : null,
                spentUsd: 1,
              },
            ],
      items: [
        item,
        // More open questions than one department may have.
        ...Array.from(
          { length: c.hold === "questions_waiting" ? LANE_QUESTION_HOLD_THRESHOLD + 1 : 0 },
          (_, i) => ({
            ...itemOf(cases.ready[0]!),
            id: `question-${i}`,
            state: "needs_owner",
            question: "Which one?",
            questionKind: "run_again",
          }),
        ),
        ...dependencies
          .filter((d) => isOpen(d.state))
          .map((d) => ({
            ...itemOf({ ...cases.ready[0]!, lane: "none" }),
            id: d.id,
            state: d.state,
            laneAgentId: "org:other",
          })),
      ],
      finished: new Map(
        dependencies
          .filter((d) => !isOpen(d.state) && d.state !== "missing")
          .map((d) => [d.id, d.state]),
      ),
      lanes:
        c.lane === "no_row" || c.lane === "none"
          ? []
          : [
              {
                agentId: "org:growth-sales",
                maxConcurrent: 1,
                paused: c.lane === "paused",
                dailyCapUsd: c.hold === "lane_budget" ? 1 : null,
                spentTodayUsd: 1,
              },
            ],
    } as unknown as KernelState;
    const started = decide(state, { type: "heartbeat" } as never, now).some(
      (action) => action.type === "dispatch" && action.itemId === item.id,
    );
    expect(started).toBe(c.ready);
  });
});
