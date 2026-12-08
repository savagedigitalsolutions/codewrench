import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelCapabilities,
  type ServerConfig,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  createThreadRowProviderInstanceResolver,
  formatAutoTargetSubtitle,
  formatComposerModelControlLabel,
  formatRunModelAttribution,
  formatThreadHeaderSubtitle,
  formatThreadModelSummary,
  resolveThreadProviderInstance,
} from "./thread-provider-instance";

const EFFORT_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning Effort",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "xhigh", label: "Extra High" },
      ],
      currentValue: "high",
    },
  ],
});

function makeConfig(
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string;
    readonly accentColor?: string;
    readonly models?: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly capabilities: ModelCapabilities;
    }>;
  }>,
): ServerConfig {
  return { providers } as unknown as ServerConfig;
}

function makeThread(environmentId: EnvironmentId, instanceId: string): EnvironmentThreadShell {
  return {
    environmentId,
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestRun: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  } as unknown as EnvironmentThreadShell;
}

describe("resolveThreadProviderInstance", () => {
  it("resolves two environments with the same default instance id independently", () => {
    const environmentA = EnvironmentId.make("environment-a");
    const environmentB = EnvironmentId.make("environment-b");
    const serverConfigs = new Map<EnvironmentId, ServerConfig>([
      [
        environmentA,
        makeConfig([{ instanceId: "codex", driver: "codex", accentColor: "#ff8800" }]),
      ],
      [environmentB, makeConfig([{ instanceId: "codex", driver: "codex" }])],
    ]);

    const threadA = makeThread(environmentA, "codex");
    const threadB = makeThread(environmentB, "codex");

    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentA)?.providers, threadA)
        ?.accentColor,
    ).toBe("#ff8800");
    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentB)?.providers, threadB)
        ?.accentColor,
    ).toBeUndefined();
  });

  it("labels a custom instance by its id so its initials differ from the default", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const serverConfigs = new Map<EnvironmentId, ServerConfig>([
      [
        environmentId,
        makeConfig([
          { instanceId: "codex", driver: "codex", displayName: "Codex" },
          { instanceId: "codex_personal", driver: "codex", displayName: "Codex" },
        ]),
      ],
    ]);

    expect(
      resolveThreadProviderInstance(
        serverConfigs.get(environmentId)?.providers,
        makeThread(environmentId, "codex"),
      )?.displayName,
    ).toBe("ChatGPT");
    expect(
      resolveThreadProviderInstance(
        serverConfigs.get(environmentId)?.providers,
        makeThread(environmentId, "codex_personal"),
      )?.displayName,
    ).toBe("Codex Personal");
  });

  it("uses the current runtime owner after a provider handoff", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const serverConfigs = new Map<EnvironmentId, ServerConfig>([
      [
        environmentId,
        makeConfig([
          { instanceId: "claudeAgent", driver: "claudeAgent" },
          { instanceId: "codex", driver: "codex", displayName: "Codex" },
          { instanceId: "codex_work", driver: "codex", displayName: "Codex" },
        ]),
      ],
    ]);
    const thread = {
      ...makeThread(environmentId, "claudeAgent"),
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex_work"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    };

    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentId)?.providers, thread),
    ).toMatchObject({
      driverKind: "codex",
      displayName: "Codex Work",
      showBadge: true,
    });
  });

  it("hides the badge for a single instance with no accent color", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const serverConfigs = new Map<EnvironmentId, ServerConfig>([
      [environmentId, makeConfig([{ instanceId: "codex", driver: "codex" }])],
    ]);
    const thread = makeThread(environmentId, "codex");

    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentId)?.providers, thread)?.showBadge,
    ).toBe(false);
  });
});

