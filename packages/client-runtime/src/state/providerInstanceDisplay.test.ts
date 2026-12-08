import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeProviderAccentColor,
  normalizeProviderInstanceIcon,
  providerInstanceInitials,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "./providerInstanceDisplay.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const acpRegistry = ProviderDriverKind.make("acpRegistry");

describe("resolveProviderInstanceDisplayName", () => {
  it("keeps a snapshot name that differs from the brand label", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("codex"),
        driver: codex,
        displayName: "Work",
      }),
    ).toBe("Work");
  });

  it("humanizes a custom instance id when the snapshot only carries the brand label", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("codex_personal"),
        driver: codex,
        displayName: "Codex",
      }),
    ).toBe("Codex Personal");
  });

  it("uses the account label for the default instance", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("codex"),
        driver: codex,
      }),
    ).toBe("ChatGPT");
  });
});

describe("providerInstanceInitials", () => {
  it("takes the first two characters of a single word", () => {
    expect(providerInstanceInitials("Codex")).toBe("CO");
  });

  it("takes the first character of each of the first two words", () => {
    expect(providerInstanceInitials("Codex Personal")).toBe("CP");
  });

  it("strips leading wrapper punctuation such as parentheses", () => {
    expect(providerInstanceInitials("Local (Uncensored Qwen)")).toBe("LU");
  });

  it("ignores words past the first two", () => {
    expect(providerInstanceInitials("Codex Personal Backup Account")).toBe("CP");
  });

  it("returns an empty string for an empty label", () => {
    expect(providerInstanceInitials("")).toBe("");
  });

  it("keeps an emoji whole instead of splitting its surrogate pair", () => {
    expect(providerInstanceInitials("😀 Work")).toBe("😀W");
    expect(providerInstanceInitials("😀")).toBe("😀");
  });
});

describe("normalizeProviderAccentColor", () => {
  it("accepts a lowercase hex color", () => {
    expect(normalizeProviderAccentColor("#ff8800")).toBe("#ff8800");
  });

  it("accepts an uppercase hex color", () => {
    expect(normalizeProviderAccentColor("#FF8800")).toBe("#FF8800");
  });

  it("rejects a non-hex value", () => {
    expect(normalizeProviderAccentColor("blue")).toBeUndefined();
  });

  it("rejects a short hex value", () => {
    expect(normalizeProviderAccentColor("#fff")).toBeUndefined();
  });

  it("treats undefined and blank as unset", () => {
    expect(normalizeProviderAccentColor(undefined)).toBeUndefined();
    expect(normalizeProviderAccentColor("   ")).toBeUndefined();
  });
});

describe("normalizeProviderInstanceIcon", () => {
  it("accepts known built-in icon ids case-insensitively", () => {
    expect(normalizeProviderInstanceIcon("qwen")).toBe("qwen");
    expect(normalizeProviderInstanceIcon(" OpenRouter ")).toBe("openrouter");
    expect(normalizeProviderInstanceIcon("LOCAL")).toBe("local");
  });

  it("rejects unknown or empty icon ids", () => {
    expect(normalizeProviderInstanceIcon("unknown-brand")).toBeUndefined();
    expect(normalizeProviderInstanceIcon("")).toBeUndefined();
    expect(normalizeProviderInstanceIcon(undefined)).toBeUndefined();
  });
});

describe("shouldShowInstanceBadge", () => {
  it("hides badges for distinct ACP agents sharing the registry driver", () => {
    const mistral = { driverKind: acpRegistry, acpRegistryAgentId: "mistral-vibe" };
    const devin = { driverKind: acpRegistry, acpRegistryAgentId: "devin" };
    expect(shouldShowInstanceBadge(mistral, [mistral, devin])).toBe(false);
    expect(shouldShowInstanceBadge(devin, [mistral, devin])).toBe(false);
  });

  it("shows badges for multiple instances of the same ACP agent", () => {
    const first = { driverKind: acpRegistry, acpRegistryAgentId: "mistral-vibe" };
    const second = { ...first };
    expect(shouldShowInstanceBadge(first, [first, second])).toBe(true);
  });

  it("keeps an explicit accent on a single ACP agent", () => {
    const entry = {
      driverKind: acpRegistry,
      acpRegistryAgentId: "mistral-vibe",
      accentColor: "#ff8800",
    };
    expect(shouldShowInstanceBadge(entry, [entry])).toBe(true);
  });

  it("distinguishes registry instances whose agent identity is unavailable", () => {
    const entry = { driverKind: acpRegistry };
    expect(shouldShowInstanceBadge(entry, [entry, { ...entry }])).toBe(true);
  });

  it("hides badges when claudeAgent instances have distinct custom icons", () => {
    const claude1 = { driverKind: claude };
    const claude2 = { driverKind: claude };
    const qwen = { driverKind: claude, icon: "qwen" };
    const openrouter = { driverKind: claude, icon: "openrouter" };
    const all = [claude1, claude2, qwen, openrouter];

    expect(shouldShowInstanceBadge(claude1, all)).toBe(true);
    expect(shouldShowInstanceBadge(claude2, all)).toBe(true);
    expect(shouldShowInstanceBadge(qwen, all)).toBe(false);
    expect(shouldShowInstanceBadge(openrouter, all)).toBe(false);
  });

  it("shows badges when two instances share the same custom icon", () => {
    const qwenA = { driverKind: claude, icon: "qwen" };
    const qwenB = { driverKind: claude, icon: "qwen" };
    expect(shouldShowInstanceBadge(qwenA, [qwenA, qwenB])).toBe(true);
  });

  it("treats explicit anthropic icon on claudeAgent as matching default claudeAgent", () => {
    const defaultClaude = { driverKind: claude };
    const explicitAnthropic = { driverKind: claude, icon: "anthropic" };
    expect(shouldShowInstanceBadge(defaultClaude, [defaultClaude, explicitAnthropic])).toBe(true);
    expect(shouldShowInstanceBadge(explicitAnthropic, [defaultClaude, explicitAnthropic])).toBe(
      true,
    );
  });

  it("hides redundant initials badge when monogram icon is already selected without an accent", () => {
    const first = { driverKind: claude, icon: "monogram" };
    const second = { driverKind: claude, icon: "monogram" };
    expect(shouldShowInstanceBadge(first, [first, second])).toBe(false);
  });

  it("shows the badge when the entry has an accent color", () => {
    const entry = { driverKind: codex, accentColor: "#ff8800" };
    expect(shouldShowInstanceBadge(entry, [entry])).toBe(true);
  });

  it("shows the badge when two entries share a driver, even without an accent", () => {
    const first = { driverKind: codex, accentColor: undefined };
    const second = { driverKind: codex, accentColor: undefined };
    expect(shouldShowInstanceBadge(first, [first, second])).toBe(true);
  });

  it("hides the badge for a single instance of a driver with no accent", () => {
    const entry = { driverKind: codex, accentColor: undefined };
    const other = { driverKind: claude, accentColor: undefined };
    expect(shouldShowInstanceBadge(entry, [entry, other])).toBe(false);
  });
});
