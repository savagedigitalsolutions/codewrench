import type {
  DirectorItemId,
  DirectorItemState,
  DirectorPriority,
  ThreadId,
} from "@t3tools/contracts";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import {
  ADMISSION_WAIT_TIMEOUT_MS,
  BOARD_HOLD_WORDS,
  ITEM_HANDOFF_REASK_MS,
  LEASE_MS,
  advanceCircuits,
  applyAction,
  askRecord,
  boardHold,
  decide,
  describeAction,
  iso,
  providerWait,
  secondReadsDue,
  type DirectorAction,
  type DirectorWake,
  type KernelItem,
  type KernelLane,
  type KernelState,
  type RunExecutionTiming,
  type StartupRunReconciliation,
} from "./DirectorDecide.ts";
import { stopTextHash } from "./DirectorPolicy.ts";
import {
  isUrgentWork,
  LANE_QUESTION_HOLD_THRESHOLD,
  QUESTION_HOLD_THRESHOLD,
} from "./DirectorUrgency.ts";
import {
  CANARY_SUSTAINED_PROGRESS_MS,
  CIRCUIT_BACKOFF_BASE_MS,
  CIRCUIT_BACKOFF_MAX_MS,
  circuitBackoffMs,
  claimCanary,
  openCircuit,
  parseProviderCircuitKey,
  providerCircuitKey,
  tripCircuit,
  type ProviderCircuitState,
} from "./ProviderCircuitBreaker.ts";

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
const tid = (value: string) => value as ThreadId;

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
  it("keeps the four December 19 website reviews visible without a premature question", () => {
    // Director events 25284–25287, in order. The prior receipt snapshot had all four due Dec 23.
    const now = Date.parse("2026-12-19T22:13:03.664-05:00");
    const items = [645, 654, 641, 642].map((number) =>
      item(String(number), {
        state: "verifying",
        lastProgressAt: "2026-12-18T22:13:01.225-05:00",
        acceptance: [
          {
            kind: "pr_merged",
            target: `https://github.com/example/marketing-site/pull/${number}`,
          },
        ],
      }),
    );
    const pendingEvidence = new Map(
      items.map((pr) => {
        const target = pr.acceptance[0]!.target;
        return [
          pr.id,
          {
            detail: `${target} is not merged yet.`,
            pullRequestOpen: true,
            siteHold: {
              target,
              checkedAt: now - MINUTE,
              dueAt: Date.parse("2026-12-23T00:00:00-05:00"),
            },
          },
        ] as const;
      }),
    );
    const result = run(board({ items, pendingEvidence }), { type: "heartbeat" }, now);
    expect(
      result.actions.filter((a) => a.type === "escalate" && a.kind === "confirm_done"),
    ).toHaveLength(0);
    expect(result.state.items).toEqual(items);
  });

  it("resumes the original timer at the Eastern due boundary or on changed or stale proof", () => {
    const dueAt = Date.parse("2026-12-23T00:00:00-05:00");
    const target = "https://github.com/example/marketing-site/pull/645";
    const pr = item("pr", {
      state: "verifying",
      lastProgressAt: iso(dueAt - 25 * 60 * MINUTE),
      acceptance: [{ kind: "pr_merged", target }],
    });
    const read = {
      detail: "Pending",
      pullRequestOpen: true,
      siteHold: { target, checkedAt: dueAt - MINUTE, dueAt },
    };
    const check = (now: number, evidence = read, current = pr) =>
      run(
        board({ items: [current], pendingEvidence: new Map([[pr.id, evidence]]) }),
        { type: "heartbeat" },
        now,
      ).actions;
    expect(check(dueAt - 1)).toEqual([]);
    for (const actions of [
      check(dueAt),
      check(dueAt + 1),
      check(dueAt - 1, { ...read, pullRequestOpen: false }),
      check(dueAt - 1, { ...read, siteHold: { ...read.siteHold, target: target + "1" } }),
      check(dueAt - 1, { ...read, siteHold: { ...read.siteHold, checkedAt: dueAt - 11 * MINUTE } }),
      check(dueAt - 1, read, {
        ...pr,
        acceptance: [...pr.acceptance, { kind: "owner_approval", target: "review" }],
      }),
    ])
      expect(actions).toMatchObject([{ type: "escalate", kind: "confirm_done" }]);
    const merged = run(
      board({ items: [pr], pendingEvidence: new Map([[pr.id, read]]) }),
      { type: "evidence_result", itemId: pr.id, verdict: "pass", detail: "Merged" },
      dueAt - 1,
    );
    expect(stateOf(merged.state, "pr")).toBe("done");
  });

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

  it("shares equal-priority slots across eligible lanes before granting a second slot", () => {
    const state = board({
      limits: { ...board().limits, globalConcurrency: 2 },
      lanes: [lane("lane-a", { maxConcurrent: 2 }), lane("lane-b")],
      items: [item("a"), item("b"), item("c", { laneAgentId: "lane-b" })],
    });
    const result = run(state, { type: "heartbeat" }, T0);
    expect(
      result.actions.filter((action) => action.type === "dispatch").map((action) => action.itemId),
    ).toEqual(["a", "c"]);
    const paused = run(
      { ...state, lanes: [lane("lane-a", { maxConcurrent: 2 }), lane("lane-b", { paused: true })] },
      { type: "heartbeat" },
      T0,
    );
    expect(
      paused.actions.filter((action) => action.type === "dispatch").map((action) => action.itemId),
    ).toEqual(["a", "b"]);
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
      expect(actions[0]).toMatchObject({ reason: "provider_limit" });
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

    it("holds a Finance and Admin item in the queue when the local account is full", () => {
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
        detail: "The local account is exhausted.",
        providerLimit: true,
        resetAt: RESET,
      };
      const { actions, state } = run(finance, wake, NOW);
      expect(actions[0]).toMatchObject({ reason: "private_capacity" });
      expect(types(actions)).toEqual(["requeue"]);
      const held = state.items[0]!;
      // Waiting is not failing: no attempt is spent and nobody is asked, on every retry.
      expect(held.state).toBe("queued");
      expect(held.attempts).toBe(1);
      expect(held.question).toBeNull();
      expect(held.holdReason).toBe("provider_limit");
      expect(held.nextAttemptAt).toBe(RESET);
      expect(held.lastError).toContain("The local account is unavailable or out of capacity.");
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
      expect(lifted.actions[0]).toMatchObject({ reason: "provider_recovered" });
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
    assert.isDefined(idle.actions[0]);
    expect(describeAction(idle.actions[0], "build")).toBe(
      'Stopped "build": no activity for 15 minutes.',
    );
    expect(idle.actions[1]).toMatchObject({ type: "requeue", reason: "stalled" });
  });

  it.each([3, 6, 8, 12, 15, 10])(
    "reports the recorded hard cap for an estimate of %i minutes even when idle at the interrupt tick",
    (expectedMinutes) => {
      const limitMinutes = 4 * expectedMinutes;
      const now = T0 + limitMinutes * MINUTE;
      const state = board({
        items: [
          item("build", {
            state: "running",
            attempts: 1,
            expectedMinutes,
            startedAt: iso(T0),
            leaseExpiresAt: iso(now + MINUTE),
          }),
        ],
        runTiming: new Map([[id("build"), { activeStartedAt: iso(T0), admissionWaiting: false }]]),
      });
      const [stop] = decide(state, { type: "heartbeat" }, now);
      assert.isDefined(stop);
      expect(stop).toMatchObject({
        type: "interrupt",
        reason: "overtime",
        watchdog: { threshold: "hard_cap", thresholdMs: limitMinutes * MINUTE, busy: false },
      });
      expect(describeAction(stop, "build")).toBe(
        `Stopped "build": it reached the ${limitMinutes}-minute hard cap (four times its expected time).`,
      );
    },
  );

  it("a busy or progressing run extends past 2x and is stopped at 4x its expected time", () => {
    let state = board({ items: [item("build", { expectedMinutes: 10 })] });
    let now = T0;
    ({ state } = run(state, { type: "heartbeat" }, now));
    // At 2x (20m) while still busy, the watchdog renews instead of interrupting.
    now += 20 * MINUTE;
    const at2x = run({ ...state, busyItems: new Set([id("build")]) }, { type: "heartbeat" }, now);
    expect(at2x.actions).toEqual([
      { type: "renew", itemId: "build", leaseExpiresAt: iso(now + LEASE_MS) },
    ]);
    expect(stateOf(at2x.state, "build")).toBe("running");

    // At 4x (40m) even while busy, the hard cap stops it.
    now = T0 + 40 * MINUTE;
    const late = run(
      { ...at2x.state, busyItems: new Set([id("build")]) },
      { type: "heartbeat" },
      now,
    );
    expect(late.actions[0]).toMatchObject({
      type: "interrupt",
      reason: "overtime",
      watchdog: {
        busy: true,
        hasRunTiming: false,
        threshold: "hard_cap",
        thresholdMs: 40 * MINUTE,
      },
    });
    assert.isDefined(late.actions[0]);
    expect(describeAction(late.actions[0], "build")).toContain("40-minute hard cap");
    expect(late.actions[1]).toMatchObject({ type: "requeue", reason: "overtime" });
    expect(late.state.items[0]?.lastError).toContain("four times its expected 10 minutes");
  });

  it("does not guess a multiplier for an overtime interrupt without a watchdog snapshot", () => {
    const state = board({ items: [item("quick", { expectedMinutes: 5 })] });
    const started = run(state, { type: "heartbeat" }, T0);
    const [stop] = decide(started.state, { type: "heartbeat" }, T0 + 10 * MINUTE);
    assert.isDefined(stop);
    expect(stop).toMatchObject({ type: "interrupt", reason: "overtime" });
    // Simulate an older interrupt that predates the required snapshot.
    Reflect.deleteProperty(stop, "watchdog");
    expect(describeAction(stop, "quick")).toBe('Stopped "quick": it exceeded its time limit.');
  });

  it("stops an idle run at 2x expected time even when expectedMinutes is shorter than LEASE_MS", () => {
    let state = board({ items: [item("quick", { expectedMinutes: 5 })] });
    let now = T0;
    ({ state } = run(state, { type: "heartbeat" }, now));
    // No progress since start (lastProgressAt === startedAt) and not busy -> stops at 2x (10m).
    now += 10 * MINUTE;
    const idleAt2x = run(state, { type: "heartbeat" }, now);
    expect(idleAt2x.actions[0]).toMatchObject({
      type: "interrupt",
      reason: "overtime",
      watchdog: { busy: false, threshold: "idle", thresholdMs: 10 * MINUTE },
    });
    assert.isDefined(idleAt2x.actions[0]);
    expect(describeAction(idleAt2x.actions[0], "quick")).toBe(
      'Stopped "quick": it ran past twice its expected time.',
    );
    expect(idleAt2x.actions[1]).toMatchObject({ type: "requeue", reason: "overtime" });
    expect(idleAt2x.state.items[0]?.lastError).toContain("twice its expected 5 minutes");
  });

  it("lets a run with recent progress continue past 2x, then stops it once progress goes quiet", () => {
    let state = board({ items: [item("build", { expectedMinutes: 10 })] });
    let now = T0;
    ({ state } = run(state, { type: "heartbeat" }, now));
    // Emitted progress at T0 + 18m (within LEASE_MS at T0 + 20m).
    now = T0 + 18 * MINUTE;
    ({ state } = run(
      state,
      { type: "run_progress", itemId: id("build"), runId: state.items[0]!.runId! },
      now,
    ));
    now = T0 + 20 * MINUTE;
    const progressing = run(state, { type: "heartbeat" }, now);
    expect(progressing.actions).toEqual([]);
    expect(stateOf(progressing.state, "build")).toBe("running");

    // Progress stopped at T0 + 18m; by T0 + 33m (15m quiet, still under 4x = 40m), stops it.
    now = T0 + 33 * MINUTE;
    const quietAfter2x = run(progressing.state, { type: "heartbeat" }, now);
    expect(quietAfter2x.actions[0]).toMatchObject({ type: "interrupt" });
    expect(quietAfter2x.actions[1]).toMatchObject({ type: "requeue" });
    expect(stateOf(quietAfter2x.state, "build")).toBe("queued");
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

  it("classifies dispatch failures by source even when the error mentions a watchdog", () => {
    const state = board({
      items: [item("work", { state: "running", attempts: 1, maxAttempts: 3 })],
    });
    const result = run(
      state,
      {
        type: "dispatch_failed",
        itemId: id("work"),
        detail: "No activity for 15 minutes; stopped by the watchdog.",
      },
      T0,
    );
    expect(result.actions[0]).toMatchObject({ type: "requeue", reason: "dispatch_failed" });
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
    expect(failed.actions[0]).toMatchObject({ type: "requeue", reason: "evidence_failed" });
    const passed = run(
      state,
      { type: "evidence_result", itemId: id("work"), verdict: "pass", detail: "file exists" },
      T0 + MINUTE,
    );
    expect(stateOf(passed.state, "work")).toBe("done");
  });

  it("defers lane and breakdown requests until pause, memory or budget holds lift", () => {
    for (const held of [
      board({ paused: true }),
      board({ hostMemoryUsedPercent: 90 }),
      board({ spentTodayUsd: 10, limits: { ...board().limits, dailyBudgetUsd: 10 } }),
    ]) {
      const { actions, state } = run(
        {
          ...held,
          items: [item("unassigned", { laneAgentId: null })],
          initiatives: [
            {
              id: "goal" as never,
              status: "active",
              budgetCapUsd: null,
              spentUsd: 0,
              itemCount: 0,
              plannerRequestedAt: null,
            },
          ],
        },
        { type: "changed" },
        T0,
      );
      expect(types(actions)).not.toContain("planner");
      const resumed = run(
        { ...state, paused: false, hostMemoryUsedPercent: 40, spentTodayUsd: 0 },
        { type: "changed" },
        T0 + 1,
      );
      expect(resumed.actions.filter((a) => a.type === "planner").map((a) => a.reason)).toEqual([
        "initiative_breakdown",
        "needs_lane",
      ]);
    }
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

  it("admits work above the percent ceiling when >= 12 GiB is available below 95%, and holds otherwise", () => {
    const GiB = 1024 * 1024 * 1024;
    // 88% used with 16 GiB available -> admitted
    expect(
      boardHold(board({ hostMemoryUsedPercent: 88, hostMemoryAvailableBytes: 16 * GiB })),
    ).toBe(null);
    // Exact boundary: 12 GiB available at 94% -> admitted
    expect(
      boardHold(board({ hostMemoryUsedPercent: 94, hostMemoryAvailableBytes: 12 * GiB })),
    ).toBe(null);
    // Below 12 GiB available -> held
    expect(
      boardHold(board({ hostMemoryUsedPercent: 88, hostMemoryAvailableBytes: 11 * GiB })),
    ).toBe("host_memory");
    // Hard cap at 95% -> held even with 20 GiB available
    expect(
      boardHold(board({ hostMemoryUsedPercent: 95, hostMemoryAvailableBytes: 20 * GiB })),
    ).toBe("host_memory");
    // Backward compatibility when available bytes is omitted or null -> held above percent limit
    expect(boardHold(board({ hostMemoryUsedPercent: 88, hostMemoryAvailableBytes: null }))).toBe(
      "host_memory",
    );
    expect(boardHold(board({ hostMemoryUsedPercent: 88 }))).toBe("host_memory");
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

  it("hands off one cycle edge without starting a participant or escalating unrelated waiters", () => {
    const stuck = board({
      items: [
        item("a", { dependsOn: [id("b")] }),
        item("b", { dependsOn: [id("a")] }),
        item("c", { dependsOn: [id("a")] }),
      ],
    });
    const result = run(stuck, { type: "heartbeat" }, T0);
    expect(result.actions.filter((action) => action.type === "planner")).toHaveLength(1);
    expect(result.actions.some((action) => action.type === "dispatch")).toBe(false);
    expect(result.state.items.find((entry) => entry.id === id("c"))?.handlingReason).toBeFalsy();
    expect(
      run(result.state, { type: "changed" }, T0).actions.filter(
        (action) => action.type === "planner",
      ),
    ).toEqual([]);
    expect(
      run({ ...stuck, paused: true }, { type: "heartbeat" }, T0).actions.some(
        (action) => action.type === "planner",
      ),
    ).toBe(false);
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

  it("ignores a cached clearance after a move to a private lane, but honors owner approval", () => {
    const job = flagged();
    const moved = {
      ...job,
      laneAgentId: "org:finance-admin",
      stopSecondRead: readOf(job, "clear"),
    };
    const state = board({ secondRead: true, items: [moved] });
    expect(secondReadsDue(state)).toEqual([moved]);
    expect(run(state, { type: "heartbeat" }, T0).actions).toEqual([]);
    const approved = { ...state, items: [{ ...moved, hardStopApprovedAt: iso(T0) }] };
    expect(secondReadsDue(approved)).toEqual([]);
    expect(types(decide(approved, { type: "heartbeat" }, T0))).toEqual(["dispatch"]);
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

describe("private lane handoffs", () => {
  const privateItem = (overrides: Partial<KernelItem>) =>
    item("fixture", { laneAgentId: "org:finance-admin", ...overrides });
  const review = (job: KernelItem, wake: DirectorWake) =>
    run(board({ items: [job], directorAgentId: "director" }), wake, T0);

  it("keeps the worker question and choices for the owner without a triage pass", () => {
    const job = privateItem({
      state: "running",
      question: "Which test fixture?",
      questionKind: "run_again",
      questionChoices: ["Fixture A", "Fixture B"],
    });
    const result = review(job, {
      type: "run_finished",
      itemId: job.id,
      runId: "r1",
      outcome: "completed",
    });
    expect(types(result.actions)).toEqual(["escalate"]);
    expect(result.state.items[0]).toMatchObject({
      state: "needs_owner",
      question: job.question,
      questionChoices: job.questionChoices,
      questionKind: "run_again",
    });
  });

  it.each(["needs_owner", "ambiguous", "blocked", "fail"] as const)(
    "hands %s evidence to the owner without granting completion for a problem",
    (verdict) => {
      const job = privateItem({ state: "verifying", acceptance: [], attempts: 3 });
      const result = review(job, {
        type: "evidence_result",
        itemId: job.id,
        verdict,
        detail: "Fixture diagnostic",
      });
      expect(types(result.actions)).toEqual(["escalate"]);
      expect(result.state.items[0]).toMatchObject({
        state: "needs_owner",
        questionKind: verdict === "needs_owner" ? "confirm_done" : "run_again",
      });
      expect(decide(result.state, { type: "heartbeat" }, T0 + ITEM_HANDOFF_REASK_MS)).toEqual([]);
    },
  );

  it("recovers private parked and ambiguous work without waking the planner", () => {
    const parked = privateItem({ handlingReason: "director_review", plannerRequestedAt: iso(T0) });
    const ambiguous = privateItem({ id: id("pending"), state: "verifying" });
    const state = board({
      items: [parked, ambiguous],
      ambiguousEvidence: new Set([ambiguous.id]),
      directorAgentId: "director",
    });
    const result = run(state, { type: "heartbeat" }, T0);
    expect(types(result.actions)).toEqual(["escalate", "escalate"]);
    expect(result.state.items[0]?.handlingReason).toBeUndefined();
    expect(result.state.items[1]?.questionKind).toBe("run_again");
  });

  it("does not turn a private verification timeout into an approval", () => {
    const job = privateItem({ state: "verifying", lastProgressAt: iso(T0 - 61 * MINUTE) });
    const result = review(job, { type: "heartbeat" });
    expect(types(result.actions)).toEqual(["escalate"]);
    expect(result.state.items[0]).toMatchObject({
      state: "needs_owner",
      questionKind: "run_again",
      lastError: "Verification timed out.",
    });
  });

  it("keeps an ordinary retry local and sends a failed dependency to the owner", () => {
    const job = privateItem({ state: "running", attempts: 2 });
    const retry = review(job, { type: "dispatch_failed", itemId: job.id, detail: "Fixture error" });
    expect(types(retry.actions)).toEqual(["requeue"]);
    const blocked = review(privateItem({ dependsOn: [id("missing")] }), { type: "changed" });
    expect(types(blocked.actions)).toEqual(["escalate"]);
    expect(blocked.state.items[0]?.questionKind).toBe("run_again");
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

  it("retries transient restart and network failures faster than normal exponential backoff", () => {
    const transientState = board({
      items: [item("transient", { state: "running", runId: "run-1", attempts: 2, maxAttempts: 3 })],
    });
    const rTransient = run(
      transientState,
      {
        type: "run_finished",
        itemId: id("transient"),
        runId: "run-1",
        outcome: "failed",
        detail: "Connection dropped: 503 Service Unavailable after server restart",
      },
      T0,
    );
    const reqTransient = rTransient.actions.find((a) => a.type === "requeue");
    expect(reqTransient?.type).toBe("requeue");
    expect(reqTransient).toMatchObject({ reason: "run_failed" });
    if (reqTransient?.type === "requeue") {
      expect(Date.parse(reqTransient.nextAttemptAt) - T0).toBe(2 * MINUTE);
    }

    const normalState = board({
      items: [item("normal", { state: "running", runId: "run-2", attempts: 2, maxAttempts: 3 })],
    });
    const rNormal = run(
      normalState,
      {
        type: "run_finished",
        itemId: id("normal"),
        runId: "run-2",
        outcome: "failed",
        detail: "TypeScript compilation failed on line 42",
      },
      T0,
    );
    const reqNormal = rNormal.actions.find((a) => a.type === "requeue");
    expect(reqNormal?.type).toBe("requeue");
    if (reqNormal?.type === "requeue") {
      expect(Date.parse(reqNormal.nextAttemptAt) - T0).toBeGreaterThan(2 * MINUTE);
    }
  });
});

describe("stale planner re-ask recovery for parked handlingReason items", () => {
  const cases = [
    {
      handlingReason: "final_failure" as const,
      expectedPlannerReason: "item_failed_final" as const,
      lastError: "Attempt 3 failed before evidence_submit.",
    },
    {
      handlingReason: "director_triage" as const,
      expectedPlannerReason: "director_triage" as const,
      lastError: "Which environment should I target?",
      question: "Which environment should I target?",
      questionKind: "run_again" as const,
      triageCount: 1,
    },
    {
      handlingReason: "director_review" as const,
      expectedPlannerReason: "director_review" as const,
      lastError: "Summary ready for completion review.",
      triageCount: 1,
    },
  ];

  it("does not re-ask inside the ITEM_HANDOFF_REASK_MS cooldown window", () => {
    for (const testCase of cases) {
      const parked = item(`cool-${testCase.handlingReason}`, {
        state: "queued",
        handlingReason: testCase.handlingReason,
        lastError: testCase.lastError,
        plannerRequestedAt: iso(T0),
        ...(testCase.question !== undefined ? { question: testCase.question } : {}),
        ...(testCase.questionKind !== undefined ? { questionKind: testCase.questionKind } : {}),
        ...(testCase.triageCount !== undefined ? { triageCount: testCase.triageCount } : {}),
      });
      const state = board({ directorAgentId: "director", items: [parked] });

      // Same tick, mid-window, and 1ms before the cooldown elapses: zero planner wakes.
      for (const offset of [0, 5 * MINUTE, ITEM_HANDOFF_REASK_MS - 1]) {
        const res = run(state, { type: "heartbeat" }, T0 + offset);
        expect(res.actions, `${testCase.handlingReason} at +${offset}ms`).toEqual([]);
      }
    }
  });

  it("re-emits handToDirector after ITEM_HANDOFF_REASK_MS elapses and resets the cooldown", () => {
    for (const testCase of cases) {
      const parked = item(`stale-${testCase.handlingReason}`, {
        state: "queued",
        initiativeId: "init_1" as never,
        handlingReason: testCase.handlingReason,
        lastError: testCase.lastError,
        plannerRequestedAt: iso(T0),
        ...(testCase.question !== undefined ? { question: testCase.question } : {}),
        ...(testCase.questionKind !== undefined ? { questionKind: testCase.questionKind } : {}),
        ...(testCase.triageCount !== undefined ? { triageCount: testCase.triageCount } : {}),
      });
      const state = board({ directorAgentId: "director", items: [parked] });

      // Exactly at the cooldown boundary (e.g., missed planner wake or server restart recovery).
      const reaskAt = T0 + ITEM_HANDOFF_REASK_MS;
      const reasked = run(state, { type: "heartbeat" }, reaskAt);
      expect(reasked.actions, testCase.handlingReason).toEqual([
        {
          type: "planner",
          reason: testCase.expectedPlannerReason,
          itemId: parked.id,
          initiativeId: parked.initiativeId,
          handoff: { reason: testCase.handlingReason, error: testCase.lastError },
        },
      ]);

      const updated = reasked.state.items.find((candidate) => candidate.id === parked.id)!;
      expect(updated.state).toBe("queued");
      expect(updated.handlingReason).toBe(testCase.handlingReason);
      expect(updated.plannerRequestedAt).toBe(iso(reaskAt));
      if (testCase.question !== undefined) {
        expect(updated.question).toBe(testCase.question);
        expect(updated.questionKind).toBe(testCase.questionKind);
      }
      if (testCase.triageCount !== undefined) {
        // Re-asking an already-parked triage/review handoff must not inflate triageCount past 1.
        expect(updated.triageCount).toBe(1);
      }

      // Subsequent ticks inside the new cooldown window (and on startup) emit nothing.
      expect(run(reasked.state, { type: "heartbeat" }, reaskAt + MINUTE).actions).toEqual([]);
      expect(
        run(reasked.state, { type: "startup" }, reaskAt + ITEM_HANDOFF_REASK_MS - 1).actions,
      ).toEqual([]);

      // Another full cooldown elapsed without resolution re-emits again on startup/heartbeat.
      const secondReask = run(reasked.state, { type: "startup" }, reaskAt + ITEM_HANDOFF_REASK_MS);
      expect(types(secondReask.actions)).toEqual(["planner"]);
    }
  });

  it("recovers safely when plannerRequestedAt is malformed or unparseable", () => {
    for (const badTimestamp of ["not-a-timestamp", "", "NaN"]) {
      const parked = item("malformed", {
        state: "queued",
        handlingReason: "final_failure",
        lastError: "Exhausted all attempts.",
        plannerRequestedAt: badTimestamp,
      });
      const state = board({ directorAgentId: "director", items: [parked] });

      const recovered = run(state, { type: "heartbeat" }, T0);
      expect(recovered.actions, `bad timestamp "${badTimestamp}"`).toEqual([
        {
          type: "planner",
          reason: "item_failed_final",
          itemId: parked.id,
          initiativeId: null,
          handoff: { reason: "final_failure", error: "Exhausted all attempts." },
        },
      ]);
      const healed = recovered.state.items.find((candidate) => candidate.id === parked.id)!;
      expect(healed.plannerRequestedAt).toBe(iso(T0));

      // Once healed to iso(T0), subsequent heartbeats inside the window stay quiet.
      expect(run(recovered.state, { type: "heartbeat" }, T0 + MINUTE).actions).toEqual([]);
    }
  });
});

describe("startup run reconciliation", () => {
  const runningItem = (overrides: Partial<KernelItem> = {}) =>
    item("job", {
      state: "running",
      runId: "r1",
      attempts: 1,
      maxAttempts: 2,
      startedAt: iso(T0),
      lastProgressAt: iso(T0),
      leaseExpiresAt: iso(T0 + LEASE_MS),
      expectedMinutes: 30,
      ...overrides,
    });

  it("renews lease and attaches an active continuation run without verifying or duplicating dispatch", () => {
    const state = board({
      items: [runningItem()],
      startupRuns: new Map<DirectorItemId, StartupRunReconciliation>([
        [id("job"), { status: "active", runId: "r2" }],
      ]),
    });
    const res = run(state, { type: "startup" }, T0 + 5 * MINUTE);
    expect(res.actions).toEqual([
      {
        type: "renew",
        itemId: id("job"),
        leaseExpiresAt: iso(T0 + 5 * MINUTE + LEASE_MS),
        runId: "r2",
      },
    ]);
    const next = res.state.items[0]!;
    expect(next.state).toBe("running");
    expect(next.runId).toBe("r2");
    expect(next.attempts).toBe(1);
    expect(next.startedAt).toBe(iso(T0));
  });

  it("keeps waiting on a pending restart continuation without verifying or dispatching", () => {
    const state = board({
      items: [runningItem()],
      startupRuns: new Map<DirectorItemId, StartupRunReconciliation>([
        [id("job"), { status: "continuation_pending", runId: "r1" }],
      ]),
    });
    const res = run(state, { type: "startup" }, T0 + 5 * MINUTE);
    expect(types(res.actions)).toEqual(["renew"]);
    const next = res.state.items[0]!;
    expect(next.state).toBe("running");
    expect(next.runId).toBe("r1");
    expect(next.startedAt).toBe(iso(T0));
  });

  it("preserves overtime watchdog when an active or pending continuation has already exceeded 4x expectedMinutes", () => {
    const state = board({
      items: [runningItem({ expectedMinutes: 30, startedAt: iso(T0) })],
      startupRuns: new Map<DirectorItemId, StartupRunReconciliation>([
        [id("job"), { status: "active", runId: "r2" }],
      ]),
    });
    // Still active at 65m (between 2x and 4x): reattaches and renews.
    const stillActive = run(state, { type: "startup" }, T0 + 65 * MINUTE);
    expect(types(stillActive.actions)).toEqual(["renew"]);
    expect(stillActive.state.items[0]?.state).toBe("running");

    // Past hard 4x cap (125m): interrupts and requeues on startup.
    const res = run(state, { type: "startup" }, T0 + 125 * MINUTE);
    expect(types(res.actions)).toEqual(["renew", "interrupt", "requeue"]);
    expect(res.actions[1]).toMatchObject({
      type: "interrupt",
      itemId: id("job"),
      runId: "r2",
      reason: "overtime",
      watchdog: {
        lastProgressAtMs: T0 + 125 * MINUTE,
        leaseExpiresAtMs: T0 + 125 * MINUTE + LEASE_MS,
        threshold: "hard_cap",
      },
    });
    expect(res.state.items[0]?.state).toBe("queued");
    expect(res.state.items[0]?.attempts).toBe(1);
  });

  it("resumes a never-started stoppedByRestart run immediately without consuming an evidence retry", () => {
    const state = board({
      items: [runningItem({ attempts: 1, maxAttempts: 2 })],
      startupRuns: new Map<DirectorItemId, StartupRunReconciliation>([
        [id("job"), { status: "unstarted_restart", runId: "r1" }],
      ]),
    });
    const res = run(state, { type: "startup" }, T0 + MINUTE);
    expect(types(res.actions)).toEqual(["requeue", "dispatch"]);
    expect(res.actions[0]).toMatchObject({
      type: "requeue",
      reason: "restart_unstarted",
      refundAttempt: true,
    });
    expect(res.actions[1]).toMatchObject({
      type: "dispatch",
      itemId: id("job"),
      attempt: 1,
    });
    expect(res.state.items[0]?.state).toBe("running");
    expect(res.state.items[0]?.attempts).toBe(1);
  });

  it("preserves owner holds and hard-stop approval gates when requeuing a never-started restart run", () => {
    const startupRuns = new Map<DirectorItemId, StartupRunReconciliation>([
      [id("job"), { status: "unstarted_restart", runId: "r1" }],
    ]);

    // Board paused: refunds attempt and holds without dispatching.
    const pausedBoard = run(
      board({ paused: true, items: [runningItem()], startupRuns }),
      { type: "startup" },
      T0 + MINUTE,
    );
    expect(types(pausedBoard.actions)).not.toContain("dispatch");
    expect(pausedBoard.state.items[0]?.state).toBe("queued");
    expect(pausedBoard.state.items[0]?.attempts).toBe(0);

    // Lane paused: refunds attempt and holds on lane_paused without dispatching.
    const pausedLane = run(
      board({
        lanes: [
          {
            agentId: "lane-a",
            maxConcurrent: 2,
            paused: true,
            dailyCapUsd: null,
            spentTodayUsd: 0,
          },
        ],
        items: [runningItem()],
        startupRuns,
      }),
      { type: "startup" },
      T0 + MINUTE,
    );
    expect(types(pausedLane.actions)).not.toContain("dispatch");
    expect(pausedLane.state.items[0]?.state).toBe("queued");
    expect(pausedLane.state.items[0]?.attempts).toBe(0);
    expect(pausedLane.state.items[0]?.holdReason).toBe("lane_paused");

    // Unapproved hard-stop item: refunds attempt and escalates to Owner instead of dispatching.
    const unapproved = run(
      board({
        items: [
          runningItem({
            title: "Change package pricing",
            spec: "Change the pricing for the gold package to $4,000.",
            hardStopApprovedAt: null,
          }),
        ],
        startupRuns,
      }),
      { type: "startup" },
      T0 + MINUTE,
    );
    expect(types(unapproved.actions)).not.toContain("dispatch");
    expect(types(unapproved.actions)).toContain("escalate");
    expect(unapproved.state.items[0]?.state).toBe("needs_owner");
    expect(unapproved.state.items[0]?.attempts).toBe(0);
  });

  it("handles genuine failure on startup by consuming the attempt and charging any cost", () => {
    const state = board({
      items: [runningItem({ attempts: 1, maxAttempts: 2 })],
      startupRuns: new Map<DirectorItemId, StartupRunReconciliation>([
        [
          id("job"),
          {
            status: "failed",
            runId: "r1",
            outcome: "failed",
            detail: "Process exited with code 1",
            costUsd: 0.4,
          },
        ],
      ]),
    });
    const res = run(state, { type: "startup" }, T0 + MINUTE);
    expect(types(res.actions)).toEqual(["charge", "requeue"]);
    expect(res.state.items[0]?.state).toBe("queued");
    expect(res.state.items[0]?.attempts).toBe(1);
    expect(res.state.items[0]?.holdReason).toBe("backoff");
    expect(res.state.items[0]?.costUsd).toBe(0.4);
  });

  it("verifies a completed continuation run and updates runId", () => {
    const state = board({
      items: [runningItem()],
      startupRuns: new Map<DirectorItemId, StartupRunReconciliation>([
        [id("job"), { status: "completed", runId: "r2" }],
      ]),
    });
    const res = run(state, { type: "startup" }, T0 + MINUTE);
    expect(res.actions).toEqual([{ type: "verify", itemId: id("job"), runId: "r2" }]);
    expect(res.state.items[0]?.state).toBe("verifying");
    expect(res.state.items[0]?.runId).toBe("r2");
  });
});

describe("queue wait excluded from active execution timeouts", () => {
  const SECOND = 1_000;

  it("replays both W51 late-start incidents with 0 premature interrupts", () => {
    let prematureInterrupts = 0;

    // Incident 1 (item_f0000033): expectedMinutes=20 (40m active ceiling), waited 29m28s,
    // then checked at T0 + 40m03s (only 10m35s of active execution).
    const start1 = T0 + 29 * MINUTE + 28 * SECOND;
    const incident1 = run(
      board({
        items: [
          item("w51-orig", {
            state: "running",
            laneAgentId: "lane-a",
            attempts: 1,
            expectedMinutes: 20,
            threadId: tid("t-orig"),
            runId: "r-orig",
            startedAt: iso(T0),
            lastProgressAt: iso(T0 + 35 * MINUTE),
            leaseExpiresAt: iso(T0 + 50 * MINUTE),
          }),
        ],
        runTiming: new Map<DirectorItemId, RunExecutionTiming>([
          [id("w51-orig"), { activeStartedAt: iso(start1), admissionWaiting: false }],
        ]),
      }),
      { type: "heartbeat" },
      T0 + 40 * MINUTE + 3 * SECOND,
    );
    prematureInterrupts += incident1.actions.filter((a) => a.type === "interrupt").length;
    expect(incident1.actions).toEqual([]);
    expect(incident1.state.items[0]?.state).toBe("running");

    // Incident 2 (item_f0000034 attempt 2): expectedMinutes=30 (60m active ceiling), waited 57m33s,
    // started at T0 + 57m33s, then checked at T0 + 60m13s (155s active) even with a stale lease
    // from the prior queue-wait renewal at T0 + 45m (expiring at T0 + 60m).
    const start2 = T0 + 57 * MINUTE + 33 * SECOND;
    const incident2 = run(
      board({
        items: [
          item("w51-recur", {
            state: "running",
            laneAgentId: "lane-a",
            attempts: 2,
            expectedMinutes: 30,
            threadId: tid("t-recur"),
            runId: "r-recur",
            startedAt: iso(T0),
            lastProgressAt: iso(T0 + 45 * MINUTE),
            leaseExpiresAt: iso(T0 + 60 * MINUTE),
          }),
        ],
        runTiming: new Map<DirectorItemId, RunExecutionTiming>([
          [id("w51-recur"), { activeStartedAt: iso(start2), admissionWaiting: false }],
        ]),
      }),
      { type: "heartbeat" },
      start2 + 155 * SECOND,
    );
    prematureInterrupts += incident2.actions.filter((a) => a.type === "interrupt").length;
    expect(incident2.actions).toEqual([
      { type: "renew", itemId: id("w51-recur"), leaseExpiresAt: iso(start2 + LEASE_MS) },
    ]);
    expect(incident2.state.items[0]?.state).toBe("running");
    expect(prematureInterrupts).toBe(0);
  });

  it("still enforces active overtime (4x busy cap, 2x idle) from authoritative run start", () => {
    const activeStart = T0 + 57 * MINUTE + 33 * SECOND;
    const base = board({
      items: [
        item("late", {
          state: "running",
          laneAgentId: "lane-a",
          attempts: 1,
          maxAttempts: 3,
          expectedMinutes: 30,
          threadId: tid("t-late"),
          runId: "r-late",
          startedAt: iso(T0),
          lastProgressAt: iso(activeStart + 55 * MINUTE),
          leaseExpiresAt: iso(activeStart + 130 * MINUTE),
        }),
      ],
      busyItems: new Set([id("late")]),
      runTiming: new Map<DirectorItemId, RunExecutionTiming>([
        [id("late"), { activeStartedAt: iso(activeStart), admissionWaiting: false }],
      ]),
    });

    // At 2x (60m) while still busy/progressing: allowed to keep running.
    const at2xBusy = run(base, { type: "heartbeat" }, activeStart + 60 * MINUTE);
    expect(at2xBusy.actions).toEqual([]);

    // At 4x - 1s while busy: still allowed.
    const beforeHardLimit = run(
      base,
      { type: "heartbeat" },
      activeStart + 119 * MINUTE + 59 * SECOND,
    );
    expect(beforeHardLimit.actions).toEqual([]);

    // At 4x (120m) even while busy: hard active cap triggers overtime.
    const atHardLimit = run(base, { type: "heartbeat" }, activeStart + 120 * MINUTE);
    expect(atHardLimit.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("late"),
      runId: "r-late",
      reason: "overtime",
    });
    expect(atHardLimit.actions[1]).toMatchObject({
      type: "requeue",
      itemId: id("late"),
      reason: "overtime",
    });
    expect(atHardLimit.state.items[0]?.state).toBe("queued");
    expect(atHardLimit.state.items[0]?.holdReason).toBe("backoff");
  });

  it("preserves lease stall 15 minutes after a late start when quiet and not busy", () => {
    const activeStart = T0 + 57 * MINUTE + 33 * SECOND;
    const renewed = run(
      board({
        items: [
          item("late-stall", {
            state: "running",
            laneAgentId: "lane-a",
            attempts: 1,
            expectedMinutes: 30,
            threadId: tid("t-stall"),
            runId: "r-stall",
            startedAt: iso(T0),
            lastProgressAt: iso(T0 + 45 * MINUTE),
            leaseExpiresAt: iso(T0 + 60 * MINUTE),
          }),
        ],
        runTiming: new Map<DirectorItemId, RunExecutionTiming>([
          [id("late-stall"), { activeStartedAt: iso(activeStart), admissionWaiting: false }],
        ]),
      }),
      { type: "heartbeat" },
      T0 + 60 * MINUTE,
    );
    expect(renewed.actions).toEqual([
      { type: "renew", itemId: id("late-stall"), leaseExpiresAt: iso(activeStart + LEASE_MS) },
    ]);

    // No activity for a full LEASE_MS (15m) after authoritative start -> stalls cleanly.
    const stalled = run(renewed.state, { type: "heartbeat" }, activeStart + LEASE_MS);
    expect(stalled.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("late-stall"),
      reason: "stalled",
    });
    expect(stalled.actions[1]).toMatchObject({
      type: "requeue",
      itemId: id("late-stall"),
      reason: "stalled",
    });
  });

  it("keeps admission-held runs alive past 2x expectedMinutes but bounds them at ADMISSION_WAIT_TIMEOUT_MS and respects maxAttempts", () => {
    const heldTiming = new Map<DirectorItemId, RunExecutionTiming>([
      [id("held"), { activeStartedAt: null, admissionWaiting: true }],
    ]);
    let state = board({
      lanes: [
        {
          agentId: "lane-a",
          maxConcurrent: 1,
          paused: false,
          dailyCapUsd: null,
          spentTodayUsd: 0,
        },
      ],
      items: [
        item("held", {
          state: "running",
          laneAgentId: "lane-a",
          attempts: 1,
          maxAttempts: 2,
          expectedMinutes: 30,
          threadId: tid("t-held"),
          runId: "r-held-1",
          startedAt: iso(T0),
          lastProgressAt: iso(T0),
          leaseExpiresAt: iso(T0 + LEASE_MS),
        }),
        // Sibling queued item on same lane must remain held on lane_limit (no duplicate / concurrency overflow).
        item("sibling", {
          state: "queued",
          laneAgentId: "lane-a",
        }),
      ],
      runTiming: heldTiming,
    });

    // At 61m (past 2x expectedMinutes=60m), still waiting in admission: renews lease, no interrupt,
    // and lane concurrency holds the sibling item.
    const at61m = run(
      {
        ...state,
        items: state.items.map((it) =>
          it.id === id("held") ? { ...it, leaseExpiresAt: iso(T0 + 60 * MINUTE) } : it,
        ),
      },
      { type: "heartbeat" },
      T0 + 61 * MINUTE,
    );
    expect(at61m.actions.filter((a) => a.type === "interrupt")).toEqual([]);
    expect(at61m.actions.find((a) => a.type === "renew")).toMatchObject({
      type: "renew",
      itemId: id("held"),
    });
    expect(at61m.actions.filter((a) => a.type === "dispatch")).toEqual([]);
    expect(at61m.state.items.find((it) => it.id === id("sibling"))?.holdReason).toBe(
      "waiting_for_lane",
    );

    // At ADMISSION_WAIT_TIMEOUT_MS (2h), never-started run stops cleanly with admission_timeout.
    const at2h = run(at61m.state, { type: "heartbeat" }, T0 + ADMISSION_WAIT_TIMEOUT_MS);
    expect(at2h.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("held"),
      runId: "r-held-1",
      reason: "admission_timeout",
    });
    assert.isDefined(at2h.actions[0]);
    expect(describeAction(at2h.actions[0], "held")).toBe(
      'Stopped "held": waited over 2 hours for a run slot without starting.',
    );
    expect(at2h.actions[1]).toMatchObject({
      type: "requeue",
      itemId: id("held"),
      reason: "admission_timeout",
    });
    expect(at2h.state.items.find((it) => it.id === id("held"))?.state).toBe("queued");
    expect(at2h.state.items.find((it) => it.id === id("held"))?.holdReason).toBe("backoff");

    // Final attempt hitting ADMISSION_WAIT_TIMEOUT_MS hands off to Director (retry limit preserved).
    const finalAttempt = run(
      board({
        items: [
          item("held", {
            state: "running",
            laneAgentId: "lane-a",
            attempts: 2,
            maxAttempts: 2,
            expectedMinutes: 30,
            threadId: tid("t-held"),
            runId: "r-held-2",
            startedAt: iso(T0),
            lastProgressAt: iso(T0 + 110 * MINUTE),
            leaseExpiresAt: iso(T0 + 125 * MINUTE),
          }),
        ],
        runTiming: heldTiming,
      }),
      { type: "heartbeat" },
      T0 + ADMISSION_WAIT_TIMEOUT_MS,
    );
    expect(finalAttempt.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("held"),
      reason: "admission_timeout",
    });
    expect(finalAttempt.actions[1]).toMatchObject({
      type: "planner",
      itemId: id("held"),
      reason: "item_failed_final",
    });
    expect(finalAttempt.state.items[0]?.handlingReason).toBe("final_failure");
  });

  it("stops an unheld never-started run at LEASE_MS as stalled", () => {
    const res = run(
      board({
        items: [
          item("hung-start", {
            state: "running",
            laneAgentId: "lane-a",
            attempts: 1,
            expectedMinutes: 30,
            threadId: tid("t-hung"),
            runId: "r-hung",
            startedAt: iso(T0),
            lastProgressAt: iso(T0),
            leaseExpiresAt: iso(T0 + LEASE_MS),
          }),
        ],
        runTiming: new Map<DirectorItemId, RunExecutionTiming>([
          [id("hung-start"), { activeStartedAt: null, admissionWaiting: false }],
        ]),
      }),
      { type: "heartbeat" },
      T0 + LEASE_MS,
    );
    expect(res.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("hung-start"),
      reason: "stalled",
    });
    expect(res.actions[1]).toMatchObject({
      type: "requeue",
      itemId: id("hung-start"),
      reason: "stalled",
    });
  });

  it("uses authoritative run start for keep_waiting budget on evidence_result fail", () => {
    const activeStart = T0 + 29 * MINUTE + 28 * SECOND;
    const verifyingState = board({
      items: [
        item("waiter", {
          state: "verifying",
          laneAgentId: "lane-a",
          attempts: 1,
          expectedMinutes: 20,
          threadId: tid("t-waiter"),
          runId: "r-waiter",
          startedAt: iso(T0),
          lastProgressAt: iso(T0 + 41 * MINUTE),
          leaseExpiresAt: null,
        }),
      ],
      runTiming: new Map<DirectorItemId, RunExecutionTiming>([
        [id("waiter"), { activeStartedAt: iso(activeStart), admissionWaiting: false }],
      ]),
    });

    // At T0 + 41m (41m after dispatch, only 11m32s active vs 40m ceiling): keep_waiting allowed.
    const withinActive = run(
      verifyingState,
      {
        type: "evidence_result",
        itemId: id("waiter"),
        verdict: "fail",
        detail: "still building",
        workerWaiting: true,
        notesSent: 0,
      },
      T0 + 41 * MINUTE,
    );
    expect(withinActive.actions).toEqual([
      {
        type: "keep_waiting",
        itemId: id("waiter"),
        leaseExpiresAt: iso(T0 + 41 * MINUTE + LEASE_MS),
        note: 1,
        detail: "still building",
      },
    ]);

    // At activeStart + 80m (4x expectedMinutes=20): active execution budget exhausted -> fails and requeues.
    const pastActive = run(
      verifyingState,
      {
        type: "evidence_result",
        itemId: id("waiter"),
        verdict: "fail",
        detail: "still building",
        workerWaiting: true,
        notesSent: 0,
      },
      activeStart + 80 * MINUTE,
    );
    expect(pastActive.actions).toMatchObject([
      { type: "requeue", itemId: id("waiter"), reason: "evidence_failed" },
    ]);
  });

  it("grants one LEASE_MS startup grace after admission release before stalling", () => {
    // Held until T0 + 29m59s (lease renewed at T0 + 15m -> expires at T0 + 30m00s).
    const admittedAt = T0 + 29 * MINUTE + 59 * SECOND;
    const base = board({
      items: [
        item("admitted-grace", {
          state: "running",
          laneAgentId: "lane-a",
          attempts: 1,
          expectedMinutes: 20,
          threadId: tid("t-grace"),
          runId: "r-grace",
          startedAt: iso(T0),
          lastProgressAt: iso(T0 + 15 * MINUTE),
          leaseExpiresAt: iso(T0 + 30 * MINUTE),
        }),
      ],
      runTiming: new Map<DirectorItemId, RunExecutionTiming>([
        [
          id("admitted-grace"),
          {
            activeStartedAt: null,
            admissionWaiting: false,
            admittedAt: iso(admittedAt),
          },
        ],
      ]),
    });

    // At T0 + 30m00s (1s after admission release): renews lease to admittedAt + 15m, no false stall.
    const renewed = run(base, { type: "heartbeat" }, T0 + 30 * MINUTE);
    expect(renewed.actions).toEqual([
      {
        type: "renew",
        itemId: id("admitted-grace"),
        leaseExpiresAt: iso(admittedAt + LEASE_MS),
      },
    ]);

    // If provider CLI still never populates startedAt by admittedAt + 15m -> interrupts as stalled.
    const hung = run(renewed.state, { type: "heartbeat" }, admittedAt + LEASE_MS);
    expect(hung.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("admitted-grace"),
      reason: "stalled",
    });
    expect(hung.actions[1]).toMatchObject({
      type: "requeue",
      itemId: id("admitted-grace"),
      reason: "stalled",
    });
  });

  it("excludes admission wait on a secondary run from overtime while bounding it at 2h", () => {
    const activeStart = T0 + 10 * MINUTE;
    const secondaryRequestedAt = T0 + 45 * MINUTE;
    const secondaryHeld = board({
      items: [
        item("secondary-held", {
          state: "running",
          laneAgentId: "lane-a",
          attempts: 1,
          expectedMinutes: 20, // 40m active ceiling
          threadId: tid("t-sec"),
          runId: "r-cont-2",
          startedAt: iso(T0),
          lastProgressAt: iso(T0 + 45 * MINUTE),
          leaseExpiresAt: iso(T0 + 60 * MINUTE),
        }),
      ],
      runTiming: new Map<DirectorItemId, RunExecutionTiming>([
        [
          id("secondary-held"),
          {
            activeStartedAt: iso(activeStart),
            admissionWaiting: true,
            admissionWaitStartedAt: iso(secondaryRequestedAt),
          },
        ],
      ]),
    });

    // At T0 + 60m (50m after run-1 start, >= 40m), secondary run is still held in admission:
    // renews lease instead of killing as overtime or stalled.
    const waiting = run(secondaryHeld, { type: "heartbeat" }, T0 + 60 * MINUTE);
    expect(waiting.actions).toEqual([
      {
        type: "renew",
        itemId: id("secondary-held"),
        leaseExpiresAt: iso(T0 + 60 * MINUTE + LEASE_MS),
      },
    ]);

    // At secondaryRequestedAt + 2h: bounded admission wait ends it cleanly as admission_timeout.
    const timedOut = run(
      waiting.state,
      { type: "heartbeat" },
      secondaryRequestedAt + ADMISSION_WAIT_TIMEOUT_MS,
    );
    expect(timedOut.actions[0]).toMatchObject({
      type: "interrupt",
      itemId: id("secondary-held"),
      reason: "admission_timeout",
    });
    expect(timedOut.actions[1]).toMatchObject({
      type: "requeue",
      itemId: id("secondary-held"),
      reason: "admission_timeout",
    });
  });
});

describe("discretionary capacity across equally eligible departments", () => {
  const backlog = [
    item("a", { laneAgentId: "org:engineering", origin: "director", jobKind: "build" }),
    item("b", { laneAgentId: "org:sales", origin: "director", jobKind: "copy" }),
    item("c", { laneAgentId: "org:research", origin: "director", jobKind: "research" }),
  ];
  const choose = (items: KernelItem[], extra: Partial<KernelState> = {}) =>
    run(
      board({
        limits: { globalConcurrency: 1, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
        lanes: backlog.map((t) => lane(t.laneAgentId!)),
        items,
        recentDispatches: { revenue: 0, engineering: 25, growth: 10, operations: 20, quality: 15 },
        ...extra,
      }),
      { type: "heartbeat" },
      T0,
    )
      .actions.filter((a) => a.type === "dispatch")
      .map((a) => a.itemId);
  it("gives the open slot to the most underserved category and never leaves it empty", () => {
    expect(choose(backlog)).toEqual(["b"]);
    expect(
      choose(backlog, {
        lanes: [lane("org:engineering"), lane("org:sales", { paused: true }), lane("org:research")],
      }),
    ).toEqual(["a"]);
    expect(choose(backlog.slice(2))).toEqual(["c"]);
    expect(
      choose(backlog, {
        recentDispatches: { revenue: 50, engineering: 50, growth: 0, operations: 0, quality: 0 },
      }),
    ).toEqual(["c"]);
  });
  it("keeps priority, direct work, retries, aged work and the original policy when disabled", () => {
    for (const change of [
      { priority: "urgent" },
      { priority: "high" },
      { origin: "owner" },
      { origin: "voice" },
      { attempts: 1 },
      { ownerApprovedAt: iso(T0) },
      { createdAt: iso(T0 - 25 * 60 * MINUTE) },
    ] as Partial<KernelItem>[]) {
      expect(choose([{ ...backlog[0]!, ...change }, ...backlog.slice(1)])).toEqual(["a"]);
    }
    const { actions } = run(
      board({ items: backlog, lanes: backlog.map((t) => lane(t.laneAgentId!)) }),
      { type: "heartbeat" },
      T0,
    );
    expect(actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});

describe("per-provider circuit breaker & canary probe", () => {
  const providerMap = (entries: ReadonlyArray<readonly [string, string]>) =>
    new Map<DirectorItemId, string>(entries.map(([key, provider]) => [id(key), provider]));

  const stepWithCircuits = (
    state: KernelState,
    wake: DirectorWake,
    now: number,
    options?: { readonly liftedProviders?: ReadonlySet<string> },
  ) => {
    const advanced = advanceCircuits(state, wake, now, options);
    const withCircuits: KernelState = {
      ...state,
      providerCircuits: advanced.circuits,
      circuitsAdvanced: true,
    };
    const actions = decide(withCircuits, wake, now);
    let next = actions.reduce((current, action) => applyAction(current, action, now), withCircuits);
    const nextCircuits = new Map(advanced.circuits);
    for (const action of actions) {
      if (action.type !== "dispatch") continue;
      const providerKey = next.itemProviders?.get(action.itemId);
      if (providerKey === undefined) continue;
      const circuit = nextCircuits.get(providerKey);
      if (circuit?.status === "half_open" && circuit.canaryItemId === null) {
        nextCircuits.set(providerKey, claimCanary(circuit, action.itemId, now));
      }
    }
    next = { ...next, providerCircuits: nextCircuits };
    return {
      actions,
      state: next,
      transitions: advanced.transitions,
      closedProviders: advanced.closedProviders,
    };
  };

  const threeClaudeState = (overrides: Partial<KernelState> = {}) =>
    board({
      limits: { globalConcurrency: 4, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
      lanes: [lane("lane-a", { maxConcurrent: 4 }), lane("lane-b", { maxConcurrent: 4 })],
      items: [
        item("a", { priority: "normal", createdAt: iso(T0) }),
        item("b", { priority: "urgent", createdAt: iso(T0 + 1_000) }),
        item("c", { priority: "high", createdAt: iso(T0 + 2_000) }),
      ],
      providerCircuits: new Map<string, ProviderCircuitState>(),
      itemProviders: providerMap([
        ["a", "claude-1"],
        ["b", "claude-1"],
        ["c", "claude-1"],
      ]),
      ...overrides,
    });

  it("opens on dispatch_failed(providerLimit), holds sibling items without attempts, and stays silent on heartbeats", () => {
    const initial = threeClaudeState({
      items: [
        item("a", { state: "running", runId: "r1", attempts: 1, maxAttempts: 2 }),
        item("b", { priority: "urgent" }),
        item("c", { priority: "high" }),
      ],
    });
    const resetAt = iso(T0 + 30 * MINUTE);
    const tripped = stepWithCircuits(
      initial,
      {
        type: "dispatch_failed",
        itemId: id("a"),
        detail: "Usage limit reached",
        providerLimit: true,
        usageLimit: true,
        resetAt,
        providerKey: "claude-1",
      },
      T0,
    );

    expect(tripped.state.providerCircuits?.get("claude-1")).toMatchObject({
      status: "open",
      consecutiveTrips: 1,
      openUntilMs: Date.parse(resetAt),
      canaryItemId: null,
    });
    expect(tripped.transitions).toHaveLength(1);
    expect(tripped.transitions[0]).toMatchObject({
      providerKey: "claude-1",
      from: "closed",
      to: "open",
      reason: "Usage limit reached",
    });
    // Zero dispatches occurred; siblings were held on provider_limit with 0 attempts consumed.
    expect(tripped.actions.filter((a) => a.type === "dispatch")).toEqual([]);
    expect(tripped.state.items.find((i) => i.id === id("a"))?.attempts).toBe(0);
    expect(tripped.state.items.find((i) => i.id === id("a"))).toMatchObject({
      state: "queued",
      holdReason: "provider_limit",
      usageLimitHold: true,
      attempts: 0,
    });
    expect(tripped.state.items.find((i) => i.id === id("b"))).toMatchObject({
      state: "queued",
      holdReason: "provider_limit",
      usageLimitHold: true,
      attempts: 0,
    });
    expect(tripped.state.items.find((i) => i.id === id("c"))).toMatchObject({
      state: "queued",
      holdReason: "provider_limit",
      usageLimitHold: true,
      attempts: 0,
    });

    // Repeated heartbeats while open emit nothing (no timeline spam, no extra holds).
    const quiet = stepWithCircuits(tripped.state, { type: "heartbeat" }, T0 + 5 * MINUTE);
    expect(quiet.actions).toEqual([]);
    expect(quiet.transitions).toEqual([]);
  });

  it("opens on run_finished(usage_limit) for both zero-cost and non-zero-cost runs", () => {
    for (const costUsd of [0, 0.35]) {
      const initial = threeClaudeState({
        items: [
          item("a", { state: "running", runId: "r1", attempts: 1, maxAttempts: 2 }),
          item("b"),
        ],
      });
      const res = stepWithCircuits(
        initial,
        {
          type: "run_finished",
          itemId: id("a"),
          runId: "r1",
          outcome: "failed",
          failureClass: "usage_limit",
          costUsd,
          resetAt: iso(T0 + 20 * MINUTE),
          detail: "Weekly usage limit reached",
          providerKey: "claude-1",
        },
        T0,
      );
      expect(res.state.providerCircuits?.get("claude-1")?.status, `costUsd=${costUsd}`).toBe(
        "open",
      );
      expect(
        res.actions.filter((a) => a.type === "dispatch"),
        `costUsd=${costUsd}`,
      ).toEqual([]);
      expect(res.state.items.find((i) => i.id === id("b"))?.holdReason).toBe("provider_limit");
    }
  });

  it("admits only one highest-priority canary in half_open and releases siblings only after canary succeeds", () => {
    const openAt = T0;
    const resetAt = T0 + 10 * MINUTE;
    const openState = threeClaudeState({
      items: [
        item("a", {
          priority: "normal",
          holdReason: "provider_limit",
          nextAttemptAt: iso(resetAt),
        }),
        item("b", {
          priority: "urgent",
          holdReason: "provider_limit",
          nextAttemptAt: iso(resetAt),
        }),
        item("c", { priority: "high", holdReason: "provider_limit", nextAttemptAt: iso(resetAt) }),
      ],
      providerCircuits: new Map([
        [
          "claude-1",
          openCircuit(openAt, {
            openUntilMs: resetAt,
            consecutiveTrips: 1,
            reason: "run_usage_limit",
          }),
        ],
      ]),
    });

    // Cooldown expires -> half_open -> ONLY urgent item "b" dispatches as canary.
    const probeTime = resetAt + MINUTE;
    const probed = stepWithCircuits(openState, { type: "heartbeat" }, probeTime);
    expect(probed.transitions).toEqual([
      expect.objectContaining({
        providerKey: "claude-1",
        from: "open",
        to: "half_open",
        reason: expect.stringContaining("Cooldown"),
      }),
    ]);
    const dispatches = probed.actions.filter((a) => a.type === "dispatch");
    expect(dispatches.map((a) => a.itemId)).toEqual(["b"]);
    expect(probed.state.providerCircuits?.get("claude-1")).toMatchObject({
      status: "half_open",
      canaryItemId: id("b"),
      canaryDispatchedAtMs: probeTime,
    });
    expect(stateOf(probed.state, "a")).toBe("queued");
    expect(stateOf(probed.state, "c")).toBe("queued");

    // Subsequent heartbeat while canary is still running keeps siblings held.
    const midFlight = stepWithCircuits(probed.state, { type: "heartbeat" }, probeTime + MINUTE);
    expect(midFlight.actions.filter((a) => a.type === "dispatch")).toEqual([]);

    // Canary finishes cleanly -> circuit closes -> both siblings dispatch immediately.
    const finished = stepWithCircuits(
      midFlight.state,
      {
        type: "run_finished",
        itemId: id("b"),
        runId: probed.state.items.find((i) => i.id === id("b"))?.runId ?? "r1",
        outcome: "completed",
        providerKey: "claude-1",
      },
      probeTime + 3 * MINUTE,
    );
    expect(finished.closedProviders.has("claude-1")).toBe(true);
    expect(finished.state.providerCircuits?.get("claude-1")?.status).toBe("closed");
    expect(finished.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual([
      "c",
      "a",
    ]);
  });

  it("admits only one canary when providerHoldLifted lifts early and does not requeue siblings", () => {
    const resetAt = T0 + 60 * MINUTE;
    const openState = threeClaudeState({
      items: [
        item("a", {
          priority: "normal",
          holdReason: "provider_limit",
          nextAttemptAt: iso(resetAt),
        }),
        item("b", { priority: "high", holdReason: "provider_limit", nextAttemptAt: iso(resetAt) }),
        item("c", {
          priority: "normal",
          holdReason: "provider_limit",
          nextAttemptAt: iso(resetAt),
        }),
      ],
      providerHoldLifted: new Set([id("a"), id("b"), id("c")]),
      providerCircuits: new Map([
        [
          "claude-1",
          openCircuit(T0, { openUntilMs: resetAt, consecutiveTrips: 1, reason: "run_usage_limit" }),
        ],
      ]),
    });

    const lifted = stepWithCircuits(openState, { type: "heartbeat" }, T0 + 5 * MINUTE, {
      liftedProviders: new Set(["claude-1"]),
    });
    expect(lifted.transitions[0]).toMatchObject({
      from: "open",
      to: "half_open",
      reason: expect.stringContaining("Quota hold lifted"),
    });
    // Only item "b" (highest priority) gets requeued and dispatched; "a" and "c" stay parked.
    expect(lifted.actions.filter((a) => a.type === "requeue").map((a) => a.itemId)).toEqual(["b"]);
    expect(lifted.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual(["b"]);
    expect(lifted.state.items.find((i) => i.id === id("a"))?.holdReason).toBe("provider_limit");
    expect(lifted.state.items.find((i) => i.id === id("c"))?.holdReason).toBe("provider_limit");
  });

  it("closes half_open circuit on sustained active canary progress, but not while admissionWaiting or before threshold", () => {
    const probeTime = T0;
    const circuit = claimCanary(
      {
        ...openCircuit(T0 - 10 * MINUTE, {
          openUntilMs: T0,
          consecutiveTrips: 1,
          reason: "run_usage_limit",
        }),
        status: "half_open",
        openUntilMs: null,
      },
      id("b"),
      probeTime,
    );
    const runningCanary = threeClaudeState({
      items: [
        item("a", { holdReason: "provider_limit" }),
        item("b", {
          state: "running",
          runId: "r1",
          attempts: 1,
          startedAt: iso(probeTime),
          lastProgressAt: iso(probeTime),
          leaseExpiresAt: iso(probeTime + 10 * MINUTE),
        }),
      ],
      providerCircuits: new Map([["claude-1", circuit]]),
    });

    // Too early (below CANARY_SUSTAINED_PROGRESS_MS): stays half_open.
    const early = stepWithCircuits(
      {
        ...runningCanary,
        runTiming: new Map([
          [id("b"), { activeStartedAt: iso(probeTime), admissionWaiting: false }],
        ]),
      },
      { type: "run_progress", itemId: id("b"), runId: "r1" },
      probeTime + CANARY_SUSTAINED_PROGRESS_MS - 1_000,
    );
    expect(early.state.providerCircuits?.get("claude-1")?.status).toBe("half_open");
    expect(early.actions.filter((a) => a.type === "dispatch")).toEqual([]);

    // Past threshold, but still admissionWaiting: stays half_open.
    const waiting = stepWithCircuits(
      {
        ...runningCanary,
        runTiming: new Map([[id("b"), { activeStartedAt: null, admissionWaiting: true }]]),
      },
      { type: "run_progress", itemId: id("b"), runId: "r1" },
      probeTime + CANARY_SUSTAINED_PROGRESS_MS + 10_000,
    );
    expect(waiting.state.providerCircuits?.get("claude-1")?.status).toBe("half_open");
    expect(waiting.actions.filter((a) => a.type === "dispatch")).toEqual([]);

    // Sustained active execution past threshold: closes circuit and releases sibling "a".
    const sustained = stepWithCircuits(
      {
        ...runningCanary,
        runTiming: new Map([
          [id("b"), { activeStartedAt: iso(probeTime), admissionWaiting: false }],
        ]),
      },
      { type: "run_progress", itemId: id("b"), runId: "r1" },
      probeTime + CANARY_SUSTAINED_PROGRESS_MS,
    );
    expect(sustained.state.providerCircuits?.get("claude-1")?.status).toBe("closed");
    expect(sustained.transitions[0]).toMatchObject({
      from: "half_open",
      to: "closed",
      reason: expect.stringContaining("sustained active progress"),
    });
    expect(sustained.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual([
      "a",
    ]);
  });

  it("closes half_open circuit on worker_done and evidence_result(pass)", () => {
    const baseCircuit = claimCanary(
      {
        ...openCircuit(T0 - 10 * MINUTE, {
          openUntilMs: T0,
          consecutiveTrips: 1,
          reason: "run_usage_limit",
        }),
        status: "half_open",
        openUntilMs: null,
      },
      id("b"),
      T0,
    );

    const onWorkerDone = stepWithCircuits(
      threeClaudeState({
        items: [
          item("a", { holdReason: "provider_limit" }),
          item("b", { state: "running", runId: "r1", attempts: 1 }),
        ],
        providerCircuits: new Map([["claude-1", baseCircuit]]),
      }),
      { type: "worker_done", itemId: id("b"), runId: null },
      T0 + MINUTE,
    );
    expect(onWorkerDone.state.providerCircuits?.get("claude-1")?.status).toBe("closed");

    const onEvidencePass = stepWithCircuits(
      threeClaudeState({
        items: [
          item("a", { holdReason: "provider_limit" }),
          item("b", { state: "verifying", attempts: 1 }),
        ],
        providerCircuits: new Map([["claude-1", baseCircuit]]),
      }),
      { type: "evidence_result", itemId: id("b"), verdict: "pass", detail: "ok" },
      T0 + MINUTE,
    );
    expect(onEvidencePass.state.providerCircuits?.get("claude-1")?.status).toBe("closed");
  });

  it("re-opens circuit with incremented backoff when canary hits provider_limit and never bounces on same wake", () => {
    const probeTime = T0 + 10 * MINUTE;
    const baseCircuit = claimCanary(
      {
        ...openCircuit(T0, {
          openUntilMs: probeTime,
          consecutiveTrips: 1,
          reason: "run_usage_limit",
        }),
        status: "half_open",
        openUntilMs: null,
      },
      id("b"),
      probeTime,
    );
    const state = threeClaudeState({
      items: [
        item("a", { holdReason: "provider_limit" }),
        item("b", { state: "running", runId: "r1", attempts: 1, maxAttempts: 2 }),
        item("c", { holdReason: "provider_limit" }),
      ],
      providerHoldLifted: new Set([id("a"), id("b"), id("c")]),
      providerCircuits: new Map([["claude-1", baseCircuit]]),
    });

    const failed = stepWithCircuits(
      state,
      {
        type: "dispatch_failed",
        itemId: id("b"),
        detail: "Still rate limited",
        providerLimit: true,
        usageLimit: true,
        providerKey: "claude-1",
      },
      probeTime + 5_000,
      // Even if hold polling on this same wake thought the provider was lifted, do not bounce!
      { liftedProviders: new Set(["claude-1"]) },
    );

    const nextCircuit = failed.state.providerCircuits?.get("claude-1")!;
    expect(nextCircuit.status).toBe("open");
    expect(nextCircuit.consecutiveTrips).toBe(2);
    expect(nextCircuit.canaryItemId).toBeNull();
    expect(nextCircuit.openUntilMs).toBe(probeTime + 5_000 + circuitBackoffMs(2));
    // Attempt refunded and zero siblings dispatched.
    expect(failed.state.items.find((i) => i.id === id("b"))?.attempts).toBe(0);
    expect(failed.actions.filter((a) => a.type === "dispatch")).toEqual([]);
  });

  it("does not wedge half_open on non-limit run failure, interrupt, non-limit dispatch failure, or removed canary", () => {
    const halfOpenWithCanary = claimCanary(
      {
        ...openCircuit(T0 - 10 * MINUTE, {
          openUntilMs: T0,
          consecutiveTrips: 1,
          reason: "run_usage_limit",
        }),
        status: "half_open",
        openUntilMs: null,
      },
      id("b"),
      T0,
    );

    // 1. Non-provider-limit run failure: provider accepted the run -> circuit closes and sibling runs.
    const runErr = stepWithCircuits(
      threeClaudeState({
        items: [
          item("a", { holdReason: "provider_limit" }),
          item("b", { state: "running", runId: "r1", attempts: 1, maxAttempts: 2 }),
        ],
        providerCircuits: new Map([["claude-1", halfOpenWithCanary]]),
      }),
      {
        type: "run_finished",
        itemId: id("b"),
        runId: "r1",
        outcome: "failed",
        detail: "Unit test failed",
        providerKey: "claude-1",
      },
      T0 + MINUTE,
    );
    expect(runErr.state.providerCircuits?.get("claude-1")?.status).toBe("closed");
    expect(runErr.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual(["a"]);

    // 2. Interrupted canary: releases canary slot, stays half_open, and lets next sibling probe.
    const interrupted = stepWithCircuits(
      threeClaudeState({
        items: [
          item("a", { holdReason: "provider_limit" }),
          item("b", { state: "running", runId: "r1", attempts: 1, maxAttempts: 2 }),
        ],
        providerCircuits: new Map([["claude-1", halfOpenWithCanary]]),
      }),
      {
        type: "run_finished",
        itemId: id("b"),
        runId: "r1",
        outcome: "interrupted",
        providerKey: "claude-1",
      },
      T0 + MINUTE,
    );
    expect(interrupted.state.providerCircuits?.get("claude-1")).toMatchObject({
      status: "half_open",
      canaryItemId: id("a"),
    });
    expect(interrupted.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual([
      "a",
    ]);

    // 3. Non-provider-limit dispatch failure: releases canary slot so sibling can probe.
    const dispatchErr = stepWithCircuits(
      threeClaudeState({
        items: [
          item("a", { holdReason: "provider_limit" }),
          item("b", { state: "running", runId: "r1", attempts: 1, maxAttempts: 2 }),
        ],
        providerCircuits: new Map([["claude-1", halfOpenWithCanary]]),
      }),
      {
        type: "dispatch_failed",
        itemId: id("b"),
        detail: "Missing worktree directory",
        providerKey: "claude-1",
      },
      T0 + MINUTE,
    );
    expect(dispatchErr.state.providerCircuits?.get("claude-1")).toMatchObject({
      status: "half_open",
      canaryItemId: id("a"),
    });

    // 4. Stale canary removed from board (cancelled): heartbeat reconciles canary slot and probes sibling.
    const stale = stepWithCircuits(
      threeClaudeState({
        items: [item("a", { holdReason: "provider_limit" })],
        providerCircuits: new Map([["claude-1", halfOpenWithCanary]]),
      }),
      { type: "heartbeat" },
      T0 + MINUTE,
    );
    expect(stale.state.providerCircuits?.get("claude-1")).toMatchObject({
      status: "half_open",
      canaryItemId: id("a"),
    });
    expect(stale.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual(["a"]);
  });

  it("isolates circuits strictly per provider so healthy providers continue dispatching", () => {
    const state = board({
      limits: { globalConcurrency: 4, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
      lanes: [lane("lane-a", { maxConcurrent: 4 }), lane("lane-b", { maxConcurrent: 4 })],
      items: [
        item("claude-item", { laneAgentId: "lane-a" }),
        item("codex-item", { laneAgentId: "lane-b" }),
      ],
      providerCircuits: new Map([
        [
          "claude-1",
          openCircuit(T0, {
            openUntilMs: T0 + 30 * MINUTE,
            consecutiveTrips: 1,
            reason: "run_usage_limit",
          }),
        ],
      ]),
      itemProviders: providerMap([
        ["claude-item", "claude-1"],
        ["codex-item", "codex"],
      ]),
    });

    const res = stepWithCircuits(state, { type: "heartbeat" }, T0 + MINUTE);
    expect(res.actions.filter((a) => a.type === "dispatch").map((a) => a.itemId)).toEqual([
      "codex-item",
    ]);
    expect(res.state.items.find((i) => i.id === id("claude-item"))).toMatchObject({
      state: "queued",
      holdReason: "provider_limit",
    });
    expect(stateOf(res.state, "codex-item")).toBe("running");
  });

  it("bounds exponential circuit backoff between base and max", () => {
    expect(circuitBackoffMs(1)).toBe(CIRCUIT_BACKOFF_BASE_MS);
    expect(circuitBackoffMs(2)).toBe(CIRCUIT_BACKOFF_BASE_MS * 2);
    expect(circuitBackoffMs(3)).toBe(CIRCUIT_BACKOFF_BASE_MS * 4);
    expect(circuitBackoffMs(20)).toBe(CIRCUIT_BACKOFF_MAX_MS);
  });

  it("B1: model-scoped quota hold opens only (instanceId:model) and still dispatches sibling models on the same account", () => {
    const fableKey = providerCircuitKey("claudeAgent", "claude-fable-5-2");
    const opusKey = providerCircuitKey("claudeAgent", "claude-opus-5-6");
    const state = board({
      lanes: [lane("lane-a", { maxConcurrent: 3 })],
      items: [
        item("a", {
          state: "running",
          attempts: 1,
          startedAt: iso(T0),
          model: {
            selection: { instanceId: "claudeAgent" as never, model: "claude-fable-5-2" },
            fallback: null,
            modelName: "claude-fable-5-2",
            source: "pinned",
            reason: "repro",
          },
        }),
        item("b", {
          model: {
            selection: { instanceId: "claudeAgent" as never, model: "claude-opus-5-6" },
            fallback: null,
            modelName: "claude-opus-5-6",
            source: "pinned",
            reason: "repro",
          },
        }),
      ],
      providerCircuits: new Map(),
      itemProviders: providerMap([
        ["a", fableKey],
        ["b", opusKey],
      ]),
    });

    const wake: DirectorWake = {
      type: "dispatch_failed",
      itemId: id("a"),
      detail: "Claude / claude-fable-5-2 is exhausted.",
      providerLimit: true,
      usageLimit: true,
      providerKey: fableKey,
    };

    const res = stepWithCircuits(state, wake, T0);
    expect(res.state.providerCircuits?.get(fableKey)?.status).toBe("open");
    expect(res.state.providerCircuits?.get(opusKey)).toBeUndefined();
    expect(res.actions.some((a) => a.type === "dispatch" && a.itemId === id("b"))).toBe(true);
    // Ollama-style model slugs containing `:` parse cleanly by splitting on the first colon only.
    expect(parseProviderCircuitKey(providerCircuitKey("local", "qwen3:32b"))).toEqual({
      instanceId: "local",
      model: "qwen3:32b",
    });
  });

  it("B2: non-usage_limit providerLimit failures (retired model, local busy, floor) park only that item and never trip the circuit", () => {
    for (const [label, detail] of [
      [
        "retired or unoffered model",
        "No eligible subscription or configured local model is available.",
      ],
      ["local capacity deferral", "Local inference is busy. Waiting for the next capacity check."],
      ["account floor wait", "Waiting for an account with room: Claude 2 at 20%."],
    ] as const) {
      const sameKey = providerCircuitKey("claudeAgent", "claude-opus-5-6");
      const state = board({
        lanes: [lane("lane-a", { maxConcurrent: 3 })],
        items: [item("a", { state: "running", attempts: 1, startedAt: iso(T0) }), item("b")],
        providerCircuits: new Map(),
        itemProviders: providerMap([
          ["a", sameKey],
          ["b", sameKey],
        ]),
      });

      const wake: DirectorWake = {
        type: "dispatch_failed",
        itemId: id("a"),
        detail,
        providerLimit: true,
        usageLimit: false,
        providerKey: sameKey,
      };

      const res = stepWithCircuits(state, wake, T0);
      expect(res.state.providerCircuits?.get(sameKey), label).toBeUndefined();
      // Item a is parked without burning an attempt; sibling b still dispatches immediately!
      expect(
        res.state.items.find((i) => i.id === id("a")),
        label,
      ).toMatchObject({
        state: "queued",
        attempts: 0,
        holdReason: "provider_limit",
        usageLimitHold: false,
      });
      expect(
        res.actions.some((a) => a.type === "dispatch" && a.itemId === id("b")),
        label,
      ).toBe(true);
    }

    // If a half_open canary hits a non-usage_limit dispatch_failed, release the canary slot
    // instead of re-opening the circuit.
    const key = providerCircuitKey("claudeAgent", "claude-opus-5-6");
    const halfOpen = claimCanary(
      {
        ...openCircuit(T0 - 10 * MINUTE, { openUntilMs: T0, consecutiveTrips: 1 }),
        status: "half_open",
        openUntilMs: null,
      },
      id("a"),
      T0,
    );
    const canaryReleased = advanceCircuits(
      board({
        items: [item("a", { state: "running", attempts: 1, startedAt: iso(T0) })],
        providerCircuits: new Map([[key, halfOpen]]),
        itemProviders: providerMap([["a", key]]),
      }),
      {
        type: "dispatch_failed",
        itemId: id("a"),
        detail: "Local inference is busy.",
        providerLimit: true,
        usageLimit: false,
        providerKey: key,
      },
      T0 + MINUTE,
    );
    expect(canaryReleased.circuits.get(key)).toMatchObject({
      status: "half_open",
      canaryItemId: null,
    });
    expect(canaryReleased.releasedCanaryProviders.has(key)).toBe(true);
  });

  it("B4 & S2: tripCircuit re-opens expired open circuits with fresh backoff, reports halfOpened/opened sets, and respects explicit liftedProviders", () => {
    const key = providerCircuitKey("claude-1", "claude-opus-5-5");

    // S2: tripping an already-expired open circuit with no new resetAt must NOT leave it expired.
    const expiredOpen = openCircuit(T0 - 10 * MINUTE, {
      openUntilMs: T0 - MINUTE,
      consecutiveTrips: 1,
      reason: "initial trip",
    });
    const retripped = tripCircuit(key, expiredOpen, T0, {
      resetAtMs: null,
      reason: "still limited after expiry",
    });
    expect(retripped.state.status).toBe("open");
    expect(retripped.state.consecutiveTrips).toBe(2);
    expect(retripped.state.openUntilMs).toBe(T0 + circuitBackoffMs(2));
    expect(retripped.state.openUntilMs!).toBeGreaterThan(T0);
    expect(retripped.transition).toMatchObject({
      providerKey: key,
      from: "open",
      to: "open",
      consecutiveTrips: 2,
    });

    // B4: advanceCircuits reports halfOpenedProviders on open -> half_open.
    const halfOpened = advanceCircuits(
      board({
        items: [item("a", { holdReason: "provider_limit" })],
        providerCircuits: new Map([[key, expiredOpen]]),
        itemProviders: providerMap([["a", key]]),
      }),
      { type: "heartbeat" },
      T0,
    );
    expect(halfOpened.halfOpenedProviders.has(key)).toBe(true);

    // S2: when caller supplies explicit liftedProviders=empty, an item's providerHoldLifted
    // (e.g. from a healthy fallback) does NOT falsely lift the open primary circuit.
    const activeOpen = openCircuit(T0, {
      openUntilMs: T0 + 30 * MINUTE,
      consecutiveTrips: 1,
      reason: "quota held",
    });
    const stillOpen = advanceCircuits(
      board({
        items: [item("a", { holdReason: "provider_limit" })],
        providerHoldLifted: new Set([id("a")]),
        providerCircuits: new Map([[key, activeOpen]]),
        itemProviders: providerMap([["a", key]]),
      }),
      { type: "heartbeat" },
      T0 + 2 * MINUTE,
      { liftedProviders: new Set() },
    );
    expect(stillOpen.circuits.get(key)?.status).toBe("open");
    expect(stillOpen.halfOpenedProviders.size).toBe(0);
  });
});
