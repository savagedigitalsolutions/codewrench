import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  providerTextColorClassName,
  resolveProviderInstanceAcpRegistryIconUrl,
} from "./ProviderInstanceIcon";

describe("resolveProviderInstanceAcpRegistryIconUrl", () => {
  it("uses allowlisted catalog metadata and rejects untrusted overrides", () => {
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("acpRegistry"),
        agentId: "kilo",
        iconUrl: "https://cdn.agentclientprotocol.com/registry/icons/kilo.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/icons/kilo.svg");
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("acpRegistry"),
        agentId: "generic-agent",
        iconUrl: "https://example.com/not-official.svg",
      }),
    ).toBe("https://cdn.agentclientprotocol.com/registry/v1/latest/generic-agent.svg");
  });

  it("does not resolve registry icons for other provider drivers", () => {
    expect(
      resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: ProviderDriverKind.make("codex"),
        agentId: "kilo",
      }),
    ).toBeNull();
  });
});

describe("providerTextColorClassName", () => {
  it("uses the custom icon color instead of Anthropic orange when a custom icon is set", () => {
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    expect(providerTextColorClassName(claudeDriver)).toBe("text-[#d97757]");
    expect(providerTextColorClassName(claudeDriver, "qwen")).toBe("text-[#615CED]");
    expect(providerTextColorClassName(claudeDriver, "deepseek")).toBe("text-[#4D6BFE]");
    expect(providerTextColorClassName(claudeDriver, "openrouter")).toBe("text-foreground");
    expect(providerTextColorClassName(claudeDriver, "local")).toBe("text-foreground");
    expect(providerTextColorClassName(claudeDriver, "anthropic")).toBe("text-[#d97757]");
  });
});
