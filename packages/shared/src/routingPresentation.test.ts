import {
  ProviderDriverKind,
  ProviderInstanceId,
  type AutoPilotAccountView,
  type RoutingDecision,
  type RoutingPrediction,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeRoutingMove,
  formatAutoRoutingLabel,
  formatRoutingPredictionTarget,
  isAutoRoutingSelection,
  isRoutingEffortStepDown,
  selectUsageLimitFallbackOptions,
} from "./routingPresentation.js";

function makeProvider(overrides: {
  instanceId: string;
  driver?: string;
  displayName?: string;
  enabled?: boolean;
  status?: ServerProvider["status"];
  authStatus?: ServerProvider["auth"]["status"];
  usedPercent?: number;
  models?: ServerProvider["models"];
}): ServerProvider {
  const driver = ProviderDriverKind.make(overrides.driver ?? "codex");
  return {
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver,
    displayName: overrides.displayName ?? overrides.instanceId,
    enabled: overrides.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: overrides.status ?? "ready",
    auth: { status: overrides.authStatus ?? "authenticated" },
    checkedAt: "2026-11-29T00:00:00.000Z",
    ...(overrides.usedPercent !== undefined
      ? {
          usageLimits: {
            checkedAt: "2026-11-29T00:00:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "5h",
                usedPercent: overrides.usedPercent,
              },
            ],
          },
        }
      : {}),
    models: overrides.models ?? [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: { optionDescriptors: [] } as never,
      },
    ],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;
}

function makeDecision(overrides: Partial<RoutingDecision> = {}): RoutingDecision {
  return {
    commandId: "cmd-1",
    decidedAt: "2026-11-29T00:00:00.000Z",
    threadId: "thread-1",
    messageId: "msg-1",
    mode: "automatic",
    judge: "local",
    capability: "standard",
    effort: "medium",
    applied: true,
    overridden: false,
    fromInstanceId: ProviderInstanceId.make("codex-work"),
    fromModel: "gpt-5.4",
    fromEffort: "high",
    toInstanceId: ProviderInstanceId.make("codex-personal"),
    toModel: "gpt-5.4",
    toModelName: "GPT-5.4",
    toEffort: "medium",
    reason: "Usage limit hit on Work. The conversation so far was handed over.",
    ...overrides,
  };
}

describe("isAutoRoutingSelection", () => {
  it("returns true when automatic mode is active and the user has not pinned a model", () => {
    expect(
      isAutoRoutingSelection({
        routingMode: "automatic",
        selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      }),
    ).toBe(true);
  });

  it("returns false when manual/shadow mode or explicitly pinned", () => {
    expect(
      isAutoRoutingSelection({
        routingMode: "manual",
        selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      }),
    ).toBe(false);
    expect(
      isAutoRoutingSelection({
        routingMode: "shadow",
        selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      }),
    ).toBe(false);
    expect(
      isAutoRoutingSelection({
        routingMode: "automatic",
        selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        explicit: true,
      }),
    ).toBe(false);
  });

  it("compares targetSelection when provided", () => {
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    expect(
      isAutoRoutingSelection({
        routingMode: "automatic",
        selection,
        targetSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      }),
    ).toBe(true);
    expect(
      isAutoRoutingSelection({
        routingMode: "automatic",
        selection,
        targetSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-opus-4-6",
        },
      }),
    ).toBe(false);
  });
});

