/**
 * The headline alert from the Agents tab: "5 things in progress and 2 that need you". It is built
 * from counts alone, with no model call, so it costs nothing. The server decides when to send it;
 * the Main view shows the same words.
 */

/** The demo's alert, from two counts. */
export function agentHeadline(working: number, needsYou: number): string {
  if (working === 0 && needsYou === 0) return "Nothing in progress and nothing that needs you";
  const progress =
    working === 0
      ? "Nothing in progress"
      : `${working} ${working === 1 ? "thing" : "things"} in progress`;
  const you =
    needsYou === 0
      ? "nothing that needs you"
      : `${needsYou} that ${needsYou === 1 ? "needs" : "need"} you`;
  return `${progress} and ${you}`;
}

export type HeadlineEvent = "needs-you" | "done" | "failed";

/** One task as the headline counts it. Each side maps its own thread shape into this. */
export interface HeadlineTask {
  readonly id: string;
  readonly working: boolean;
  /**
   * What it waits on the person for, or null. The key names the request, plan or failed run, so
   * a second question on the same task counts as new.
   */
  readonly need: { readonly kind: "needs-you" | "failed"; readonly key: string } | null;
  /** The latest finished run, so a run finishing later counts as done. Null while none has. */
  readonly finishedRunKey: string | null;
}

export interface HeadlineSnapshot {
  readonly working: number;
  readonly needsYou: number;
  readonly needKeys: ReadonlyMap<string, "needs-you" | "failed">;
  readonly finishedRuns: ReadonlyMap<string, string>;
  readonly taskIds: ReadonlySet<string>;
}

export function headlineSnapshot(tasks: ReadonlyArray<HeadlineTask>): HeadlineSnapshot {
  let working = 0;
  const needKeys = new Map<string, "needs-you" | "failed">();
  const finishedRuns = new Map<string, string>();
  for (const task of tasks) {
    if (task.need !== null) needKeys.set(task.need.key, task.need.kind);
    else if (task.working) working += 1;
    if (task.finishedRunKey !== null) finishedRuns.set(task.id, task.finishedRunKey);
  }
  return {
    working,
    needsYou: needKeys.size,
    needKeys,
    finishedRuns,
    taskIds: new Set(tasks.map((task) => task.id)),
  };
}

/**
 * What changed between two snapshots: a need that was not there before, or a run that finished.
 * The first snapshot after a start is a baseline, never a change, so old state never alerts.
 */
export function headlineEvents(
  previous: HeadlineSnapshot | null,
  next: HeadlineSnapshot,
): ReadonlySet<HeadlineEvent> {
  const events = new Set<HeadlineEvent>();
  if (previous === null) return events;
  for (const [key, kind] of next.needKeys) {
    if (!previous.needKeys.has(key)) events.add(kind);
  }
  for (const [taskId, runKey] of next.finishedRuns) {
    if (previous.taskIds.has(taskId) && previous.finishedRuns.get(taskId) !== runKey)
      events.add("done");
  }
  return events;
}

export interface HeadlineAlertPreferences {
  readonly notifyNeedsYou: boolean;
  readonly notifyDone: boolean;
  readonly notifyFailed: boolean;
  readonly alertIntervalMinutes: number;
}

export interface HeadlineAlertState {
  readonly lastSentAtMs: number | null;
  /** Changes the person wants to hear about that arrived inside the quiet interval. */
  readonly pending: ReadonlySet<HeadlineEvent>;
}

export const INITIAL_HEADLINE_ALERT_STATE: HeadlineAlertState = {
  lastSentAtMs: null,
  pending: new Set(),
};

/** Never closer together than this, whatever the setting says. */
const MIN_HEADLINE_INTERVAL_MS = 30 * 60_000;

const wanted = (event: HeadlineEvent, preferences: HeadlineAlertPreferences) =>
  event === "needs-you"
    ? preferences.notifyNeedsYou
    : event === "done"
      ? preferences.notifyDone
      : preferences.notifyFailed;

/**
 * Whether to send the headline now. A wanted change inside the interval waits and goes out once
 * the interval has passed, as one alert with the counts at that time. A wait for "needs you" or
 * "failed" is dropped when nothing needs the person any more by then.
 */
export function decideHeadlineAlert(input: {
  readonly state: HeadlineAlertState;
  readonly events: ReadonlySet<HeadlineEvent>;
  readonly snapshot: HeadlineSnapshot;
  readonly nowMs: number;
  readonly preferences: HeadlineAlertPreferences;
}): { readonly text: string | null; readonly state: HeadlineAlertState } {
  const { state, snapshot, nowMs, preferences } = input;
  const pending = new Set<HeadlineEvent>();
  for (const event of [...state.pending, ...input.events]) {
    if (wanted(event, preferences)) pending.add(event);
  }
  if (snapshot.needsYou === 0) {
    pending.delete("needs-you");
    pending.delete("failed");
  }
  if (pending.size === 0) return { text: null, state: { ...state, pending } };
  const intervalMs = Math.max(MIN_HEADLINE_INTERVAL_MS, preferences.alertIntervalMinutes * 60_000);
  if (state.lastSentAtMs !== null && nowMs - state.lastSentAtMs < intervalMs) {
    return { text: null, state: { ...state, pending } };
  }
  return {
    text: agentHeadline(snapshot.working, snapshot.needsYou),
    state: { lastSentAtMs: nowMs, pending: new Set() },
  };
}
