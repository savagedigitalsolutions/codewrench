import { useEffect, useRef, type PointerEvent } from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
} from "./threadContextDrag";

// Filtered and running rows cannot be reordered, but can still be opened beside a session.
export function useThreadContextDragSource(
  thread: ScopedThreadRef,
  title: string,
  enabled: boolean,
) {
  const sensor = useRef<SidebarPointerSensor | null>(null);
  // Cancel on source changes as well as unmount, so a stale row cannot finish a drop.
  // eslint-disable-next-line react/exhaustive-effect-dependencies
  useEffect(() => () => sensor.current?.cancel(), [enabled, thread.environmentId, thread.threadId]);
  return (event: PointerEvent<HTMLElement>) => {
    if (
      !enabled ||
      !event.isPrimary ||
      event.button !== 0 ||
      (event.target instanceof Element &&
        event.target.closest("input, textarea, [contenteditable=true]"))
    )
      return;
    sensor.current?.cancel();
    const noop = () => {};
    sensor.current = new SidebarPointerSensor({
      active: thread.threadId,
      event: event.nativeEvent,
      options: {
        distance: 6,
        onAttach: noop,
        onFinish: () => {
          sensor.current = null;
          endThreadContextDrag();
        },
        onMove: (point) => {
          moveThreadContextDrag(point, { title, count: 1 });
          return true;
        },
        onDrop: (point) => {
          dropThreadContext(point, [thread]);
          return true;
        },
      },
      onStart: noop,
      onMove: noop,
      onAbort: noop,
      onCancel: noop,
      onEnd: noop,
      onPending: noop,
    });
  };
}