describe("formatAutoRoutingLabel & formatRoutingPredictionTarget", () => {
  it("formats resolved Auto labels cleanly without double-prefixing", () => {
    expect(formatAutoRoutingLabel("Work · GPT-5.4 · High")).toBe("Auto · Work · GPT-5.4 · High");
    expect(formatAutoRoutingLabel("Auto · GPT-5.4")).toBe("Auto · GPT-5.4");
    expect(formatAutoRoutingLabel(null)).toBe("Auto");
    expect(formatAutoRoutingLabel("   ")).toBe("Auto");
  });

  it("formats a routing prediction with account name when multiple accounts exist", () => {
    const accounts = [
      makeProvider({ instanceId: "codex-work", displayName: "Work" }),
      makeProvider({ instanceId: "codex-personal", displayName: "Personal" }),
    ];
    const prediction: RoutingPrediction = {
      instanceId: ProviderInstanceId.make("codex-personal"),
      model: "gpt-5.4",
      modelName: "GPT-5.4",
      effort: "medium",
      basis: "local",
    };

    expect(
      formatRoutingPredictionTarget({
        prediction,
        accounts,
        compactEffort: true,
      }),
    ).toBe("Personal · GPT-5.4 · Med");

    expect(
      formatRoutingPredictionTarget({
        prediction,
        accounts: [accounts[1]!],
        includeAccount: false,
      }),
    ).toBe("GPT-5.4 · Medium");
  });
});

describe("isRoutingEffortStepDown", () => {
  it("detects effort step-downs across standard and extended effort tiers", () => {
    expect(isRoutingEffortStepDown("high", "medium")).toBe(true);
    expect(isRoutingEffortStepDown("xhigh", "high")).toBe(true);
    expect(isRoutingEffortStepDown("ultrathink", "max")).toBe(true);
    expect(isRoutingEffortStepDown("medium", "high")).toBe(false);
    expect(isRoutingEffortStepDown("high", "high")).toBe(false);
    expect(isRoutingEffortStepDown(undefined, "medium")).toBe(false);
  });
});

describe("describeRoutingMove", () => {
  const accounts = [
    makeProvider({ instanceId: "codex-work", displayName: "Work" }),
    makeProvider({ instanceId: "codex-personal", displayName: "Personal" }),
  ];

  it("returns a quota failover notice with from → to transition and reason", () => {
    const notice = describeRoutingMove(
      makeDecision({
        diagnostics: {
          policyVersion: "v1",
          classificationMs: 12,
          classificationSource: "local",
          reasonCode: "usage_limit_failover",
          candidates: [],
        },
      }),
      accounts,
      { compactEffort: true },
    );

    expect(notice).toMatchObject({
      kind: "failover",
      badge: "Quota failover",
      isQuotaFailover: true,
      accountChanged: true,
      effortChanged: true,
      transition: "Work / GPT-5.4 · High → Personal / GPT-5.4 · Med",
      reason: "Usage limit hit on Work. The conversation so far was handed over.",
    });
  });

  it("returns an auto-routed notice when account or model changes without failover", () => {
    const notice = describeRoutingMove(
      makeDecision({
        fromEffort: "high",
        toEffort: "high",
        reason: "Balanced load across Codex accounts",
      }),
      accounts,
    );

    expect(notice).toMatchObject({
      kind: "move",
      badge: "Auto-routed",
      isQuotaFailover: false,
      transition: "Work / GPT-5.4 · High → Personal / GPT-5.4 · High",
    });
  });

  it("returns an effort step-down notice when only effort decreased", () => {
    const notice = describeRoutingMove(
      makeDecision({
        fromInstanceId: ProviderInstanceId.make("codex-work"),
        toInstanceId: ProviderInstanceId.make("codex-work"),
        fromModel: "gpt-5.4",
        toModel: "gpt-5.4",
        fromEffort: "high",
        toEffort: "medium",
        reason: "Preserving 5-hour quota",
      }),
      accounts,
      { compactEffort: true },
    );

    expect(notice).toMatchObject({
      kind: "effort_step_down",
      badge: "Lower effort",
      effortChanged: true,
      accountChanged: false,
      modelChanged: false,
      transition: "Work / GPT-5.4 · High → Work / GPT-5.4 · Med",
    });
  });

  it("returns a split notice when a message was split into multiple threads", () => {
    const notice = describeRoutingMove(
      makeDecision({
        fromInstanceId: ProviderInstanceId.make("codex-work"),
        toInstanceId: ProviderInstanceId.make("codex-work"),
        fromEffort: "high",
        toEffort: "high",
        split: {
          confidence: 0.9,
          children: [
            { threadId: "t-a", title: "Task A" },
            { threadId: "t-b", title: "Task B" },
          ],
        },
        reason: "Two independent requests",
      }),
      accounts,
    );

    expect(notice).toMatchObject({
      kind: "split",
      badge: "Auto-split",
      transition: "Split into 2 threads",
    });
  });

  it("returns null for shadow (unapplied) decisions and unchanged keeps", () => {
    expect(describeRoutingMove(makeDecision({ applied: false }), accounts)).toBeNull();
    expect(
      describeRoutingMove(
        makeDecision({
          fromInstanceId: ProviderInstanceId.make("codex-work"),
          toInstanceId: ProviderInstanceId.make("codex-work"),
          fromModel: "gpt-5.4",
          toModel: "gpt-5.4",
          fromEffort: "high",
          toEffort: "high",
        }),
        accounts,
      ),
    ).toBeNull();
  });
});

