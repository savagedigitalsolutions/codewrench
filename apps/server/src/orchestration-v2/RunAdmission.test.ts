import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  decideRunAdmission,
  DEFAULT_LOCAL_PROVIDER_MAX_CONCURRENT_RUNS,
  HOST_MEMORY_PRESSURE_HOLD_PERCENT,
  HOST_SWAP_ADMISSION_PERCENT,
  HOST_SWAP_HARD_CAP_PERCENT,
  hostMemoryUsedPercent,
  hostSwapUsedPercent,
  layer as runAdmissionLayer,
  resolveProviderMaxConcurrentRuns,
  RunAdmission,
  runHoldsSlot,
  shouldWriteHoldReason,
  STUCK_RUN_QUIET_MS,
} from "./RunAdmission.ts";
import { OrchestrationV2EventSinkLayerLive } from "./runtimeLayer.ts";

const base = {
  maxConcurrentRuns: 12,
  runningRuns: 0,
  waitingUserRuns: 0,
  userCreated: true,
  hostMemoryUsedPercent: 40,
} as const;

it("starts any number of runs when there is no slot cap and host memory/swap are healthy", () => {
  expect(
    decideRunAdmission({
      ...base,
      maxConcurrentRuns: null,
      runningRuns: 200,
      hostMemoryUsedPercent: 40,
      hostSwapUsedPercent: 25,
    }),
  ).toEqual({ admit: true });
});

