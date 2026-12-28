import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useWarmRecentThreads } from "./warm-recent-threads";

const state = vi.hoisted(() => ({
  focused: true,
  completion: new Map<string, string>(),
  observe: new Map<string, () => void>(),
  opened: vi.fn(),
  archived: new Set<string>(),
  connected: true,
  appState: vi.fn<(state: string) => void>(),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => state.focused }));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_: string, fn: (s: string) => void) => {
      state.appState.mockImplementation(fn);
      return { remove: () => state.appState.mockReset() };
    },
  },
}));
vi.mock("./agent-owned-threads", () => ({ connectedEnvironmentIdsAtom: "connections" }));
vi.mock("./threads", () => ({
  environmentThreadShells: {
    threadShellsAtom: "list",
    threadShellAtom: ({ threadId }: { threadId: string }) => "row-" + threadId,
  },
  environmentThreads: { stateAtom: (_: string, id: string) => id },
}));
const rows = ["first", "second"].map((id) => ({
  id,
  environmentId: "home",
  archivedAt: null,
  lastVisitedAt: "2026-11-20T01:00:00Z",
  updatedAt: "2026-11-21T01:00:00Z",
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: (key: string) => {
      if (key === "connections") return state.connected ? ["home"] : [];
      if (key === "list") return rows;
      if (key.startsWith("row-"))
        return rows.find((r) => key === "row-" + r.id && !state.archived.has(r.id));
      return AsyncResult.success({
        status: "live",
        resumeCompletion: state.completion.get(key) ?? "legacy",
      });
    },
    subscribe: (key: string, fn: () => void) => {
      if (rows.some((r) => r.id === key)) state.opened(key);
      state.observe.set(key, fn);
      return () => state.observe.delete(key);
    },
  },
}));

function Home() {
  useWarmRecentThreads();
  return null;
}
let root: ReactTestRenderer;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.focused = true;
  state.connected = true;
  state.completion.clear();
  state.archived.clear();
  state.opened.mockClear();
  await act(() => {
    root = create(<Home />);
  });
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it.each([100, 4000])(
  "releases a retained live view only after confirmation at %i ms",
  async (delay) => {
    state.completion.set("first", "pending");
    await vi.advanceTimersByTimeAsync(800 + delay);
    expect(state.opened.mock.calls).toEqual([["first"]]);
    state.completion.set("first", "confirmed");
    state.observe.get("first")?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.observe.has("first")).toBe(false);
    expect(state.opened.mock.calls).toEqual([["first"]]);
    await vi.advanceTimersByTimeAsync(16);
    expect(state.opened.mock.calls).toEqual([["first"], ["second"]]);
  },
);
it("drops an unconfirmed resume at timeout and retries it on the next pass", async () => {
  state.completion.set("first", "pending");
  await vi.advanceTimersByTimeAsync(20800);
  expect(state.observe.has("first")).toBe(false);
  await vi.advanceTimersByTimeAsync(16);
  expect(state.opened.mock.calls).toEqual([["first"], ["second"]]);
  await act(() => state.appState("background"));
  await act(() => state.appState("active"));
  await vi.advanceTimersByTimeAsync(800);
  expect(state.opened.mock.calls.at(-1)).toEqual(["first"]);
});
it("coalesces list changes and releases an in-progress warmup on blur", async () => {
  await vi.advanceTimersByTimeAsync(799);
  expect(state.opened).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  for (let i = 0; i < 40; i++) state.observe.get("list")?.();
  await vi.advanceTimersByTimeAsync(1000);
  expect(state.opened.mock.calls).toEqual([["first"]]);
  state.focused = false;
  await act(() => root.update(<Home />));
  expect(state.observe.size).toBe(0);
  await vi.advanceTimersByTimeAsync(22000);
  expect(state.opened).toHaveBeenCalledOnce();
});
it.each(["removed", "offline"])(
  "skips queued work that went %s during the previous catch-up",
  async (reason) => {
    await vi.advanceTimersByTimeAsync(800);
    if (reason === "removed") state.archived.add("second");
    else state.connected = false;
    await vi.advanceTimersByTimeAsync(4000);
    expect(state.opened.mock.calls).toEqual([["first"]]);
  },
);
it("restarts on foreground without reopening an unchanged conversation", async () => {
  await vi.advanceTimersByTimeAsync(3900);
  expect(state.observe.has("second")).toBe(true);
  await act(() => state.appState("background"));
  expect(state.observe.size).toBe(0);
  await act(() => state.appState("active"));
  await vi.advanceTimersByTimeAsync(800);
  expect(state.opened.mock.calls).toEqual([["first"], ["second"], ["second"]]);
});
it("lets navigation cancel the next subscription even when the first confirms immediately", async () => {
  state.completion.set("first", "confirmed");
  await vi.advanceTimersByTimeAsync(800);
  expect(state.opened.mock.calls).toEqual([["first"]]);
  state.focused = false;
  await act(() => root.update(<Home />));
  await vi.advanceTimersByTimeAsync(22000);
  expect(state.opened.mock.calls).toEqual([["first"]]);
  state.focused = true;
  await act(() => root.update(<Home />));
  await vi.advanceTimersByTimeAsync(800);
  expect(state.opened.mock.calls).toEqual([["first"], ["second"]]);
});

it.each(["offline", "blur"])("rechecks or cancels queued idle work on %s", async (reason) => {
  const idle = vi.fn<() => void>();
  const cancel = vi.fn();
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idle.mockImplementation(callback);
    return 42;
  });
  vi.stubGlobal("cancelIdleCallback", cancel);
  state.completion.set("first", "confirmed");
  await vi.advanceTimersByTimeAsync(800);
  expect(idle.getMockImplementation()).toBeDefined();
  if (reason === "blur") {
    state.focused = false;
    await act(() => root.update(<Home />));
    expect(cancel).toHaveBeenCalledWith(42);
  } else {
    state.connected = false;
  }
  // A callback already handed to the event loop may still run after blur.
  idle();
  expect(state.opened.mock.calls).toEqual([["first"]]);
});
