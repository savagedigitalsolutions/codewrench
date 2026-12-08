import type { AutoPilotModelCheck } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ModelShares from "../provider/ModelShares.ts";
import { type Rate, turnCostUsd } from "./autoPilot.ts";
import type { BilledTurn, BilledWindow } from "./subscriptionAdvice.ts";

/**
 * What Auto-Pilot needs from a pay-per-token or local account: the prices its endpoint publishes,
 * whether each model passed a small tool-use check, and what paid turns have cost today.
 */
export class AutoPilotEndpoints extends Context.Service<
  AutoPilotEndpoints,
  {
    /** Per-token prices the account's endpoint publishes, by model slug. Empty when it publishes none. */
    readonly rates: (instanceId: string) => Effect.Effect<ReadonlyMap<string, Rate>>;
    /** Every stored check, keyed `instanceId model`. */
    readonly checks: Effect.Effect<ReadonlyMap<string, AutoPilotModelCheck>>;
    /** Sends one small tool-use request to the model and stores the result. Never fails. */
    readonly check: (instanceId: string, model: string) => Effect.Effect<AutoPilotModelCheck>;
    /**
     * One small text completion on a paid or local account's own endpoint, for judgments that must
     * answer in a few seconds. Null when the account has no endpoint or the request failed.
     */
    readonly complete: (input: {
      readonly instanceId: string;
      readonly model: string;
      readonly system: string;
      readonly user: string;
      readonly maxTokens: number;
    }) => Effect.Effect<Completion | null>;
    /**
     * What turns on these accounts cost since midnight New York time. `unpriced` counts turns on
     * a model with no known price, so the total is a floor rather than the whole truth.
     */
    readonly spentToday: (
      accounts: ReadonlyArray<{
        readonly instanceId: string;
        readonly rateOf: (model: string) => Rate | null;
      }>,
      scope?: SpendScope,
    ) => Effect.Effect<SpendReport>;
    /** What turns on these accounts cost since an instant, for the weekly summary. */
    readonly spentSinceUsd: (
      accounts: ReadonlyArray<{
        readonly instanceId: string;
        readonly rateOf: (model: string) => Rate | null;
      }>,
      sinceMs: number,
    ) => Effect.Effect<number>;
    /**
     * Each paid turn on these accounts since an instant, with its tokens, for the advisor. Null
     * when the read failed: a projection from a partial ledger would read as a cheaper month.
     */
    readonly billedSince: (
      accounts: ReadonlyArray<{
        readonly instanceId: string;
        readonly rateOf: (model: string) => Rate | null;
      }>,
      sinceMs: number,
    ) => Effect.Effect<BilledWindow | null>;
    /**
     * True the first time in seven days this notice is asked for, and records it; false after.
     * Failing storage says no, so a broken table cannot repeat the same advice on every read.
     */
    readonly claimAdviceNotice: (key: string, nowMs: number) => Effect.Effect<boolean>;
  }
>()("t3/routing/AutoPilotEndpoints") {}

