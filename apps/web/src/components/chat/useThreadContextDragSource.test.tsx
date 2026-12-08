// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadContextDragSource } from "./useThreadContextDragSource";
import { THREAD_CONTEXT_DROP_EVENT } from "./threadContextDrag";
let root: Root;
let host: HTMLDivElement;
const clicked = vi.fn();
const received = vi.fn();
function Row({ enabled = true }: { enabled?: boolean }) {
  const onPointerDown = useThreadContextDragSource(
    scopeThreadRef("env" as EnvironmentId, "two" as ThreadId),
    "Session two",
    enabled,
  );
  return (
    <button onPointerDown={onPointerDown} onClick={clicked}>
      Session two
    </button>
  );
}
function pointer(target: EventTarget, type: string, x: number) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: 20,
  });
  target.dispatchEvent(event);
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clicked.mockClear();
  received.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  host.setAttribute("data-thread-context-drop", "true");
  host.addEventListener(THREAD_CONTEXT_DROP_EVENT, received);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => host });
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it("keeps clicks working and opens a drag without the release navigating", async () => {
  await act(async () => root.render(<Row />));
  const row = host.querySelector("button")!;
  await act(async () => {
    pointer(row, "pointerdown", 10);
    pointer(document, "pointerup", 10);
    row.click();
  });
  expect(clicked).toHaveBeenCalledOnce();
  await act(async () => {
    pointer(row, "pointerdown", 10);
    pointer(document, "pointermove", 20);
    pointer(document, "pointermove", 400);
    pointer(document, "pointerup", 400);
    row.click();
  });
  expect(received).toHaveBeenCalledOnce();
  expect(received.mock.calls[0]![0].detail).toEqual([{ environmentId: "env", threadId: "two" }]);
  expect(clicked).toHaveBeenCalledOnce();
});
it("cancels on Escape and when a row becomes disabled", async () => {
  await act(async () => root.render(<Row />));
  const row = host.querySelector("button")!;
  await act(async () => {
    pointer(row, "pointerdown", 10);
    pointer(document, "pointermove", 20);
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" }));
    pointer(document, "pointerup", 400);
  });
  expect(received).not.toHaveBeenCalled();
  await act(async () => {
    pointer(row, "pointerdown", 10);
    pointer(document, "pointermove", 20);
  });
  await act(async () => root.render(<Row enabled={false} />));
  await act(async () => pointer(document, "pointerup", 400));
  expect(received).not.toHaveBeenCalled();
});
