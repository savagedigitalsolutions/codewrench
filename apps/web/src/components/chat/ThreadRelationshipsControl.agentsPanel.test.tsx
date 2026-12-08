import { act, cloneElement, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  navigate: vi.fn(),
  shells: [] as unknown[],
  archived: [] as unknown[],
  projects: [] as unknown[],
  configs: new Map<string, unknown>(),
  showTooltips: false,
  live: true,
  deriveShells: false,
}));

vi.mock("../../state/environments", () => ({
  useLiveEnvironmentIds: () => (state.live ? [EnvironmentId.make("test")] : []),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("../../state/entities", () => ({
  useThreadProjection: () => ({ projection: state.projection }),
  useThreadShells: () => {
    const projection = state.projection as {
      subagents?: { childThreadId: string | null; status: string; title: string }[];
    } | null;
    const agents = projection?.subagents ?? [];
    if (!state.deriveShells) return state.shells;
    return agents
      .filter((agent) => agent.childThreadId)
      .map((agent) => {
        const existing = (state.shells as { source: { id: string } }[]).find(
          (shell) => shell.source.id === agent.childThreadId,
        );
        return {
          environmentId: "test",
          id: agent.childThreadId,
          source: existing?.source ?? { id: agent.childThreadId, title: agent.title, lineage: {} },
          runtime: {
            status:
              agent.status === "completed"
                ? "idle"
                : agent.status === "pending"
                  ? "queued"
                  : agent.status,
          },
          latestRun: { status: agent.status },
        };
      });
  },
  useProjects: () => state.projects,
  useServerConfigs: () => state.configs,
}));
vi.mock("../../lib/archivedThreadsState", () => ({
  useArchivedThreadSnapshots: () => ({ snapshots: state.archived }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children: ReactNode }) =>
    cloneElement(render, {}, children),
  TooltipPopup: ({ children }: { children: ReactNode }) => (state.showTooltips ? children : null),
}));

import { ThreadRelationshipsPanel, type AgentStopControls } from "./ThreadRelationshipsControl";

let renderer: ReactTestRenderer;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
  state.shells = [];
  state.archived = [];
  state.live = true;
  state.deriveShells = false;
  state.projects = [];
  state.configs.clear();
  state.showTooltips = false;
});

const environmentId = EnvironmentId.make("test");

function subagent(overrides: Record<string, unknown>) {
  return {
    id: "agent-1",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: "child-1",
    title: "Checker",
    prompt: "Check the change",
    model: "gpt-5.4",
    status: "running",
    progress: "Running checks",
    result: null,
    startedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-16T12:00:00Z"),
    ...overrides,
  };
}

function setSubagents(subagents: ReadonlyArray<Record<string, unknown>>) {
  state.projection = {
    thread: { id: "parent", lineage: { relationshipToParent: null }, activeProviderThreadId: null },
    runs: [],
    providerThreads: [],
    providerSessions: [],
    contextTransfers: [],
    subagents,
  };
}

function stopControls(overrides: Partial<AgentStopControls> = {}): AgentStopControls {
  return {
    stoppingKeys: new Set(),
    onStop: vi.fn(),
    canStopBackgroundWork: true,
    stoppingBackgroundWork: false,
    onStopBackgroundWork: vi.fn(),
    ...overrides,
  };
}

async function render(element: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => {
    renderer = create(element);
  });
}

const text = () =>
  renderer.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");

const buttonByLabel = (label: string) =>
  renderer.root.findAll((node) => node.type === "button" && node.props["aria-label"] === label);

const agentsPanel = (controls?: AgentStopControls) => (
  <ThreadRelationshipsPanel
    environmentId={environmentId}
    threadId={ThreadId.make("parent")}
    variant="agents"
    emptyMessage="No other agents on this thread."
    {...(controls ? { stopControls: controls } : {})}
  />
);

it("has no heading of its own in the Agents panel and says when there are no other agents", async () => {
  setSubagents([]);
  await render(agentsPanel());
  expect(text()).toBe("No other agents on this thread.");

  state.deriveShells = true;
  setSubagents([subagent({})]);
  await act(async () => renderer.update(agentsPanel()));
  expect(text()).toContain("Checker");
  expect(renderer.root.findAllByType("h3")).toHaveLength(1);
  // The section keeps its name for screen readers but shows no second heading.
  const section = renderer.root.findByType("section");
  expect(section.props["aria-label"]).toBe("Subagents · 1 running");
  expect(renderer.root.findByType("h3").parent!.props.className).toContain("hidden");
});

it("never shows a raw thread id as a title", async () => {
  state.deriveShells = true;
  setSubagents([
    subagent({ id: "a", childThreadId: "thread-7f3a9c", title: null, prompt: "  " }),
    subagent({ id: "b", childThreadId: null, title: null, prompt: "" }),
  ]);
  await render(agentsPanel());
  expect(text()).not.toContain("thread-7f3a9c");
  expect(text().match(/Untitled agent/g)).toHaveLength(2);
});