/** What a completion said and the tokens it used, as the endpoint reported them. */
export interface Completion {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** The text and token counts of an Anthropic-style reply, or null when it has no text. */
export function readCompletion(body: unknown): Completion | null {
  const reply = body as {
    content?: unknown;
    usage?: { input_tokens?: unknown; output_tokens?: unknown };
  } | null;
  if (!Array.isArray(reply?.content)) return null;
  const text = reply.content
    .flatMap((part: { type?: unknown; text?: unknown }) =>
      part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("");
  if (!text) return null;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.ceil(value) : 0;
  return {
    text,
    inputTokens: count(reply.usage?.input_tokens),
    outputTokens: count(reply.usage?.output_tokens),
  };
}

export const checkKey = (instanceId: string, model: string) => `${instanceId} ${model}`;

/** What paid turns cost over a window, and whether any of them could not be priced. */
export interface SpendReport {
  readonly usd: number;
  /** Rows whose model has no published or listed price; their cost is not in `usd`. */
  readonly unpriced: number;
  /** The models those rows ran on, for the panel's explanation. */
  readonly unpricedModels: ReadonlyArray<string>;
}

/**
 * Whose turns count. `all` is every paid turn on the account; `unattended` is only those nobody
 * started by hand (a scheduled task, an agent's own send, a continuation), so the spending that
 * happens while nobody is watching can be capped on its own.
 */
export type SpendScope = "all" | "unattended";

/**
 * A spend total for comparison with a limit. One turn that could not be priced makes the total a
 * floor rather than the whole truth, so it reads as unknown (`Infinity`) and stops paid work
 * instead of counting as free: an unknown read as $0 is how a $5 limit became a $34 day.
 */
export const capSpendUsd = (spend: SpendReport): number =>
  spend.unpriced > 0 ? Number.POSITIVE_INFINITY : spend.usd;

const RATES_TTL_MS = 6 * 60 * 60_000;
const TIME_ZONE = "America/New_York";

const perToken = (value: unknown, scale = 1): number | null => {
  const number =
    typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(number) && number >= 0 ? number / scale : null;
};

/**
 * Reads a `/v1/models` list. OpenRouter publishes dollars per token (`prompt`, `completion`,
 * `input_cache_read`) with time-of-day overrides, of which the dearest is kept so the daily cap
 * errs high. CheaperInference publishes dollars per million (`input_per_million`, ...).
 */
export function parseModelRates(body: unknown): Map<string, Rate> {
  const rates = new Map<string, Rate>();
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return rates;
  for (const item of data) {
    const id = (item as { id?: unknown })?.id;
    const pricing = (item as { pricing?: Record<string, unknown> })?.pricing;
    if (typeof id !== "string" || !pricing || typeof pricing !== "object") continue;
    let rate: Rate | null = null;
    if ("input_per_million" in pricing) {
      const input = perToken(pricing.input_per_million, 1_000_000);
      const output = perToken(pricing.output_per_million, 1_000_000);
      if (input !== null && output !== null)
        rate = {
          input,
          output,
          cachedInput: perToken(pricing.cache_read_input_per_million, 1_000_000) ?? input,
        };
    } else {
      const sides = [
        pricing,
        ...(Array.isArray(pricing.overrides) ? pricing.overrides : []),
      ] as Array<Record<string, unknown>>;
      const max = (key: string) => {
        const values = sides.map((side) => perToken(side?.[key])).filter((v) => v !== null);
        return values.length ? Math.max(...values) : null;
      };
      const input = max("prompt");
      const output = max("completion");
      if (input !== null && output !== null)
        rate = { input, output, cachedInput: max("input_cache_read") ?? input };
    }
    if (rate) rates.set(id, rate);
  }
  return rates;
}

/** True when an Anthropic-style reply asked to run the offered tool with a path. */
export function isToolCall(body: unknown): boolean {
  const content = (body as { content?: unknown } | null)?.content;
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        part?.type === "tool_use" &&
        part?.name === "read_file" &&
        typeof part?.input?.path === "string",
    )
  );
}

/** Midnight in New York, as a UTC instant, for the day containing `now`. */
export function newYorkDayStart(now: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  // How far New York's wall clock is from UTC right now, then back to its midnight.
  const wall = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const offset = wall - Math.floor(now / 1000) * 1000;
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) - offset;
}

/** The next New York midnight after `now`: when the daily paid limits start again from zero. */
export function newYorkNextDayStart(now: number): number {
  // 36 hours past midnight is inside the next day whether today has 23, 24 or 25 hours.
  return newYorkDayStart(newYorkDayStart(now) + 36 * 3_600_000);
}