describe("selectUsageLimitFallbackOptions", () => {
  const providers = [
    makeProvider({ instanceId: "codex-work", displayName: "Work", usedPercent: 100 }),
    makeProvider({ instanceId: "codex-high", displayName: "Backup High", usedPercent: 84 }),
    makeProvider({ instanceId: "codex-fresh", displayName: "Fresh", usedPercent: 18 }),
    makeProvider({ instanceId: "codex-empty", displayName: "Exhausted", usedPercent: 100 }),
    makeProvider({
      instanceId: "claude-unauth",
      driver: "claudeAgent",
      authStatus: "unauthenticated",
    }),
  ];

  const autoPilotAccounts: AutoPilotAccountView[] = [
    {
      instanceId: ProviderInstanceId.make("codex-high"),
      name: "Backup High",
      billing: "subscription",
      billingSet: false,
      use: true,
      models: [],
    },
    {
      instanceId: ProviderInstanceId.make("codex-fresh"),
      name: "Fresh",
      billing: "subscription",
      billingSet: false,
      use: true,
      models: [],
    },
  ];

  it("filters out failed, exhausted, and unauthenticated accounts and prefers lower utilization", () => {
    const plan = selectUsageLimitFallbackOptions({
      providers,
      currentInstanceId: ProviderInstanceId.make("codex-work"),
      canSwitchProvider: true,
      routingMode: "manual",
      supportsRoutingPreview: true,
      autoPilotAccounts,
    });

    expect(plan.options.map((opt) => opt.instanceId)).toEqual([
      ProviderInstanceId.make("codex-fresh"),
      ProviderInstanceId.make("codex-high"),
    ]);
    expect(plan.primaryOption?.instanceId).toBe(ProviderInstanceId.make("codex-fresh"));
    expect(plan.primaryOption?.label).toBe("Fresh · GPT-5.4");
    expect(plan.primaryOption?.meterSummary).toBe("18% used");
    expect(plan.canSwitchToAuto).toBe(true);
  });

  it("disables Switch to Auto when already in automatic mode or switching is not allowed", () => {
    const alreadyAuto = selectUsageLimitFallbackOptions({
      providers,
      currentInstanceId: ProviderInstanceId.make("codex-work"),
      canSwitchProvider: true,
      routingMode: "automatic",
      supportsRoutingPreview: true,
      autoPilotAccounts,
    });
    expect(alreadyAuto.options.length).toBe(2);
    expect(alreadyAuto.canSwitchToAuto).toBe(false);

    const locked = selectUsageLimitFallbackOptions({
      providers,
      currentInstanceId: ProviderInstanceId.make("codex-work"),
      canSwitchProvider: false,
      routingMode: "manual",
      supportsRoutingPreview: true,
      autoPilotAccounts,
    });
    expect(locked.options).toEqual([]);
    expect(locked.canSwitchToAuto).toBe(false);
  });
});
