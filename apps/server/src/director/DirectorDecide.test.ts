import type { DirectorItemId, DirectorItemState, DirectorPriority } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import {
  BOARD_HOLD_WORDS,
  LEASE_MS,
  applyAction,
  askRecord,
  boardHold,
  decide,
  iso,
  providerWait,
  secondReadsDue,
  type DirectorAction,
  type DirectorWake,
  type KernelItem,
  type KernelLane,
  type KernelState,
} from "./DirectorDecide.ts";
import { stopTextHash } from "./DirectorPolicy.ts";
import {
  isUrgentWork,
  LANE_QUESTION_HOLD_THRESHOLD,
  QUESTION_HOLD_THRESHOLD,
} from "./DirectorUrgency.ts";

// The second read ships off (`DIRECTOR_STOP_SECOND_READ`); these tests cover it switched on.
beforeEach(() => {
  vi.stubEnv("DIRECTOR_STOP_SECOND_READ", "on");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const T0 = Date.parse("2026-10-30T09:00:00.000Z");
const MINUTE = 60_000;
const id = (value: string) => value as DirectorItemId;

const item = (key: string, overrides: Partial<KernelItem> = {}): KernelItem => ({
  id: id(key),
  initiativeId: null,
  parentItemId: null,
  projectId: null,
  title: key,
  spec: `Do ${key}`,
  acceptance: [{ kind: "file", target: `/tmp/${key}` }],
  laneAgentId: "lane-a",
  state: "queued",
  priority: "normal",
  origin: "owner",
  attempts: 0,
  maxAttempts: 3,
  dependsOn: [],
  threadId: null,
  runId: null,
  expectedMinutes: 30,
  startedAt: null,
  lastProgressAt: null,
  leaseExpiresAt: null,
  nextAttemptAt: null,
  holdReason: null,
  question: null,
  questionKind: null,
  lastError: null,
  costUsd: 0,
  budgetCapUsd: null,
  dispatchAcceptedAt: null,
  createdAt: iso(T0),
  updatedAt: iso(T0),
  revision: 0,
  plannerRequestedAt: null,
  ownerApprovedAt: null,
  hardStopApprovedAt: null,
  ...overrides,
});

const lane = (agentId: string, overrides: Partial<KernelLane> = {}): KernelLane => ({
  agentId,
  maxConcurrent: 1,
  paused: false,
  dailyCapUsd: null,
  spentTodayUsd: 0,
  ...overrides,
});

const board = (overrides: Partial<KernelState> = {}): KernelState => ({
  paused: false,
  hold: null,
  limits: { globalConcurrency: 4, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
  spentTodayUsd: 0,
  hostMemoryUsedPercent: 40,
  initiatives: [],
  items: [],
  finished: new Map(),
  lanes: [lane("lane-a"), lane("lane-b")],
  ...overrides,
});

const run = (state: KernelState, wake: DirectorWake, now: number) => {
  const actions = decide(state, wake, now);
  return {
    actions,
    state: actions.reduce((current, action) => applyAction(current, action, now), state),
  };
};
const types = (actions: ReadonlyArray<DirectorAction>) => actions.map((action) => action.type);
const stateOf = (state: KernelState, key: string): DirectorItemState | undefined =>
  state.items.find((candidate) => candidate.id === key)?.state ?? state.finished.get(id(key));

describe("decide", () => {
  it("a pull request item keeps waiting for its checks past an hour, and asks after a day", () => {
    const pr = item("pr", {
      state: "verifying",
      acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/7" }],
      lastProgressAt: iso(T0),
    });
    const plain = item("plain", { state: "verifying", lastProgressAt: iso(T0) });
    const state = board({ items: [pr, plain] });
    const afterTwoHours = run(state, { type: "heartbeat" }, T0 + 120 * MINUTE);
    expect(stateOf(afterTwoHours.state, "pr")).toBe("verifying");
    // Other evidence keeps its one-hour limit.
    expect(stateOf(afterTwoHours.state, "plain")).toBe("needs_owner");
    const dayLater = T0 + 24 * 60 * MINUTE + MINUTE;
    // Nothing read yet this run (a restart): no question, since a merged one passes on its read.
    expect(stateOf(run(state, { type: "heartbeat" }, dayLater).state, "pr")).toBe("verifying");
    const openRead = new Map([
      [
        id("pr"),
        { detail: "https://github.com/o/r/pull/7 is not merged yet.", pullRequestOpen: true },
      ],
    ]);
    const afterADay = run(
      board({ items: [pr, plain], pendingEvidence: openRead }),
      { type: "heartbeat" },
      dayLater,
    );
    expect(stateOf(afterADay.state, "pr")).toBe("needs_owner");
    const asked = afterADay.state.items.find((candidate) => candidate.id === "pr");
    expect(asked?.question).toContain("still open after 24 hours");
    expect(asked?.lastError).toBe("https://github.com/o/r/pull/7 is not merged yet.");
    expect(asked?.question).not.toContain("https://");
    expect(asked?.questionKind).toBe("confirm_done");
  });

  it("never says a merged pull request has not merged", () => {
    const pr = item("pr", {
      state: "verifying",
      acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/7" }],
      lastProgressAt: iso(T0),
    });
    const dayLater = T0 + 24 * 60 * MINUTE + MINUTE;
    // Merged, checks still running after a day: asked, but with what was read, not "not merged".
    const { state } = run(
      board({
        items: [pr],
        pendingEvidence: new Map([
          [
            id("pr"),
            {
              detail: "https://github.com/o/r/pull/7 merged; checks still running.",
              pullRequestOpen: false,
            },
          ],
        ]),
      }),
      { type: "heartbeat" },
      dayLater,
    );
    const asked = state.items.find((candidate) => candidate.id === "pr");
    expect(asked?.question).not.toContain("not merged");
    expect(asked?.question).not.toContain("still open");
    expect(asked?.lastError).toContain("https://github.com/o/r/pull/7 merged;");
    // Merged and passing: the evidence result completes it, and no question is asked.
    const passed = run(
      board({ items: [pr] }),
      {
        type: "evidence_result",
        itemId: id("pr"),
        verdict: "pass",
        detail: "https://github.com/o/r/pull/7 merged (its checks could not be read).",
      },
      dayLater,
    );
    expect(stateOf(passed.state, "pr")).toBe("done");
    expect(passed.actions.some((action) => action.type === "escalate")).toBe(false);
  });

  it("hands a blocked pull request to the Director without a retry", () => {
    const pr = item("pr", {
      state: "verifying",
      attempts: 1,
      acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/7" }],
    });
    const { state } = run(
      board({ items: [pr] }),
      {
        type: "evidence_result",
        itemId: id("pr"),
        verdict: "blocked",
        detail: "https://github.com/o/r/pull/7 has failing checks: test.",
      },
      T0 + 10 * MINUTE,
    );
    const asked = state.items.find((candidate) => candidate.id === "pr");
    expect(asked?.handlingReason).toBe("evidence_blocked");
    expect(asked?.question).toBeNull();
    expect(asked?.lastError).toContain("has failing checks: test.");
  });

  it("dispatches by priority within global and lane limits", () => {
    const state = board({
      limits: { globalConcurrency: 2, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
      items: [
        item("low", { priority: "low", laneAgentId: "lane-c" }),
        item("urgent", { priority: "urgent" }),
        item("second-on-a"),
        item("on-b", { laneAgentId: "lane-b" }),
      ],
    });
    const { actions, state: next } = run(state, { type: "heartbeat" }, T0);
    const dispatched = actions.filter((action) => action.type === "dispatch").map((a) => a.itemId);
    expect(dispatched).toEqual(["urgent", "on-b"]);
    expect(next.items.find((i) => i.id === "second-on-a")?.holdReason).toBe("waiting_for_lane");
    expect(next.items.find((i) => i.id === "low")?.holdReason).toBe("waiting_for_slot");
  });

  it("one failing item never blocks the others", () => {
    let state = board({ items: [item("bad"), item("good", { laneAgentId: "lane-b" })] });
    ({ state } = run(state, { type: "heartbeat" }, T0));
    state = { ...state, items: state.items.map((i) => ({ ...i, runId: `run-${i.id}` })) };
    ({ state } = run(
      state,
      { type: "run_finished", itemId: id("bad"), runId: "run-bad", outcome: "failed" },
      T0 + MINUTE,
    ));
    expect(stateOf(state, "bad")).toBe("queued");
    expect(stateOf(state, "good")).toBe("running");
    const later = run(
      { ...state, items: [...state.items, item("next", { laneAgentId: "lane-a" })] },
      { type: "heartbeat" },
      T0 + 2 * MINUTE,
    );
    // `bad` waits out its backoff while `next` takes lane-a.
    expect(later.actions).toContainEqual(
      expect.objectContaining({ type: "dispatch", itemId: "next" }),
    );
  });

  it("the watchdog stops a stalled run, retries with backoff, then asks the planner", () => {
    let state = board({ items: [item("slow", { maxAttempts: 2 })] });
    let now = T0;
    ({ state } = run(state, { type: "heartbeat" }, now));
    now += LEASE_MS;
    const first = run(state, { type: "heartbeat" }, now);
    expect(types(first.actions)).toEqual(["interrupt", "requeue"]);
    state = first.state;
    now += 60 * MINUTE;
    ({ state } = run(state, { type: "heartbeat" }, now));
    expect(stateOf(state, "slow")).toBe("running");
    now += LEASE_MS;
    const second = run(state, { type: "heartbeat" }, now);
    expect(types(second.actions)).toEqual(["interrupt", "planner"]);
    expect(second.state.items[0]?.handlingReason).toBe("final_failure");
  });

  describe("a provider usage hold", () => {
    const RESET = "2026-11-20T05:00:00.000Z";
    const NOW = Date.parse("2026-11-17T20:00:00.000Z");
    const refused = (overrides: Partial<Extract<DirectorWake, { type: "run_finished" }>> = {}) =>
      ({
        type: "run_finished",
        itemId: id("held"),
        runId: "run-1",
        outcome: "failed",
        detail: "The run stopped at once without doing any work: the account is on a usage hold.",
        failureClass: "usage_limit",
        resetAt: RESET,
        costUsd: 0,
        ...overrides,
      }) satisfies DirectorWake;
    const running = (attempts: number) =>
      board({
        items: [
          item("held", {
            state: "running",
            attempts,
            maxAttempts: 2,
            runId: "run-1",
            startedAt: iso(NOW),
            leaseExpiresAt: iso(NOW + LEASE_MS),
          }),
        ],
      });

    it("waits for the reset without counting an attempt, asking Owner or the planner", () => {
      // The second refusal in a row: today this is the "failed 2 times" question to Owner.
      const { actions, state } = run(running(2), refused(), NOW);
      expect(types(actions)).toEqual(["requeue"]);
      const held = state.items[0]!;
      expect(held.state).toBe("queued");
      expect(held.attempts).toBe(1);
      expect(held.nextAttemptAt).toBe(RESET);
      expect(held.holdReason).toBe("provider_limit");
      expect(held.question).toBeNull();
      expect(held.lastError).toContain("without doing any work");
      expect(held.lastError).toContain(RESET);
    });

    it("holds a Finance and Admin item in the queue when both Claude accounts are full", () => {
      const finance = board({
        items: [
          item("held", {
            state: "running",
            laneAgentId: "org:finance-admin",
            attempts: 2,
            maxAttempts: 2,
            runId: null,
            startedAt: iso(NOW),
            leaseExpiresAt: iso(NOW + LEASE_MS),
          }),
        ],
      });
      const wake: DirectorWake = {
        type: "dispatch_failed",
        itemId: id("held"),
        detail: "Claude 2 / claude-opus-5-5 is exhausted.",
        providerLimit: true,
        resetAt: RESET,
      };
      const { actions, state } = run(finance, wake, NOW);
      expect(types(actions)).toEqual(["requeue"]);
      const held = state.items[0]!;
      // Waiting is not failing: no attempt is spent and nobody is asked, on every retry.
      expect(held.state).toBe("queued");
      expect(held.attempts).toBe(1);
      expect(held.question).toBeNull();
      expect(held.holdReason).toBe("provider_limit");
      expect(held.nextAttemptAt).toBe(RESET);
      expect(held.lastError).toContain(
        "No allowed private account (local, Claude 1, or Claude 2) has room or is available.",
      );
      expect(held.lastError).toContain("does not run elsewhere");
      expect(held.lastError).toContain(RESET);
      // A plain dispatch failure in the same lane still counts as a failed attempt.
      const plain = run(
        finance,
        { type: "dispatch_failed", itemId: id("held"), detail: wake.detail },
        NOW,
      );
      expect(types(plain.actions)).not.toEqual(["requeue"]);
    });

    it("waits an hour when the reset time is unknown, or already past", () => {
      const { resetAt: _reset, ...withoutReset } = refused();
      const wakes: ReadonlyArray<DirectorWake> = [
        withoutReset,
        refused({ resetAt: null }),
        refused({ resetAt: "2026-11-16T05:00:00.000Z" }),
      ];
      for (const wake of wakes) {
        const { state } = run(running(1), wake, NOW);
        expect(state.items[0]?.nextAttemptAt).toBe(iso(NOW + 60 * MINUTE));
        expect(state.items[0]?.attempts).toBe(0);
      }
    });

    it("is not started before the reset, shows provider_limit, and starts after it", () => {
      const { state } = run(running(2), refused(), NOW);
      const before = run(state, { type: "heartbeat" }, NOW + 60 * MINUTE);
      expect(types(before.actions)).not.toContain("dispatch");
      expect(before.state.items[0]?.holdReason).toBe("provider_limit");
      const after = run(before.state, { type: "heartbeat" }, Date.parse(RESET) + MINUTE);
      expect(after.actions).toContainEqual(
        expect.objectContaining({ type: "dispatch", itemId: "held" }),
      );
      // Starting it is the next attempt, the second of two: it still has its full allowance.
      expect(after.state.items[0]?.attempts).toBe(2);
    });

    it("releases a held item at once when its hold no longer stops where it runs", () => {
      const { state } = run(running(2), refused(), NOW);
      const heldId = state.items[0]!.id;
      // Still held: nothing happens, and nothing is re-recorded.
      const stays = run(state, { type: "heartbeat" }, NOW + MINUTE);
      expect(stays.actions).toEqual([]);
      // Lifted, narrowed to another model, or moved to an account with no hold.
      const lifted = run(
        { ...state, providerHoldLifted: new Set([heldId]) },
        { type: "heartbeat" },
        NOW + 2 * MINUTE,
      );
      expect(types(lifted.actions)).toEqual(["requeue", "dispatch"]);
      expect(lifted.actions[0]).toMatchObject({ nextAttemptAt: iso(NOW + 2 * MINUTE) });
      // The refused run was not counted, so this is still attempt 2 of 2.
      expect(lifted.state.items[0]?.attempts).toBe(2);
      expect(lifted.state.items[0]?.state).toBe("running");
    });

    it("a days-long wait an edit re-tagged as backoff is still known as a usage hold", () => {
      const { state } = run(running(2), refused(), NOW);
      const retagged = {
        ...state,
        items: [{ ...state.items[0]!, holdReason: "backoff" as const }],
      };
      expect(providerWait(retagged.items[0]!, NOW + MINUTE)).toBe(true);
      expect(run(retagged, { type: "heartbeat" }, NOW + MINUTE).actions).toEqual([]);
      const lifted = run(
        { ...retagged, providerHoldLifted: new Set([retagged.items[0]!.id]) },
        { type: "heartbeat" },
        NOW + MINUTE,
      );
      expect(types(lifted.actions)).toEqual(["requeue", "dispatch"]);
      // An ordinary backoff, never longer than an hour, is not read as a usage hold.
      const backoff = { ...retagged.items[0]!, nextAttemptAt: iso(NOW + 30 * MINUTE) };
      expect(providerWait(backoff, NOW)).toBe(false);
    });

    it("keeps the provider hold if an item budget is reached during the wait", () => {
      const { state } = run(running(1), refused(), NOW);
      const changed = {
        ...state,
        items: [{ ...state.items[0]!, budgetCapUsd: 1, costUsd: 1 }],
      };
      const before = run(changed, { type: "heartbeat" }, NOW + MINUTE);
      expect(before.actions).toEqual([]);
      expect(before.state.items[0]?.holdReason).toBe("provider_limit");
      const after = run(before.state, { type: "heartbeat" }, Date.parse(RESET));
      expect(types(after.actions)).toContain("escalate");
      expect(after.state.items[0]?.question).toBe("This job reached its $1.00 limit. Allow more?");
    });

    it("still counts an attempt when the run spent before the limit hit", () => {
      const detail = "The provider reached its usage limit while processing the request.";
      const { actions, state } = run(running(2), refused({ costUsd: 0.4, detail }), NOW);
      expect(types(actions)).toEqual(["charge", "planner"]);
      expect(state.items[0]?.handlingReason).toBe("final_failure");
      expect(state.items[0]?.attempts).toBe(2);
      expect(state.items[0]?.holdReason).toBeNull();
      expect(state.items[0]?.lastError).toBe(detail);
    });

    it("a refusal whose cost is unknown is treated as no spend", () => {
      const { costUsd: _cost, ...wake } = refused();
      expect(types(run(running(2), wake, NOW).actions)).toEqual(["requeue"]);
    });
  });

  it("keeps the diagnostic for the planner and requests final triage once", () => {
    const wake = (detail?: string): DirectorWake => ({
      type: "run_finished",
      itemId: id("x"),
      runId: "run-1",
      outcome: "failed",
      ...(detail === undefined ? {} : { detail }),
      costUsd: 0.1,
    });
    const at = (attempts: number) =>
      board({
        items: [
          item("x", {
            state: "running",
            attempts,
            maxAttempts: 2,
            runId: "run-1",
            leaseExpiresAt: iso(T0 + LEASE_MS),
          }),
        ],
      });
    const first = run(at(1), wake("The run failed: Transport closed"), T0);
    expect(first.state.items[0]?.lastError).toBe("The run failed: Transport closed");
    const second = run(at(2), wake("The run failed: Transport closed"), T0);
    expect(second.state.items[0]?.question).toBeNull();
    expect(second.actions).toContainEqual(
      expect.objectContaining({ type: "planner", reason: "item_failed_final" }),
    );
    expect(run(second.state, { type: "heartbeat" }, T0 + LEASE_MS).actions).toEqual([]);
    expect(second.state.items[0]?.lastError).toBe("The run failed: Transport closed");
    // A provider with no diagnostic still hands the work over.
    const bare = run(at(2), wake(), T0);
    expect(bare.state.items[0]?.question).toBeNull();
    expect(bare.state.items[0]?.lastError).toBe("The run failed.");
  });

  it("a quiet run with a command still in progress is not stopped as stalled", () => {
    let state = board({ items: [item("build", { expectedMinutes: 60 })] });
    let now = T0;
    ({ state } = run(state, { type: "heartbeat" }, now));
    now += LEASE_MS;
    const quiet = run({ ...state, busyItems: new Set([id("build")]) }, { type: "heartbeat" }, now);
    expect(quiet.actions).toEqual([
      { type: "renew", itemId: "build", leaseExpiresAt: iso(now + LEASE_MS) },
    ]);
    expect(stateOf(quiet.state, "build")).toBe("running");
    // The command ended and nothing followed: the next silent lease is a stall.
    now += LEASE_MS;
    const idle = run({ ...quiet.state, busyItems: new Set() }, { type: "heartbeat" }, now);
    expect(types(idle.actions)).toEqual(["interrupt", "requeue"]);
    expect(idle.actions[0]).toMatchObject({ reason: "stalled" });
  });

  it("a busy run is still stopped at twice its expected time", () => {
    let state = board({ items: [item("build", { expectedMinutes: 10 })] });
    let now = T0;
    ({ state } = run(state, { type: "heartbeat" }, now));
    now += 20 * MINUTE;
    const late = run({ ...state, busyItems: new Set([id("build")]) }, { type: "heartbeat" }, now);
    expect(late.actions[0]).toMatchObject({ type: "interrupt", reason: "overtime" });
    expect(late.state.items[0]?.lastError).toContain("twice its expected 10 minutes");
  });

  it("a restart sends in-flight items to verifying instead of freezing", () => {
    const state = board({
      items: [
        item("in-flight", { state: "running", runId: "r1", startedAt: iso(T0) }),
        item("waiting", { laneAgentId: "lane-b" }),
      ],
    });
    const { actions, state: next } = run(state, { type: "startup" }, T0 + MINUTE);
    expect(actions[0]).toEqual({ type: "verify", itemId: "in-flight" });
    expect(stateOf(next, "in-flight")).toBe("verifying");
    expect(stateOf(next, "waiting")).toBe("running");
  });

  it("completion needs passing evidence, never the worker's word", () => {
    let state = board({ items: [item("work", { state: "running", runId: "r1" })] });
    ({ state } = run(state, { type: "worker_done", itemId: id("work"), runId: "r1" }, T0));
    expect(stateOf(state, "work")).toBe("verifying");
    const failed = run(
      state,
      { type: "evidence_result", itemId: id("work"), verdict: "fail", detail: "file missing" },
      T0 + MINUTE,
    );
    expect(stateOf(failed.state, "work")).toBe("queued");
    const passed = run(
      state,
      { type: "evidence_result", itemId: id("work"), verdict: "pass", detail: "file exists" },
      T0 + MINUTE,
    );
    expect(stateOf(passed.state, "work")).toBe("done");
  });

  it("holds the board for pause, budget and host memory, each written once", () => {
    const paused = run(board({ paused: true, items: [item("a")] }), { type: "heartbeat" }, T0);
    expect(paused.actions).toEqual([{ type: "board_hold", reason: "paused" }]);
    expect(run(paused.state, { type: "heartbeat" }, T0 + MINUTE).actions).toEqual([]);
    expect(
      boardHold(
        board({
          spentTodayUsd: 10,
          limits: { globalConcurrency: 4, dailyBudgetUsd: 10, hostMemoryAdmissionPercent: 85 },
        }),
      ),
    ).toBe("daily_budget");
    expect(boardHold(board({ hostMemoryUsedPercent: 90 }))).toBe("host_memory");
    expect(boardHold(board({ hostMemoryUsedPercent: null }))).toBe(null);
  });

  it("one question past the board ceiling holds new work that can wait, but not urgent work", () => {
    // Questions outside any department, so only the board-wide ceiling applies.
    const asking = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        item(`q${index}`, {
          laneAgentId: null,
          state: "needs_owner",
          question: "Run it again?",
          questionKind: "run_again",
          lastError: "failed",
        }),
      );
    const work = [
      item("routine", { laneAgentId: "lane-a" }),
      item("urgent", { laneAgentId: "lane-b", priority: "urgent" }),
      item("lead", { laneAgentId: "lane-b", sourceKey: "lead:ann" }),
    ];

    // Questions up to the ceiling do not hold anything.
    const ten = run(
      board({ items: [...asking(QUESTION_HOLD_THRESHOLD), ...work] }),
      { type: "heartbeat" },
      T0,
    );
    expect(boardHold(board({ items: asking(QUESTION_HOLD_THRESHOLD) }))).toBe(null);
    expect(stateOf(ten.state, "routine")).toBe("running");

    // One more holds the board, written once; urgent work still starts.
    const held = run(
      board({ items: [...asking(QUESTION_HOLD_THRESHOLD + 1), ...work] }),
      { type: "heartbeat" },
      T0,
    );
    expect(held.actions[0]).toEqual({ type: "board_hold", reason: "questions_waiting" });
    expect(stateOf(held.state, "routine")).toBe("queued");
    expect(stateOf(held.state, "urgent")).toBe("running");
    // The lead is urgent work too; it waits only for its lane, which the urgent item took.
    expect(held.state.items.find((i) => i.id === "lead")?.holdReason).toBe("waiting_for_lane");
    expect(run(held.state, { type: "heartbeat" }, T0 + MINUTE).actions).toEqual([]);
    expect(BOARD_HOLD_WORDS.questions_waiting).toContain("only urgent work starts");
  });

  it("asks the Director when a dependency fails, unless he said to run it anyway", () => {
    const failedDep = board({
      items: [item("after", { dependsOn: [id("before")] })],
      finished: new Map([[id("before"), "failed"]]),
    });
    const handled = run(failedDep, { type: "heartbeat" }, T0);
    expect(handled.state.items[0]?.handlingReason).toBe("dependency_failed");
    expect(run(handled.state, { type: "changed" }, T0).actions).toEqual([]);
    const overridden = board({
      ...failedDep,
      items: [item("after", { dependsOn: [id("before")], ownerApprovedAt: "x" })],
    });
    expect(types(run(overridden, { type: "heartbeat" }, T0).actions)).toEqual(["dispatch"]);
  });

  it("asks Owner before a hard stop, and only his go-ahead lets it start", () => {
    const stopped = run(
      board({ items: [item("send", { title: "Text the couple their link" })] }),
      { type: "heartbeat" },
      T0,
    );
    expect(types(stopped.actions)).toEqual(["escalate"]);
    expect(stopped.state.items[0]?.questionKind).toBe("allow");
    const runAnyway = board({
      items: [item("send", { title: "Text the couple their link", ownerApprovedAt: "x" })],
    });
    expect(types(run(runAnyway, { type: "heartbeat" }, T0).actions)).toEqual(["escalate"]);
    const allowed = board({
      items: [item("send", { title: "Text the couple their link", hardStopApprovedAt: "x" })],
    });
    expect(types(run(allowed, { type: "heartbeat" }, T0).actions)).toEqual(["dispatch"]);
  });

  it("calls the planner for an empty initiative and an unassigned item, once", () => {
    const state = board({
      initiatives: [
        {
          id: "goal" as never,
          status: "active",
          budgetCapUsd: null,
          spentUsd: 0,
          plannerRequestedAt: null,
          itemCount: 0,
        },
      ],
      items: [item("orphan", { laneAgentId: null })],
    });
    const first = run(state, { type: "heartbeat" }, T0);
    expect(first.actions.filter((a) => a.type === "planner").map((a) => a.reason)).toEqual([
      "initiative_breakdown",
      "needs_lane",
    ]);
    expect(run(first.state, { type: "heartbeat" }, T0 + MINUTE).actions).toEqual([]);
  });

  it("asks again for an outcome still empty a day after the planner was asked", () => {
    const outcome = (id: string, plannerRequestedAt: string, itemCount = 0) => ({
      id: id as never,
      status: "active" as const,
      budgetCapUsd: null,
      spentUsd: 0,
      plannerRequestedAt,
      itemCount,
    });
    const state = board({
      initiatives: [
        outcome("stale", "2026-10-29T08:00:00.000Z"),
        outcome("recent", "2026-10-30T08:00:00.000Z"),
        outcome("working", "2026-10-29T08:00:00.000Z", 3),
      ],
    });
    const first = run(state, { type: "heartbeat" }, T0);
    expect(first.actions.filter((a) => a.type === "planner").map((a) => a.initiativeId)).toEqual([
      "stale",
    ]);
    // The new ask is recorded, so the next heartbeat does not ask again.
    expect(run(first.state, { type: "heartbeat" }, T0 + MINUTE).actions).toEqual([]);
  });

  it("ignores late reports from a run the watchdog replaced, but keeps its spend", () => {
    const state = board({ items: [item("x", { state: "running", runId: "new" })] });
    const { actions } = run(
      state,
      { type: "run_finished", itemId: id("x"), runId: "old", outcome: "failed", costUsd: 0.5 },
      T0,
    );
    expect(actions).toEqual([{ type: "charge", itemId: "x", usd: 0.5 }]);
  });
});

/** Small deterministic PRNG so failures reproduce from the printed seed. */
const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe("decide properties (fake clock)", () => {
  const SEEDS = 300;
  const STEPS = 80;
  const priorities: DirectorPriority[] = ["low", "normal", "high", "urgent"];

  const randomBoard = (random: () => number): KernelState => {
    const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(random() * values.length)]!;
    const lanes = ["lane-a", "lane-b", "lane-c"]
      .slice(0, 1 + Math.floor(random() * 3))
      .map((agentId) =>
        lane(agentId, {
          maxConcurrent: 1 + Math.floor(random() * 2),
          paused: random() < 0.1,
          dailyCapUsd: random() < 0.2 ? 1 : null,
        }),
      );
    const count = Math.floor(random() * 16);
    const items: KernelItem[] = [];
    for (let index = 0; index < count; index++) {
      const earlier = items.filter(() => random() < 0.2).map((other) => other.id);
      items.push(
        item(`i${index}`, {
          priority: pick(priorities),
          laneAgentId: random() < 0.1 ? null : pick(lanes).agentId,
          dependsOn: earlier,
          maxAttempts: 1 + Math.floor(random() * 3),
          expectedMinutes: 5 + Math.floor(random() * 60),
          budgetCapUsd: random() < 0.2 ? 0.5 : null,
          createdAt: iso(T0 + index),
        }),
      );
    }
    return board({
      lanes,
      items,
      paused: random() < 0.1,
      limits: {
        globalConcurrency: 1 + Math.floor(random() * 6),
        dailyBudgetUsd: random() < 0.3 ? 2 : null,
        hostMemoryAdmissionPercent: 85,
      },
      hostMemoryUsedPercent: random() < 0.1 ? 95 : 50,
    });
  };

  const randomWake = (state: KernelState, random: () => number): DirectorWake => {
    const running = state.items.filter((i) => i.state === "running");
    const verifying = state.items.filter((i) => i.state === "verifying");
    const roll = random();
    const target = running[Math.floor(random() * running.length)];
    if (roll < 0.3 && target !== undefined) {
      const outcomes = ["completed", "failed", "interrupted"] as const;
      return {
        type: "run_finished",
        itemId: target.id,
        runId: random() < 0.9 ? (target.runId ?? "none") : "stale",
        outcome: outcomes[Math.floor(random() * 3)]!,
        costUsd: random() * 0.4,
      };
    }
    if (roll < 0.4 && target !== undefined)
      return { type: "run_progress", itemId: target.id, runId: target.runId ?? "none" };
    if (roll < 0.45 && target !== undefined)
      return { type: "worker_done", itemId: target.id, runId: target.runId };
    if (roll < 0.5 && target !== undefined)
      return { type: "dispatch_failed", itemId: target.id, detail: "spawn failed" };
    const checking = verifying[Math.floor(random() * verifying.length)];
    if (roll < 0.65 && checking !== undefined) {
      const verdicts = ["pass", "fail", "blocked", "ambiguous", "needs_owner"] as const;
      return {
        type: "evidence_result",
        itemId: checking.id,
        verdict: verdicts[Math.floor(random() * verdicts.length)]!,
        detail: "checked",
      };
    }
    if (roll < 0.68) return { type: "startup" };
    return { type: "heartbeat" };
  };

  it("keeps every invariant across random histories", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = prng(seed);
      let state = randomBoard(random);
      let now = T0;
      let runCounter = 0;
      const doneByEvidence = new Set<string>();
      for (let step = 0; step < STEPS; step++) {
        const wake = randomWake(state, random);
        if (wake.type === "heartbeat") now += Math.floor(random() * 20 * MINUTE);
        else now += Math.floor(random() * MINUTE);
        if (random() < 0.03) state = { ...state, paused: !state.paused };
        if (random() < 0.03)
          state = { ...state, hostMemoryUsedPercent: state.hostMemoryUsedPercent === 95 ? 50 : 95 };
        const before = state;
        const actions = decide(state, wake, now);
        const context = `seed ${seed} step ${step} wake ${wake.type}`;

        // Deterministic.
        expect(decide(state, wake, now), context).toEqual(actions);

        const hold = boardHold(before);
        for (const action of actions) {
          if (action.type === "dispatch") {
            const target = state.items.find((i) => i.id === action.itemId);
            // Nothing new starts while the board is held, except urgent work past open questions.
            if (hold !== "questions_waiting" || !isUrgentWork(target!))
              expect(hold, context).toBe(null);
            expect(target?.state, context).toBe("queued");
            // Dependencies are done, or Owner overrode them.
            if (target!.ownerApprovedAt === null)
              for (const dep of target!.dependsOn)
                expect(state.finished.get(dep), context).toBe("done");
          }
          if (action.type === "complete") {
            expect(wake.type === "evidence_result" && wake.verdict === "pass", context).toBe(true);
            doneByEvidence.add(action.itemId);
          }
          state = applyAction(state, action, now);
          if (action.type === "dispatch")
            state = {
              ...state,
              items: state.items.map((i) =>
                i.id === action.itemId ? { ...i, runId: `run-${++runCounter}` } : i,
              ),
            };
        }

        const running = state.items.filter((i) => i.state === "running");
        // Concurrency limits hold globally and per lane.
        expect(running.length, context).toBeLessThanOrEqual(state.limits.globalConcurrency);
        for (const l of state.lanes)
          expect(
            running.filter((i) => i.laneAgentId === l.agentId).length,
            context,
          ).toBeLessThanOrEqual(l.maxConcurrent);
        for (const i of state.items) {
          expect(i.attempts, context).toBeLessThanOrEqual(i.maxAttempts);
          // The watchdog leaves no expired lease behind.
          if (i.state === "running")
            expect(Date.parse(i.leaseExpiresAt!), context).toBeGreaterThan(now);
          // Every queued item that is not starting says why (nothing is held silently).
          if (i.state === "queued" && boardHold(state) === null)
            expect(i.handlingReason ?? i.holdReason, `${context} item ${i.id}`).not.toBe(null);
          if (i.state === "needs_owner") {
            expect(i.question, context).not.toBe(null);
            expect(i.questionKind, context).not.toBe(null);
          }
        }
        // Finished items never come back.
        for (const [key, finished] of before.finished)
          expect(state.finished.get(key), context).toBe(finished);
        for (const [key, finished] of state.finished)
          if (finished === "done") expect(doneByEvidence.has(key), context).toBe(true);

        // A repeated heartbeat with nothing changed writes nothing (no timeline spam).
        if (wake.type === "heartbeat")
          expect(decide(state, { type: "heartbeat" }, now), context).toEqual([]);
      }
    }
  });
});

