import type { UsageProjectCost, UsageSummaryInput, UsageThreadCost } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeDayFormatter } from "./usageAggregation.ts";
import type { ModelRate } from "./usagePricing.ts";
import * as UsageService from "./UsageService.ts";

/** How many of the costliest threads the Usage page lists. */
export const USAGE_THREAD_LIMIT = 20;

const DAY_MS = 86_400_000;

/** One thread's turns on one model within one UTC hour, as the projection holds them. */
export interface ThreadCostRow {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly model: string | null;
  /** `YYYY-MM-DDTHH`, UTC. */
  readonly hour: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly turns: number;
}

/**
 * Prices the rows at list rates and keeps those inside the window: exact instants for an hourly
 * window, otherwise whole days in the client's time zone, the way the totals above are bucketed.
 */
export function threadCosts(
  rows: ReadonlyArray<ThreadCostRow>,
  input: UsageSummaryInput,
  rateOf: (model: string) => ModelRate | null,
): { readonly threads: UsageThreadCost[]; readonly projects: UsageProjectCost[] } {
  const toDay = makeDayFormatter(input.timeZone);
  const hourly =
    input.resolution === "hour" && input.sinceTime !== undefined && input.untilTime !== undefined
      ? { since: Date.parse(input.sinceTime), until: Date.parse(input.untilTime) }
      : null;
  const byThread = new Map<string, UsageThreadCost>();
  for (const row of rows) {
    const hourMs = Date.parse(`${row.hour}:00:00Z`);
    if (Number.isNaN(hourMs)) continue;
    const inWindow =
      hourly !== null
        ? hourMs >= hourly.since && hourMs < hourly.until
        : toDay(hourMs) >= input.sinceDay && toDay(hourMs) <= input.untilDay;
    const rate = row.model === null ? null : rateOf(row.model);
    if (!inWindow || rate === null) continue;
    const costUsd =
      Math.max(0, row.inputTokens - row.cachedInputTokens) * rate.inputCostPerToken +
      row.cachedInputTokens * rate.cacheReadCostPerToken +
      row.cacheCreationTokens * rate.cacheCreationCostPerToken +
      row.outputTokens * rate.outputCostPerToken;
    const previous = byThread.get(row.threadId);
    byThread.set(row.threadId, {
      threadId: row.threadId,
      projectId: row.projectId,
      title: row.title,
      costUsd: (previous?.costUsd ?? 0) + costUsd,
      turns: (previous?.turns ?? 0) + row.turns,
    });
  }
  const priced = [...byThread.values()]
    .map((thread) => ({ ...thread, costUsd: Math.round(thread.costUsd * 10_000) / 10_000 }))
    .filter((thread) => thread.costUsd > 0)
    .toSorted((a, b) => b.costUsd - a.costUsd);
  const byProject = new Map<string, UsageProjectCost>();
  for (const thread of priced) {
    const previous = byProject.get(thread.projectId);
    byProject.set(thread.projectId, {
      projectId: thread.projectId,
      costUsd: Math.round(((previous?.costUsd ?? 0) + thread.costUsd) * 10_000) / 10_000,
      threads: (previous?.threads ?? 0) + 1,
    });
  }
  return {
    threads: priced.slice(0, USAGE_THREAD_LIMIT),
    projects: [...byProject.values()].toSorted((a, b) => b.costUsd - a.costUsd),
  };
}

/**
 * The Usage page's summary, plus, when asked, what each thread and project cost in the window.
 * The cost is estimated from the token counts each turn reported, at the same list prices the
 * page uses; a turn whose model has no price is left out.
 */
export class ThreadCosts extends Context.Service<
  ThreadCosts,
  {
    readonly readSummary: UsageService.UsageService["Service"]["readSummary"];
  }
>()("t3/usage/ThreadCosts") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usage = yield* UsageService.UsageService;

  // Grouped by thread, model and UTC hour, so the window can be cut on local days afterwards.
  // A generous UTC range first: the client's day can start up to a day either side of UTC.
  const loadRows = (input: UsageSummaryInput) => {
    const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const lower = input.sinceTime ?? at(Date.parse(input.sinceDay) - DAY_MS);
    const upper = input.untilTime ?? at(Date.parse(input.untilDay) + 2 * DAY_MS);
    return sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly title: string;
      readonly model: string | null;
      readonly hour: string;
      readonly input_tokens: number;
      readonly cached_input_tokens: number;
      readonly cache_creation_tokens: number;
      readonly output_tokens: number;
      readonly turns: number;
    }>`
      SELECT
        turn.thread_id AS thread_id,
        thread.project_id AS project_id,
        thread.title AS title,
        COALESCE(
          json_extract(turn.payload_json, '$.answeringModel'),
          json_extract(run.payload_json, '$.modelSelection.model')
        ) AS model,
        substr(turn.completed_at, 1, 13) AS hour,
        SUM(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens'), 0))
          AS input_tokens,
        SUM(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.cachedInputTokens'), 0))
          AS cached_input_tokens,
        SUM(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.cacheCreationTokens'), 0))
          AS cache_creation_tokens,
        SUM(COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens'), 0))
          AS output_tokens,
        COUNT(*) AS turns
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = turn.thread_id
      LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
      WHERE turn.completed_at >= ${lower}
        AND turn.completed_at < ${upper}
        AND json_extract(turn.payload_json, '$.turnTokenUsage') IS NOT NULL
        AND thread.deleted_at IS NULL
      GROUP BY turn.thread_id, model, hour
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): ThreadCostRow => ({
          threadId: row.thread_id,
          projectId: row.project_id,
          title: row.title,
          model: row.model,
          hour: row.hour,
          inputTokens: Number(row.input_tokens),
          cachedInputTokens: Number(row.cached_input_tokens),
          cacheCreationTokens: Number(row.cache_creation_tokens),
          outputTokens: Number(row.output_tokens),
          turns: Number(row.turns),
        })),
      ),
    );
  };

  const readSummary: ThreadCosts["Service"]["readSummary"] = (input) =>
    input.includeThreads !== true
      ? usage.readSummary(input)
      : Effect.all(
          [
            usage.readSummary(input),
            Effect.all([loadRows(input), usage.modelRates]).pipe(
              Effect.map(([rows, rateOf]) => threadCosts(rows, input, rateOf)),
              // The page still shows its totals when this estimate cannot be read.
              Effect.tapError((cause) =>
                Effect.logWarning("Could not estimate thread costs", { cause }),
              ),
              Effect.option,
            ),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map(([summary, costs]) =>
            costs._tag === "Some" ? { ...summary, ...costs.value } : summary,
          ),
        );

  return ThreadCosts.of({ readSummary });
});

export const layer = Layer.effect(ThreadCosts, make);
