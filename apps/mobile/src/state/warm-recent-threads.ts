import { useIsFocused } from "@react-navigation/native";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { connectedEnvironmentIdsAtom } from "./agent-owned-threads";
import { appAtomRegistry } from "./atom-registry";
import { scheduleThreadBackgroundWork } from "./schedule-thread-background-work";
import { environmentThreads, environmentThreadShells } from "./threads";
import { pickThreadsToWarm, warmThreadKey } from "./warm-recent-threads-logic";

/** A catch-up that has not gone live by then is left for the next pass. */
const WARM_TIMEOUT_MS = 20_000;
/**
 * A conversation seen in the last few minutes reopens as "live" from memory before its cursor
 * resume has run, so retain a minimum wait for legacy servers without a completion marker.
 */
const WARM_MIN_HOLD_MS = 3_000;
// Let the visible list and navigation transition start first.
const WARM_START_DELAY_MS = 800;

/**
 * Subscribes to one conversation until it is live, which brings its saved copy up to date
 * through the usual cursor resume and cache write, then lets it go. Resolves true when caught up.
 */
function catchUpThread(
  environmentId: EnvironmentId,
  threadId: string,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const atom = environmentThreads.stateAtom(environmentId, ThreadId.make(threadId));
    const startedAt = Date.now();
    let finished = false;
    let unsubscribe: (() => void) | undefined;
    let hold: ReturnType<typeof setTimeout> | undefined;
    const finish = (caughtUp: boolean) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      clearTimeout(timeout);
      clearTimeout(hold);
      unsubscribe?.();
      resolve(caughtUp);
    };
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(() => finish(false), WARM_TIMEOUT_MS);
    const check = () => {
      const state = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(atom)));
      if (state?.status === "deleted") return finish(false);
      if (state?.status !== "live") return;
      if (state.resumeCompletion === "confirmed") return finish(true);
      if (state.resumeCompletion === "pending") return;
      const wait = WARM_MIN_HOLD_MS - (Date.now() - startedAt);
      if (wait <= 0) return finish(true);
      clearTimeout(hold);
      hold = setTimeout(check, wait);
    };
    unsubscribe = appAtomRegistry.subscribe(atom, check);
    if (finished) unsubscribe();
    else check();
  });
}

/**
 * Warm one batch at a time while the list is visible. A streaming thread may
 * change many times per second. Don't rank the whole workspace or restart
 * its subscription on every change, and yield to the thread the user opens.
 */
export function useWarmRecentThreads() {
  const focused = useIsFocused();
  const [active, setActive] = useState(AppState.currentState === "active");
  const warmedAt = useRef(new Map<string, string>());
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!active || !focused) return;
    const controller = new AbortController();
    const shells = environmentThreadShells.threadShellsAtom;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelQueued: (() => void) | undefined;
    let working = false;
    let changed = false;
    const schedule = () => {
      changed = true;
      if (working || timer !== undefined || controller.signal.aborted) return;
      timer = setTimeout(work, WARM_START_DELAY_MS);
    };
    const work = () => {
      timer = undefined;
      working = true;
      changed = false;
      const batch = pickThreadsToWarm({
        threads: appAtomRegistry.get(shells),
        connectedEnvironmentIds: new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom)),
        warmedAt: warmedAt.current,
      });
      const warmNext = async () => {
        cancelQueued = undefined;
        while (batch.length > 0) {
          const next = batch.shift()!;
          if (controller.signal.aborted) return;
          if (!appAtomRegistry.get(connectedEnvironmentIdsAtom).includes(next.environmentId))
            continue;
          const latest = appAtomRegistry.get(
            environmentThreadShells.threadShellAtom({
              environmentId: next.environmentId,
              threadId: next.id,
            }),
          );
          if (!latest || latest.archivedAt || latest.deletedAt) continue;
          const caughtUp = await catchUpThread(latest.environmentId, latest.id, controller.signal);
          if (controller.signal.aborted) return;
          if (caughtUp) {
            warmedAt.current.set(warmThreadKey(latest), latest.updatedAt);
          }
          // Even already-live threads must yield between subscriptions.
          if (batch.length > 0) {
            cancelQueued = scheduleThreadBackgroundWork(() => void warmNext());
            return;
          }
        }
        working = false;
        if (changed) schedule();
      };
      void warmNext();
    };
    const stopShells = appAtomRegistry.subscribe(shells, schedule);
    const stopConnections = appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      cancelQueued?.();
      controller.abort();
      stopShells();
      stopConnections();
    };
  }, [active, focused]);
}
