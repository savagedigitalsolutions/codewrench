import type { DirectorItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeItem } from "./director2Fixtures.ts";
import { directorStatus, stuckReason } from "./directorStatus.ts";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const MIDNIGHT = Date.parse("2026-12-02T00:00:00.000Z");
// @effect-diagnostics-next-line globalDate:off -- fixed test times as ISO text.
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const id = (value: string) => value as DirectorItemId;
const status = (items: Parameters<typeof makeItem>[0][]) =>
  directorStatus({ items: items.map((item) => makeItem(item)) }, NOW, MIDNIGHT);

describe("directorStatus", () => {
  it("lists running work longest first with its time on it and flags overrunning work", () => {
    const { working } = status([
      { id: id("a"), state: "running", startedAt: at(20), expectedMinutes: 30 },
      { id: id("b"), state: "verifying", startedAt: at(90), expectedMinutes: 30 },
      // An offset timestamp is compared by time, not as text.
      {
        id: id("c"),
        state: "running",
        startedAt: "2026-12-02T06:30:00-05:00",
        expectedMinutes: 30,
      },
      { id: id("d"), state: "queued" },
    ]);
    expect(working.map((entry) => [entry.item.id, entry.age, entry.step, entry.overdue])).toEqual([
      ["b", "1h", "Checking the Result", true],
      ["c", "30m", "Working", false],
      ["a", "20m", "Working", false],
    ]);
  });

  it("never shows a command, secret or error as the step, and names the model and account", () => {
    const steps = [
      "export API_KEY=sk-abc123 && curl -H 'Authorization: Bearer sk-abc123' https://x",
      "STRIPE_SECRET_KEY=sk_live_abc123 npm run deploy",
      "Error: ENOENT /home/developer/.env",
    ];
    const { working } = status(
      steps.map((step, index) => ({
        id: id(`s${index}`),
        state: "running",
        startedAt: at(5),
        liveRun: { step, costUsd: 0 } as never,
      })),
    );
    expect(working.map((entry) => entry.step)).toEqual(["Working", "Working", "Working"]);
    const [running] = status([
      {
        state: "running",
        startedAt: at(5),
        liveRun: { step: "Running the gallery tests", costUsd: 0 } as never,
        ranOn: {
          modelName: "Fable 5.2",
          accountName: null,
          selection: { instanceId: "claudeAgent" },
        } as never,
      },
    ]).working;
    expect(running).toMatchObject({
      step: "Running the gallery tests",
      model: "Fable 5.2 on Claude 1",
    });
  });

  it("lists work finished since local midnight with what proved it and its pull request", () => {
    const { finished } = status([
      {
        id: id("merged"),
        state: "done",
        updatedAt: at(30),
        acceptance: [
          { kind: "pr_merged", target: "https://github.com/acme/app/pull/12" },
          { kind: "command", target: "vp test" },
        ],
      },
      { id: id("plain"), state: "done", updatedAt: at(5) },
      // Within 24 hours but before midnight: yesterday's work.
      { id: id("late-yesterday"), state: "done", updatedAt: at(13 * 60) },
    ]);
    expect(finished.map((entry) => [entry.item.id, entry.outcome, entry.pullRequestUrl])).toEqual([
      ["plain", "Done", null],
      ["merged", "Pull Request Merged, Check Passed", "https://github.com/acme/app/pull/12"],
    ]);
  });

  it("says why work is stuck, and leaves the ordinary queue and cancelled work out", () => {
    const { stuck } = status([
      {
        id: id("ask"),
        state: "needs_owner",
        question: "Which venue photo goes on the page?\nMore detail.",
        questionFirstAskedAt: at(120),
        questionTimesAsked: 2,
      },
      { id: id("limit"), state: "queued", holdReason: "provider_limit", laneAgentId: "seo" },
      {
        id: id("retry"),
        state: "queued",
        attempts: 2,
        holdReason: "backoff",
        lastError: "Build failed.",
      },
      { id: id("paused"), state: "queued", holdReason: "lane_paused" },
      { id: id("ok"), state: "queued", holdReason: "hard_stop" },
      { id: id("slot"), state: "queued", holdReason: "waiting_for_slot" },
      // The owner cancelled it; Decide's Stopped card covers it.
      { id: id("cancelled"), state: "failed", attempts: 3, updatedAt: at(10) },
      { id: id("done"), state: "done", handlingReason: "final_failure", updatedAt: at(5) },
    ]);
    const byId = new Map(stuck.map((entry) => [String(entry.item.id), entry]));
    expect([...byId.keys()].toSorted()).toEqual(["ask", "limit", "ok", "paused", "retry"]);
    expect(byId.get("ask")).toMatchObject({
      kind: "waiting_on_you",
      label: "Waiting on You (Asked 2 Times)",
      reason: "Which venue photo goes on the page?",
      age: "2h",
    });
    expect(byId.get("limit")).toMatchObject({ label: "Usage Limit Reached", agentId: "seo" });
    expect(byId.get("retry")).toMatchObject({
      label: "Failed 2 of 3 Tries",
      reason: "It will try again shortly.",
    });
    expect(byId.get("paused")?.reason).toBe("Its agent is paused.");
    expect(byId.get("ok")).toMatchObject({ kind: "waiting_on_you", label: "Waiting on You" });
  });

  it("names who asked for work no agent owns yet, never as its owner", () => {
    const [entry] = status([
      { state: "queued", holdReason: "no_lane", laneAgentId: null, requestedByAgentId: "desk" },
    ]).stuck;
    expect(entry).toMatchObject({ agentId: null, requestedBy: "desk" });
  });

  it("hides a secret or command in a question", () => {
    const reason = stuckReason(
      makeItem({
        state: "needs_owner",
        question: "Deploy failed with STRIPE_SECRET_KEY=sk_live_abc123XYZ in env, approve retry?",
      }),
    )?.reason;
    expect(reason).toBe("It has a question for you.");
  });

  it("calls it a sign-in only when Decide files the question under Access, never from an error", () => {
    const reason = (item: Parameters<typeof makeItem>[0]) => stuckReason(makeItem(item));
    // An old error that mentions signing in says nothing about the account now.
    expect(
      reason({
        state: "queued",
        holdReason: "waiting_for_slot",
        attempts: 1,
        lastError: "FAIL e2e: user can sign in with Google (expected 200, got 500)",
      }),
    ).toBeNull();
    expect(
      reason({
        state: "queued",
        holdReason: "backoff",
        attempts: 1,
        lastError: "Test 'logout button' failed",
      })?.label,
    ).toBe("Failed 1 of 3 Tries");
    expect(
      reason({
        state: "needs_owner",
        question: "Should the portal log out idle clients after 30 minutes?",
        questionTimesAsked: 3,
      })?.label,
    ).toBe("Waiting on You (Asked 3 Times)");
    expect(
      reason({
        state: "needs_owner",
        question: "Which price goes on the page?",
        lastError: "Step 'log in' timed out",
      })?.kind,
    ).toBe("waiting_on_you");
    expect(
      reason({
        state: "queued",
        holdReason: "provider_limit",
        lastError: "Not logged in. Please run /login",
      })?.kind,
    ).toBe("usage_limit");
    // Ordinary business questions that share a word with sign-in trouble.
    for (const question of [
      "Should we reconnect with this couple in the spring?",
      "Reconnect with the planner after the holidays?",
      "The mini session expired from the booking page. Relist it?",
      "The promo token expired on Friday. Extend it?",
    ])
      expect(reason({ state: "needs_owner", question })).toMatchObject({
        kind: "waiting_on_you",
        label: "Waiting on You",
      });
    // Real sign-in asks, however they are worded, keep their repeat count.
    expect(
      reason({
        state: "needs_owner",
        question: "The Search Console session expired. Please reconnect Google.",
        questionTimesAsked: 2,
      }),
    ).toMatchObject({ kind: "sign_in", label: "Sign-In Needed (Asked 2 Times)" });
    expect(
      reason({
        state: "needs_owner",
        question: "Claude 2 needs its credentials entered again (401 unauthorized).",
      })?.kind,
    ).toBe("sign_in");
  });

  it("names the department hold, work the Director is deciding on, and odd counts sensibly", () => {
    expect(stuckReason(makeItem({ questionsHold: true }))?.reason).toContain("too many questions");
    expect(
      stuckReason(makeItem({ handlingReason: "final_failure", attempts: 3, lastError: "Oops." })),
    ).toMatchObject({
      kind: "failed",
      label: "Failed 3 Times",
      reason: "The Director is deciding what to do next.",
    });
    expect(stuckReason(makeItem({ handlingReason: "final_failure", attempts: 0 }))?.label).toBe(
      "Failed",
    );
    expect(
      stuckReason(makeItem({ holdReason: "backoff", attempts: 5, maxAttempts: 3 }))?.label,
    ).toBe("Failed 3 of 3 Tries");
    expect(stuckReason(makeItem({ state: "running" }))).toBeNull();
  });
});
