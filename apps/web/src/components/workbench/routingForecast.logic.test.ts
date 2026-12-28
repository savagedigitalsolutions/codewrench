import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ProviderInstanceId, type RoutingPrediction } from "@t3tools/contracts";
import {
  createDebouncedRunner,
  FORECAST_DEBOUNCE_MS,
  forecastLine,
  isAutoSelection,
  modelLabel,
  selectionEffort,
} from "./routingForecast.logic";

const claude = ProviderInstanceId.make("claude");
const predicted = (overrides: Partial<RoutingPrediction> = {}): RoutingPrediction => ({
  instanceId: claude,
  model: "sonnet",
  modelName: "Claude Sonnet 5",
  effort: "medium",
  basis: "local",
  ...overrides,
});

describe("forecastLine", () => {
  it("says likely for a local-only guess on a new thread", () => {
    expect(
      forecastLine({ mode: "automatic", newThread: true, predicted: predicted(), current: null }),
    ).toBe("Auto will likely pick: Claude Sonnet 5 · medium effort");
  });

  it("stays quiet on an existing Auto thread that keeps its model and account", () => {
    const current = { name: "Opus", effort: null, account: "Claude 1" };
    const staying = predicted({ modelName: "Opus", accountName: "Claude 1" });
    for (const prediction of [null, staying]) {
      expect(
        forecastLine({
          mode: "automatic",
          newThread: false,
          auto: true,
          predicted: prediction,
          current,
        }),
      ).toBeNull();
    }
  });

  it("shows the destination account on an existing Auto thread when the current account is depleted", () => {
    expect(
      forecastLine({
        mode: "automatic",
        newThread: false,
        auto: true,
        predicted: predicted({
          modelName: "Gemini 4 Carbon",
          accountName: "Antigravity - RM",
          accountReason: "Claude 1 at 100% this week",
        }),
        current: { name: "Opus", effort: null, account: "Claude 1" },
      }),
    ).toBe("Auto: Gemini 4 Carbon on Antigravity - RM (Claude 1 at 100% this week)");
  });
  it("drops likely once Jev has judged the text", () => {
    expect(
      forecastLine({
        mode: "automatic",
        newThread: true,
        predicted: predicted({ basis: "jev", effort: null }),
        current: null,
      }),
    ).toBe("Auto will pick: Claude Sonnet 5");
  });

  it("shows nothing on a new thread until there is an answer", () => {
    expect(
      forecastLine({ mode: "automatic", newThread: true, predicted: null, current: null }),
    ).toBeNull();
  });

  it("stays quiet on a running thread: the picker already shows its model", () => {
    expect(
      forecastLine({
        mode: "automatic",
        newThread: false,
        predicted: predicted(),
        current: { name: "Claude Opus 5", effort: "high" },
      }),
    ).toBeNull();
  });

  it("stays quiet when the pick is what the picker already shows", () => {
    const same = { name: "Claude Sonnet 5", effort: "medium" };
    expect(
      forecastLine({ mode: "automatic", newThread: true, predicted: predicted(), current: same }),
    ).toBeNull();
    // An effort the picker does not state is not a difference.
    expect(
      forecastLine({
        mode: "automatic",
        newThread: true,
        predicted: predicted(),
        current: { ...same, effort: null },
      }),
    ).toBeNull();
    expect(
      forecastLine({
        mode: "automatic",
        newThread: true,
        predicted: predicted({ effort: "high" }),
        current: same,
      }),
    ).toBe("Auto will likely pick: Claude Sonnet 5 · high effort");
  });

  it.each(["manual", "shadow"] as const)("shows nothing in %s mode", (mode) => {
    expect(
      forecastLine({
        mode,
        newThread: true,
        predicted: predicted(),
        current: { name: "x", effort: null },
      }),
    ).toBeNull();
  });
});

describe("Auto forecast", () => {
  it("names the model, the account and why when Auto is chosen", () => {
    expect(
      forecastLine({
        mode: "automatic",
        newThread: true,
        auto: true,
        predicted: predicted({
          modelName: "Opus 5.5",
          accountName: "Claude 2",
          accountReason: "Claude 1 at 84% this week",
        }),
        current: { name: "Opus 5.5", effort: "medium" },
      }),
    ).toBe("Auto: Opus 5.5 on Claude 2 (Claude 1 at 84% this week)");
  });

  it("leaves out the reason when the account reports no weekly use", () => {
    expect(
      forecastLine({
        mode: "automatic",
        newThread: true,
        auto: true,
        predicted: predicted({ modelName: "Fable 5.2", accountName: "Claude 1" }),
        current: null,
      }),
    ).toBe("Auto: Fable 5.2 on Claude 1");
  });

  it("is Auto only for the default model while routing is on", () => {
    const defaultSelection = { instanceId: claude, model: "claude-fable-5-2" };
    expect(
      isAutoSelection({ mode: "automatic", selection: defaultSelection, defaultSelection }),
    ).toBe(true);
    expect(isAutoSelection({ mode: "manual", selection: defaultSelection, defaultSelection })).toBe(
      false,
    );
    expect(
      isAutoSelection({
        mode: "automatic",
        selection: { instanceId: claude, model: "claude-opus-4-8" },
        defaultSelection,
      }),
    ).toBe(false);
  });
});

describe("selection helpers", () => {
  it("reads the effort a selection sets across all provider effort option keys", () => {
    expect(
      selectionEffort({
        instanceId: claude,
        model: "m",
        options: [{ id: "effort", value: "low" }],
      }),
    ).toBe("low");
    expect(
      selectionEffort({
        instanceId: claude,
        model: "m",
        options: [{ id: "thinking", value: "high" }],
      }),
    ).toBe("high");
    expect(
      selectionEffort({
        instanceId: claude,
        model: "m",
        options: [{ id: "variant", value: "max" }],
      }),
    ).toBe("max");
    expect(selectionEffort({ instanceId: claude, model: "m" })).toBeNull();
  });

  it("names a model from its account, or falls back to the id", () => {
    const providers = [
      { instanceId: claude, models: [{ slug: "sonnet", name: "Claude Sonnet 5" }] },
    ] as unknown as Parameters<typeof modelLabel>[0];
    expect(modelLabel(providers, { instanceId: claude, model: "sonnet" })).toBe("Claude Sonnet 5");
    expect(modelLabel(providers, { instanceId: claude, model: "other" })).toBe("other");
  });
});

describe("createDebouncedRunner", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs once after typing pauses, however many keystrokes came before", () => {
    const run = vi.fn();
    const runner = createDebouncedRunner(run);
    for (let i = 0; i < 5; i++) {
      runner.schedule();
      vi.advanceTimersByTime(FORECAST_DEBOUNCE_MS - 100);
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run once cancelled, as when the message is sent", () => {
    const run = vi.fn();
    const runner = createDebouncedRunner(run);
    runner.schedule();
    runner.cancel();
    vi.advanceTimersByTime(FORECAST_DEBOUNCE_MS * 2);
    expect(run).not.toHaveBeenCalled();
  });
});
