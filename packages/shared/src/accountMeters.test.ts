import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountLabel,
  accountMeter,
  hasRoom,
  isOverRebalanceLine,
  isMeteredAccount,
  isTrackedElsewhere,
  meterLabel,
  meterTone,
} from "./accountMeters.ts";

const NOW = Date.parse("2026-11-21T00:00:00Z");
const RESET = "2026-11-24T00:00:00Z";

function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", type: "max" },
    checkedAt: "2026-11-21T00:00:00Z",
    models: [{ slug: "claude-fable-5-2", name: "Fable 5.2", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as ServerProvider;
}

it("uses the same subscription names for meters and items", () => {
  expect(["claudeAgent", "claude-2", "codex", "custom"].map((id) => accountLabel(id))).toEqual([
    "Claude 1",
    "Claude 2",
    "ChatGPT",
    "custom",
  ]);
});

describe("accountMeter", () => {
  it("reads the account-wide weekly window and ignores a model's own allowance", () => {
    const meter = accountMeter(
      provider({
        usageLimits: {
          checkedAt: "2026-11-21T00:00:00Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 84.4,
              resetsAt: RESET,
            },
            { id: "seven_day_fable", kind: "weekly", label: "Fable", usedPercent: 99 },
          ],
        },
      }),
      NOW,
    );
    expect(meter).toMatchObject({
      name: "Claude 1",
      family: "claude",
      usedPercent: 84,
      resetsAt: RESET,
      lockedOut: false,
      tone: "warn",
    });
  });

  it("is unknown when no weekly number has been reported", () => {
    const meter = accountMeter(
      provider({ driver: ProviderDriverKind.make("codex"), displayName: "Codex" }),
      NOW,
    );
    expect(meter).toMatchObject({ family: "chatgpt", usedPercent: null, tone: "unknown" });
    expect(meter && hasRoom(meter)).toBe(false);
  });

  it("is red when a session window is used up, even with weekly room", () => {
    const meter = accountMeter(
      provider({
        usageLimits: {
          checkedAt: "2026-11-21T00:00:00Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 100 },
            { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt: RESET },
          ],
        },
      }),
      NOW,
    );
    expect(meter).toMatchObject({ usedPercent: 20, lockedOut: true, tone: "critical" });
  });

  it("ignores a window whose reset has already passed", () => {
    const meter = accountMeter(
      provider({
        usageLimits: {
          checkedAt: "2026-11-14T00:00:00Z",
          windows: [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: "2026-11-20T00:00:00Z",
            },
          ],
        },
      }),
      NOW,
    );
    expect(meter).toMatchObject({ usedPercent: null, lockedOut: false, tone: "unknown" });
  });

  it("meters Antigravity subscription accounts using their worst weekly window", () => {
    const meter = accountMeter(
      provider({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        displayName: "Antigravity",
        auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Pro" },
        usageLimits: {
          checkedAt: "2026-11-21T00:00:00Z",
          windows: [
            { id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 40 },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini · Weekly",
              usedPercent: 82,
              resetsAt: RESET,
            },
            { id: "3p-weekly", kind: "weekly", label: "Claude & GPT · Weekly", usedPercent: 15 },
          ],
        },
      }),
      NOW,
    );
    expect(meter).toMatchObject({
      name: "Antigravity",
      family: "antigravity",
      usedPercent: 82,
      resetsAt: RESET,
      lockedOut: false,
      tone: "warn",
    });
  });

  it("scopes Antigravity quota windows by model bucket (gemini vs 3p) without cross-bucket lockouts", () => {
    const agy = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Ultra" },
      usageLimits: {
        checkedAt: "2026-11-21T00:00:00Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 0 },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 10,
            resetsAt: RESET,
          },
          { id: "3p-5h", kind: "session", label: "Claude & GPT · 5h", usedPercent: 100 },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT · Weekly",
            usedPercent: 95,
            resetsAt: RESET,
          },
        ],
      },
    });

    // Exhausted 3P bucket must NOT lock out or over-meter Gemini models.
    const geminiMeter = accountMeter(agy, NOW, "gemini-4-neon")!;
    expect(geminiMeter).toMatchObject({
      usedPercent: 10,
      lockedOut: false,
      tone: "normal",
    });
    expect(hasRoom(geminiMeter)).toBe(true);
    expect(isOverRebalanceLine(geminiMeter)).toBe(false);

    // 3P models on the same account DO see the 3P lockout.
    const thirdPartyMeter = accountMeter(agy, NOW, "claude-opus-4-6-thinking")!;
    expect(thirdPartyMeter).toMatchObject({
      usedPercent: 95,
      lockedOut: true,
      tone: "critical",
    });
    expect(hasRoom(thirdPartyMeter)).toBe(false);
    expect(isOverRebalanceLine(thirdPartyMeter)).toBe(true);

    // Without a model argument, exhausting only 3P does not mark the whole account locked out
    // because the Gemini bucket still has capacity.
    const overview = accountMeter(agy, NOW)!;
    expect(overview.lockedOut).toBe(false);

    // If BOTH buckets are exhausted, the whole account is locked out.
    const allExhausted = provider({
      ...agy,
      usageLimits: {
        checkedAt: "2026-11-21T00:00:00Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini · 5h", usedPercent: 100 },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 10,
            resetsAt: RESET,
          },
          { id: "3p-5h", kind: "session", label: "Claude & GPT · 5h", usedPercent: 100 },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT · Weekly",
            usedPercent: 95,
            resetsAt: RESET,
          },
        ],
      },
    });
    expect(accountMeter(allExhausted, NOW)?.lockedOut).toBe(true);
  });
});

