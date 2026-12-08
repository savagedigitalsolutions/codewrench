import { describe, expect, it } from "vite-plus/test";

import {
  buildPaidApiInstance,
  derivePaidApiInstanceId,
  initialPaidApiDraft,
  parseModelList,
  switchPaidApiService,
  validateEndpointUrl,
  validatePaidApiDraft,
} from "./PaidApiProvider.logic";

describe("paid API presets", () => {
  it("fills the base URL, name and model for OpenRouter and CheaperInference", () => {
    expect(initialPaidApiDraft("openrouter")).toMatchObject({
      displayName: "OpenRouter",
      baseUrl: "https://openrouter.ai/api",
      modelsText: "deepseek/deepseek-v4.1-flash-1017",
    });
    expect(initialPaidApiDraft("cheaperinference")).toMatchObject({
      displayName: "CheaperInference",
      baseUrl: "https://api.cheaperinference.com",
      modelsText: "deepseek-v4.1-flash",
    });
  });

  it("switching service refills URL and models, keeps the key, and keeps an edited name", () => {
    const typed = { ...initialPaidApiDraft("openrouter"), apiKey: "k" };
    expect(switchPaidApiService(typed, "cheaperinference")).toMatchObject({
      displayName: "CheaperInference",
      baseUrl: "https://api.cheaperinference.com",
      apiKey: "k",
    });
    const renamed = { ...typed, displayName: "Work API" };
    expect(switchPaidApiService(renamed, "cheaperinference").displayName).toBe("Work API");
  });
});

describe("Other endpoint validation", () => {
  const other = { ...initialPaidApiDraft("other"), displayName: "Mine", apiKey: "k" };

  it("requires a valid URL and at least one model", () => {
    expect(validatePaidApiDraft(other)).toMatchObject({
      baseUrl: expect.any(String),
      models: "Add at least one model.",
    });
    const ok = { ...other, baseUrl: "https://gw.example.com", modelsText: "m1" };
    expect(validatePaidApiDraft(ok)).toEqual({});
  });

  it.each([
    ["https://gw.example.com/api", null],
    ["http://localhost:4000", null],
    ["http://127.0.0.1:8080", null],
    ["http://192.168.1.20:8080", null],
    ["http://10.0.0.5", null],
    ["http://172.20.1.1", null],
  ])("accepts %s", (url, expected) => {
    expect(validateEndpointUrl(url)).toBe(expected);
  });

  it.each([
    "",
    "gw.example.com",
    "http://gw.example.com",
    "http://172.32.0.1",
    "http://8.8.8.8",
    "ftp://gw.example.com",
    "https://user:pw@gw.example.com",
  ])("rejects %s", (url) => {
    expect(validateEndpointUrl(url)).not.toBeNull();
  });

  it("requires a key and a name", () => {
    const errors = validatePaidApiDraft({ ...initialPaidApiDraft("openrouter"), displayName: " " });
    expect(errors.apiKey).toBeDefined();
    expect(errors.displayName).toBeDefined();
    expect(errors.baseUrl).toBeUndefined();
  });
});

describe("parseModelList", () => {
  it("takes one id per line, trimmed and de-duplicated", () => {
    expect(parseModelList(" a/b \r\n\nc\na/b\n")).toEqual(["a/b", "c"]);
  });
});

describe("saved instance", () => {
  it("has the sensitive token, the plain base URL and custom models", () => {
    const draft = { ...initialPaidApiDraft("openrouter"), apiKey: " sk-secret " };
    expect(buildPaidApiInstance(draft)).toEqual({
      driver: "claudeAgent",
      enabled: true,
      displayName: "OpenRouter",
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
        { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-secret", sensitive: true },
      ],
      config: { customModels: ["deepseek/deepseek-v4.1-flash-1017"] },
    });
  });

  it("derives a unique instance id from the name", () => {
    expect(derivePaidApiInstanceId("OpenRouter", new Set())).toBe("claudeAgent_openrouter");
    expect(derivePaidApiInstanceId("OpenRouter", new Set(["claudeAgent_openrouter"]))).toBe(
      "claudeAgent_openrouter_2",
    );
  });
});
