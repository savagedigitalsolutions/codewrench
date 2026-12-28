import { describe, expect, it } from "vite-plus/test";

import { isCurrentGenerationModel, isOlderGenerationModel } from "./modelGeneration.ts";

describe("modelGeneration", () => {
  it("knows the current generation by catalog slug", () => {
    expect(isCurrentGenerationModel("claude-opus-5-5")).toBe(true);
    expect(isCurrentGenerationModel("gpt-6.2-astra")).toBe(true);
    expect(isCurrentGenerationModel("gpt-6.3-astra")).toBe(true);
    expect(isCurrentGenerationModel("claude-opus-4-8")).toBe(false);
  });

  it("shortens only lists that offer a current model", () => {
    const claude = ["claude-fable-5-2", "claude-opus-4-8"];
    expect(isOlderGenerationModel("claude-opus-4-8", claude)).toBe(true);
    expect(isOlderGenerationModel("claude-fable-5-2", claude)).toBe(false);
    expect(isOlderGenerationModel("qwen38", ["qwen38", "llama"])).toBe(false);
  });
});
