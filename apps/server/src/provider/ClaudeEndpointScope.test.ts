import { describe, expect, it } from "vite-plus/test";

import {
  claudeEndpointBillsAutoMode,
  claudeInstanceListsOnlyCustomModels,
  claudeUsesCustomEndpoint,
  isCustomOnlyClaudeModelList,
} from "./ClaudeEndpointScope.ts";

const custom = ["qwen38", "qwen38-think"];

describe("claudeUsesCustomEndpoint", () => {
  it("treats unset, blank, invalid, and Anthropic's own host as the default endpoint", () => {
    expect(claudeUsesCustomEndpoint({})).toBe(false);
    expect(claudeUsesCustomEndpoint({ ANTHROPIC_BASE_URL: "  " })).toBe(false);
    expect(claudeUsesCustomEndpoint({ ANTHROPIC_BASE_URL: "not a url" })).toBe(false);
    expect(claudeUsesCustomEndpoint({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toBe(
      false,
    );
    expect(claudeUsesCustomEndpoint({ ANTHROPIC_BASE_URL: "https://API.Anthropic.com/v1" })).toBe(
      false,
    );
  });

  it("detects a gateway on another host or port", () => {
    expect(claudeUsesCustomEndpoint({ ANTHROPIC_BASE_URL: "http://127.0.0.1:4017" })).toBe(true);
    expect(claudeUsesCustomEndpoint({ ANTHROPIC_BASE_URL: "https://llm.example.com" })).toBe(true);
  });
});

describe("claudeEndpointBillsAutoMode", () => {
  it("bills auto mode on a gateway that is neither Anthropic nor this machine", () => {
    expect(
      claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "https://api.cheaperinference.com" }),
    ).toBe(true);
    expect(claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "https://llm.example.com" })).toBe(
      true,
    );
  });

  it("leaves an unparseable or blank endpoint to the default, as the custom-endpoint check does", () => {
    expect(claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "not a url" })).toBe(false);
  });

  it("leaves Anthropic's own endpoint and a local one alone", () => {
    expect(claudeEndpointBillsAutoMode({})).toBe(false);
    expect(claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "  " })).toBe(false);
    expect(claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toBe(
      false,
    );
    expect(claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "http://127.0.0.1:4017" })).toBe(
      false,
    );
    expect(claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "http://192.168.1.40:4017" })).toBe(
      false,
    );
    expect(
      claudeEndpointBillsAutoMode({ ANTHROPIC_BASE_URL: "http://host.docker.internal:4017" }),
    ).toBe(false);
  });
});

describe("claudeInstanceListsOnlyCustomModels", () => {
  const gateway = { ANTHROPIC_BASE_URL: "http://127.0.0.1:4017" };

  it("lists only custom models on a custom endpoint that declares some", () => {
    expect(
      claudeInstanceListsOnlyCustomModels({ environment: gateway, customModels: custom }),
    ).toBe(true);
  });

  it("keeps the built-ins on a custom endpoint with no custom models", () => {
    expect(claudeInstanceListsOnlyCustomModels({ environment: gateway, customModels: [] })).toBe(
      false,
    );
    expect(
      claudeInstanceListsOnlyCustomModels({ environment: gateway, customModels: ["  "] }),
    ).toBe(false);
  });

  it("keeps the built-ins on Anthropic's own endpoint", () => {
    expect(claudeInstanceListsOnlyCustomModels({ environment: {}, customModels: custom })).toBe(
      false,
    );
  });
});

describe("isCustomOnlyClaudeModelList", () => {
  const builtIn = { slug: "claude-opus", name: "Opus", isCustom: false } as never;
  const qwen = { slug: "qwen38", name: "qwen38", isCustom: true } as never;

  it("recognizes a scoped Claude list so stale built-ins are not merged back", () => {
    expect(isCustomOnlyClaudeModelList("claudeAgent", [qwen])).toBe(true);
    expect(isCustomOnlyClaudeModelList("claudeAgent", [builtIn, qwen])).toBe(false);
    expect(isCustomOnlyClaudeModelList("claudeAgent", [])).toBe(false);
    expect(isCustomOnlyClaudeModelList("codex", [qwen])).toBe(false);
  });
});
