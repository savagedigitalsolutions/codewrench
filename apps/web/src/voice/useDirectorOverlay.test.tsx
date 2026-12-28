// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  DesktopBridge,
  DesktopDirectorOverlayState,
  DirectorCallAction,
} from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useDirectorOverlay } from "./useDirectorOverlay";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fixture() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const root = createRoot(document.createElement("div"));
  const states: (DesktopDirectorOverlayState | null)[] = [];
  let listener: ((id: string, action: DirectorCallAction) => void) | undefined;
  const onAction = vi.fn();
  const minimize = vi.fn();
  const bridge: Pick<DesktopBridge, "onDirectorOverlayAction" | "setDirectorOverlay"> = {
    onDirectorOverlayAction: (receive) => {
      listener = receive;
      return () => {
        listener = undefined;
      };
    },
    setDirectorOverlay: async (state) => {
      states.push(state);
    },
  };
  vi.stubGlobal("desktopBridge", bridge);
  type Input = Parameters<typeof useDirectorOverlay>[0];
  const initial: Input = {
    directorCallId: "first",
    open: false,
    thinking: false,
    awaitingConfirmation: false,
    textOnly: false,
    problem: null,
    minimize,
    onAction,
    state: { phase: "connected", message: "", muted: false, seconds: 0 },
  };
  function Host(props: Input) {
    useDirectorOverlay(props);
    return null;
  }
  return {
    onAction,
    minimize,
    states,
    get listener() {
      return listener;
    },
    render: (props: Partial<Omit<Input, "state">> = {}, state: Partial<Input["state"]> = {}) =>
      act(async () =>
        root.render(<Host {...initial} {...props} state={{ ...initial.state, ...state }} />),
      ),
    close: () => act(async () => root.unmount()),
  };
}

it("floats only a connected Director call with desktop support and does not tick the panel clock", async () => {
  const f = fixture();
  try {
    await f.render({ directorCallId: null });
    await f.render({}, { phase: "connecting" });
    window.dispatchEvent(new Event("blur"));
    expect(f.minimize).not.toHaveBeenCalled();
    await f.render({ open: true });
    window.dispatchEvent(new Event("blur"));
    expect(f.minimize).toHaveBeenCalledOnce();
    expect(f.states).toEqual([]);
    await f.render();
    await f.render({}, { seconds: 1 });
    await f.render({}, { userSpeaking: true });
    await f.render({}, { transcribing: true });
    await f.render({ thinking: true });
    await f.render({ awaitingConfirmation: true }, { speaking: true, muted: true });
    expect(f.states.map((s) => s?.phase)).toEqual([
      "listening",
      "hearing",
      "transcribing",
      "working",
      "speaking",
    ]);
    expect(f.states.at(-1)).toMatchObject({ muted: true, awaitingConfirmation: true });
    await f.render({}, { phase: "error" });
    expect(f.states.at(-1)).toBeNull();
    expect(f.listener).toBeUndefined();
    vi.stubGlobal("desktopBridge", undefined);
    await f.render({ open: true });
    window.dispatchEvent(new Event("blur"));
    expect(f.minimize).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("rejects events after Stop, reopening the conversation, replacing the call and unmounting", async () => {
  const f = fixture();
  await f.render();
  const old = f.listener!;
  const note = { _tag: "message", text: "What needs me?" } as const;
  old("another", note);
  old("first", note);
  await f.render({ open: true });
  old("first", note);
  await f.render({ directorCallId: "next" });
  const current = f.listener!;
  current("first", note);
  current("next", { _tag: "mute", muted: true });
  current("next", { _tag: "end" });
  current("next", note);
  current("next", { _tag: "end" });
  await f.close();
  old("first", note);
  expect(f.states.at(-1)).toBeNull();
  expect(f.onAction.mock.calls).toEqual([
    ["first", note],
    ["next", { _tag: "mute", muted: true }],
    ["next", { _tag: "end" }],
  ]);
});

it("stays open on a fault and shows it instead of listening", async () => {
  const f = fixture();
  await f.render();
  const problem = { title: "Server Not Reachable", text: "Check that the server is running." };
  await f.render({ problem }, { userSpeaking: true });
  expect(f.states.at(-1)).toMatchObject({ phase: "working", problem });
  const failed = { title: "Sound Failed", text: "The voice stopped." };
  await f.render({ problem: failed, textOnly: true });
  // An older desktop app does not know the fault; it shows muted, which is true.
  expect(f.states.at(-1)).toMatchObject({ textOnly: true, muted: true, problem: failed });
  expect(f.states).not.toContain(null);
  await f.render();
  expect(f.states.at(-1)).toEqual({
    callId: "first",
    phase: "listening",
    muted: false,
    awaitingConfirmation: false,
  });
  await f.close();
});

it("floats if the user switched apps while the call was connecting", async () => {
  const f = fixture();
  vi.mocked(document.hasFocus).mockReturnValue(false);
  await f.render({ open: true }, { phase: "connecting" });
  expect(f.minimize).not.toHaveBeenCalled();
  await f.render({ open: true });
  expect(f.minimize).toHaveBeenCalledOnce();
  await f.close();
});