it("still holds runs on high host memory or swap when there is no slot cap", () => {
  expect(
    decideRunAdmission({
      ...base,
      maxConcurrentRuns: null,
      runningRuns: 200,
      hostMemoryUsedPercent: 99,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: "Waiting for memory to free up (99% in use)",
  });
  expect(
    decideRunAdmission({
      ...base,
      maxConcurrentRuns: null,
      runningRuns: 2,
      hostMemoryUsedPercent: 40,
      hostSwapUsedPercent: HOST_SWAP_ADMISSION_PERCENT + 5,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: `Waiting for swap to free up (${HOST_SWAP_ADMISSION_PERCENT + 5}% in use)`,
  });
  // With nothing running, a single run always proceeds even under high swap/RAM pressure.
  expect(
    decideRunAdmission({
      ...base,
      maxConcurrentRuns: null,
      runningRuns: 0,
      hostMemoryUsedPercent: 99,
      hostSwapUsedPercent: 99,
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
  const agent = {
    ...base,
    userCreated: false,
    runningRuns: 10,
    occupied: { owner: 2, planner: 1, review: 0, background: 7 },
  };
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

it("admits runs above 80% swap below 95% when RAM is healthy (>= 12 GiB free and <= 85%), and holds otherwise", () => {
  const GiB = 1024 * 1024 * 1024;
  // At threshold: always admitted.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 60,
      hostMemoryAvailableBytes: 8 * GiB,
      hostSwapUsedPercent: HOST_SWAP_ADMISSION_PERCENT,
    }),
  ).toEqual({ admit: true });
  // Stale cold swap (81–94%) with healthy RAM headroom (>= 12 GiB free and <= 85% RAM): admitted.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 60,
      hostMemoryAvailableBytes: 24 * GiB,
      hostSwapUsedPercent: HOST_SWAP_ADMISSION_PERCENT + 6,
    }),
  ).toEqual({ admit: true });
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 85,
      hostMemoryAvailableBytes: 12 * GiB,
      hostSwapUsedPercent: HOST_SWAP_HARD_CAP_PERCENT - 1,
    }),
  ).toEqual({ admit: true });
  // Hard ceiling (>= 95% swap): always held even with plenty of free RAM.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 40,
      hostMemoryAvailableBytes: 64 * GiB,
      hostSwapUsedPercent: HOST_SWAP_HARD_CAP_PERCENT,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: `Waiting for swap to free up (${HOST_SWAP_HARD_CAP_PERCENT}% in use)`,
  });
  // RAM usage above 85% with high swap: held even if >= 12 GiB is available.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 86,
      hostMemoryAvailableBytes: 16 * GiB,
      hostSwapUsedPercent: HOST_SWAP_ADMISSION_PERCENT + 1,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: `Waiting for swap to free up (${HOST_SWAP_ADMISSION_PERCENT + 1}% in use)`,
  });
  // Less than 12 GiB RAM available with high swap: held.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 60,
      hostMemoryAvailableBytes: 11 * GiB,
      hostSwapUsedPercent: HOST_SWAP_ADMISSION_PERCENT + 1,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: `Waiting for swap to free up (${HOST_SWAP_ADMISSION_PERCENT + 1}% in use)`,
  });
  // Unknown available RAM with high swap: held conservatively.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 60,
      hostMemoryAvailableBytes: null,
      hostSwapUsedPercent: HOST_SWAP_ADMISSION_PERCENT + 1,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: `Waiting for swap to free up (${HOST_SWAP_ADMISSION_PERCENT + 1}% in use)`,
  });
  // Swap 98%, 80 GiB available, low memory pressure: start (cold swap, not active thrashing).
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 56,
      hostMemoryAvailableBytes: 80 * GiB,
      hostSwapUsedPercent: 98,
      hostMemoryPressureSomeAvg60: 1.5,
    }),
  ).toEqual({ admit: true });
  // Swap 98%, little available RAM even with low pressure: hold.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 60,
      hostMemoryAvailableBytes: 8 * GiB,
      hostSwapUsedPercent: 98,
      hostMemoryPressureSomeAvg60: 1.5,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: "Waiting for swap to free up (98% in use)",
  });
  // Swap 98%, RAM > 85% even with low pressure: hold.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 86,
      hostMemoryAvailableBytes: 24 * GiB,
      hostSwapUsedPercent: 98,
      hostMemoryPressureSomeAvg60: 1.5,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: "Waiting for swap to free up (98% in use)",
  });
  // Swap 98%, 80 GiB available, high memory pressure: hold.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 56,
      hostMemoryAvailableBytes: 80 * GiB,
      hostSwapUsedPercent: 98,
      hostMemoryPressureSomeAvg60: HOST_MEMORY_PRESSURE_HOLD_PERCENT,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: "Waiting for swap to free up (98% in use)",
  });
  // Swap 88% (below 95%), 80 GiB available, high memory pressure: hold.
  expect(
    decideRunAdmission({
      ...base,
      runningRuns: 2,
      hostMemoryUsedPercent: 56,
      hostMemoryAvailableBytes: 80 * GiB,
      hostSwapUsedPercent: 88,
      hostMemoryPressureSomeAvg60: HOST_MEMORY_PRESSURE_HOLD_PERCENT,
    }),
  ).toEqual({
    admit: false,
    kind: "memory",
    reason: "Waiting for swap to free up (88% in use)",
  });
});