it("lists running helpers that have no thread and stops them only with the background work", async () => {
  state.deriveShells = true;
  setSubagents([
    subagent({}),
    subagent({ id: "native", childThreadId: null, title: "Provider helper", progress: "Reading" }),
  ]);
  const controls = stopControls();
  await render(agentsPanel(controls));
  expect(text()).toContain("Provider helper");
  // Only the helper with its own thread has a Stop of its own.
  expect(buttonByLabel("Stop Checker")).toHaveLength(1);
  expect(buttonByLabel("Stop Provider helper")).toHaveLength(0);
  expect(text()).toContain("Helpers without a thread stop together");

  const stopAll = renderer.root
    .findAllByType("button")
    .find(
      (button) =>
        button.findAll((node) => node.children.includes("Stop background work")).length > 0,
    )!;
  await act(async () => stopAll.props.onClick());
  expect(controls.onStopBackgroundWork).toHaveBeenCalledTimes(1);
  expect(controls.onStop).not.toHaveBeenCalled();

  // While the parent's own turn runs, stopping background work would cut that turn short.
  await act(async () =>
    renderer.update(agentsPanel(stopControls({ canStopBackgroundWork: false }))),
  );
  expect(text()).not.toContain("Stop background work");
  expect(text()).toContain("Provider helper");

  // A disconnected client cannot tell whether a threadless helper is still running.
  state.live = false;
  await act(async () => renderer.update(agentsPanel(controls)));
  expect(text()).not.toContain("Provider helper");
});

it("stops a helper through its own thread, not the parent", async () => {
  state.deriveShells = true;
  setSubagents([subagent({})]);
  const controls = stopControls();
  await render(agentsPanel(controls));
  const [stop] = buttonByLabel("Stop Checker");
  await act(async () => stop!.props.onClick());
  expect(controls.onStop).toHaveBeenCalledWith({
    key: "subagent:agent-1",
    childThreadId: "child-1",
    title: "Checker",
  });
  expect(controls.onStopBackgroundWork).not.toHaveBeenCalled();

  await act(async () =>
    renderer.update(agentsPanel(stopControls({ stoppingKeys: new Set(["subagent:agent-1"]) }))),
  );
  expect(buttonByLabel("Stop Checker")[0]!.props.disabled).toBe(true);
  expect(text()).toContain("Stopping…");

  // Finished helpers have nothing to stop.
  setSubagents([subagent({ status: "completed", result: "Done" })]);
  await act(async () => renderer.update(agentsPanel(controls)));
  expect(text()).not.toContain("Stop");
});

it("has no Stop where the panel is only for reading", async () => {
  state.deriveShells = true;
  setSubagents([subagent({})]);
  await render(
    <ThreadRelationshipsPanel environmentId={environmentId} threadId={ThreadId.make("parent")} />,
  );
  expect(text()).toContain("Checker");
  expect(buttonByLabel("Stop Checker")).toHaveLength(0);
  expect(text()).toContain("Subagents · 1 running");
});

it("opens a finished helper's result inline, so it works without hover", async () => {
  state.deriveShells = true;
  setSubagents([
    subagent({
      status: "completed",
      progress: undefined,
      result: "All checks passed.\nTwo warnings in lint.",
      completedAt: DateTime.makeUnsafe("2026-09-16T12:02:15Z"),
    }),
    subagent({
      id: "native",
      childThreadId: null,
      title: "Provider helper",
      status: "completed",
      result: "Found three call sites",
    }),
  ]);
  await render(agentsPanel(stopControls()));
  expect(text()).toContain("Previous agents (2)");
  await act(async () =>
    renderer.root.findByProps({ type: "button", "aria-expanded": false }).props.onClick(),
  );
  expect(text()).toContain("Checker");
  expect(text()).not.toContain("All checks passed");

  const [show] = buttonByLabel("Show result of Checker");
  await act(async () => show!.props.onClick());
  expect(text()).toContain("All checks passed. Two warnings in lint.");
  expect(text()).not.toContain("Found three call sites");
  await act(async () => buttonByLabel("Show result of Provider helper")[0]!.props.onClick());
  expect(text()).toContain("Found three call sites");

  await act(async () => buttonByLabel("Hide result of Checker")[0]!.props.onClick());
  expect(text()).not.toContain("All checks passed");
  expect(text()).toContain("Found three call sites");
});

it("shows a running helper's progress inline", async () => {
  state.deriveShells = true;
  setSubagents([subagent({ progress: "Running the web suite" })]);
  await render(agentsPanel(stopControls()));
  await act(async () => buttonByLabel("Show progress of Checker")[0]!.props.onClick());
  expect(text()).toContain("Running the web suite");
});

it("lists running helpers without a thread in Thread details too, but not finished ones", async () => {
  state.deriveShells = true;
  setSubagents([
    subagent({ id: "running", childThreadId: null, title: "Provider helper" }),
    subagent({ id: "done", childThreadId: null, title: "Finished helper", status: "completed" }),
  ]);
  await render(
    <ThreadRelationshipsPanel environmentId={environmentId} threadId={ThreadId.make("parent")} />,
  );
  expect(text()).toContain("Subagents · 1 running");
  expect(text()).toContain("Provider helper");
  expect(text()).not.toContain("Finished helper");
  expect(text()).not.toContain("Previous agents");
});

it("puts helpers without a thread right under the line that stops them", async () => {
  state.deriveShells = true;
  setSubagents([
    ...Array.from({ length: 7 }, (_, index) =>
      subagent({ id: `agent-${index}`, childThreadId: `child-${index}`, title: `Worker ${index}` }),
    ),
    subagent({ id: "native", childThreadId: null, title: "Provider helper" }),
  ]);
  await render(agentsPanel(stopControls()));
  // Six rows show before "Show more"; the threadless helper is among them, first.
  expect(text()).toContain("Provider helper");
  expect(text().indexOf("Provider helper")).toBeLessThan(text().indexOf("Worker 0"));
  expect(text()).not.toContain("Worker 6");
});
