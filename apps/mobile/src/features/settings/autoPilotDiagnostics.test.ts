import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type RoutingDailyDiagnostics,
  type RoutingDecision,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  autoPilotDailyRows,
  autoPilotDiagnosticLabel,
  autoPilotThreadSkills,
  autoPilotSkillLabel,
  recentAutoPilotDecisions,
  setAutoPilotSkillEnabled,
} from "./autoPilotDiagnostics";

const decision = (overrides: Partial<RoutingDecision>): RoutingDecision => ({
  mode: "automatic",
  judge: "local",
  capability: "standard",
  effort: "medium",
  fromInstanceId: ProviderInstanceId.make("codex"),
  toInstanceId: ProviderInstanceId.make("codex"),
  fromModel: "old-model",
  toModel: "chosen-model",
  fromEffort: null,
  toEffort: null,
  applied: true,
  overridden: false,
  reason: "Routing reason",
  commandId: "send-1",
  threadId: "thread-1",
  decidedAt: "2026-10-22T10:00:00Z",
  skillName: "review",
  ...overrides,
});

describe("Auto-Pilot diagnostics presentation", () => {
  it("uses stable IDs for dismissals when a display name differs", () => {
    const decisions = [
      decision({
        skillIds: ["reel-review"],
        skillNames: ["Reel Review"],
        skillName: "Reel Review",
      }),
    ];
    expect([...autoPilotThreadSkills(decisions, {})]).toEqual([["thread-1", ["reel-review"]]]);
    expect(autoPilotSkillLabel(decisions, "thread-1", "reel-review")).toBe("Reel Review");
    expect(setAutoPilotSkillEnabled({}, "thread-1", "reel-review", false)).toEqual({
      "thread-1": ["reel-review"],
    });
  });
  it("merges preview histories, deduplicates picks and keeps the latest reason first", () => {
    const older = decision({});
    const current = decision({
      commandId: "send-2",
      decidedAt: "2026-10-22T11:00:00Z",
      reason: "Current reason",
    });
    const otherThread = decision({ threadId: "thread-2" });
    const preview = {
      scorecard: { total: 3, changed: 0, overridden: 0, recent: [older, current, otherThread] },
      threadDecisions: [current],
    };
    expect(recentAutoPilotDecisions(preview)).toEqual([current, older, otherThread]);
    expect(recentAutoPilotDecisions({})).toEqual([]);
  });

  it("keeps dismissed skills reachable even after their decision leaves recent history", () => {
    const skills = autoPilotThreadSkills(
      [decision({ skillNames: ["managed:review", "review", "test"], skillName: "review" })],
      { "thread-1": ["managed:test", "plan"], "older-thread": ["research"] },
    );
    expect([...skills]).toEqual([
      ["thread-1", ["review", "test", "plan"]],
      ["older-thread", ["research"]],
    ]);
  });

  it("suppresses and re-enables skills per thread without mutating or dropping other dismissals", () => {
    const original = { "thread-1": ["review"], "thread-2": ["test"] };
    expect(setAutoPilotSkillEnabled(original, "thread-1", "review", false)).toEqual(original);
    const suppressed = setAutoPilotSkillEnabled(original, "thread-1", "plan", false);
    expect(suppressed).toEqual({ "thread-1": ["review", "plan"], "thread-2": ["test"] });
    const restored = setAutoPilotSkillEnabled(suppressed, "thread-1", "review", true);
    expect(restored["thread-1"]).toEqual(["plan"]);
    expect(setAutoPilotSkillEnabled(restored, "thread-1", "plan", true)).toEqual({
      "thread-1": [],
      "thread-2": ["test"],
    });
    expect(original).toEqual({ "thread-1": ["review"], "thread-2": ["test"] });
  });

  it("persists restoration of the final dismissal through the shared settings merge", () => {
    const suppressed = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      autoPilotDismissedSkills: { "thread-1": ["managed:review"], "thread-2": ["test"] },
    });
    const restored = applyServerSettingsPatch(suppressed, {
      autoPilotDismissedSkills: setAutoPilotSkillEnabled(
        suppressed.autoPilotDismissedSkills,
        "thread-1",
        "review",
        true,
      ),
    });
    expect(restored.autoPilotDismissedSkills).toEqual({ "thread-1": [], "thread-2": ["test"] });
    expect([...autoPilotThreadSkills([], restored.autoPilotDismissedSkills)]).toEqual([
      ["thread-2", ["test"]],
    ]);
  });

  it("labels daily counts from server measurements and keeps completions distinct from success", () => {
    const daily: RoutingDailyDiagnostics = {
      since: "2026-10-22T00:00:00Z",
      decisions: 9,
      changed: 4,
      applied: 7,
      retained: 5,
      modelChanges: 2,
      accountFailovers: 1,
      escalations: 1,
      classificationMs: 341,
      timeouts: 1,
      withoutDiagnostics: 2,
      outcomes: {
        provider_completion: 3,
        verified_success: 1,
        user_correction: 1,
        cancellation: 0,
        quota_failure: 1,
        auth_failure: 0,
        infrastructure_failure: 0,
        task_quality_failure: 1,
        unknown: 2,
      },
    };
    const rows = new Map(autoPilotDailyRows(daily));
    expect(rows.get("Decisions suggesting a change")).toBe(4);
    expect(rows.get("Kept account and model")).toBe(5);
    expect(rows.get("Model changes")).toBe(2);
    expect(rows.get("Classification time (total ms)")).toBe(341);
    expect(autoPilotDiagnosticLabel("provider_completion")).toBe("Provider completion");
    expect(autoPilotDiagnosticLabel("verified_success")).toBe("Verified success");
    expect(autoPilotDiagnosticLabel("classification_timeout")).toBe("Classification timeout");
    expect(autoPilotDiagnosticLabel("Kept this thread's model.")).toBe("Kept this thread's model.");
    expect(autoPilotDiagnosticLabel("Selected the custom_model model.")).toBe(
      "Selected the custom_model model.",
    );
  });
});
