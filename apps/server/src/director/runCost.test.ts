import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type * as UsageService from "../usage/UsageService.ts";
import type { ModelRate } from "../usage/usagePricing.ts";
import { estimateRunCostUsd } from "./runCost.ts";

// $1 per million input tokens and $2 per million output tokens -> 1M in + 1M out = $3.
const pricedRate: ModelRate = {
  inputCostPerToken: 0.000_001,
  outputCostPerToken: 0.000_002,
  cacheReadCostPerToken: 0,
  cacheCreationCostPerToken: 0,
  fastMultiplier: 1,
};

const makeThreads = (run: {
  readonly id: string;
  readonly providerInstanceId?: string;
  readonly model?: string;
}) =>
  ({
    getThreadRecords: () =>
      Effect.succeed({
        runs: [
          {
            id: run.id,
            providerInstanceId: run.providerInstanceId,
            modelSelection: {
              ...(run.providerInstanceId === undefined
                ? {}
                : { instanceId: run.providerInstanceId }),
              model: run.model ?? "gpt-6.3-astra",
            },
          },
        ],
        attempts: [{ id: "att-1", runId: run.id }],
        providerTurns: [
          {
            runAttemptId: "att-1",
            answeringModel: run.model ?? "gpt-6.3-astra",
            turnTokenUsage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
          },
        ],
      }),
  }) as unknown as ThreadManagementService.ThreadManagementService["Service"];

const makeUsage = () =>
  Option.some({
    modelRates: Effect.succeed(() => pricedRate),
  } as unknown as UsageService.UsageService["Service"]);

const estimateWithSettings = (
  run: Parameters<typeof makeThreads>[0],
  settingsOverrides: Partial<ServerSettings>,
) =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    return yield* estimateRunCostUsd(
      makeThreads(run),
      makeUsage(),
      Option.some(settings),
    )("t-1" as ThreadId, run.id);
  }).pipe(Effect.provide(ServerSettingsService.layerTest(settingsOverrides)));

const claudeInstance = (
  id: string,
  baseUrl?: string,
): Record<ProviderInstanceId, ProviderInstanceConfig> => ({
  [ProviderInstanceId.make(id)]: {
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: id,
    ...(baseUrl === undefined
      ? {}
      : {
          environment: [{ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false }],
        }),
  },
});

const accountBilling = (
  id: string,
  billing: "free" | "paid" | "subscription",
): ServerSettings["autoPilotAccounts"] => ({
  [ProviderInstanceId.make(id)]: { billing, use: true },
});

describe("estimateRunCostUsd", () => {
  it.effect("returns 0 for subscription accounts (codex, claudeAgent, antigravity)", () =>
    Effect.gen(function* () {
      const codexUsd = yield* estimateWithSettings(
        { id: "run-codex", providerInstanceId: "codex" },
        {},
      );
      const claudeUsd = yield* estimateWithSettings(
        { id: "run-claude", providerInstanceId: "claude-2" },
        { providerInstances: claudeInstance("claude-2") },
      );
      const antigravityUsd = yield* estimateWithSettings(
        {
          id: "run-agy",
          providerInstanceId: "antigravity_rm",
          model: "gemini-4-neon",
        },
        {},
      );
      assert.strictEqual(codexUsd, 0);
      assert.strictEqual(claudeUsd, 0);
      assert.strictEqual(antigravityUsd, 0);
    }),
  );

  it.effect("returns 0 for free local endpoints", () =>
    Effect.gen(function* () {
      const usd = yield* estimateWithSettings(
        {
          id: "run-local",
          providerInstanceId: "local",
          model: "qwen4-35b-a3b-think",
        },
        { providerInstances: claudeInstance("local", "http://127.0.0.1:4017") },
      );
      assert.strictEqual(usd, 0);
    }),
  );

  it.effect("charges list-price token cost for paid remote custom endpoints", () =>
    Effect.gen(function* () {
      const usd = yield* estimateWithSettings(
        { id: "run-openrouter", providerInstanceId: "openrouter" },
        { providerInstances: claudeInstance("openrouter", "https://openrouter.ai/api") },
      );
      assert.strictEqual(usd, 3);
    }),
  );

  it.effect("respects explicit autoPilotAccounts billing overrides", () =>
    Effect.gen(function* () {
      const paidOverride = yield* estimateWithSettings(
        { id: "run-api", providerInstanceId: "anthropic-api" },
        {
          providerInstances: claudeInstance("anthropic-api", "https://api.anthropic.com"),
          autoPilotAccounts: accountBilling("anthropic-api", "paid"),
        },
      );
      const freeOverride = yield* estimateWithSettings(
        { id: "run-free-or", providerInstanceId: "openrouter" },
        {
          providerInstances: claudeInstance("openrouter", "https://openrouter.ai/api"),
          autoPilotAccounts: accountBilling("openrouter", "free"),
        },
      );
      assert.strictEqual(paidOverride, 3);
      assert.strictEqual(freeOverride, 0);
    }),
  );

  it.effect("falls back to list-price estimation when settings are omitted", () =>
    Effect.gen(function* () {
      const usd = yield* estimateRunCostUsd(makeThreads({ id: "run-no-settings" }), makeUsage())(
        "t-1" as ThreadId,
        "run-no-settings",
      );
      assert.strictEqual(usd, 3);
    }),
  );
});
