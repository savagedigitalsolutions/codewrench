// @vitest-environment jsdom
import type { WorkspaceAgent } from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { TeamView } from "./TeamView";
import { buttonNamed, fakeCommand, profile } from "./director2.testUtils";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const desk = { ...profile("agent-desk", "Casey"), description: "Checks deliveries" };
const agent: WorkspaceAgent = {
  profile: desk,
  revision: 1,
  memories: [],
  archive: null,
  primaryThreadId: null,
  updatedAt: "2026-11-11T12:00:00Z",
  recovery: { disposition: "ready", summary: "", blockers: [], evidence: [], verifiedAt: null },
};
const board = makeBoard({
  items: [
    makeItem({ title: "Check Links", state: "running", startedAt: new Date().toISOString() }),
  ],
  lanes: [
    {
      agentId: desk.id,
      maxConcurrent: 2,
      paused: true,
      spentTodayUsd: 2,
      dailyCapUsd: 4,
      computerId: null,
      updatedAt: agent.updatedAt,
    },
  ],
});
const props = {
  agents: [agent],
  archived: [],
  unusedCount: 0,
  shownCompany: null,
  environmentId: null,
  directorAgentId: null,
  board,
  profiles: new Map([[desk.id, desk]]),
  team: [desk],
  command: fakeCommand(),
  openAgentId: null,
  details: <p>Model Settings</p>,
  busy: false,
  onOpen: vi.fn(),
  onOpenAgent: vi.fn(),
  onCloseAgent: vi.fn(),
  onNewAgent: vi.fn(),
  onRestore: vi.fn(),
  onArchiveUnused: vi.fn(),
  threads: new Map(),
  tasks: { working: [], scheduled: [] },
  counts: new Map(),
  checkIns: [],
  connected: true,
  directorCallLive: false,
};

it("keeps current work visible during a pause, then shows paused when the job finishes", () => {
  act(() => root.render(<TeamView {...props} />));
  const member = buttonNamed(container, /Casey/)!;
  expect(member.textContent).toContain("Working");
  expect(member.textContent).toContain("Checks deliveries");
  expect(member.textContent).toContain("Check Links");
  expect(member.textContent).toContain("New Director work paused");
  expect(member.textContent).not.toContain("$");
  act(() => root.render(<TeamView {...props} board={{ ...board, items: [] }} />));
  expect(member.textContent).toContain("Paused");
  expect(member.textContent).not.toContain("Check Links");
});
it("keeps team limits collapsed, opens details and returns to the roster without a command", () => {
  act(() => root.render(<TeamView {...props} />));
  const settings = container.querySelector("details")!;
  expect(settings.open).toBe(false);
  act(() => settings.querySelector("summary")!.click());
  expect(settings.open).toBe(true);
  expect(settings.textContent).toContain("Fleet Capacity");
  expect(settings.textContent).toContain("Daily Spending");
  act(() => buttonNamed(container, /Casey/)!.click());
  expect(props.onOpenAgent).toHaveBeenCalledWith(desk.id);
  act(() => root.render(<TeamView {...props} openAgentId={desk.id} />));
  expect(container.textContent).toContain("Model Settings");
  expect(container.textContent).toContain("Check Links");
  expect(container.querySelector("details")).toBeNull();
  act(() => buttonNamed(container, "Team")!.click());
  expect(props.onCloseAgent).toHaveBeenCalledOnce();
  expect(props.command.run).not.toHaveBeenCalled();
});