describe("createThreadRowProviderInstanceResolver", () => {
  const environmentId = EnvironmentId.make("environment-a");
  const serverConfigs = new Map<EnvironmentId, ServerConfig>([
    [
      environmentId,
      makeConfig([
        { instanceId: "codex", driver: "codex", displayName: "Codex" },
        { instanceId: "codex_work", driver: "codex", displayName: "Codex" },
      ]),
    ],
  ]);

  it("hands out the same reference for repeated lookups of one instance", () => {
    const resolve = createThreadRowProviderInstanceResolver(
      new Map([...serverConfigs].map(([id, config]) => [id, config.providers])),
    );
    const first = resolve(makeThread(environmentId, "codex"));
    const second = resolve(makeThread(environmentId, "codex"));
    // Memoized rows compare props by reference: a fresh object per call would
    // re-render every row on every parent render (minute tick included).
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });

  it("distinguishes instances of the same driver", () => {
    const resolve = createThreadRowProviderInstanceResolver(
      new Map([...serverConfigs].map(([id, config]) => [id, config.providers])),
    );
    const personal = resolve(makeThread(environmentId, "codex"));
    const work = resolve(makeThread(environmentId, "codex_work"));
    expect(personal).not.toBeNull();
    expect(work).not.toBeNull();
    expect(work).not.toBe(personal);
    expect(work?.displayName).toBe("Codex Work");
  });

  it("hands out a new identity when the server-config generation changes", () => {
    const before = createThreadRowProviderInstanceResolver(
      new Map([...serverConfigs].map(([id, config]) => [id, config.providers])),
    );
    const nextConfigs = new Map<EnvironmentId, ServerConfig>([
      [environmentId, makeConfig([{ instanceId: "codex", driver: "codex" }])],
    ]);
    const after = createThreadRowProviderInstanceResolver(
      new Map([...nextConfigs].map(([id, config]) => [id, config.providers])),
    );
    expect(after(makeThread(environmentId, "codex"))).not.toBe(
      before(makeThread(environmentId, "codex")),
    );
  });

  it("resolves unknown instances to null without throwing", () => {
    const resolve = createThreadRowProviderInstanceResolver(
      new Map([...serverConfigs].map(([id, config]) => [id, config.providers])),
    );
    expect(resolve(makeThread(environmentId, "ghost"))).toBeNull();
    expect(resolve(makeThread(environmentId, "ghost"))).toBeNull();
  });
});

describe("formatComposerModelControlLabel", () => {
  it("appends compact effort to a single-account composer model pill without repeating the icon provider", () => {
    const config = makeConfig([
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [
          {
            slug: "claude-opus-4-7",
            name: "Claude Opus 4.7",
            capabilities: EFFORT_CAPABILITIES,
          },
        ],
      },
    ]);

    expect(
      formatComposerModelControlLabel({
        selection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-7",
          options: [{ id: "effort", value: "xhigh" }],
        },
        modelLabel: "Claude Opus 4.7",
        capabilities: EFFORT_CAPABILITIES,
        providers: config.providers,
      }),
    ).toBe("Claude Opus 4.7 · xHigh");
  });

  it("includes the account display name when multiple accounts share the same provider driver", () => {
    const config = makeConfig([
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
      },
      {
        instanceId: "codex_work",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
      },
    ]);

    expect(
      formatComposerModelControlLabel({
        selection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.4",
          options: [{ id: "effort", value: "medium" }],
        },
        modelLabel: "GPT-5.4",
        capabilities: EFFORT_CAPABILITIES,
        providers: config.providers,
      }),
    ).toBe("Codex Work · GPT-5.4 · Med");
  });

  it("falls back cleanly when no selection is present yet", () => {
    expect(formatComposerModelControlLabel({ selection: null })).toBe("Choose model");
  });
});

describe("formatRunModelAttribution", () => {
  it("formats single-account model and effort cleanly for assistant turn footers", () => {
    const config = makeConfig([
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [
          {
            slug: "claude-opus-4-7",
            name: "Claude Opus 4.7",
            capabilities: EFFORT_CAPABILITIES,
          },
        ],
      },
    ]);

    expect(
      formatRunModelAttribution({
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-7",
          options: [{ id: "effort", value: "high" }],
        },
        providers: config.providers,
      }),
    ).toBe("Claude Opus 4.7 · High");
  });

  it("includes the run provider account name when multiple accounts share a driver", () => {
    const config = makeConfig([
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
      },
      {
        instanceId: "codex_work",
        driver: "codex",
        displayName: "Work",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
      },
    ]);

    expect(
      formatRunModelAttribution({
        providerInstanceId: ProviderInstanceId.make("codex_work"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "effort", value: "medium" }],
        },
        providers: config.providers,
      }),
    ).toBe("Work · GPT-5.4 · Med");
  });

  it("returns null when no model selection is recorded on the run", () => {
    expect(formatRunModelAttribution({ modelSelection: null })).toBeNull();
  });
});

