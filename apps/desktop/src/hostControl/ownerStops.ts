// @effect-diagnostics nodeBuiltinImport:off -- Electron main process, one small local record.
import * as NodeFS from "node:fs";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

/** Threads whose Stop is kept apart. One more, and a single Stop for every thread replaces them. */
const MAX_THREADS = 256;

/** This clock was set, or the computer slept, when it moved this much (ms) against the steady one. */
const CLOCK_STEP = 250;

/** Where the stops outlive the app. `load` returns null when nothing was ever saved. */
export interface StopStore {
  readonly load: () => string | null;
  readonly save: (text: string) => void;
}

export const createStopStore = (file: string): StopStore => {
  /**
   * The last save failed, so whatever the file holds may miss a Stop. This lasts as long as the app
   * runs. If the file could not be removed either, only the server's own rule, from its audit
   * trail, knows about that Stop after a restart.
   */
  let unreliable = false;
  return {
    load: () =>
      !unreliable && NodeFS.lstatSync(file, { throwIfNoEntry: false })
        ? NodeFS.readFileSync(file, "utf8")
        : null,
    save: (text) => {
      try {
        NodeFS.writeFileSync(file, text, { mode: 0o600 });
        unreliable = false;
      } catch (error) {
        unreliable = true;
        // An older record would not know about this Stop. With none, the next start asks.
        NodeFS.rmSync(file, { force: true });
        throw error;
      }
    },
  };
};

/** Who asked for control, with the times its server sent along. */
export interface StoppableRequest {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** When the owner last wrote to the run (server time, ms); null when the server did not say. */
  readonly ownerMessageAt: number | null;
  /** How far this computer's clock was ahead of the server's; null when that is not known. */
  readonly clockAhead: number | null;
}

interface SavedStops {
  readonly before: number;
  readonly threads: ReadonlyArray<readonly [key: string, at: number]>;
  /** Missing in a record from before Don't Allow was kept. */
  readonly declined?: ReadonlyArray<readonly [key: string, at: number]>;
}

const threadKey = (request: StoppableRequest) =>
  JSON.stringify([request.environmentId, request.threadId]);

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isTimes = (value: unknown): value is SavedStops["threads"] =>
  Array.isArray(value) &&
  value.every(
    (entry: unknown) =>
      Array.isArray(entry) &&
      entry.length === 2 &&
      typeof entry[0] === "string" &&
      isTime(entry[1]),
  );

const parse = (text: string): SavedStops | null => {
  try {
    const value = JSON.parse(text) as Partial<SavedStops> | null;
    return isTime(value?.before) &&
      isTimes(value.threads) &&
      (value.declined === undefined || isTimes(value.declined))
      ? (value as SavedStops)
      : null;
  } catch {
    return null;
  }
};

/**
 * The owner's last Stop per thread, kept across a restart of the app. The server keeps the same
 * rule from the audit trail; this one also holds when that line never reached it.
 *
 * A Stop is noted in the server's time: the moment the server sent the request, plus how long ago
 * that was here. So the owner's messages are only ever compared with their own server's clock, and
 * a wrong clock on this computer neither loses a Stop nor makes one last. The time a request took to
 * arrive makes this computer look further ahead than it is, so the quickest request each server
 * sent is the measure. What that one took is the only error left: a message sent in that moment
 * just before a Stop counts as newer.
 *
 * Setting this clock makes that measure wrong. A slow network looks the same from the requests
 * alone, so `monotonic` tells: when `now` moved against it, the server is measured again, and a Stop
 * before its next request holds in every thread until the owner writes.
 */
export function createOwnerStops(options: {
  readonly now: () => number;
  /** Any clock that setting the time does not move. */
  readonly monotonic: () => number;
  readonly store?: StopStore;
}) {
  /** Messages written before this moment (this computer's time) never count, in any thread. */
  let before = 0;
  let threads = new Map<string, number>();
  /** The owner's last Don't Allow per thread, in the server's time like a Stop. */
  let declined = new Map<string, number>();
  /** The least this clock was ahead of each server's, by environment, and how it was set then. */
  const measured = new Map<string, { readonly ahead: number; readonly setting: number }>();

  const setting = () => options.now() - options.monotonic();

  /** The least this clock is ahead of the server's; null when not measured since it was set. */
  const leastAhead = (environmentId: EnvironmentId): number | null => {
    const last = measured.get(environmentId);
    return last && Math.abs(setting() - last.setting) <= CLOCK_STEP ? last.ahead : null;
  };

  const save = () => {
    try {
      options.store?.save(
        JSON.stringify({
          before,
          threads: [...threads],
          declined: [...declined],
        } satisfies SavedStops),
      );
    } catch {
      // Still held in memory; the store no longer gives out an older record, so a new start asks.
    }
  };

  const load = () => {
    try {
      if (!options.store) return;
      // No record is the same as an unreadable one: it is also what a failed save leaves.
      const saved = parse(options.store.load() ?? "");
      if (!saved) throw new Error("Unreadable");
      // A clock that has been set back since must not keep every thread waiting for that time.
      before = Math.min(saved.before, options.now());
      threads = new Map(saved.threads);
      declined = new Map(saved.declined);
    } catch {
      // Any thread may have been stopped, so only what the owner writes from now on counts.
      before = options.now();
      save();
    }
  };
  load();

  /** Now, in the server's time. The message the request started on is used up, whatever the clocks say. */
  const usedUp = (request: StoppableRequest, ahead: number | null) =>
    Math.max(ahead === null ? 0 : options.now() - ahead, request.ownerMessageAt ?? 0);

  return {
    /** Call for every request, so that a Stop is measured by the quickest one. */
    arrived: ({ environmentId, clockAhead }: StoppableRequest): void => {
      if (clockAhead === null) return;
      const least = leastAhead(environmentId);
      if (least !== null && least <= clockAhead) return;
      measured.set(environmentId, { ahead: clockAhead, setting: setting() });
    },
    /** The owner stopped this request or the session it started. */
    remember: (request: StoppableRequest): void => {
      const ahead = leastAhead(request.environmentId);
      threads.set(threadKey(request), usedUp(request, ahead));
      if (threads.size > MAX_THREADS) threads.clear();
      // The time of this Stop at its server is not known, or not kept, so it holds everywhere.
      if (ahead === null || threads.size === 0) before = options.now();
      save();
    },
    /** The owner answered Don't Allow to this request. It stops nothing; see `wroteSinceDecline`. */
    decline: (request: StoppableRequest): void => {
      const key = threadKey(request);
      declined.delete(key);
      declined.set(key, usedUp(request, leastAhead(request.environmentId)));
      // The oldest goes first. All it costs is that Always Allow is offered there again.
      if (declined.size > MAX_THREADS) declined.delete(declined.keys().next().value!);
      save();
    },
    /** The owner wrote to this run after their last Don't Allow in its thread, or never chose that. */
    wroteSinceDecline: (request: StoppableRequest): boolean => {
      const at = declined.get(threadKey(request));
      return at === undefined || (request.ownerMessageAt ?? 0) > at;
    },
    /** The owner wrote to this run, which `arrived`, after they last stopped control in its thread. */
    wroteSince: (request: StoppableRequest): boolean => {
      const ahead = leastAhead(request.environmentId);
      return (
        request.ownerMessageAt !== null &&
        request.clockAhead !== null &&
        ahead !== null &&
        request.ownerMessageAt + ahead > before &&
        request.ownerMessageAt > (threads.get(threadKey(request)) ?? 0)
      );
    },
  };
}

export type OwnerStops = ReturnType<typeof createOwnerStops>;
