import { VOICE_TURN_AGAIN_MAX_MS } from "@t3tools/contracts";

/** How long a call goes on trying before it says that something failed. */
const KEEP_TRYING_MS = 30_000;
const PAUSES_MS = [500, 1000, 2000, 4000, 5000];
/** A try that has just started may still be answered, so it is not cut off sooner than this. */
const LAST_TRY_MS = 10_000;

export interface Try {
  /** Aborted when the call moves on, or when this try has taken all the time that is left. */
  readonly signal: AbortSignal;
  /** How long ago this was first tried. Left out the first time. */
  readonly againAfterMs?: number;
  /** An answer has begun, so the connection is back and this try may take its time. */
  readonly answering: () => void;
}

/**
 * Tries again for half a minute after a dropped request, and stops at once when `signal` aborts.
 * Fails with the last error, or at once with one that `refused` says trying again won't change.
 */
export async function keepTrying<A>(
  attempt: (now: Try) => Promise<A>,
  options: {
    readonly signal: AbortSignal;
    readonly refused: (error: unknown) => boolean;
    /** True while an answer is being waited for again, false once that is over. */
    readonly onWaiting?: (waiting: boolean) => void;
  },
): Promise<A> {
  const { signal } = options;
  // @effect-diagnostics-next-line globalDate:off - Runs in a view, outside an Effect runtime.
  const now = () => Date.now();
  const startedAt = now();
  /** A clock that was set back leaves no telling, so it counts as long ago and the order is checked. */
  const waited = () => {
    const ms = now() - startedAt;
    return ms < 0 ? VOICE_TURN_AGAIN_MAX_MS : Math.min(ms, VOICE_TURN_AGAIN_MAX_MS);
  };
  let giveUpAt: number | undefined;
  let waiting = false;
  const wait = (next: boolean) => {
    if (waiting === next) return;
    waiting = next;
    options.onWaiting?.(next);
  };
  /** Settles with `work`, or as soon as `stop` aborts even when `work` takes no notice of it. */
  const orStopped = <B>(work: Promise<B>, stop: AbortSignal) =>
    new Promise<B>((resolve, reject) => {
      const stopped = () => reject(stop.reason);
      if (stop.aborted) stopped();
      else stop.addEventListener("abort", stopped, { once: true });
      void work.then(resolve, reject).finally(() => stop.removeEventListener("abort", stopped));
    });

  try {
    for (let tries = 0; ; tries++) {
      const controller = new AbortController();
      const forward = () => controller.abort(signal.reason);
      if (signal.aborted) forward();
      else signal.addEventListener("abort", forward, { once: true });
      let limit: ReturnType<typeof setTimeout> | undefined;
      if (giveUpAt !== undefined)
        // @effect-diagnostics-next-line globalTimers:off - Runs in a view, outside an Effect runtime.
        limit = setTimeout(
          () => controller.abort(new Error("No answer in time.")),
          Math.max(LAST_TRY_MS, giveUpAt - now()),
        );
      try {
        return await orStopped(
          attempt({
            signal: controller.signal,
            ...(tries ? { againAfterMs: waited() } : {}),
            answering: () => {
              clearTimeout(limit);
              wait(false);
            },
          }),
          controller.signal,
        );
      } catch (error) {
        if (signal.aborted || options.refused(error)) throw error;
        giveUpAt ??= now() + KEEP_TRYING_MS;
        const left = giveUpAt - now();
        if (left <= 0) throw error;
        const pause = Math.min(left, PAUSES_MS[Math.min(tries, PAUSES_MS.length - 1)]!);
        wait(true);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await orStopped(
          new Promise<void>((resolve) => {
            // @effect-diagnostics-next-line globalTimers:off - Runs in a view, outside an Effect runtime.
            timer = setTimeout(resolve, pause);
          }),
          signal,
        ).finally(() => clearTimeout(timer));
      } finally {
        clearTimeout(limit);
        signal.removeEventListener("abort", forward);
      }
    }
  } finally {
    wait(false);
  }
}
