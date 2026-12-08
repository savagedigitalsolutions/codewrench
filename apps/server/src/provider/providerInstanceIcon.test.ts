import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderInstanceIcon } from "./providerInstanceIcon.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const envWithBaseUrl = (url: string) => [
  { name: "ANTHROPIC_BASE_URL", value: url, sensitive: false },
];

describe("resolveProviderInstanceIcon", () => {
  it("always prefers an explicit icon override", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_openrouter"),
        displayName: "OpenRouter",
        icon: "deepseek",
        environment: envWithBaseUrl("https://openrouter.ai/api"),
      }),
    ).toBe("deepseek");

    expect(
      resolveProviderInstanceIcon({
        driver: codex,
        instanceId: ProviderInstanceId.make("codex"),
        icon: "local",
      }),
    ).toBe("local");
  });

  it("keeps the default Anthropic logo for standard Claude instances", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        displayName: "Claude 1",
      }),
    ).toBeUndefined();

    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_api"),
        displayName: "Anthropic API",
        environment: envWithBaseUrl("https://api.anthropic.com"),
      }),
    ).toBeUndefined();
  });

  it("infers OpenRouter from the endpoint hostname", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_openrouter"),
        displayName: "OpenRouter",
        environment: envWithBaseUrl("https://openrouter.ai/api"),
      }),
    ).toBe("openrouter");
  });

  it("infers DeepSeek from the endpoint hostname", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_ds"),
        displayName: "My Gateway",
        environment: envWithBaseUrl("https://api.deepseek.com/anthropic"),
      }),
    ).toBe("deepseek");
  });

  it("infers Qwen for local Qwen endpoints from display name or models", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_local_qwen"),
        displayName: "Local (Uncensored Qwen)",
        environment: envWithBaseUrl("http://127.0.0.1:4017"),
        models: [{ slug: "qwen38", name: "qwen38" }],
      }),
    ).toBe("qwen");

    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_lan"),
        displayName: "Home Box",
        environment: envWithBaseUrl("http://192.168.1.40:8080"),
        models: [{ slug: "qwen38" }],
      }),
    ).toBe("qwen");
  });

  it("falls back to local icon for private/local custom endpoints without a single brand", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_ollama"),
        displayName: "Local Ollama",
        environment: envWithBaseUrl("http://127.0.0.1:11434"),
        models: [{ slug: "llama3.3" }],
      }),
    ).toBe("local");
  });

  it("falls back to api icon for remote third-party gateways such as CheaperInference", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: claude,
        instanceId: ProviderInstanceId.make("claudeAgent_cheaperinference"),
        displayName: "CheaperInference",
        environment: envWithBaseUrl("https://api.cheaperinference.com"),
        models: [{ slug: "claude-sonnet-4-6" }, { slug: "gpt-5" }],
      }),
    ).toBe("api");
  });

  it("does not infer custom icons for non-claudeAgent drivers when icon is unset", () => {
    expect(
      resolveProviderInstanceIcon({
        driver: codex,
        instanceId: ProviderInstanceId.make("codex_local"),
        displayName: "Local Qwen",
      }),
    ).toBeUndefined();
  });
});