describe("questions per department", () => {
  const asking = (count: number, laneAgentId: string, overrides: Partial<KernelItem> = {}) =>
    Array.from({ length: count }, (_, index) =>
      item(`${laneAgentId}-q${index}`, {
        laneAgentId,
        state: "needs_owner",
        question: `Which list for job ${index}?`,
        questionKind: "run_again",
        ...overrides,
      }),
    );

  it("holds only the department past its cap, records why, and lets its urgent work start", () => {
    const state = board({
      lanes: [lane("lane-a", { maxConcurrent: 2 }), lane("lane-b")],
      items: [
        ...asking(LANE_QUESTION_HOLD_THRESHOLD + 1, "lane-a"),
        item("routine-a", { laneAgentId: "lane-a" }),
        item("urgent-a", { laneAgentId: "lane-a", priority: "urgent" }),
        item("routine-b", { laneAgentId: "lane-b" }),
      ],
    });
    expect(boardHold(state)).toBe(null);
    const held = run(state, { type: "heartbeat" }, T0);
    expect(held.state.items.find((i) => i.id === "routine-a")?.holdReason).toBe(
      "questions_waiting",
    );
    expect(stateOf(held.state, "routine-a")).toBe("queued");
    expect(stateOf(held.state, "urgent-a")).toBe("running");
    expect(stateOf(held.state, "routine-b")).toBe("running");
    // The hold is written once.
    expect(run(held.state, { type: "heartbeat" }, T0 + MINUTE).actions).toEqual([]);
  });

  it("does not hold a department at its cap", () => {
    const state = board({
      items: [
        ...asking(LANE_QUESTION_HOLD_THRESHOLD, "lane-a"),
        item("routine-a", { laneAgentId: "lane-a" }),
      ],
    });
    expect(stateOf(run(state, { type: "heartbeat" }, T0).state, "routine-a")).toBe("running");
  });

  it("counts stop-check asks toward the board ceiling only, not the department's cap", () => {
    const stops = (count: number) =>
      asking(count, "lane-a", {
        questionKind: "allow",
        lastError: "Hard stop: send a message to a client",
      }).map((stop, index) => ({ ...stop, id: id(`stop-${index}`) }));
    const few = board({
      items: [
        ...stops(LANE_QUESTION_HOLD_THRESHOLD + 1),
        item("routine-a", { laneAgentId: "lane-a" }),
      ],
    });
    expect(boardHold(few)).toBe(null);
    expect(stateOf(run(few, { type: "heartbeat" }, T0).state, "routine-a")).toBe("running");
    expect(boardHold(board({ items: stops(QUESTION_HOLD_THRESHOLD + 1) }))).toBe(
      "questions_waiting",
    );
  });

  it("does not count the Director's own done checks toward the department's cap", () => {
    const checks = asking(LANE_QUESTION_HOLD_THRESHOLD + 1, "lane-a", {
      questionKind: "confirm_done",
    });
    const state = board({ items: [...checks, item("routine-a", { laneAgentId: "lane-a" })] });
    expect(stateOf(run(state, { type: "heartbeat" }, T0).state, "routine-a")).toBe("running");
  });

  it("counts a repeated question once, and still counts it", () => {
    const repeats = asking(LANE_QUESTION_HOLD_THRESHOLD + 1, "lane-a", { questionTimesAsked: 3 });
    const state = board({
      items: [...repeats, item("routine-a", { laneAgentId: "lane-a" })],
    });
    expect(stateOf(run(state, { type: "heartbeat" }, T0).state, "routine-a")).toBe("queued");
  });

  it("clears a stale department hold when another board hold keeps the item waiting", () => {
    const state = board({
      paused: true,
      items: [item("routine-a", { laneAgentId: "lane-a", holdReason: "questions_waiting" })],
    });
    const after = run(state, { type: "heartbeat" }, T0);
    expect(after.actions).toContainEqual({ type: "hold", itemId: id("routine-a"), reason: null });
    expect(after.state.items[0]?.holdReason).toBe(null);
  });

  it("counts the same question after a bare retry on the one ask", () => {
    const first = askRecord({}, "Which list: A or B?", "t1");
    expect(first).toEqual({
      askedQuestion: "Which list: A or B?",
      questionTimesAsked: 1,
      questionFirstAskedAt: "t1",
    });
    const again = askRecord(first, "which list - a or b", "t2");
    expect(again).toEqual({
      askedQuestion: "which list - a or b",
      questionTimesAsked: 2,
      questionFirstAskedAt: "t1",
    });
    expect(askRecord(again, "Which list: C?", "t3")).toEqual({
      askedQuestion: "Which list: C?",
      questionTimesAsked: 1,
      questionFirstAskedAt: "t3",
    });
  });
});

