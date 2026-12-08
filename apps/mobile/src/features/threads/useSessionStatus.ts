import { useSyncExternalStore } from "react";
import {
  resolveSessionStatus,
  type SessionStatusInput,
} from "@t3tools/client-runtime/state/session-status";

let minute = Math.floor(Date.now() / 60_000) * 60_000;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
const snapshot = () => {
  if (timer === undefined) minute = Math.floor(Date.now() / 60_000) * 60_000;
  return minute;
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (timer === undefined) {
    timer = setInterval(() => {
      minute = Math.floor(Date.now() / 60_000) * 60_000;
      for (const notify of listeners) notify();
    }, 60_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
};
const subscribeNever = () => () => {};

export function useSessionStatus(input: SessionStatusInput) {
  const active =
    ["preparing", "starting", "running"].includes(
      input.runtime?.status ?? input.latestRun?.status ?? "",
    ) || (input.pendingBackgroundTasks?.length ?? 0) > 0;
  const nowMs = useSyncExternalStore(active ? subscribe : subscribeNever, snapshot, snapshot);
  return resolveSessionStatus({ ...input, nowMs });
}
