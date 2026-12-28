import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { MobileAgentBoardEntry } from "../../state/agent-board-entries";
import { teamActivity, teamContext, dependencyThread } from "./team-activity";

const env = EnvironmentId.make("workspace");
const other = EnvironmentId.make("other");
function member(id: string, status: MobileAgentBoardEntry["status"]) {
  return {
    status,
    agent: { id, primaryThreadId: id, environmentId: env },
  } as MobileAgentBoardEntry;
}
function thread(id: string, environmentId = env) {
  return {
    id: ThreadId.make(id),
    environmentId,
    title: "Review " + id,
    deletedAt: null,
    archivedAt: null,
  };
}
describe("Team activity", () => {
  it("preserves board priority even when conversation order differs", () => {
    const rows = [
      member("a", "needs-you"),
      member("b", "failed"),
      member("c", "limited"),
      member("d", "working"),
      member("e", "idle"),
    ];
    const result = teamActivity(
      rows,
      [env],
      ["e", "d", "c", "b", "a"].map((id) => thread(id)),
    );
    expect(result.attention.map((row) => row.thread.title)).toEqual([
      "Review a",
      "Review b",
      "Review c",
    ]);
    expect(result.working.map((row) => row.thread.id)).toEqual(["d"]);
  });
  it("never opens a cached, missing, archived, deleted or cross-environment conversation", () => {
    const rows = ["a", "b", "c", "d"].map((id) => member(id, "needs-you"));
    expect(teamActivity(rows, [other], [thread("a")]).attention).toEqual([]);
    expect(
      teamActivity(
        rows,
        [env, other],
        [
          thread("a", other),
          { ...thread("b"), archivedAt: "2026-12-15" },
          { ...thread("c"), deletedAt: "2026-12-15" },
        ],
      ).attention,
    ).toEqual([]);
  });
});

it("shows quiet runs and handoffs, and links only a unique live counterpart", () => {
  const owner = {
    ...member("one", "idle"),
    agent: { ...member("one", "idle").agent, name: "Owner" },
    waitingOn: ["Reviewer"],
  };
  const worker = {
    ...member("two", "working"),
    agent: { ...member("two", "working").agent, name: "Reviewer" },
    askedBy: "Owner",
    quietMinutes: 18,
    waitingOn: [],
  };
  const entries = [owner, worker];
  expect(teamActivity(entries, [env], [thread("one"), thread("two")]).attention).toHaveLength(2);
  expect(teamContext(worker, "Working")).toContain("No update for 18 min");
  expect(teamContext(owner, "Idle")).toBe("Waiting on Reviewer");
  expect(dependencyThread(owner, "Reviewer", entries)).toBe("two");
  expect(dependencyThread(owner, "Reviewer", [...entries, worker])).toBeNull();
  expect(
    dependencyThread(owner, "Reviewer", [
      { ...worker, agent: { ...worker.agent, environmentId: other } },
    ]),
  ).toBeNull();
});