const CHECK_BODY = (model: string) => ({
  model,
  max_tokens: 400,
  tools: [
    {
      name: "read_file",
      description: "Read a file from the project.",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ],
  messages: [{ role: "user", content: "Use the read_file tool to read README.md." }],
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const client = yield* HttpClient.HttpClient;
  const shares = yield* ModelShares.ModelShares;
  const rateCache = yield* Ref.make(
    new Map<string, { readonly at: number; readonly rates: ReadonlyMap<string, Rate> }>(),
  );

  const rates = (instanceId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cached = (yield* Ref.get(rateCache)).get(instanceId);
      if (cached && now - cached.at < RATES_TTL_MS) return cached.rates;
      const endpoint = yield* shares.resolveEndpoint(instanceId);
      if (Option.isNone(endpoint)) return new Map<string, Rate>();
      const response = yield* client
        .execute(
          HttpClientRequest.get(`${endpoint.value.baseUrl}/v1/models`).pipe(
            HttpClientRequest.setHeaders(endpoint.value.headers),
          ),
        )
        .pipe(Effect.timeout("15 seconds"));
      const parsed =
        response.status === 200 ? parseModelRates(yield* response.json) : new Map<string, Rate>();
      // A failed read is remembered briefly too, so a down endpoint is not asked on every message.
      yield* Ref.update(rateCache, (map) =>
        new Map(map).set(instanceId, {
          at: parsed.size > 0 ? now : now - RATES_TTL_MS + 5 * 60_000,
          rates: parsed,
        }),
      );
      return parsed as ReadonlyMap<string, Rate>;
    }).pipe(Effect.catchCause(() => Effect.succeed(new Map<string, Rate>())));

  const checks = sql<{
    instance_id: string;
    model: string;
    passed: number;
    checked_at: string;
    detail: string | null;
  }>`SELECT instance_id, model, passed, checked_at, detail FROM workbench_autopilot_model_checks`.pipe(
    Effect.map(
      (rows) =>
        new Map(
          rows.map((row) => [
            checkKey(row.instance_id, row.model),
            {
              state: row.passed === 1 ? ("passed" as const) : ("failed" as const),
              checkedAt: row.checked_at,
              detail: row.detail,
            },
          ]),
        ) as ReadonlyMap<string, AutoPilotModelCheck>,
    ),
    Effect.catchCause(() => Effect.succeed(new Map<string, AutoPilotModelCheck>())),
  );

  const check = (instanceId: string, model: string) =>
    Effect.gen(function* () {
      const endpoint = yield* shares.resolveEndpoint(instanceId);
      const outcome: { passed: boolean; detail: string | null } = Option.isNone(endpoint)
        ? { passed: false, detail: "Only a Claude account on its own endpoint can be checked." }
        : yield* Effect.gen(function* () {
            const request = yield* HttpClientRequest.post(
              `${endpoint.value.baseUrl}/v1/messages`,
            ).pipe(
              HttpClientRequest.setHeaders({
                ...endpoint.value.headers,
                "anthropic-version": "2023-06-01",
              }),
              HttpClientRequest.bodyJson(CHECK_BODY(model)),
            );
            const response = yield* client.execute(request).pipe(Effect.timeout("60 seconds"));
            const body = yield* response.json.pipe(Effect.orElseSucceed(() => null));
            if (response.status !== 200) {
              const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
              return {
                passed: false,
                detail: `The endpoint answered ${response.status}${
                  typeof message === "string" ? `: ${message.slice(0, 160)}` : ""
                }.`,
              };
            }
            return isToolCall(body)
              ? { passed: true, detail: null }
              : {
                  passed: false,
                  detail: "The model answered without using the tool it was given.",
                };
          }).pipe(
            Effect.catchCause(() =>
              Effect.succeed({ passed: false, detail: "The endpoint could not be reached." }),
            ),
          );
      const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* sql`INSERT INTO workbench_autopilot_model_checks(instance_id, model, passed, checked_at, detail)
        VALUES (${instanceId}, ${model}, ${outcome.passed ? 1 : 0}, ${checkedAt}, ${outcome.detail})
        ON CONFLICT(instance_id, model) DO UPDATE SET passed=excluded.passed,
          checked_at=excluded.checked_at, detail=excluded.detail`.pipe(Effect.ignore);
      return {
        state: outcome.passed ? ("passed" as const) : ("failed" as const),
        checkedAt,
        detail: outcome.detail,
      };
    });

  const complete: AutoPilotEndpoints["Service"]["complete"] = (input) =>
    Effect.gen(function* () {
      const endpoint = yield* shares.resolveEndpoint(input.instanceId);
      if (Option.isNone(endpoint)) return null;
      const request = yield* HttpClientRequest.post(`${endpoint.value.baseUrl}/v1/messages`).pipe(
        HttpClientRequest.setHeaders({
          ...endpoint.value.headers,
          "anthropic-version": "2023-06-01",
        }),
        HttpClientRequest.bodyJson({
          model: input.model,
          max_tokens: input.maxTokens,
          temperature: 0,
          system: input.system,
          messages: [{ role: "user", content: input.user }],
        }),
      );
      const response = yield* client.execute(request).pipe(Effect.timeout("20 seconds"));
      if (response.status !== 200) return null;
      return readCompletion(yield* response.json);
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));

  /**
   * What paid turns cost since an instant. A model the endpoint publishes no price for is counted
   * as unknown rather than free: `rateOf` returning null for a model that actually ran means the
   * total is understated, and a cap that reads understated spend lets a wallet drain.
   */
  const spentSince = (
    accounts: ReadonlyArray<{
      readonly instanceId: string;
      readonly rateOf: (model: string) => Rate | null;
    }>,
    sinceMs: number,
    scope: SpendScope = "all",
  ): Effect.Effect<SpendReport> =>
    Effect.gen(function* () {
      if (accounts.length === 0) return { usd: 0, unpriced: 0, unpricedModels: [] };
      const since = DateTime.formatIso(DateTime.makeUnsafe(sinceMs));
      const ids = accounts.map((account) => account.instanceId);
      const rows = yield* sql<{
        instance_id: string;
        model: string;
        input: number | null;
        cached: number | null;
        output: number | null;
      }>`SELECT json_extract(r.payload_json,'$.modelSelection.instanceId') AS instance_id,
          json_extract(r.payload_json,'$.modelSelection.model') AS model,
          json_extract(t.payload_json,'$.turnTokenUsage.inputTokens') AS input,
          json_extract(t.payload_json,'$.turnTokenUsage.cachedInputTokens') AS cached,
          json_extract(t.payload_json,'$.turnTokenUsage.outputTokens') AS output
        FROM orchestration_v2_projection_provider_turns t
        JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
        JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
        ${
          scope === "unattended"
            ? sql`LEFT JOIN orchestration_v2_projection_messages m
          ON m.message_id = json_extract(r.payload_json,'$.userMessageId')`
            : sql``
        }
        WHERE COALESCE(t.completed_at, t.started_at) >= ${since}
          AND a.provider_instance_id IN ${sql.in(ids)}
          AND json_extract(r.payload_json,'$.modelSelection.instanceId') IN ${sql.in(ids)}
          ${
            scope === "unattended"
              ? // A message the person typed is theirs even when Auto-Pilot chose the account;
                // everything else (a schedule, an agent's send, a continuation) is not.
                sql`AND COALESCE(json_extract(m.payload_json,'$.createdBy'), 'user') <> 'user'`
              : sql``
          }`;
      let total = 0;
      const unpricedModels = new Set<string>();
      let unpriced = 0;
      for (const row of rows) {
        const rate = accounts
          .find((account) => account.instanceId === row.instance_id)
          ?.rateOf(row.model);
        if (!rate) {
          unpriced += 1;
          unpricedModels.add(row.model ?? "unknown");
          continue;
        }
        total += turnCostUsd(rate, {
          input: row.input ?? 0,
          cached: row.cached ?? 0,
          output: row.output ?? 0,
        });
      }
      return { usd: total, unpriced, unpricedModels: [...unpricedModels] };
      // A failed read is unknown spend, which stops paid picks rather than letting them run past
      // the cap: `Infinity` is above any limit.
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed({ usd: Number.POSITIVE_INFINITY, unpriced: 0, unpricedModels: [] }),
      ),
    );

  const spentSinceUsd = (
    accounts: ReadonlyArray<{
      readonly instanceId: string;
      readonly rateOf: (model: string) => Rate | null;
    }>,
    sinceMs: number,
  ) => spentSince(accounts, sinceMs).pipe(Effect.map((spend) => spend.usd));

  const spentToday = (
    accounts: ReadonlyArray<{
      readonly instanceId: string;
      readonly rateOf: (model: string) => Rate | null;
    }>,
    scope: SpendScope = "all",
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => spentSince(accounts, newYorkDayStart(now), scope)),
    );

  /** The same turns as `spentSince`, one row each, so the advisor can show where they went. */
  const billedSince = (
    accounts: ReadonlyArray<{
      readonly instanceId: string;
      readonly rateOf: (model: string) => Rate | null;
    }>,
    sinceMs: number,
  ): Effect.Effect<BilledWindow | null> =>
    Effect.gen(function* () {
      if (accounts.length === 0) return { turns: [], unpricedTurns: 0 };
      const since = DateTime.formatIso(DateTime.makeUnsafe(sinceMs));
      const ids = accounts.map((account) => account.instanceId);
      const rows = yield* sql<{
        at: string;
        instance_id: string;
        model: string | null;
        input: number | null;
        cached: number | null;
        output: number | null;
      }>`SELECT COALESCE(t.completed_at, t.started_at) AS at,
          json_extract(r.payload_json,'$.modelSelection.instanceId') AS instance_id,
          json_extract(r.payload_json,'$.modelSelection.model') AS model,
          json_extract(t.payload_json,'$.turnTokenUsage.inputTokens') AS input,
          json_extract(t.payload_json,'$.turnTokenUsage.cachedInputTokens') AS cached,
          json_extract(t.payload_json,'$.turnTokenUsage.outputTokens') AS output
        FROM orchestration_v2_projection_provider_turns t
        JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
        JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
        WHERE COALESCE(t.completed_at, t.started_at) >= ${since}
          AND a.provider_instance_id IN ${sql.in(ids)}
          AND json_extract(r.payload_json,'$.modelSelection.instanceId') IN ${sql.in(ids)}`;
      const turns: BilledTurn[] = [];
      let unpricedTurns = 0;
      for (const row of rows) {
        const rate = accounts
          .find((account) => account.instanceId === row.instance_id)
          ?.rateOf(row.model ?? "");
        if (!rate) {
          unpricedTurns += 1;
          continue;
        }
        const input = row.input ?? 0;
        const cached = row.cached ?? 0;
        const output = row.output ?? 0;
        turns.push({
          at: Date.parse(row.at),
          instanceId: row.instance_id,
          usd: turnCostUsd(rate, { input, cached, output }),
          inputTokens: input,
          cachedTokens: cached,
          outputTokens: output,
        });
      }
      return { turns, unpricedTurns };
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));

  const CLAIM_WINDOW_MS = 7 * 24 * 60 * 60_000;
  const claimAdviceNotice = (key: string, nowMs: number) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ shown_at: string }>`
        SELECT shown_at FROM workbench_autopilot_advice WHERE notice_key = ${key}`;
      const last = rows[0] ? Date.parse(rows[0].shown_at) : Number.NaN;
      if (Number.isFinite(last) && nowMs - last < CLAIM_WINDOW_MS) return false;
      yield* sql`INSERT INTO workbench_autopilot_advice(notice_key, shown_at)
        VALUES (${key}, ${DateTime.formatIso(DateTime.makeUnsafe(nowMs))})
        ON CONFLICT(notice_key) DO UPDATE SET shown_at=excluded.shown_at`;
      return true;
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));

  return AutoPilotEndpoints.of({
    rates,
    checks,
    check,
    complete,
    spentToday,
    spentSinceUsd,
    billedSince,
    claimAdviceNotice,
  });
});

export const layer = Layer.effect(AutoPilotEndpoints, make);
