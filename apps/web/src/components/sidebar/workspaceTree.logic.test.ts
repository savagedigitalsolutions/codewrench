import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { groupThreadsByComputer, sessionAgents } from "./workspaceTree.logic";

const MAC = EnvironmentId.make("mac");
const SERVER = EnvironmentId.make("server");
const STUDIO = EnvironmentId.make("studio");

const run = (
  status: NonNullable<EnvironmentThreadShell["latestRun"]>["status"],
): EnvironmentThreadShell["latestRun"] => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: "2026-12-19T08:00:00.000Z",
  startedAt: "2026-12-19T08:00:00.000Z",
  completedAt: status === "running" ? null : "2026-12-19T09:00:00.000Z",
  assistantMessageId: null,
});

const RUNNING: EnvironmentThreadShell["runtime"] = {
  status: "running",
  activeRunId: RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  lastErrorClass: null,
  updatedAt: "2026-12-19T08:00:00.000Z",
};

it("puts each project under the computer its sessions run on, in the computers' own order", () => {
  const on = (environmentId: EnvironmentId, projectId: string, id: string) => ({
    id,
    environmentId,
    projectId: ProjectId.make(projectId),
  });
  const folders = groupThreadsByComputer({
    environmentIds: [SERVER, STUDIO, MAC],
    threads: [
      on(MAC, "shop", "newest"),
      on(SERVER, "shop", "second"),
      on(SERVER, "portal", "third"),
      on(MAC, "shop", "oldest"),
    ],
    resolveProject: (thread) => ({
      projectKey: thread.projectId,
      label: thread.projectId,
      isNoProject: false,
      project: null,
    }),
  });

  expect(
    folders.map(({ label, computer, threads }) => [
      computer && [computer.environmentId, computer.threadCount],
      label,
      threads.map(({ id }) => id),
    ]),
  ).toEqual([
    [[SERVER, 2], "shop", ["second"]],
    [null, "portal", ["third"]],
    [[MAC, 2], "shop", ["newest", "oldest"]],
  ]);
  // The same project on two computers opens and closes separately.
  expect(new Set(folders.map(({ projectKey }) => projectKey)).size).toBe(3);
  expect(folders.map(({ computerKey }) => computerKey)).toEqual([
    "computer:server",
    "computer:server",
    "computer:mac",
  ]);
});

it("lists a session's own agents, the ones that need the user first", () => {
  const session = makeThreadFixture({ id: ThreadId.make("session") });
  const agent = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      title: id,
      latestRun: run("completed"),
      lineage: {
        parentThreadId: session.id,
        relationshipToParent: "subagent",
        rootThreadId: session.id,
      },
      ...overrides,
    });
  const threads = [
    session,
    agent("done"),
    agent("busy", { latestRun: run("running"), runtime: RUNNING }),
    agent("asking", { hasPendingUserInput: true }),
    agent("archived", { archivedAt: "2026-12-19T09:00:00.000Z" }),
    agent("elsewhere", { environmentId: MAC }),
    agent("fork", {
      lineage: {
        parentThreadId: session.id,
        relationshipToParent: "fork",
        rootThreadId: session.id,
      },
    }),
  ];

  const agents = sessionAgents(
    session,
    threads,
    [
      { id: "busy", title: "Already listed" },
      { id: "inline", title: "Run by the provider" },
    ],
    null,
  );

  expect(agents.map(({ id, state, threadId }) => [id, state, threadId])).toEqual([
    ["asking", "decide", "asking"],
    ["busy", "working", "busy"],
    ["inline", "working", null],
    ["done", "finished", "done"],
  ]);
});

it("keeps the open conversation listed when it is settled or an agent's own agent", () => {
  const session = makeThreadFixture({ id: ThreadId.make("session") });
  const under = (id: string, parent: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      title: id,
      lineage: {
        parentThreadId: ThreadId.make(parent),
        relationshipToParent: "subagent",
        rootThreadId: session.id,
      },
      ...overrides,
    });
  const child = under("child", "session");
  const nested = under("nested", "child");
  const archived = under("archived", "session", { archivedAt: "2026-12-19T09:00:00.000Z" });
  const listed = (open: string | null) =>
    sessionAgents(
      session,
      [session, child, nested, archived],
      [],
      open && scopedThreadKey(scopeThreadRef(session.environmentId, ThreadId.make(open))),
    )
      .map(({ id, isOpen }) => (isOpen ? `${id} (open)` : id))
      .toSorted();

  expect(listed(null)).toEqual(["child"]);
  expect(listed("nested")).toEqual(["child", "nested (open)"]);
  expect(listed("archived")).toEqual(["archived (open)", "child"]);
});
