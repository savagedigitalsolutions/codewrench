import { expect, it } from "vite-plus/test";
import {
  decideRunAdmission,
  hostMemoryUsedPercent,
  runHoldsSlot,
  shouldWriteHoldReason,
  STUCK_RUN_QUIET_MS,
} from "./RunAdmission.ts";

const base = {
  maxConcurrentRuns: 12,
  runningRuns: 0,
  waitingUserRuns: 0,
  userCreated: true,
  hostMemoryUsedPercent: 40,
} as const;

it("starts every run when there is no cap, whatever the load", () => {
  expect(
    decideRunAdmission({
      ...base,
      maxConcurrentRuns: null,
      runningRuns: 200,
      hostMemoryUsedPercent: 99,
    }),
  ).toEqual({ admit: true });
});

it("starts a run while a slot is free and holds it at the cap", () => {
  expect(decideRunAdmission({ ...base, runningRuns: 11 })).toEqual({ admit: true });
  expect(decideRunAdmission({ ...base, runningRuns: 12 })).toEqual({
    admit: false,
    kind: "slots",
    reason: "Waiting for a free slot (12 running)",
  });
});

it("holds new runs while host memory is above the threshold", () => {
  expect(decideRunAdmission({ ...base, runningRuns: 3, hostMemoryUsedPercent: 85 })).toEqual({
    admit: true,
  });
  expect(decideRunAdmission({ ...base, runningRuns: 3, hostMemoryUsedPercent: 86 })).toEqual({
    admit: false,
    kind: "memory",
    reason: "Waiting for memory to free up (86% in use)",
  });
  // Unknown memory never blocks, and neither does a full host with nothing running.
  expect(decideRunAdmission({ ...base, runningRuns: 3, hostMemoryUsedPercent: null })).toEqual({
    admit: true,
  });
  expect(decideRunAdmission({ ...base, runningRuns: 0, hostMemoryUsedPercent: 97 })).toEqual({
    admit: true,
  });
});

it("keeps free slots for the owner's waiting runs ahead of agent and schedule runs", () => {
  const agent = { ...base, userCreated: false, runningRuns: 10 };
  expect(decideRunAdmission({ ...agent, waitingUserRuns: 1 })).toEqual({ admit: true });
  expect(decideRunAdmission({ ...agent, waitingUserRuns: 2 })).toEqual({
    admit: false,
    kind: "owner-first",
    reason: "Waiting for a free slot (10 running, your own runs go first)",
  });
  // The owner's own run is not held behind other waiting runs of theirs.
  expect(decideRunAdmission({ ...base, runningRuns: 10, waitingUserRuns: 5 })).toEqual({
    admit: true,
  });
});

it("reads host memory as a whole percentage in use", () => {
  expect(hostMemoryUsedPercent({ availableMemoryBytes: 25, totalMemoryBytes: 100 })).toBe(75);
  expect(hostMemoryUsedPercent({ availableMemoryBytes: 0, totalMemoryBytes: 0 })).toBeNull();
});

const NOW = 1_800_000_000_000;
const working = {
  status: "running",
  held: false,
  awaitingUser: false,
  lastActivityAt: NOW - 60_000,
} as const;

it("counts a working run, and a starting run nobody is holding, as taking a slot", () => {
  expect(runHoldsSlot(working, NOW)).toBe(true);
  expect(runHoldsSlot({ ...working, status: "starting" }, NOW)).toBe(true);
  // With no sign of life on record at all, the run is assumed to be working.
  expect(runHoldsSlot({ ...working, lastActivityAt: null }, NOW)).toBe(true);
});

it("does not count a run the cap is holding", () => {
  expect(runHoldsSlot({ ...working, status: "starting", held: true }, NOW)).toBe(false);
  // A reason left over on a run that has since begun does not free its slot.
  expect(runHoldsSlot({ ...working, status: "running", held: true }, NOW)).toBe(true);
});

it("does not count a run waiting for the owner's answer or approval", () => {
  expect(runHoldsSlot({ ...working, awaitingUser: true }, NOW)).toBe(false);
});

it("stops counting a run only after it has been quiet for longer than the limit", () => {
  expect(runHoldsSlot({ ...working, lastActivityAt: NOW - STUCK_RUN_QUIET_MS }, NOW)).toBe(true);
  expect(runHoldsSlot({ ...working, lastActivityAt: NOW - STUCK_RUN_QUIET_MS - 1 }, NOW)).toBe(
    false,
  );
  expect(STUCK_RUN_QUIET_MS).toBe(2 * 60 * 60_000);
});

it("writes a held run's reason when it is new or of a new kind, and numbers once a minute", () => {
  const next = { kind: "slots", reason: "Waiting for a free slot (12 running)" } as const;
  expect(shouldWriteHoldReason({ shown: null, next, now: NOW })).toBe(true);
  expect(shouldWriteHoldReason({ shown: { ...next, at: NOW - 600_000 }, next, now: NOW })).toBe(
    false,
  );
  const fewer = { ...next, reason: "Waiting for a free slot (13 running)" };
  expect(
    shouldWriteHoldReason({ shown: { ...next, at: NOW - 15_000 }, next: fewer, now: NOW }),
  ).toBe(false);
  expect(
    shouldWriteHoldReason({ shown: { ...next, at: NOW - 60_000 }, next: fewer, now: NOW }),
  ).toBe(true);
  expect(
    shouldWriteHoldReason({
      shown: { ...next, at: NOW - 1_000 },
      next: { kind: "memory", reason: "Waiting for memory to free up (90% in use)" },
      now: NOW,
    }),
  ).toBe(true);
});
