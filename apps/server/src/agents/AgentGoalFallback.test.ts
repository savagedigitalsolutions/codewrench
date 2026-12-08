import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import { fallbackSummary } from "./AgentGoalFallback.ts";

describe("fallbackSummary", () => {
  const run = {
    status: "failed",
    providerInstanceId: ProviderInstanceId.make("claude-2"),
  } as const;

  it("names the account and the reset time for a usage hold, and the class for other failures", () => {
    expect(
      fallbackSummary(run, {
        lastError: "You've hit your limit",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: "2026-11-23T00:00Z",
      }),
    ).toBe(
      "The goal turn did not run: claude-2 is on a usage hold until 2026-11-23T00:00Z, so no check-in was filed. Running it again on that account fails the same way until then.",
    );
    expect(
      fallbackSummary(run, { lastError: "socket hang up", lastErrorClass: "provider_error" }),
    ).toBe(
      "The goal turn ended as failed (provider error, on claude-2) without filing a check-in. Error: socket hang up",
    );
    expect(fallbackSummary({ ...run, status: "completed" }, null)).toBe(
      "The goal turn ended as completed without filing a check-in.",
    );
  });
});
