import { describe, expect, it } from "vite-plus/test";

import {
  agentHeadline,
  decideHeadlineAlert,
  headlineEvents,
  headlineSnapshot,
  INITIAL_HEADLINE_ALERT_STATE,
  type HeadlineAlertState,
  type HeadlineTask,
} from "./agentHeadline.ts";

const MINUTE = 60_000;
const preferences = {
  notifyNeedsYou: true,
  notifyDone: false,
  notifyFailed: true,
  alertIntervalMinutes: 30,
};

const working = (id: string): HeadlineTask => ({
  id,
  working: true,
  need: null,
  finishedRunKey: null,
});
const asking = (id: string, request = "r1"): HeadlineTask => ({
  id,
  working: false,
  need: { kind: "needs-you", key: `${id}:request:${request}` },
  finishedRunKey: null,
});
const finished = (id: string, run: string): HeadlineTask => ({
  id,
  working: false,
  need: null,
  finishedRunKey: run,
});

describe("agentHeadline", () => {
  it("reads like the demo's alert", () => {
    expect(agentHeadline(5, 2)).toBe("5 things in progress and 2 that need you");
    expect(agentHeadline(1, 1)).toBe("1 thing in progress and 1 that needs you");
    expect(agentHeadline(0, 3)).toBe("Nothing in progress and 3 that need you");
    expect(agentHeadline(2, 0)).toBe("2 things in progress and nothing that needs you");
    expect(agentHeadline(0, 0)).toBe("Nothing in progress and nothing that needs you");
  });
});

describe("headlineEvents", () => {
  it("treats the first look as a baseline, then reports only what is new", () => {
    const before = headlineSnapshot([working("a"), asking("b"), finished("c", "run-1")]);
    expect(headlineEvents(null, before).size).toBe(0);
    expect(headlineEvents(before, before).size).toBe(0);

    const after = headlineSnapshot([
      working("a"),
      asking("b", "r2"),
      finished("c", "run-2"),
      finished("d", "run-1"),
    ]);
    // A second question on b is new; c finished another run; d is a new conversation, not news.
    expect([...headlineEvents(before, after)].toSorted()).toEqual(["done", "needs-you"]);
  });

  it("counts a task that waits on the person as needing them, not as in progress", () => {
    const snapshot = headlineSnapshot([working("a"), asking("b"), working("c")]);
    expect(snapshot.working).toBe(2);
    expect(snapshot.needsYou).toBe(1);
  });
});

describe("decideHeadlineAlert", () => {
  const decide = (
    state: HeadlineAlertState,
    tasks: ReadonlyArray<HeadlineTask>,
    previous: ReadonlyArray<HeadlineTask>,
    nowMs: number,
    prefs = preferences,
  ) => {
    const snapshot = headlineSnapshot(tasks);
    return decideHeadlineAlert({
      state,
      events: headlineEvents(headlineSnapshot(previous), snapshot),
      snapshot,
      nowMs,
      preferences: prefs,
    });
  };

  it("sends at most once per interval, then sends what waited once the interval passes", () => {
    const first = decide(
      INITIAL_HEADLINE_ALERT_STATE,
      [working("a"), asking("b")],
      [working("a")],
      0,
    );
    expect(first.text).toBe("1 thing in progress and 1 that needs you");

    const tooSoon = decide(
      first.state,
      [working("a"), asking("b"), asking("c")],
      [working("a"), asking("b")],
      10 * MINUTE,
    );
    expect(tooSoon.text).toBeNull();
    expect([...tooSoon.state.pending]).toEqual(["needs-you"]);

    // Nothing new happens, but the waiting change goes out after 30 minutes with today's counts.
    const still = [working("a"), asking("b"), asking("c")];
    expect(decide(tooSoon.state, still, still, 29 * MINUTE).text).toBeNull();
    const later = decide(tooSoon.state, still, still, 30 * MINUTE);
    expect(later.text).toBe("1 thing in progress and 2 that need you");
    expect(later.state.pending.size).toBe(0);
  });

  it("never goes below 30 minutes, whatever the setting says", () => {
    const sent = decide(INITIAL_HEADLINE_ALERT_STATE, [asking("a")], [], 0, {
      ...preferences,
      alertIntervalMinutes: 1,
    });
    const next = decide(sent.state, [asking("a"), asking("b")], [asking("a")], 5 * MINUTE, {
      ...preferences,
      alertIntervalMinutes: 1,
    });
    expect(next.text).toBeNull();
  });

  it("respects the event switches", () => {
    const quiet = { ...preferences, notifyNeedsYou: false };
    expect(decide(INITIAL_HEADLINE_ALERT_STATE, [asking("a")], [], 0, quiet).text).toBeNull();

    const done = decide(
      INITIAL_HEADLINE_ALERT_STATE,
      [finished("a", "run-2")],
      [finished("a", "run-1")],
      0,
    );
    expect(done.text).toBeNull();
    const doneOn = decide(
      INITIAL_HEADLINE_ALERT_STATE,
      [finished("a", "run-2")],
      [finished("a", "run-1")],
      0,
      { ...preferences, notifyDone: true },
    );
    expect(doneOn.text).toBe("Nothing in progress and nothing that needs you");
  });

  it("drops a waiting alert when nothing needs the person any more", () => {
    const sent = decide(INITIAL_HEADLINE_ALERT_STATE, [asking("a")], [], 0);
    const waiting = decide(sent.state, [asking("a"), asking("b")], [asking("a")], MINUTE);
    expect(waiting.state.pending.size).toBe(1);
    const answered = decide(waiting.state, [working("a")], [working("a")], 40 * MINUTE);
    expect(answered.text).toBeNull();
    expect(answered.state.pending.size).toBe(0);
  });
});