it("reads host memory and swap as whole percentages in use", () => {
  expect(hostMemoryUsedPercent({ availableMemoryBytes: 25, totalMemoryBytes: 100 })).toBe(75);
  expect(hostMemoryUsedPercent({ availableMemoryBytes: 0, totalMemoryBytes: 0 })).toBeNull();
  expect(hostSwapUsedPercent({ availableSwapBytes: 20, totalSwapBytes: 100 })).toBe(80);
  expect(hostSwapUsedPercent({ availableSwapBytes: 0, totalSwapBytes: 0 })).toBeNull();
  expect(hostSwapUsedPercent({})).toBeNull();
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

it("admits runs above 85% memory when >= 12 GiB is available below 95%, and holds otherwise", () => {
  const GiB = 1024 * 1024 * 1024;
  const base = {
    maxConcurrentRuns: 4,
    runningRuns: 1,
    waitingUserRuns: 0,
    userCreated: false,
  };
  expect(
    decideRunAdmission({
      ...base,
      hostMemoryUsedPercent: 88,
      hostMemoryAvailableBytes: 16 * GiB,
    }),
  ).toEqual({ admit: true });
  expect(
    decideRunAdmission({
      ...base,
      hostMemoryUsedPercent: 94,
      hostMemoryAvailableBytes: 12 * GiB,
    }),
  ).toEqual({ admit: true });
  expect(
    decideRunAdmission({
      ...base,
      hostMemoryUsedPercent: 88,
      hostMemoryAvailableBytes: 11 * GiB,
    }).admit,
  ).toBe(false);
  expect(
    decideRunAdmission({
      ...base,
      hostMemoryUsedPercent: 95,
      hostMemoryAvailableBytes: 20 * GiB,
    }).admit,
  ).toBe(false);
  expect(
    decideRunAdmission({
      ...base,
      hostMemoryUsedPercent: 88,
      hostMemoryAvailableBytes: null,
    }).admit,
  ).toBe(false);
  expect(
    decideRunAdmission({
      ...base,
      hostMemoryUsedPercent: 88,
    }).admit,
  ).toBe(false);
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

const admissionQueryPlanLayer = runAdmissionLayer.pipe(
  Layer.provideMerge(OrchestrationV2EventSinkLayerLive),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(ServerSettings.layerTest({ maxConcurrentRuns: 1 })),
  Layer.provide(
    Layer.succeed(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: null,
        cpuCount: 4,
        availableMemoryBytes: 600,
        totalMemoryBytes: 1000,
      }),
    }),
  ),
  Layer.provideMerge(SqlitePersistenceMemory),
);

it.effect(
  "active-runs query uses orchestration_v2_projection_runs_recovery_idx instead of scanning orchestration_v2_projection_runs",
  () =>
    Effect.gen(function* () {
      const requestedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW));
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      const admission = yield* RunAdmission;
      const insertRun = (id: string, threadId: string, status: string, ordinal: number) =>
        sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES (${id}, ${threadId}, ${ordinal}, 'codex', 'codex', ${status}, ${requestedAt}, ${JSON.stringify({ startedAt: requestedAt })})`;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let index = 0; index < 200; index++) {
            yield* insertRun(`completed-${index}`, `thread-completed-${index}`, "completed", 1);
          }
          yield* insertRun("run-queued", "thread-queued", "queued", 1);
          yield* insertRun("run-preparing", "thread-preparing", "preparing", 1);
          yield* insertRun("run-waiting", "thread-waiting", "waiting", 1);
          yield* insertRun("run-failed", "thread-failed", "failed", 1);
          yield* insertRun("run-cancelled", "thread-cancelled", "cancelled", 1);
          yield* insertRun("run-busy", "thread-busy", "running", 1);
          yield* insertRun("run-starting", "thread-starting", "starting", 1);
        }),
      );

      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });

      const decision = yield* admission
        .check({
          threadId: ThreadId.make("thread-starting"),
          runId: RunId.make("run-starting"),
        })
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));

      expect(decision).toEqual({
        admit: false,
        kind: "slots",
        reason: "Waiting for a free slot (1 running)",
      });

      const activeRunsQuery = queries.find(([query]) =>
        query.includes("FROM orchestration_v2_projection_runs r"),
      );
      expect(activeRunsQuery).toBeDefined();

      const assertRecoveryIndexUsed = Effect.gen(function* () {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${activeRunsQuery![0]}`,
          activeRunsQuery![1],
        );
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain(
          "SEARCH r USING INDEX orchestration_v2_projection_runs_recovery_idx",
        );
        expect(details).toContain("orchestration_v2_projection_subagents_child_thread_idx");
        expect(details).not.toMatch(
          /\bSCAN (?:r|s|p|orchestration_v2_projection_runs|orchestration_v2_projection_subagents)\b/,
        );
      });

      // Check both without sqlite_stat1 (production default) and after ANALYZE.
      yield* assertRecoveryIndexUsed;
      yield* sql`ANALYZE`;
      yield* assertRecoveryIndexUsed;
    }).pipe(Effect.provide(admissionQueryPlanLayer)),
);

