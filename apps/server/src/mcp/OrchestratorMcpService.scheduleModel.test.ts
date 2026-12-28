import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type OrgModelGuide,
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

const makeGuide = (): OrgModelGuide => ({
  version: 1,
  accounts: {
    antigravity_antigravity_rm_2: { name: "Antigravity - RM 2", effortOption: "effort" },
    antigravity_antigravity_rm: { name: "Antigravity - RM", effortOption: "effort" },
    antigravity_antigravity_alpha: { name: "Antigravity - Alpha", effortOption: "effort" },
    local: { name: "Local" },
  },
  models: {
    "gemini-4-neon": "Gemini 4 Neon",
    "qwen4-35b-a3b": "Qwen4 35B-A3B",
  },
  jobs: {
    planning: {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
      model: "gemini-4-neon",
      effort: "high",
      why: "Planning",
    },
    build: {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
      model: "gemini-4-neon",
      effort: "high",
      why: "Build",
    },
    review: {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
      model: "gemini-4-neon",
      effort: "high",
      why: "Review",
    },
    copy: {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
      model: "gemini-4-neon",
      effort: "medium",
      why: "Copy",
    },
    research: {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
      model: "gemini-4-neon",
      effort: "medium",
      why: "Research",
    },
    sweep: {
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen4-35b-a3b",
      why: "Routine checks",
      fallback: {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
        model: "gemini-4-neon",
        effort: "low",
      },
    },
  },
});

describe("defaultScheduledTaskSelection", () => {
  it("runs a new task on Sonnet 5.5 at medium effort when the caller is on an active Claude account", () => {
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

  it("keeps an active non-Claude caller's selection instead of pinning to claudeAgent", () => {
    const providers = [
      provider("antigravity_antigravity_rm_2", "antigravity", ["gemini-4-neon"]),
      provider("claudeAgent", "claudeAgent", CLAUDE_MODELS),
    ];
    const antigravity: ModelSelection = {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
      model: "gemini-4-neon",
    };
    expect(
      defaultScheduledTaskSelection({
        parentSelection: antigravity,
        providers,
        capableInstanceIds: all(providers),
      }),
    ).toEqual(antigravity);
  });

  it("never picks retired or Auto-Pilot-disabled claudeAgent accounts when an active provider exists", () => {
    const providers = [
      provider("claudeAgent", "claudeAgent", CLAUDE_MODELS),
      provider("claude-2", "claudeAgent", CLAUDE_MODELS),
      provider("antigravity_antigravity_rm_2", "antigravity", ["gemini-4-neon"]),
    ];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        },
        providers,
        capableInstanceIds: all(providers),
        autoPilotAccounts: {
          claudeAgent: { use: false },
          "claude-2": { use: false },
        },
      }),
    ).toEqual({
      instanceId: "antigravity_antigravity_rm_2",
      model: "gemini-4-neon",
    });
  });

  it("does not use a department alternative to create an ordinary schedule when the primary is down", () => {
    const providers = [
      provider("codex", "codex", ["gpt-6.3-astra"]),
      provider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
    ];
    const parentSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    };
    const guide = makeGuide();
    expect(
      defaultScheduledTaskSelection({
        parentSelection,
        providers,
        capableInstanceIds: all(providers),
        modelGuide: {
          ...guide,
          wakeFallbacks: {
            build: [{ instanceId: "antigravity_antigravity_alpha", model: "gemini-4-neon" }],
          },
        },
        jobKind: "build",
      }),
    ).toEqual(parentSelection);
  });

  it("resolves from the org Model Guide and falls back when the primary provider is unavailable", () => {
    const guide = makeGuide();
    const providers = [
      provider("claudeAgent", "claudeAgent", CLAUDE_MODELS),
      provider("local", "claudeAgent", ["qwen4-35b-a3b"]),
      provider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
    ];
    const parent: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    };
    expect(
      defaultScheduledTaskSelection({
        parentSelection: parent,
        providers,
        capableInstanceIds: all(providers),
        autoPilotAccounts: { claudeAgent: { use: false }, local: { use: false } },
        modelGuide: guide,
        jobKind: "sweep",
      }),
    ).toEqual({
      instanceId: "local",
      model: "qwen4-35b-a3b",
    });

    // When local is disabled, uses the guide's sweep fallback instead of retired claudeAgent.
    const providersWithLocalDown = [
      provider("claudeAgent", "claudeAgent", CLAUDE_MODELS),
      provider("local", "claudeAgent", ["qwen4-35b-a3b"], { enabled: false }),
      provider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
    ];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: parent,
        providers: providersWithLocalDown,
        capableInstanceIds: all(providersWithLocalDown),
        autoPilotAccounts: { claudeAgent: { use: false }, local: { use: false } },
        modelGuide: guide,
        jobKind: "sweep",
      }),
    ).toEqual({
      instanceId: "antigravity_antigravity_alpha",
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "low" }],
    });
  });

  it("falls back to the Model Guide default when the caller is on a retired provider with jobKind null", () => {
    const guide = makeGuide();
    const providers = [
      provider("claudeAgent", "claudeAgent", CLAUDE_MODELS),
      provider("local", "claudeAgent", ["qwen4-35b-a3b"]),
      provider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
    ];
    expect(
      defaultScheduledTaskSelection({
        parentSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-5-5",
        },
        providers,
        capableInstanceIds: all(providers),
        autoPilotAccounts: { claudeAgent: { use: false }, local: { use: false } },
        modelGuide: guide,
        jobKind: null,
      }),
    ).toEqual({
      instanceId: "local",
      model: "qwen4-35b-a3b",
    });
  });

  it("skips a disabled or unregistered Claude account in favor of an active Claude account", () => {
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