describe("formatThreadModelSummary and formatThreadHeaderSubtitle", () => {
  const environmentId = EnvironmentId.make("environment-a");

  it("builds account, model, and compact effort for multi-account thread headers", () => {
    const config = makeConfig([
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [{ slug: "claude-opus-4-7", name: "Opus 4.7", capabilities: EFFORT_CAPABILITIES }],
      },
      {
        instanceId: "claude_2",
        driver: "claudeAgent",
        displayName: "Claude 2",
        models: [{ slug: "claude-opus-4-7", name: "Opus 4.7", capabilities: EFFORT_CAPABILITIES }],
      },
    ]);
    const thread: EnvironmentThreadShell = {
      ...makeThread(environmentId, "claude_2"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_2"),
        model: "claude-opus-4-7",
      },
    };

    const modelSummary = formatThreadModelSummary({
      thread,
      providers: config.providers,
    });
    expect(modelSummary).toBe("Claude 2 · Opus 4.7 · High");
    expect(
      formatThreadHeaderSubtitle({
        projectTitle: "codewrench",
        modelSummary,
        environmentLabel: "Mac Studio",
      }),
    ).toBe("codewrench · Claude 2 · Opus 4.7 · High · Mac Studio");
  });

  it("omits numbered single-account badge names while keeping model and effort", () => {
    const config = makeConfig([
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [
          { slug: "claude-opus-4-7", name: "Claude Opus 4.7", capabilities: EFFORT_CAPABILITIES },
        ],
      },
    ]);
    const thread: EnvironmentThreadShell = {
      ...makeThread(environmentId, "claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-7",
        options: [{ id: "effort", value: "low" }],
      },
    };

    expect(
      formatThreadModelSummary({
        thread,
        providers: config.providers,
      }),
    ).toBe("Claude Opus 4.7 · Low");
  });

  it("honors an explicit composer selection override ahead of a prior turn's runtime providerInstanceId", () => {
    const config = makeConfig([
      {
        instanceId: "codex",
        driver: "codex",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
      },
      {
        instanceId: "claude_2",
        driver: "claudeAgent",
        displayName: "Claude 2",
        models: [{ slug: "claude-opus-4-7", name: "Opus 4.7", capabilities: EFFORT_CAPABILITIES }],
      },
    ]);
    const thread: EnvironmentThreadShell = {
      ...makeThread(environmentId, "claude_2"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_2"),
        model: "claude-opus-4-7",
      },
      runtime: {
        status: "idle" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    };

    expect(
      formatThreadModelSummary({
        thread,
        providers: config.providers,
        preferSelectionInstance: true,
      }),
    ).toBe("Claude 2 · Opus 4.7 · High");
  });
});

describe("Auto routing labels on Mobile", () => {
  const environmentId = EnvironmentId.make("environment-a");
  const multiConfig = makeConfig([
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
    },
    {
      instanceId: "codex_work",
      driver: "codex",
      displayName: "Work",
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", capabilities: EFFORT_CAPABILITIES }],
    },
  ]);

  it("formats resolved Auto · Account · Model · Effort in the composer pill and header", () => {
    const prediction = {
      instanceId: ProviderInstanceId.make("codex_work"),
      model: "gpt-5.4",
      modelName: "GPT-5.4",
      effort: "medium",
      basis: "local" as const,
    };

    expect(
      formatComposerModelControlLabel({
        selection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        modelLabel: "GPT-5.4",
        capabilities: EFFORT_CAPABILITIES,
        providers: multiConfig.providers,
        isAuto: true,
        routingPrediction: prediction,
      }),
    ).toBe("Auto · Work · GPT-5.4 · Med");

    expect(
      formatThreadModelSummary({
        thread: makeThread(environmentId, "codex"),
        providers: multiConfig.providers,
        isAuto: true,
        routingPrediction: prediction,
      }),
    ).toBe("Auto · Work · GPT-5.4 · Med");

    expect(
      formatAutoTargetSubtitle({
        prediction,
        selection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        providers: multiConfig.providers,
      }),
    ).toBe("Work · GPT-5.4 · Med");
  });

  it("falls back to Auto · current selection when prediction has not resolved yet", () => {
    expect(
      formatComposerModelControlLabel({
        selection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.4",
          options: [{ id: "effort", value: "high" }],
        },
        modelLabel: "GPT-5.4",
        capabilities: EFFORT_CAPABILITIES,
        providers: multiConfig.providers,
        isAuto: true,
        routingPrediction: null,
      }),
    ).toBe("Auto · Work · GPT-5.4 · High");
  });
});