describe("second read of a stop-check flag", () => {
  const flagged = (overrides: Partial<KernelItem> = {}) =>
    item("reply", {
      title: "Message the editors",
      spec: "Send the editors a note in CRM Team Chat about the audio.",
      ...overrides,
    });
  const readOf = (
    target: Pick<KernelItem, "title" | "spec">,
    verdict: "clear" | "stop",
  ): NonNullable<KernelItem["stopSecondRead"]> => ({
    verdict,
    rule: "send a message to a client",
    evidence: "Send the editors a note",
    reason: verdict === "clear" ? "It only messages the team." : "It may reach a client.",
    model: "claude-fable-5-2",
    textHash: stopTextHash(target),
    at: iso(T0),
  });

  it("waits for the read instead of asking Owner, and asks for one read", () => {
    const state = board({ secondRead: true, items: [flagged()] });
    expect(secondReadsDue(state).map((i) => i.id)).toEqual(["reply"]);
    expect(run(state, { type: "heartbeat" }, T0).actions).toEqual([]);
  });

  it("runs the job once the read clears it", () => {
    const job = flagged();
    const state = board({
      secondRead: true,
      items: [{ ...job, stopSecondRead: readOf(job, "clear") }],
    });
    expect(secondReadsDue(state)).toEqual([]);
    expect(types(run(state, { type: "heartbeat" }, T0).actions)).toEqual(["dispatch"]);
  });

  it("asks Owner when the read says stop", () => {
    const job = flagged();
    const state = board({
      secondRead: true,
      items: [{ ...job, stopSecondRead: readOf(job, "stop") }],
    });
    const asked = run(state, { type: "heartbeat" }, T0);
    expect(types(asked.actions)).toEqual(["escalate"]);
    expect(asked.state.items[0]?.questionKind).toBe("allow");
  });

  it("reads an edited job again: a clear read covers only the text it read", () => {
    const job = flagged();
    const edited = { ...job, spec: "Send the editors a note in CRM Team Chat about the video." };
    const state = board({
      secondRead: true,
      items: [{ ...edited, stopSecondRead: readOf(job, "clear") }],
    });
    expect(secondReadsDue(state).map((i) => i.id)).toEqual(["reply"]);
    expect(run(state, { type: "heartbeat" }, T0).actions).toEqual([]);
  });

  it("keeps a stop read final for the same wording and rules, but re-reads on edit or standing rule change", () => {
    const job = flagged();
    // Unchanged wording + unchanged standing rules: stop verdict stays final and asks Owner.
    const unchanged = board({
      secondRead: true,
      items: [{ ...job, stopSecondRead: readOf(job, "stop") }],
    });
    expect(secondReadsDue(unchanged)).toEqual([]);
    expect(types(run(unchanged, { type: "heartbeat" }, T0).actions)).toEqual(["escalate"]);

    // Editing the item changes its textHash so a fresh second read is scheduled.
    const edited = { ...job, spec: `${job.spec} It is only an internal note.` };
    const afterEdit = board({
      secondRead: true,
      items: [{ ...edited, stopSecondRead: readOf(job, "stop") }],
    });
    expect(secondReadsDue(afterEdit).map((i) => i.id)).toEqual(["reply"]);
    expect(run(afterEdit, { type: "heartbeat" }, T0).actions).toEqual([]);

    // Adding an active standing rule for the lane also changes textHash and triggers a fresh read.
    const withRule = board({
      secondRead: true,
      standingRules: [
        {
          id: "rule_1" as never,
          scope: "lane",
          laneAgentId: "lane-a",
          category: null,
          ruleText: "Internal CRM Team Chat messages to editors do not need the owner's approval.",
          sourceItemId: null,
          sourceQuestion: null,
          createdBy: "owner",
          active: true,
          createdAt: iso(T0),
          updatedAt: iso(T0),
        },
      ],
      items: [{ ...job, stopSecondRead: readOf(job, "stop") }],
    });
    expect(secondReadsDue(withRule).map((i) => i.id)).toEqual(["reply"]);
    expect(run(withRule, { type: "heartbeat" }, T0).actions).toEqual([]);
  });

  it("lists urgent reads first, and none while the Director is paused", () => {
    const later = flagged({ createdAt: iso(T0 - MINUTE) });
    const urgent = { ...flagged({ priority: "urgent", createdAt: iso(T0) }), id: id("urgent") };
    const state = board({ secondRead: true, items: [later, urgent] });
    expect(secondReadsDue(state).map((i) => i.id)).toEqual(["urgent", "reply"]);
    expect(secondReadsDue({ ...state, paused: true })).toEqual([]);
  });

  it("while paused, asks Owner about an eligible flagged job at once, with no read", () => {
    const state = board({ secondRead: true, paused: true, items: [flagged()] });
    expect(secondReadsDue(state)).toEqual([]);
    expect(types(run(state, { type: "heartbeat" }, T0).actions)).toContain("escalate");
  });

  it("asks Owner at once when the switch is off", () => {
    const state = board({ items: [flagged()] });
    expect(secondReadsDue(state)).toEqual([]);
    expect(types(run(state, { type: "heartbeat" }, T0).actions)).toEqual(["escalate"]);
  });

  it("never reads pricing or a secret: those ask Owner at once, even with a clear read", () => {
    for (const spec of [
      "Change the pricing for the gold package to $4,000.",
      "Rotate the Stripe API key and update the secret.",
    ]) {
      const job = flagged({ spec });
      const state = board({
        secondRead: true,
        items: [{ ...job, stopSecondRead: readOf(job, "clear") }],
      });
      expect(secondReadsDue(state), spec).toEqual([]);
      expect(types(run(state, { type: "heartbeat" }, T0).actions), spec).toEqual(["escalate"]);
    }
  });
});

