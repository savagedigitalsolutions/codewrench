import { act, useEffect } from "react";
import * as Cause from "effect/Cause";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useSelectedThreadGitActions } from "./use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "./use-selected-thread-git-state";

const fixture = vi.hoisted(() => ({
  environmentId: "home",
  cwd: "/repo",
  connected: true,
  status: "running",
  refresh: vi.fn(),
  discovery: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: {
      environmentId: fixture.environmentId,
      id: "thread",
      latestRun: { runId: "run", status: fixture.status },
    },
    selectedThreadProject: { workspaceRoot: fixture.cwd },
    selectedEnvironmentRuntime: { connectionState: fixture.connected ? "connected" : "offline" },
  }),
}));
vi.mock("./use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: fixture.cwd }),
}));
vi.mock("./queries", () => ({ useBranches: () => ({ data: null }) }));
vi.mock("./query", () => ({ useEnvironmentQuery: vi.fn() }));
vi.mock("./sourceControl", () => ({ sourceControlEnvironment: { discovery: fixture.discovery } }));
vi.mock("./threads", () => ({ threadEnvironment: {} }));
vi.mock("./vcs", () => ({
  vcsEnvironment: { refreshStatus: fixture.refresh },
  vcsActionManager: { runStackedAction: vi.fn() },
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./use-vcs-action-state", () => ({ useVcsActionState: () => ({ currentLabel: null }) }));
vi.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: fixture.error }));
vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../lib/uuid", () => ({ uuidv4: vi.fn() }));

let root: ReactTestRenderer;
let actions: ReturnType<typeof useSelectedThreadGitActions>;
function Thread() {
  useSelectedThreadGitState();
  const current = useSelectedThreadGitActions();
  useEffect(() => {
    actions = current;
  }, [current]);
  return null;
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.environmentId = "home";
  fixture.cwd = "/repo";
  fixture.connected = true;
  fixture.status = "running";
  fixture.refresh.mockResolvedValue(AsyncResult.success({}));
  await act(() => {
    root = create(<Thread />);
  });
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const renderThread = () => act(() => root.update(<Thread />));

it("keeps forced Git reads off activation and skips repeated shell updates", async () => {
  const activationReads = fixture.refresh.mock.calls.length;
  await vi.runAllTimersAsync();
  for (let i = 0; i < 40; i++) await renderThread();
  await vi.runAllTimersAsync();
  expect({
    activationReads,
    afterUpdates: fixture.refresh.mock.calls.length,
    discovery: fixture.discovery.mock.calls.length,
  }).toEqual({ activationReads: 0, afterUpdates: 1, discovery: 0 });
  fixture.status = "completed";
  await renderThread();
  await vi.runAllTimersAsync();
  expect(fixture.refresh).toHaveBeenCalledTimes(2);
});

it("drops superseded targets, skips offline refreshes and refreshes after reconnect", async () => {
  fixture.environmentId = "remote";
  await renderThread();
  await vi.runAllTimersAsync();
  expect(fixture.refresh.mock.calls).toEqual([
    [{ environmentId: "remote", input: { cwd: "/repo" } }],
  ]);
  fixture.cwd = "/worktree";
  await renderThread();
  fixture.connected = false;
  await renderThread();
  await vi.runAllTimersAsync();
  expect(fixture.refresh).toHaveBeenCalledTimes(1);
  fixture.connected = true;
  await renderThread();
  await vi.runAllTimersAsync();
  expect(fixture.refresh).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: { cwd: "/worktree" },
  });
});

it("honors explicit refreshes immediately even with an automatic refresh queued", async () => {
  await actions.refreshSelectedThreadGitStatus({ quiet: true });
  await actions.refreshSelectedThreadGitStatus({ quiet: true });
  expect(fixture.refresh).toHaveBeenCalledTimes(2);
  await vi.runAllTimersAsync();
  expect(fixture.refresh).toHaveBeenCalledTimes(2);
});

it("ignores a late failure from the previous environment", async () => {
  const old = Promise.withResolvers<unknown>();
  fixture.refresh.mockReturnValueOnce(old.promise);
  await vi.runAllTimersAsync();
  fixture.environmentId = "remote";
  await renderThread();
  await vi.runAllTimersAsync();
  old.resolve(AsyncResult.failure(Cause.fail(new Error("old connection"))));
  await old.promise;
  expect(fixture.error.mock.calls).toEqual([[null]]);
});
