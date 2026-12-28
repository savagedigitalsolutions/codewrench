import { describe, expect, it } from "@effect/vitest";

import {
  claudeResetTimeFromText,
  claudeRetryDelayMsFromText,
  isClaudeRouterCooldownText,
} from "./claudeLimitResetText.ts";

const at = (iso: string) => Date.parse(iso);

describe("claudeResetTimeFromText", () => {
  it("reads the 2026-10-27 session limit notice as that morning's 05:00 UTC", () => {
    expect(
      claudeResetTimeFromText(
        "You've hit your session limit · resets 5am (UTC)",
        at("2026-10-27T04:52:36Z"),
      ),
    ).toBe("2026-10-27T05:00:00.000Z");
  });

  it("rolls a passed wall-clock time to the next day", () => {
    expect(claudeResetTimeFromText("resets 5am (UTC)", at("2026-10-27T06:00:00Z"))).toBe(
      "2026-10-28T05:00:00.000Z",
    );
  });

  it("places minutes and a named zone", () => {
    // Australia/Sydney is UTC+11 in late October (daylight time).
    expect(
      claudeResetTimeFromText(
        "You've hit your session limit · resets 11:10am (Australia/Sydney)",
        at("2026-10-27T00:00:00Z"),
      ),
    ).toBe("2026-10-27T00:10:00.000Z");
  });

  it("places an explicit date", () => {
    expect(
      claudeResetTimeFromText(
        "You've hit your weekly limit · resets Oct 30, 9pm (America/New_York)",
        at("2026-10-27T05:00:00Z"),
      ),
    ).toBe("2026-10-31T01:00:00.000Z");
  });

  it("parses relative retry durations from LiteLLM and gateway cooldown messages", () => {
    expect(
      claudeResetTimeFromText(
        "No deployments available for selected model, Try again in 60 seconds. All deployments for selected model are in cooldown.",
        at("2026-12-10T19:32:52Z"),
      ),
    ).toBe("2026-12-10T19:33:52.000Z");
    expect(
      claudeResetTimeFromText("Rate limit exceeded. Retry after 30s.", at("2026-12-10T19:32:52Z")),
    ).toBe("2026-12-10T19:33:22.000Z");
    expect(
      claudeResetTimeFromText("Please try again in 2 minutes.", at("2026-12-10T19:32:52Z")),
    ).toBe("2026-12-10T19:34:52.000Z");
    expect(claudeResetTimeFromText("Retry-After: 45", at("2026-12-10T19:32:52Z"))).toBe(
      "2026-12-10T19:33:37.000Z",
    );
  });

  it("returns null for text without a reset or with an unknown zone or invalid delay", () => {
    expect(claudeResetTimeFromText("Claude API rate limit reached.", 0)).toBeNull();
    expect(claudeResetTimeFromText("resets 5am (Mars/Olympus)", 0)).toBeNull();
    expect(claudeRetryDelayMsFromText("Completed in 5 seconds.")).toBeNull();
    expect(claudeRetryDelayMsFromText("Try again in 0 seconds.")).toBeNull();
  });
});

describe("isClaudeRouterCooldownText", () => {
  it("detects LiteLLM deployment cooldown errors without matching subscription limit notices", () => {
    expect(
      isClaudeRouterCooldownText(
        "No deployments available for selected model, Try again in 60 seconds. All deployments for selected model are in cooldown.",
      ),
    ).toBe(true);
    expect(
      isClaudeRouterCooldownText("All deployments for the selected model are in cooldown."),
    ).toBe(true);
    expect(isClaudeRouterCooldownText("No deployments available for selected model.")).toBe(true);
    expect(
      isClaudeRouterCooldownText(
        "API Error: Request rejected (429) · litellm.RateLimitError: Deployment has all max_parallel_requests slots in use. Deployment model_group=qwen4-35b-a3b, id=abc already has max_parallel_requests=4 requests in flight. Raise max_parallel_requests (or the rpm/tpm it is derived from) for this deployment",
      ),
    ).toBe(true);
    expect(
      isClaudeRouterCooldownText(
        "Deployment model_group=local already has max_parallel_requests=2 requests in flight.",
      ),
    ).toBe(true);
    expect(isClaudeRouterCooldownText("You've hit your session limit · resets 5am (UTC)")).toBe(
      false,
    );
    expect(isClaudeRouterCooldownText("Claude API rate limit reached. Try again later.")).toBe(
      false,
    );
  });
});
