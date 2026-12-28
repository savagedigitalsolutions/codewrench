import { describe, it, expect } from "vite-plus/test";
import type { MobileAgentBoardEntry } from "../../state/agent-board-entries";
import { departments, teamPlan } from "./team-plan";
function member(id: string, env = "one", company = "Example") {
  return {
    agent: {
      environmentId: env,
      id,
      name: id,
      agent: { profile: { name: id, org: { company, department: "Review" } } },
    },
  } as MobileAgentBoardEntry;
}
describe("Team collaboration", () => {
  it("keeps departments separate by company and filters by agent", () => {
    const rows = [member("First"), member("Second", "one", "Other")];
    expect(departments(rows, "review").size).toBe(2);
    expect(Array.from(departments(rows, "SECOND").keys())).toEqual(["Other"]);
  });
  it("preserves sender and recipient, and rejects cross-environment or duplicate handoffs", () => {
    const owner = member("Owner");
    const recipient = member("Recipient");
    const plan = teamPlan("Handoff", [owner, recipient], "Inspect the release")!;
    expect(plan.indexOf("(Owner)")).toBeLessThan(plan.indexOf("(Recipient)"));
    expect(teamPlan("Handoff", [owner, member("Recipient", "two")], "Inspect")).toBeNull();
    expect(teamPlan("Handoff", [owner, owner], "Inspect")).toBeNull();
    expect(teamPlan("Handoff", [owner], "Inspect")).toBeNull();
    expect(teamPlan("Independent Review", [owner, recipient], " ")).toBeNull();
  });
  it("requests a read-only comparison for one agent", () => {
    const plan = teamPlan("What-If Analysis", [member("Planning")], "Change the rollout order");
    expect(plan).toContain("Do not execute");
    expect(teamPlan("What-If Analysis", [member("A"), member("B")], "Review")).toBeNull();
  });
  it("requires explicit approval of agent changes", () => {
    expect(
      teamPlan("Agent Improvement", [member("Reviewer")], "Correct a recurring error"),
    ).toContain("Wait for owner approval");
  });
});