it("reserves only missing priority slots, preserves tiny caps and never overrides resource limits", () => {
  const busy = { ...base, maxConcurrentRuns: 16, runningRuns: 12, userCreated: false };
  expect(decideRunAdmission(busy).admit).toBe(false);
  expect(decideRunAdmission({ ...busy, runningRuns: 11 }).admit).toBe(true);
  for (const slotClass of ["planner", "review"] as const) {
    expect(decideRunAdmission({ ...busy, slotClass }).admit).toBe(true);
    expect(
      decideRunAdmission({
        ...busy,
        slotClass,
        runningRuns: 13,
        occupied: { owner: 0, planner: 0, review: 0, background: 12, [slotClass]: 1 },
      }).admit,
    ).toBe(false);
    expect(decideRunAdmission({ ...busy, slotClass, hostSwapUsedPercent: 99 }).admit).toBe(false);
  }
  expect(
    decideRunAdmission({
      ...busy,
      runningRuns: 15,
      occupied: { owner: 2, planner: 1, review: 1, background: 11 },
    }).admit,
  ).toBe(true);
  for (const cap of [1, 2, 3]) {
    expect(
      decideRunAdmission({ ...busy, maxConcurrentRuns: cap, runningRuns: cap - 1 }).admit,
    ).toBe(true);
  }
});

it("resolves default and explicit per-provider concurrency caps for local endpoints", () => {
  const providerInstances = {
    local: {
      driver: "claudeAgent",
      displayName: "Local (Qwen4)",
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4017", sensitive: false },
      ],
    },
    lan: {
      driver: "claudeAgent",
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: "http://192.168.1.50:8001", sensitive: false },
      ],
    },
    localCustom: {
      driver: "claudeAgent",
      maxConcurrentRuns: 8,
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4017", sensitive: false },
      ],
    },
    localUncapped: {
      driver: "claudeAgent",
      maxConcurrentRuns: null,
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4017", sensitive: false },
      ],
    },
    cloud: {
      driver: "claudeAgent",
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false },
      ],
    },
  } as const;

  expect(resolveProviderMaxConcurrentRuns("local", providerInstances as never)).toBe(
    DEFAULT_LOCAL_PROVIDER_MAX_CONCURRENT_RUNS,
  );
  expect(resolveProviderMaxConcurrentRuns("lan", providerInstances as never)).toBe(
    DEFAULT_LOCAL_PROVIDER_MAX_CONCURRENT_RUNS,
  );
  expect(resolveProviderMaxConcurrentRuns("localCustom", providerInstances as never)).toBe(8);
  expect(resolveProviderMaxConcurrentRuns("localUncapped", providerInstances as never)).toBeNull();
  expect(resolveProviderMaxConcurrentRuns("cloud", providerInstances as never)).toBeNull();
  expect(resolveProviderMaxConcurrentRuns("missing", providerInstances as never)).toBeNull();
});

it("enforces per-provider caps while reserving interactive slots over background runs", () => {
  const localCap = {
    ...base,
    maxConcurrentRuns: 24,
    runningRuns: 4,
    providerLabel: "Local (Qwen4)",
    providerMaxConcurrentRuns: 6,
    providerRunningRuns: 4,
    providerWaitingUserRuns: 0,
    providerOccupied: { owner: 0, planner: 0, review: 0, background: 4 },
  };
  // At 4/6 with 2 interactive slots reserved, a 5th background run waits while an owner run starts immediately.
  const bg = decideRunAdmission({ ...localCap, userCreated: false });
  expect(bg.admit).toBe(false);
  if (!bg.admit) expect(bg.reason).toContain("Local (Qwen4)");

  expect(decideRunAdmission({ ...localCap, userCreated: true }).admit).toBe(true);

  // At 6/6, even owner runs wait on the provider cap.
  const full = decideRunAdmission({ ...localCap, userCreated: true, providerRunningRuns: 6 });
  expect(full.admit).toBe(false);
  if (!full.admit) expect(full.reason).toContain("6/6");
});