describe("meterTone", () => {
  it("turns amber at 80 and red at 95", () => {
    expect(meterTone(79, false)).toBe("normal");
    expect(meterTone(80, false)).toBe("warn");
    expect(meterTone(95, false)).toBe("critical");
  });
});

describe("isMeteredAccount", () => {
  it("leaves out API keys, unsupported accounts and other drivers", () => {
    expect(isMeteredAccount(provider())).toBe(true);
    expect(
      isMeteredAccount(
        provider({
          driver: ProviderDriverKind.make("antigravity"),
          auth: { status: "authenticated", type: "oauth-personal" },
        }),
      ),
    ).toBe(true);
    for (const type of ["gemini-api-key", "agent-platform", "oauth-business"]) {
      expect(
        isMeteredAccount(
          provider({
            driver: ProviderDriverKind.make("antigravity"),
            auth: { status: "authenticated", type },
          }),
        ),
      ).toBe(false);
    }
    expect(isMeteredAccount(provider({ auth: { status: "authenticated", type: "apiKey" } }))).toBe(
      false,
    );
    expect(
      isMeteredAccount(
        provider({
          usageLimits: { checkedAt: "x", windows: [], unavailable: { reason: "unsupported" } },
        }),
      ),
    ).toBe(false);
    expect(isMeteredAccount(provider({ driver: ProviderDriverKind.make("cursor") }))).toBe(false);
    expect(isMeteredAccount(provider({ enabled: false }))).toBe(false);
  });
});

describe("a ChatGPT plan shared with Codex", () => {
  const shared = provider({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT" },
    usageLimits: {
      checkedAt: "2026-11-21T00:00:00Z",
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
    },
  });

  it("is listed with where its use is shown, named for Codex, and never counts as room", () => {
    expect(isMeteredAccount(shared)).toBe(false);
    expect(isTrackedElsewhere(shared)).toBe(true);
    const meter = accountMeter(shared, NOW)!;
    expect(meter.trackedElsewhere).toEqual({
      label: "ChatGPT usage",
      url: "https://chatgpt.com/#settings/Usage",
    });
    expect(meterLabel(meter)).toBe("ChatGPT (Codex)");
    expect(hasRoom(meter)).toBe(false);
  });

  it("keeps the Claude names and a name that already says Codex", () => {
    expect(meterLabel({ name: "Claude 2", family: "claude" })).toBe("Claude 2");
    expect(meterLabel({ name: "Codex Personal", family: "chatgpt" })).toBe("Codex Personal");
  });

  it("is not listed when signed out or switched off", () => {
    expect(isTrackedElsewhere({ ...shared, enabled: false })).toBe(false);
    expect(isTrackedElsewhere({ ...shared, auth: { status: "unauthenticated" } })).toBe(false);
  });
});
