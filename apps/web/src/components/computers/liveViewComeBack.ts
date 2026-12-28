import { randomUUID } from "../../lib/utils";

/** How long a dropped live view tries to return. The server keeps the person's control as long. */
export const COME_BACK_WITHIN_MS = 2 * 60_000;
const PAUSES_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

/** Names this window to the server, so it gives control back here and not to another one. */
const WINDOW_ID = randomUUID();

/**
 * The live view's address with this window's request for control. `back` asks for the control this
 * window already had, which the server refuses once it is someone else's.
 */
export function controlAddress(url: string, back: boolean): string {
  const address = new URL(url);
  address.searchParams.set("view", WINDOW_ID);
  if (back) address.searchParams.set("back", "1");
  return address.toString();
}

/**
 * Decides what a lost live view does next. One that was connected calls `retry` with growing
 * pauses for two minutes; one that never connected is not retried, so the reason shows at once.
 */
export function createComeBack(retry: () => void) {
  let connected = false;
  let droppedAt: number | null = null;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    connected() {
      clearTimeout(timer);
      connected = true;
      droppedAt = null;
      tries = 0;
    },
    lost(): "retrying" | "gave-up" | "never-connected" {
      clearTimeout(timer);
      if (!connected) return "never-connected";
      droppedAt ??= Date.now();
      const left = droppedAt + COME_BACK_WITHIN_MS - Date.now();
      if (left <= 0) {
        connected = false;
        droppedAt = null;
        tries = 0;
        return "gave-up";
      }
      const pause = PAUSES_MS[Math.min(tries, PAUSES_MS.length - 1)] ?? 0;
      tries += 1;
      timer = setTimeout(retry, Math.min(left, pause));
      return "retrying";
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
