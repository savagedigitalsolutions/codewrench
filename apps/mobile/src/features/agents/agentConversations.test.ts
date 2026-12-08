import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { agentConversations } from "./agentConversations";

const MAC = "env-mac" as EnvironmentId;
const SERVER = "env-server" as EnvironmentId;

const thread = (
  id: string,
  updatedAt: string,
  extra: { environmentId?: EnvironmentId; archivedAt?: string | null } = {},
) => ({
  environmentId: MAC,
  id,
  title: `Title ${id}`,
  updatedAt,
  archivedAt: null,
  ...extra,
});

describe("agentConversations", () => {
  it("lists the agent's conversations newest first and marks the main one", () => {
    const rows = agentConversations({ primaryThreadId: "main", threadIds: ["main", "side"] }, MAC, [
      thread("main", "2026-10-01T00:00:00.000Z"),
      thread("side", "2026-10-02T00:00:00.000Z"),
      thread("unrelated", "2026-10-03T00:00:00.000Z"),
    ] as never);
    expect(rows.map((r) => [r.threadId, r.main])).toEqual([
      ["side", false],
      ["main", true],
    ]);
  });

  it("leaves out archived threads and threads on another environment", () => {
    const rows = agentConversations({ primaryThreadId: "main", threadIds: ["main", "old"] }, MAC, [
      thread("main", "2026-10-01T00:00:00.000Z", { environmentId: SERVER }),
      thread("old", "2026-10-02T00:00:00.000Z", { archivedAt: "2026-10-03T00:00:00.000Z" }),
    ] as never);
    expect(rows).toEqual([]);
  });
});
