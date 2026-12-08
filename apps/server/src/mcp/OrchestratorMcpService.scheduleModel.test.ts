import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";

import { defaultScheduledTaskSelection } from "./OrchestratorMcpService.ts";

const effort = {
  id: "effort",
  label: "Effort",
  type: "select" as const,
  options: ["low", "medium", "high"].map((id) => ({ id, label: id })),
};

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<string>,
  over: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [effort] },
    })),
    ...over,
  }) as unknown as ServerProvider;

const fable: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude-2"),
  model: "claude-fable-5-2",
  options: [{ id: "effort", value: "low" }],
};
const CLAUDE_MODELS = ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"];
const all = (providers: ReadonlyArray<ServerProvider>) =>
  new Set(providers.map((item) => item.instanceId as string));

describe("defaultScheduledTaskSelection (2026-11-12)", () => {
  it("runs a new task on Sonnet 5.5 at medium effort on the caller's Claude account", () => {
    const providers = [
      provider("claude", "claudeAgent", CLAUDE_MODELS),
      provider("claude-2", "claudeAgent", CLAUDE_MODELS),
    ];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: fable,
        providers,
        capableInstanceIds: all(providers),
      }),
    ).toEqual({
      instanceId: "claude-2",
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: "medium" }],
    });
  });

  it("uses another Claude account when the caller is not on Claude", () => {
    const providers = [
      provider("codex", "codex", ["gpt-5.4"]),
      provider("claude", "claudeAgent", CLAUDE_MODELS),
    ];
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    expect(
      defaultScheduledTaskSelection({
        parentSelection: codex,
        providers,
        capableInstanceIds: all(providers),
      }),
    ).toMatchObject({ instanceId: "claude", model: "claude-sonnet-5-5" });
  });

  it("skips a disabled or unregistered Claude account", () => {
    const providers = [
      provider("claude-2", "claudeAgent", CLAUDE_MODELS, { enabled: false }),
      provider("claude", "claudeAgent", CLAUDE_MODELS),
      provider("claude-3", "claudeAgent", CLAUDE_MODELS),
    ];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: fable,
        providers,
        capableInstanceIds: new Set(["claude-2", "claude"]),
      }).instanceId,
    ).toBe("claude");
  });

  it("keeps the caller's model when no usable Claude account offers Sonnet 5.5", () => {
    const providers = [provider("claude-2", "claudeAgent", ["claude-fable-5-2"])];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: fable,
        providers,
        capableInstanceIds: all(providers),
      }),
    ).toBe(fable);
  });

  it("leaves effort out when the model does not offer medium", () => {
    const providers = [
      {
        ...provider("claude-2", "claudeAgent", []),
        models: [{ slug: "claude-sonnet-5-5", name: "s", isCustom: false, capabilities: null }],
      } as unknown as ServerProvider,
    ];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: fable,
        providers,
        capableInstanceIds: all(providers),
      }),
    ).toEqual({ instanceId: "claude-2", model: "claude-sonnet-5-5" });
  });
});
