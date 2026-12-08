// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useWorkbenchStore } from "../workbenchStore";
import { AgentPeekBar } from "./AgentPeekBar";
import { buttonNamed } from "./director2.testUtils";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // A thread opened from Today sits beside the board.
  act(() => useWorkbenchStore.getState().setAgentPeek("side"));
  act(() => root.render(<AgentPeekBar />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => useWorkbenchStore.getState().setAgentPeek(null));
  vi.unstubAllGlobals();
});

const peek = () => useWorkbenchStore.getState().agentPeek;
const pressEscape = (target: EventTarget) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

it("makes the thread full size and puts it back beside the board", () => {
  act(() => buttonNamed(container, "Full Size")?.click());
  expect(peek()).toBe("full");
  act(() => buttonNamed(container, "Side by Side")?.click());
  expect(peek()).toBe("side");
});

it("resizes the watched transcript and clears it when a conversation opens", () => {
  const target = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("worker") };
  act(() => useWorkbenchStore.getState().watchItem(target));
  act(() => buttonNamed(container, "Full Size")?.click());
  expect(useWorkbenchStore.getState().watchedItem).toEqual(target);
  act(() => useWorkbenchStore.getState().setAgentPeek("side"));
  expect(useWorkbenchStore.getState().watchedItem).toBeNull();
});

it("Close goes back to the board", () => {
  act(() => buttonNamed(container, "Close")?.click());
  expect(peek()).toBeNull();
});

it("Escape closes it, but not while typing in the chat", () => {
  const input = document.createElement("textarea");
  document.body.append(input);
  pressEscape(input);
  expect(peek()).toBe("side");
  pressEscape(document.body);
  expect(peek()).toBeNull();
  input.remove();
});

it("changing the view or leaving Agents closes the thread", () => {
  act(() => useWorkbenchStore.getState().setAgentView("work"));
  expect(peek()).toBeNull();
  act(() => useWorkbenchStore.getState().setAgentPeek("full"));
  act(() => useWorkbenchStore.getState().setMode("code"));
  expect(peek()).toBeNull();
});
