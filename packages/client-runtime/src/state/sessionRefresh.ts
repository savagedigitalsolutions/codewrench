/**
 * The shell signals changes, but only the Director can group sessions and check
 * permissions. Keep one trailing read during bursts and retry a busy query.
 * Board-only decisions may never produce a shell event, so retain a fallback.
 */
export function createSessionRefresh(
  refreshIfIdle: () => boolean,
  active: boolean,
  clock: { now: () => number; defer: (read: () => void, delay: number) => () => void },
) {
  let cancel: (() => void) | undefined;
  let lastRead = 0;
  let queued = false;
  const schedule = (delay: number) => {
    cancel?.();
    cancel = clock.defer(read, delay);
  };
  function read() {
    queued = false;
    if (!active) return;
    if (!refreshIfIdle()) {
      schedule(500);
      return;
    }
    lastRead = clock.now();
    schedule(10_000);
  }
  if (active) schedule(10_000);
  return {
    changed() {
      if (!active || queued) return;
      queued = true;
      schedule(Math.max(200, lastRead + 1500 - clock.now()));
    },
    setActive(next: boolean) {
      if (next === active) return;
      active = next;
      if (active) read();
      else cancel?.();
    },
    dispose() {
      active = false;
      cancel?.();
    },
  };
}
