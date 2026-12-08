import type { UsageDay } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vite-plus/test";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ThreadCosts from "./ThreadCosts.ts";
import type { ModelRate } from "./usagePricing.ts";
import * as UsageService from "./UsageService.ts";

const rate: ModelRate = {
  inputCostPerToken: 0.000_003,
  outputCostPerToken: 0.000_015,
  cacheReadCostPerToken: 0.000_000_3,
  cacheCreationCostPerToken: 0.000_003_75,
  fastMultiplier: 1,
} as ModelRate;
const rateOf = (model: string) => (model === "priced" ? rate : null);

const row = (
  threadId: string,
  hour: string,
  overrides: Partial<ThreadCosts.ThreadCostRow> = {},
): ThreadCosts.ThreadCostRow => ({
  threadId,
  projectId: "project-a",
  title: `Title ${threadId}`,
  model: "priced",
  hour,
  inputTokens: 1_000_000,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  turns: 1,
  ...overrides,
});

describe("threadCosts", () => {
  const days = {
    sinceDay: "2026-11-09" as UsageDay,
    untilDay: "2026-11-09" as UsageDay,
    timeZone: "America/New_York",
  };

  it("prices each thread inside the client's days, costliest first, and totals projects", () => {
    const { threads, projects } = ThreadCosts.threadCosts(
      [
        // 2026-11-09 04:00Z is still 2026-11-08 in New York: outside the window.
        row("early", "2026-11-09T04"),
        row("a", "2026-11-09T15", { outputTokens: 100_000 }),
        row("a", "2026-11-10T03", { turns: 2 }),
        row("b", "2026-11-09T20", { projectId: "project-b", cachedInputTokens: 1_000_000 }),
        row("unpriced", "2026-11-09T15", { model: "mystery" }),
      ],
      days,
      rateOf,
    );
    expect(threads.map((thread) => [thread.threadId, thread.costUsd, thread.turns])).toEqual([
      ["a", 7.5, 3],
      ["b", 0.3, 1],
    ]);
    expect(projects).toEqual([
      { projectId: "project-a", costUsd: 7.5, threads: 1 },
      { projectId: "project-b", costUsd: 0.3, threads: 1 },
    ]);
  });

  it("cuts an hourly window on exact instants and keeps the costliest twenty", () => {
    const rows = Array.from({ length: 25 }, (_, index) =>
      row(`t${index}`, "2026-11-09T12", { inputTokens: (index + 1) * 1_000 }),
    );
    const { threads } = ThreadCosts.threadCosts(
      [...rows, row("late", "2026-11-09T13")],
      {
        ...days,
        resolution: "hour" as const,
        sinceTime: "2026-11-09T12:00:00.000Z",
        untilTime: "2026-11-09T13:00:00.000Z",
      },
      rateOf,
    );
    expect(threads).toHaveLength(ThreadCosts.USAGE_THREAD_LIMIT);
    expect(threads[0]?.threadId).toBe("t24");
    expect(threads.some((thread) => thread.threadId === "late")).toBe(false);
  });
});

const summaryLayer = ThreadCosts.layer.pipe(
  Layer.provideMerge(
    Layer.succeed(
      UsageService.UsageService,
      UsageService.UsageService.of({
        readSummary: (input) =>
          Effect.succeed({
            contractVersion: 6,
            readAt: "2026-11-10T00:00:00.000Z",
            timeZone: input.timeZone,
            sinceDay: input.sinceDay,
            untilDay: input.untilDay,
            buckets: [],
            sources: [],
            pricing: { status: "unavailable", source: "test", fetchedAt: null, knownModels: 0 },
            scanDurationMs: 0,
          }),
        refreshRates: Effect.die("unused"),
        modelRates: Effect.succeed(rateOf),
      }),
    ),
  ),
  Layer.provideMerge(Layer.fresh(SqlitePersistenceMemory)),
);

it.effect("reads each turn's tokens and the run's model when the turn names none", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const costs = yield* ThreadCosts.ThreadCosts;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, payload_json)
      VALUES ('thread-1', 'project-1', 'Checkout totals', 'codex', 'full-access', 'default',
        '2026-11-09T00:00:00.000Z', '2026-11-09T00:00:00.000Z', '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run-1', 'thread-1', 1, 'codex', 'completed', '2026-11-09T15:00:00.000Z',
        '{"modelSelection":{"model":"priced"}}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
       provider_thread_id, status, payload_json)
      VALUES ('attempt-1', 'thread-1', 'run-1', 1, 'node-1', 'codex', 'pt-1', 'completed', '{}')`;
    const turn = (id: string, ordinal: number, payload: string) =>
      sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
         status, started_at, completed_at, payload_json)
        VALUES (${id}, 'thread-1', 'pt-1', 'node-1', 'attempt-1', ${ordinal}, 'completed',
          '2026-11-09T15:00:00.000Z', '2026-11-09T15:30:00.000Z', ${payload})`;
    yield* turn("turn-1", 1, '{"turnTokenUsage":{"inputTokens":1000000,"outputTokens":0}}');
    yield* turn("turn-2", 2, '{"answeringModel":"mystery","turnTokenUsage":{"inputTokens":5}}');
    yield* turn("turn-3", 3, "{}");

    const input = {
      sinceDay: "2026-11-09" as UsageDay,
      untilDay: "2026-11-09" as UsageDay,
      timeZone: "UTC",
    };
    const plain = yield* costs.readSummary(input);
    assert.isUndefined(plain.threads);
    const summary = yield* costs.readSummary({ ...input, includeThreads: true });
    assert.deepEqual(summary.threads, [
      {
        threadId: "thread-1",
        projectId: "project-1",
        title: "Checkout totals",
        costUsd: 3,
        turns: 1,
      },
    ]);
    assert.deepEqual(summary.projects, [{ projectId: "project-1", costUsd: 3, threads: 1 }]);
  }).pipe(Effect.provide(summaryLayer)),
);
