import { describe, expect, it } from "@effect/vitest";

import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";

import { compileClaudeModelSelection } from "./claudeModelOptions.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./provider/ClaudeModelCatalog.ts";
import {
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "./provider/ClaudeModelCatalog.testFixtures.ts";

const selection = (
  model: string,
  options: NonNullable<ModelSelection["options"]>,
): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claude_test"),
  model,
  options,
});

describe("compileClaudeModelSelection", () => {
  it("compiles context, effort, and settings together", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-4-6", [
          { id: "contextWindow", value: "1m" },
          { id: "effort", value: "high" },
          { id: "fastMode", value: true },
        ]),
      ),
    ).toMatchObject({
      apiModelId: "claude-opus-4-6[1m]",
      effort: "high",
      settings: { fastMode: true },
    });
    expect(
      compileClaudeModelSelection(
        selection("claude-fable-5", [{ id: "effort", value: "ultracode" }]),
      ),
    ).toMatchObject({
      apiModelId: "claude-fable-5",
      effort: "xhigh",
      settings: { ultracode: true },
    });
  });

  it("compiles fast mode only for models that expose it", () => {
    expect(
      compileClaudeModelSelection(selection("claude-opus-4-6", [{ id: "fastMode", value: true }]))
        .settings,
    ).toEqual({ fastMode: true });
    expect(
      compileClaudeModelSelection(selection("claude-opus-4-6", [{ id: "fastMode", value: false }]))
        .settings,
    ).toEqual({ fastMode: false });
  });

  it("uses the model default SDK effort alongside prompt-injected effort", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-sonnet-4-6", [{ id: "effort", value: "ultrathink" }]),
      ),
    ).toMatchObject({ effort: "high", promptEffort: "ultrathink" });
  });

  it("compiles the thinking toggle for models that expose it", () => {
    expect(
      compileClaudeModelSelection(selection("claude-haiku-4-5", [{ id: "thinking", value: false }]))
        .settings,
    ).toEqual({ alwaysThinkingEnabled: false });
  });

  it("compiles the effort a Fable 5.2 selection carries", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(
        compileClaudeModelSelection(
          selection("claude-fable-5-2", [{ id: "effort", value: effort }]),
          BUNDLED_CLAUDE_MODEL_CATALOG,
        ).effort,
      ).toBe(effort);
    }
  });

  it("passes a plain effort through for a model the catalog does not know", () => {
    const unknown = (effort: string) =>
      compileClaudeModelSelection(
        selection("claude-not-in-catalog", [{ id: "effort", value: effort }]),
        SYNTHETIC_CLAUDE_MODEL_CATALOG,
      );
    expect(unknown("medium").effort).toBe("medium");
    expect(unknown("max").effort).toBe("max");
    expect(unknown("ultrathink").effort).toBeUndefined();
    expect(unknown("ultracode").effort).toBeUndefined();
    expect(unknown("medium").queryIdentity).toContain('"effort":"medium"');
  });

  it("keeps a known model on its own effort options", () => {
    // The synthetic model offers low/high/max with high as the default; medium is not one.
    expect(
      compileClaudeModelSelection(
        selection(SYNTHETIC_CLAUDE_STANDARD_MODEL, [{ id: "effort", value: "medium" }]),
        SYNTHETIC_CLAUDE_MODEL_CATALOG,
      ).effort,
    ).toBe("high");
  });
});
