import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { RunId } from "@t3tools/contracts";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

describe("usageLimitRecoveryBannerItem", () => {
  it("renders a Check again action even when no reset time is available", () => {
    const onCheckAgain = vi.fn(async () => undefined);
    const item = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-1"),
      providerLabel: "Codex",
      failureMessage: "You've hit your usage limit.",
      resetAt: null,
      stoppedAt: "2026-12-15T19:00:00.000Z",
      snoozedUntil: null,
      recovery: null,
      accounts: [],
      onContinueOn: vi.fn(async () => undefined),
      onChange: vi.fn(async () => undefined),
      onCheckAgain,
    });

    expect(item.actions).not.toBeNull();
    const html = renderToStaticMarkup(<>{item.actions}</>);
    expect(html).toContain("Check again");
    expect(html).not.toContain("Resume at reset");
  });

  it("renders Check again alongside scheduled recovery actions when resetAt is in the future", () => {
    const item = usageLimitRecoveryBannerItem({
      runId: RunId.make("run-2"),
      providerLabel: "Codex",
      failureMessage: "You've hit your usage limit.",
      resetAt: "2026-12-15T23:00:00.000Z",
      stoppedAt: "2026-12-15T19:00:00.000Z",
      snoozedUntil: null,
      recovery: null,
      accounts: [],
      onContinueOn: vi.fn(async () => undefined),
      onChange: vi.fn(async () => undefined),
      onCheckAgain: vi.fn(async () => undefined),
    });

    const html = renderToStaticMarkup(<>{item.actions}</>);
    expect(html).toContain("Check again");
    expect(html).toContain("Resume at reset");
    expect(html).toContain("Snooze until reset");
  });
});
