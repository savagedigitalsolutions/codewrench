import type { AgentBoardThread } from "@t3tools/client-runtime/state/agent-board";
import type { EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildEnvironmentsAgentBoard, withCachedAgentBoards } from "./agent-board-entries";

const MAC = "env-mac" as EnvironmentId;
const SERVER = "env-server" as EnvironmentId;

const agent = (id: string, extra: Partial<WorkspaceAgent> = {}) =>
  ({
    profile: { id, name: id },
    primaryThreadId: `t-${id}`,
    threadIds: [`t-${id}`],
    archivedAt: null,
    ...extra,
  }) as unknown as WorkspaceAgent;

const thread = (
  environmentId: EnvironmentId,
  id: string,
  extra: Partial<AgentBoardThread> = {},
): AgentBoardThread =>
  ({
    environmentId,
    id,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    ...extra,
  }) as unknown as AgentBoardThread;

describe("buildEnvironmentsAgentBoard", () => {
  it("puts agents from every environment on one board, most urgent first", () => {
    const entries = buildEnvironmentsAgentBoard(
      [
        { environmentId: MAC, agents: [agent("idle")], pendingCheckIns: {} },
        { environmentId: SERVER, agents: [agent("asks")], pendingCheckIns: { asks: 2 } },
      ],
      [thread(MAC, "t-idle"), thread(SERVER, "t-asks", { hasPendingUserInput: true })],
    );
    expect(
      entries.map((e) => [e.agent.id, e.agent.environmentId, e.status, e.pendingCheckIns]),
    ).toEqual([
      ["asks", SERVER, "needs-you", 2],
      ["idle", MAC, "idle", 0],
    ]);
  });

  it("shows a synced agent once, from the environment where it needs attention", () => {
    const entries = buildEnvironmentsAgentBoard(
      [
        { environmentId: MAC, agents: [agent("bot")], pendingCheckIns: {} },
        { environmentId: SERVER, agents: [agent("bot")], pendingCheckIns: {} },
      ],
      [thread(MAC, "t-bot"), thread(SERVER, "t-bot", { hasPendingApprovals: true })],
    );
    expect(entries.map((e) => [e.agent.environmentId, e.status, e.need])).toEqual([
      [SERVER, "needs-you", "approval"],
    ]);
  });

  it("leaves archived agents off the board", () => {
    const entries = buildEnvironmentsAgentBoard(
      [
        {
          environmentId: MAC,
          agents: [agent("kept"), agent("gone", { archivedAt: "2026-10-01T00:00:00.000Z" })],
          pendingCheckIns: {},
        },
      ],
      [],
    );
    expect(entries.map((e) => e.agent.id)).toEqual(["kept"]);
  });

  it("lists an agent with no conversation yet as Not Started", () => {
    const [entry] = buildEnvironmentsAgentBoard(
      [
        {
          environmentId: MAC,
          agents: [agent("new", { primaryThreadId: null, threadIds: [] })],
          pendingCheckIns: {},
        },
      ],
      [],
    );
    expect(entry?.status).toBe("not-started");
  });
});

describe("withCachedAgentBoards", () => {
  const board = (environmentId: string, pending = 0) => ({
    environmentId: environmentId as EnvironmentId,
    agents: [],
    pendingCheckIns: (pending > 0 ? { a: pending } : {}) as Record<string, number>,
  });

  it("returns the live boards untouched when every environment has answered", () => {
    const live = [board("mac")];
    expect(withCachedAgentBoards(live, [board("mac", 3)], ["mac" as EnvironmentId])).toBe(live);
  });

  it("adds the saved board of a known environment that has not answered yet", () => {
    const live = [board("mac")];
    expect(
      withCachedAgentBoards(
        live,
        [board("server", 2)],
        ["mac" as EnvironmentId, "server" as EnvironmentId],
      ),
    ).toEqual([board("mac"), board("server", 2)]);
  });

  it("shows saved boards before anything is live", () => {
    expect(withCachedAgentBoards([], [board("mac", 1)], ["mac" as EnvironmentId])).toEqual([
      board("mac", 1),
    ]);
  });

  it("never brings back an environment that was removed from the phone", () => {
    expect(withCachedAgentBoards([], [board("gone")], ["mac" as EnvironmentId])).toEqual([]);
  });
});
