import { ProviderDriverKind, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { accountSettings } from "../routing/autoPilot.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import type * as UsageService from "../usage/UsageService.ts";

/**
 * Estimated marginal USD cost of one run from its provider turns' token counts and list prices.
 * Returns 0 when the run executed on a subscription plan or free local endpoint (only pay-per-token
 * `"paid"` accounts incur per-turn spend against the board's daily budget), or when there are no
 * rates or the run cannot be read: spend is a guard, never a reason to fail.
 */
export const estimateRunCostUsd =
  (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    usage: Option.Option<UsageService.UsageService["Service"]>,
    settings: Option.Option<ServerSettingsService["Service"]> = Option.none(),
  ) =>
  (threadId: ThreadId, runId: string) =>
    Effect.gen(function* () {
      if (Option.isNone(usage)) return 0;
      const records = yield* threads.getThreadRecords(threadId, [
        "runs",
        "attempts",
        "providerTurns",
      ]);
      const run = records.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) return 0;
      if (Option.isSome(settings)) {
        const currentSettings = yield* settings.value.getSettings;
        const instanceId = run.providerInstanceId ?? run.modelSelection.instanceId;
        if (instanceId !== undefined) {
          const instance = currentSettings.providerInstances[instanceId];
          const driver = instance?.driver ?? ProviderDriverKind.make(instanceId);
          const billing = accountSettings(
            { driver },
            instance,
            currentSettings.autoPilotAccounts[instanceId],
          ).billing;
          if (billing !== "paid") return 0;
        }
      }
      const rateOf = yield* usage.value.modelRates;
      const attempts = new Set(
        records.attempts.filter((attempt) => attempt.runId === runId).map((attempt) => attempt.id),
      );
      let total = 0;
      for (const turn of records.providerTurns) {
        if (turn.runAttemptId === null || !attempts.has(turn.runAttemptId)) continue;
        const tokens = turn.turnTokenUsage;
        const rate = rateOf(turn.answeringModel ?? run.modelSelection.model);
        if (tokens === undefined || rate === null) continue;
        const cached = tokens.cachedInputTokens ?? 0;
        total +=
          Math.max(0, (tokens.inputTokens ?? 0) - cached) * rate.inputCostPerToken +
          cached * rate.cacheReadCostPerToken +
          (tokens.cacheCreationTokens ?? 0) * rate.cacheCreationCostPerToken +
          (tokens.outputTokens ?? 0) * rate.outputCostPerToken;
      }
      return Math.round(total * 10_000) / 10_000;
    }).pipe(Effect.orElseSucceed(() => 0));