describe("Wave 3 Director-first triage & completion review gates", () => {
  it("routes non-hard-stop worker questions to director_triage first when directorAgentId is set, then escalates to Owner after 1 triage pass", () => {
    const firstPass = board({
      directorAgentId: "director",
      items: [
        item("i1", {
          state: "running",
          runId: "r1",
          attempts: 1,
          maxAttempts: 3,
          leaseExpiresAt: iso(T0 + MINUTE),
          question: "Which fixture path should I use?",
          questionKind: "run_again",
          triageCount: 0,
        }),
      ],
    });
    const res1 = run(
      firstPass,
      { type: "run_finished", itemId: id("i1"), runId: "r1", outcome: "completed" },
      T0,
    );
    expect(types(res1.actions)).toEqual(["planner"]);
    expect(types(res1.actions)).not.toContain("escalate");
    const triaged = res1.state.items.find((i) => i.id === id("i1"))!;
    expect(triaged.handlingReason).toBe("director_triage");
    expect(triaged.triageCount).toBe(1);
    expect(triaged.state).not.toBe("needs_owner");
    // While in director_triage, heartbeat does NOT dispatch it to a worker.
    expect(types(run(res1.state, { type: "heartbeat" }, T0 + MINUTE).actions)).not.toContain(
      "dispatch",
    );

    // After 1 triage pass (triageCount >= 1), a subsequent worker question bypasses triage and escalates directly to Owner.
    const secondPass = board({
      directorAgentId: "director",
      items: [
        item("i2", {
          state: "running",
          runId: "r2",
          attempts: 2,
          maxAttempts: 3,
          leaseExpiresAt: iso(T0 + MINUTE),
          question: "Still unclear which fixture path to use.",
          questionKind: "run_again",
          triageCount: 1,
        }),
      ],
    });
    const res2 = run(
      secondPass,
      { type: "run_finished", itemId: id("i2"), runId: "r2", outcome: "completed" },
      T0,
    );
    expect(types(res2.actions)).toContain("escalate");
    expect(res2.state.items.find((i) => i.id === id("i2"))?.state).toBe("needs_owner");
  });

  it("never puts an unapproved hard stop into director_triage — escalates straight to Owner", () => {
    const state = board({
      directorAgentId: "director",
      items: [
        item("hard", {
          title: "Email the client the contract",
          spec: "Send the final contract email to the client.",
          state: "queued",
          triageCount: 0,
        }),
      ],
    });
    const res = run(state, { type: "heartbeat" }, T0);
    expect(types(res.actions)).toEqual(["escalate"]);
    expect(res.state.items.find((i) => i.id === id("hard"))?.state).toBe("needs_owner");
    expect(res.state.items.find((i) => i.id === id("hard"))?.handlingReason).toBeUndefined();

    // Even a worker question mentioning a hard-stop action bypasses director_triage and goes straight to Owner.
    const hardQuestion = board({
      directorAgentId: "director",
      items: [
        item("hard-q", {
          state: "running",
          runId: "rq",
          question: "Should I send the email to the outside client now?",
          questionKind: "run_again",
          triageCount: 0,
        }),
      ],
    });
    const resQ = run(
      hardQuestion,
      { type: "run_finished", itemId: id("hard-q"), runId: "rq", outcome: "completed" },
      T0,
    );
    expect(types(resQ.actions)).toEqual(["escalate"]);
    expect(resQ.state.items.find((i) => i.id === id("hard-q"))?.state).toBe("needs_owner");
  });

  it("routes empty-acceptance internal verification to director_review instead of Owner, but still asks Owner when owner_approval is required", () => {
    const emptyAcceptance = board({
      directorAgentId: "director",
      items: [
        item("internal", {
          state: "verifying",
          acceptance: [],
          triageCount: 0,
        }),
      ],
    });
    const r1 = run(
      emptyAcceptance,
      {
        type: "evidence_result",
        itemId: id("internal"),
        verdict: "needs_owner",
        detail: "Summary ready.",
      },
      T0,
    );
    expect(types(r1.actions)).toEqual(["planner"]);
    expect(types(r1.actions)).not.toContain("escalate");
    const reviewed = r1.state.items.find((i) => i.id === id("internal"))!;
    expect(reviewed.handlingReason).toBe("director_review");
    expect(reviewed.triageCount).toBe(1);
    expect(reviewed.state).toBe("queued");

    const ownerApproval = board({
      directorAgentId: "director",
      items: [
        item("explicit", {
          state: "verifying",
          acceptance: [{ kind: "owner_approval", target: "Owner" }],
          triageCount: 0,
        }),
      ],
    });
    const r2 = run(
      ownerApproval,
      {
        type: "evidence_result",
        itemId: id("explicit"),
        verdict: "needs_owner",
        detail: "Needs Owner.",
      },
      T0,
    );
    expect(types(r2.actions)).toEqual(["escalate"]);
    expect(r2.state.items.find((i) => i.id === id("explicit"))?.state).toBe("needs_owner");
  });
});
