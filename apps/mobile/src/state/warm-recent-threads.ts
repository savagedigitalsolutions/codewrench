import { useAtomValue } from "@effect/atom-react";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { connectedEnvironmentIdsAtom } from "./agent-owned-threads";
import { appAtomRegistry } from "./atom-registry";
import { useThreadShells } from "./entities";
import { environmentThreads } from "./threads";
import {
  pickThreadsToWarm,
  WARM_THREAD_CONCURRENCY,
  warmThreadKey,
  type WarmCandidate,
} from "./warm-recent-threads-logic";

/** A catch-up that has not gone live by then is left for the next pass. */
const WARM_TIMEOUT_MS = 20_000;
/**
 * A conversation seen in the last few minutes reopens as "live" from memory before its cursor
 * resume has run, so each catch-up is held at least this long before it counts.
 */
const WARM_MIN_HOLD_MS = 3_000;
/**
 * Coming back to the app first checks the socket and refreshes the open thread and the list.
 * Warming waits until that has had its turn, so its subscriptions never compete with them.
 */
const WARM_START_DELAY_MS = 10_000;

/**
 * Subscribes to one conversation until it is live, which brings its saved copy up to date
 * through the usual cursor resume and cache write, then lets it go. Resolves true when caught up.
 */
function catchUpThread(environmentId: EnvironmentId, threadId: string): Promise<boolean> {
  return new Promise((resolve) => {
    const atom = environmentThreads.stateAtom(environmentId, ThreadId.make(threadId));
    const startedAt = Date.now();
    let finished = false;
    let unsubscribe: (() => void) | undefined;
    let hold: ReturnType<typeof setTimeout> | undefined;
    const finish = (caughtUp: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(hold);
      unsubscribe?.();
      resolve(caughtUp);
    };
    const timeout = setTimeout(() => finish(false), WARM_TIMEOUT_MS);
    const check = () => {
      const state = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(atom)));
      if (state?.status === "deleted") return finish(false);
      if (state?.status !== "live") return;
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
 * Keeps the most recently opened conversations caught up while the app is open, one at a time,
 * so opening one shows current messages instead of syncing first. Only conversations that
 * changed since their last catch-up are touched, and work stops when the app is backgrounded.
 * Mount once, on the thread list.
 */
export function useWarmRecentThreads() {
  const threads = useThreadShells();
  const connectedEnvironmentIds = useAtomValue(connectedEnvironmentIdsAtom);
  const [active, setActive] = useState(AppState.currentState === "active");
  const activeRef = useRef(active);
  const warmedAt = useRef(new Map<string, string>());
  const queue = useRef<WarmCandidate[]>([]);
  const workers = useRef(0);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const subscription = AppState.addEventListener("change", (state) => {
      clearTimeout(timer);
      if (state !== "active") {
        activeRef.current = false;
        setActive(false);
        return;
      }
      timer = setTimeout(() => {
        activeRef.current = true;
        setActive(true);
      }, WARM_START_DELAY_MS);
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!active) {
      queue.current = [];
      return;
    }
    queue.current = pickThreadsToWarm({
      threads,
      connectedEnvironmentIds: new Set(connectedEnvironmentIds),
      warmedAt: warmedAt.current,
    });
    const work = async () => {
      workers.current += 1;
      try {
        for (;;) {
          const next = activeRef.current ? queue.current.shift() : undefined;
          if (next === undefined) return;
          if (await catchUpThread(next.environmentId, next.id)) {
            warmedAt.current.set(warmThreadKey(next), next.updatedAt);
          }
        }
      } finally {
        workers.current -= 1;
      }
    };
    while (workers.current < WARM_THREAD_CONCURRENCY && queue.current.length > workers.current) {
      void work();
    }
  }, [active, threads, connectedEnvironmentIds]);
}
