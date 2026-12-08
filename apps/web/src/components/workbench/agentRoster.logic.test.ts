import { describe, expect, it } from "vite-plus/test";

import { findUnusedAgents, type RosterAgent } from "./agentRoster.logic";

const NOW = Date.parse("2026-10-30T00:00:00.000Z");
const agent = (id: string, updatedAt: string, threads: string[] = []): RosterAgent => ({
  profile: { id, name: id },
  primaryThreadId: threads[0] ?? null,
  threadIds: threads,
  archivedAt: null,
  updatedAt,
});

describe("findUnusedAgents", () => {
  it("offers agents idle for two weeks, oldest first", () => {
    const unused = findUnusedAgents({
      agents: [
        agent("ops", "2026-10-04T14:59:39.918Z", ["t-ops"]),
        agent("blank", "2026-10-03T17:59:35.930Z"),
        agent("recent", "2026-10-29T00:00:00.000Z"),
      ],
      threads: [{ id: "t-ops", updatedAt: "2026-10-04T15:00:00.000Z" }],
      keepAgentIds: [],
      now: NOW,
    });
    expect(unused.map((a) => a.profile.id)).toEqual(["blank", "ops"]);
  });

  it("keeps an agent whose conversation was used recently, even if the agent itself was not edited", () => {
    const unused = findUnusedAgents({
      agents: [agent("career", "2026-10-03T17:59:35.930Z", ["t-old", "t-new"])],
      threads: [
        { id: "t-old", updatedAt: "2026-10-04T00:00:00.000Z" },
        { id: "t-new", updatedAt: "2026-10-29T23:00:00.000Z" },
      ],
      keepAgentIds: [],
      now: NOW,
    });
    expect(unused).toEqual([]);
  });

  it("never offers Main or an archived agent", () => {
    const archived = {
      ...agent("gone", "2026-10-01T00:00:00.000Z"),
      archivedAt: "2026-10-02T00:00:00.000Z",
    };
    const unused = findUnusedAgents({
      agents: [agent("main", "2026-10-01T00:00:00.000Z"), archived],
      threads: [],
      keepAgentIds: ["main"],
      now: NOW,
    });
    expect(unused).toEqual([]);
  });

  it("treats an unreadable date as never used", () => {
    const unused = findUnusedAgents({
      agents: [agent("odd", "not a date")],
      threads: [],
      keepAgentIds: [],
      now: NOW,
    });
    expect(unused.map((a) => a.profile.id)).toEqual(["odd"]);
  });
});
