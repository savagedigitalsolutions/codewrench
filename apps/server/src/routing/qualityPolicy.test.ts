import { describe, expect, it } from "vite-plus/test";
import { evaluateQualityPolicy, type QualityPolicyInput } from "./qualityPolicy.ts";
import {
  alternative,
  baseline,
  current,
  profile,
  taskCases,
} from "./fixtures/qualityPolicyCases.ts";

const evaluate = (overrides: Partial<QualityPolicyInput> = {}) =>
  evaluateQualityPolicy({ ...baseline, ...overrides });
const failures: QualityPolicyInput["outcomes"] = [
  { taskId: "task-1", turnId: "1", kind: "quality-failure", evidence: "review: incorrect patch" },
  { taskId: "task-1", turnId: "2", kind: "quality-failure", evidence: "test: regression persists" },
];
const escalation: Partial<QualityPolicyInput> = {
  newThread: false,
  outcomes: failures,
  profiles: { local: profile, current: { ...profile, ...current, taskClasses: { editing: 1 } } },
};

describe("quality policy offline routing correctness (not task success)", () => {
  it.each(taskCases)("routes $name only with explicit evidence", ({ requirements }) => {
    const result = evaluate({ requirements });
    expect(result.shadow).toEqual({ ...alternative, reason: "quality_evidence", changed: false });
    expect(evaluate({ requirements, profiles: {} }).shadow.instanceId).toBe(current.instanceId);
  });
  it.each([
    ["task_quality_unverified", { taskClasses: { writing: 3 as const } }],
    ["tool_unverified:edit", { tools: [] }],
    ["context_unverified", { contextTokens: 100 }],
    ["effort_unverified", { efforts: [] }],
    ["capability_evidence_invalid", { verifiedAt: "not-a-date" }],
    ["capability_evidence_invalid", { verifiedAt: "2027-01-01" }],
    ["capability_evidence_invalid", { verifiedAt: "2026-09-22T00:00:00Z" }],
    ["capability_evidence_invalid", { verifiedAt: "2026-09-01", expiresAt: "2027-01-01" }],
    ["capability_evidence_invalid", { expiresAt: "2026-10-21" }],
  ])("excludes unsupported evidence: %s", (reason, patch) => {
    const result = evaluate({ profiles: { local: { ...profile, ...patch } } });
    expect(result.shadow.instanceId).toBe(current.instanceId);
    expect(
      result.candidates.find((c) => c.instanceId === alternative.instanceId)?.reasons,
    ).toContain(reason);
  });
  it("requires exact attachment support and exact provider/model binding", () => {
    expect(
      evaluate({ requirements: { ...baseline.requirements, attachments: ["video/mp4"] } }).shadow
        .instanceId,
    ).toBe(current.instanceId);
    expect(
      evaluate({ profiles: { local: { ...profile, model: "lookalike" } } }).shadow.instanceId,
    ).toBe(current.instanceId);
    expect(evaluate({ profiles: { one: profile, two: profile } }).candidates[0]?.reasons).toContain(
      "capability_evidence_ambiguous",
    );
  });
  it.each(["budget", "quota", "auth", "unavailable", "paid_use_disabled", "held_back"])(
    "preserves caller constraint %s",
    (reason) => {
      const result = evaluate({ candidates: [{ ...alternative, blockedReasons: [reason] }] });
      expect(result.shadow.instanceId).toBe(current.instanceId);
      expect(result.candidates[0]).toMatchObject({ eligible: false, reasons: [reason] });
    },
  );
  it("preserves pinning and in-flight turns", () => {
    expect(evaluate({ pinned: true }).shadow).toMatchObject({
      ...current,
      reason: "pinned",
      changed: true,
    });
    expect(evaluate({ atTurnBoundary: false }).shadow.reason).toBe("turn_in_progress");
  });
  it("honors explicit user ladder order among evidenced eligible choices", () => {
    const profiles = {
      local: { ...profile, taskClasses: { editing: 3 as const } },
      current: { ...profile, ...current },
    };
    const candidates = [
      { ...current, blockedReasons: [], userLadderRank: 0 },
      { ...alternative, blockedReasons: [], userLadderRank: 1 },
    ];
    expect(evaluate({ profiles, candidates }).shadow.instanceId).toBe(current.instanceId);
    expect(
      evaluate({
        profiles,
        candidates: candidates.map((c) => ({
          instanceId: c.instanceId,
          model: c.model,
          blockedReasons: c.blockedReasons,
        })),
      }).shadow.instanceId,
    ).toBe(alternative.instanceId);
  });
  it("is deterministic under candidate/profile reordering and does not mutate inputs", () => {
    const before = JSON.stringify(baseline);
    expect(evaluate({ candidates: baseline.candidates.toReversed() })).toEqual(evaluate());
    expect(JSON.stringify(baseline)).toBe(before);
  });
  it("escalates only on distinct consecutive evidenced quality failures", () => {
    expect(evaluate(escalation).shadow.reason).toBe("quality_escalation");
    expect(evaluate({ ...escalation, outcomes: failures.slice(0, 1) }).shadow.reason).toBe(
      "task_stable",
    );
    expect(evaluate({ ...escalation, outcomes: [failures[0]!, failures[0]!] }).shadow.reason).toBe(
      "task_stable",
    );
    expect(
      evaluate({ ...escalation, outcomes: failures.map((f) => ({ ...f, evidence: "" })) }).shadow
        .reason,
    ).toBe("task_stable");
    expect(
      evaluate({ ...escalation, outcomes: failures.map((f) => ({ ...f, taskId: "old" })) }).shadow
        .reason,
    ).toBe("task_stable");
  });
  it.each(["infra", "cancel", "auth", "approval", "success"] as const)(
    "%s breaks a quality failure streak",
    (kind) => {
      expect(
        evaluate({ ...escalation, outcomes: [failures[0]!, { ...failures[1]!, kind }] }).shadow
          .reason,
      ).toBe("task_stable");
    },
  );
  it("allows evidenced harder-task escalation, never mid-turn or twice in one task", () => {
    const harder = {
      ...escalation,
      outcomes: [],
      taskChange: { harder: true, evidence: "scope expanded to multi-file debugging" },
    };
    expect(evaluate(harder).shadow.reason).toBe("quality_escalation");
    expect(evaluate({ ...harder, atTurnBoundary: false }).shadow.reason).toBe("turn_in_progress");
    expect(evaluate({ ...harder, escalationsForTask: 1 }).shadow.reason).toBe(
      "task_escalation_limit",
    );
    expect(evaluate({ ...harder, taskChange: { harder: true, evidence: "" } }).shadow.reason).toBe(
      "task_stable",
    );
  });
  it("does not treat unknown quality or a lateral move as escalation", () => {
    expect(evaluate({ ...escalation, profiles: baseline.profiles }).shadow.reason).toBe(
      "current_quality_unverified",
    );
    expect(
      evaluate({
        ...escalation,
        profiles: { local: profile, current: { ...profile, ...current, verifiedAt: "2025-01-01" } },
      }).shadow.reason,
    ).toBe("current_quality_unverified");
    expect(
      evaluate({ ...escalation, profiles: { local: profile, current: { ...profile, ...current } } })
        .shadow.reason,
    ).toBe("no_evidenced_candidate");
  });
  it("does not infer current-task quality from evidence for another class", () => {
    expect(
      evaluate({
        ...escalation,
        profiles: {
          local: profile,
          current: { ...profile, ...current, taskClasses: { writing: 3 } },
        },
      }).shadow.reason,
    ).toBe("current_quality_unverified");
  });
  it("replays the one-escalation budget across turns without resetting on repeated failures", () => {
    const first = evaluate(escalation);
    const next = { instanceId: first.shadow.instanceId, model: first.shadow.model };
    const stronger = { ...alternative, model: "stronger" };
    const second = evaluate({
      ...escalation,
      current: next,
      legacy: next,
      escalationsForTask: 1,
      candidates: [
        { ...next, blockedReasons: [] },
        { ...stronger, blockedReasons: [] },
      ],
      profiles: {
        local: profile,
        stronger: { ...profile, ...stronger, taskClasses: { editing: 3 } },
      },
    });
    expect(first.shadow.reason).toBe("quality_escalation");
    expect(second.shadow).toEqual({ ...next, reason: "task_escalation_limit", changed: false });
  });
  it("breaks equivalent non-current choices by stable model ID regardless of input order", () => {
    const alpha = { ...alternative, model: "alpha" };
    const zeta = { ...alternative, model: "zeta" };
    const candidates = [
      { ...zeta, blockedReasons: [] },
      { ...alpha, blockedReasons: [] },
    ];
    const profiles = { zeta: { ...profile, ...zeta }, alpha: { ...profile, ...alpha } };
    expect(evaluate({ candidates, profiles }).shadow.model).toBe("alpha");
    expect(
      evaluate({
        candidates: candidates.toReversed(),
        profiles: { alpha: profiles.alpha, zeta: profiles.zeta },
      }),
    ).toEqual(evaluate({ candidates, profiles }));
  });
});
