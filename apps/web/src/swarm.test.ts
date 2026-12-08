import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildSwarmDispatchPrompt,
  deriveSwarmBoardState,
  inferSwarmMemberRole,
  parseSwarmSlashCommand,
} from "./swarm";

describe("swarm", () => {
  it("parses /swarm commands with default and explicit role flags", () => {
    const basic = parseSwarmSlashCommand("/swarm Refactor auth middleware and add tests");
    expect(basic).toEqual({
      goal: "Refactor auth middleware and add tests",
      roles: ["architect", "implementer", "tester", "verifier"],
      requireVerifier: true,
    });

    const custom = parseSwarmSlashCommand("/swarm --roles researcher,implementer Audit API routes");
    expect(custom).toEqual({
      goal: "Audit API routes",
      roles: ["researcher", "implementer", "verifier"],
      requireVerifier: true,
    });

    const withoutVerifier = parseSwarmSlashCommand(
      "/swarm --no-verifier --roles researcher Quick scan",
    );
    expect(withoutVerifier).toEqual({
      goal: "Quick scan",
      roles: ["researcher"],
      requireVerifier: false,
    });

    expect(parseSwarmSlashCommand("/plan something else")).toBeNull();
  });

  it("builds a structured swarm prompt referencing native tools and Verifier gate", () => {
    const parsed = parseSwarmSlashCommand("/swarm Ship dark mode")!;
    const prompt = buildSwarmDispatchPrompt(parsed);
    expect(prompt).toContain("[Ad-Hoc Agent Swarm]");
    expect(prompt).toContain("create_threads");
    expect(prompt).toContain("Mandatory Independent Verifier Gate");
    expect(prompt).toContain("**Verifier**");
  });

  it("derives Kanban board columns, verifier badges, and execution graph edges", () => {
    const rootId = ThreadId.make("thread-root");
    const implId = ThreadId.make("thread-impl");
    const verifierId = ThreadId.make("thread-verifier");
    const testId = ThreadId.make("thread-test");

    const state = deriveSwarmBoardState([
      {
        id: rootId,
        threadId: rootId,
        parentId: null,
        title: "Main Feature Thread",
        status: "running",
        isRoot: true,
      },
      {
        id: implId,
        threadId: implId,
        parentId: rootId,
        title: "[Implementer] Build API handler",
        status: "running",
      },
      {
        id: verifierId,
        threadId: verifierId,
        parentId: implId,
        title: "[Verifier] Audit API handler",
        status: "waiting",
      },
      {
        id: testId,
        threadId: testId,
        parentId: rootId,
        title: "[Tester] Unit test suite",
        status: "completed",
      },
    ]);

    expect(state.verifierCount).toBe(1);
    expect(state.activeCount).toBe(3);
    expect(state.completedCount).toBe(1);
    expect(state.columns.in_progress.map((m) => m.id)).toEqual([rootId, implId]);
    expect(state.columns.verification.map((m) => m.id)).toEqual([verifierId]);
    expect(state.columns.done.map((m) => m.id)).toEqual([testId]);
    expect(state.edges).toEqual([
      { fromId: rootId, toId: implId, kind: "delegates" },
      { fromId: implId, toId: verifierId, kind: "verifies" },
      { fromId: rootId, toId: testId, kind: "delegates" },
    ]);
    expect(state.members.find((m) => m.id === verifierId)?.depth).toBe(2);
    expect(inferSwarmMemberRole("[Reviewer] Final check")).toBe("verifier");
  });
});
