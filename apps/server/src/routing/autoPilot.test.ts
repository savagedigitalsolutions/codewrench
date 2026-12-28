import {
  type ModelSelection,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  accountSettings,
  collectAdmitFailoverCandidates,
  detectBilling,
  isStruggling,
  pickAccount,
  type PoolAccount,
  roomierAccount,
  sameModelAccount,
  type Rate,
  type SpendLimits,
  spendRefusal,
  turnCostUsd,
  turnEstimateUsd,
} from "./autoPilot.ts";
import {
  parseModelRates,
  isToolCall,
  newYorkDayStart,
  newYorkNextDayStart,
} from "./AutoPilotEndpoints.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";
const FLASH_RATE: Rate = { input: 0.15e-6, cachedInput: 0.003e-6, output: 0.6e-6 };

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ slug: string; isDefault?: boolean }>,
): ServerProvider =>
  ({
    instanceId,
    driver,
    displayName: instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: models.map((model) => ({ name: model.slug, isCustom: false, ...model })),
  }) as unknown as ServerProvider;

const subscription = (
  instanceId: string,
  over: Partial<PoolAccount> = {},
  pace: { usedPercent: number; elapsedPercent: number } | null = null,
): PoolAccount => ({
  provider: provider(instanceId, "claudeAgent", [
    { slug: "claude-haiku" },
    { slug: "claude-sonnet", isDefault: true },
    { slug: "claude-opus" },
  ]),
  settings: { billing: "subscription", billingSet: false, use: true },
  reason: "available",
  remainingPercent: 60,
  pace,
  ladder: { basic: "claude-haiku", standard: "claude-sonnet", advanced: "claude-opus" },
  rateOf: () => null,
  checked: () => false,
  ...over,
});

const paid = (over: Partial<PoolAccount> = {}): PoolAccount => ({
  provider: provider("openrouter", "claudeAgent", [{ slug: DEEPSEEK }]),
  settings: { billing: "paid", billingSet: false, use: true },
  reason: "quota_unknown",
  remainingPercent: null,
  pace: null,
  ladder: { basic: DEEPSEEK },
  rateOf: (model) => (model === DEEPSEEK ? FLASH_RATE : null),
  checked: (model) => model === DEEPSEEK,
  ...over,
});

// the owner's case: Claude at 80% used with only 50% of the week gone.
const claudeAhead = () => subscription("claude", {}, { usedPercent: 80, elapsedPercent: 50 });
const onClaude = { instanceId: "claude", model: "claude-sonnet" } as never;

describe("detectBilling", () => {
  const instance = (url?: string): ProviderInstanceConfig =>
    ({
      driver: "claudeAgent",
      environment: url ? [{ name: "ANTHROPIC_BASE_URL", value: url, sensitive: false }] : [],
    }) as unknown as ProviderInstanceConfig;
  it("reads a Claude account on another endpoint as paid, on this machine as free", () => {
    expect(detectBilling({ driver: CLAUDE }, instance("https://openrouter.ai/api"))).toBe("paid");
    expect(detectBilling({ driver: CLAUDE }, instance("http://127.0.0.1:4017"))).toBe("free");
    expect(detectBilling({ driver: CLAUDE }, instance())).toBe("subscription");
    expect(detectBilling({ driver: ProviderDriverKind.make("codex") }, undefined)).toBe(
      "subscription",
    );
  });
  it("leaves a local model out until the user ticks it", () => {
    expect(
      accountSettings({ driver: CLAUDE }, instance("http://127.0.0.1:4017"), undefined).use,
    ).toBe(false);
    expect(
      accountSettings({ driver: CLAUDE }, instance("http://127.0.0.1:4017"), { use: true }).use,
    ).toBe(true);
  });
});

describe("pickAccount", () => {
  const base = {
    current: onClaude,
    spentTodayUsd: 0,
    dailyCapUsd: 5,
  };

  it("with pacing off (no pace on the pool), keeps a thread on a plan that still has room", () => {
    // RoutingService builds the pool with pace null when routingPacing is false.
    const pick = pickAccount({
      ...base,
      accounts: [subscription("claude"), subscription("grok")],
      capability: "advanced",
      paidUse: "never",
    });
    expect(pick).toBeNull();
  });

  it("with pacing on, the same plan running ahead does move (the behaviour pacing off removes)", () => {
    const pick = pickAccount({
      ...base,
      accounts: [claudeAhead(), subscription("grok")],
      capability: "advanced",
      paidUse: "never",
    });
    expect(pick?.selection.instanceId).toBe("grok");
  });

  it("leaves a thread alone while its plan is on pace", () => {
    const pick = pickAccount({
      ...base,
      accounts: [subscription("claude", {}, { usedPercent: 30, elapsedPercent: 50 }), paid()],
      capability: "basic",
      paidUse: "stretch",
    });
    expect(pick).toBeNull();
  });

  it("stretches a plan by sending a simple task to the cheap paid model", () => {
    const pick = pickAccount({
      ...base,
      accounts: [claudeAhead(), paid()],
      capability: "basic",
      paidUse: "stretch",
    });
    expect(pick?.selection).toEqual({ instanceId: "openrouter", model: DEEPSEEK });
    expect(pick?.reason).toContain("ahead of its weekly pace");
    expect(pick?.reason).toContain("paid");
  });

  it("keeps hard and everyday work on the plan when the paid model is only simple-tier", () => {
    for (const capability of ["standard", "advanced"] as const)
      expect(
        pickAccount({ ...base, accounts: [claudeAhead(), paid()], capability, paidUse: "stretch" }),
      ).toBeNull();
  });

  it("bounces to another plan with room before paying", () => {
    const codex = subscription("codex", { remainingPercent: 70 });
    const pick = pickAccount({
      ...base,
      accounts: [claudeAhead(), codex, paid()],
      capability: "basic",
      paidUse: "stretch",
    });
    expect(pick?.selection.instanceId).toBe("codex");
    expect(pick?.selection.model).toBe("claude-haiku");
  });

  it("never pays when paid use is off, even when the plan is ahead", () => {
    expect(
      pickAccount({
        ...base,
        accounts: [claudeAhead(), paid()],
        capability: "basic",
        paidUse: "never",
      }),
    ).toBeNull();
  });

  it("uses paid models only as a fallback when told to", () => {
    expect(
      pickAccount({
        ...base,
        accounts: [claudeAhead(), paid()],
        capability: "basic",
        paidUse: "fallback",
      }),
    ).toBeNull();
    const blocked = subscription("claude", { reason: "quota_reserved", remainingPercent: 5 });
    expect(
      pickAccount({
        ...base,
        accounts: [blocked, paid()],
        capability: "basic",
        paidUse: "fallback",
      })?.selection.instanceId,
    ).toBe("openrouter");
  });

  it("stops paying at the daily cap", () => {
    expect(
      pickAccount({
        ...base,
        spentTodayUsd: 4.999,
        accounts: [claudeAhead(), paid()],
        capability: "basic",
        paidUse: "stretch",
      }),
    ).toBeNull();
  });

  it("never picks an unchecked or unpriced paid model", () => {
    for (const over of [{ checked: () => false }, { rateOf: () => null }])
      expect(
        pickAccount({
          ...base,
          accounts: [claudeAhead(), paid(over)],
          capability: "basic",
          paidUse: "stretch",
        }),
      ).toBeNull();
  });

  it("never picks a local model the user has not ticked", () => {
    const local = paid({
      provider: provider("local", "claudeAgent", [{ slug: "qwen-flash" }]),
      settings: { billing: "free", billingSet: false, use: false },
      ladder: { basic: "qwen-flash" },
      checked: () => true,
    });
    expect(
      pickAccount({
        ...base,
        accounts: [claudeAhead(), local],
        capability: "basic",
        paidUse: "stretch",
      }),
    ).toBeNull();
  });

  it("leaves a thread on the paid account the user chose", () => {
    expect(
      pickAccount({
        ...base,
        current: { instanceId: "openrouter", model: DEEPSEEK } as never,
        accounts: [subscription("claude"), paid()],
        capability: "advanced",
        paidUse: "never",
      }),
    ).toBeNull();
  });

  it("with cheapest, sends simple and everyday work to a strong enough paid model", () => {
    const strong = paid({ ladder: { standard: DEEPSEEK } });
    expect(
      pickAccount({
        ...base,
        accounts: [subscription("claude"), strong],
        capability: "standard",
        paidUse: "cheapest",
      })?.selection.instanceId,
    ).toBe("openrouter");
    expect(
      pickAccount({
        ...base,
        accounts: [subscription("claude"), strong],
        capability: "advanced",
        paidUse: "cheapest",
      }),
    ).toBeNull();
  });

  it("moves a blocked thread to any working plan, even one running ahead", () => {
    const blocked = subscription("claude", { reason: "sign_in_required" });
    const codexAhead = subscription("codex", {}, { usedPercent: 90, elapsedPercent: 50 });
    expect(
      pickAccount({
        ...base,
        accounts: [blocked, codexAhead],
        capability: "standard",
        paidUse: "never",
      })?.selection.instanceId,
    ).toBe("codex");
  });
});

describe("learning from results", () => {
  it("holds back a model only with enough picks and a clear share gone wrong", () => {
    expect(isStruggling({ picks: 12, problems: 5 })).toBe(true);
    expect(isStruggling({ picks: 12, problems: 4 })).toBe(false);
    expect(isStruggling({ picks: 5, problems: 5 })).toBe(false);
  });

  it("skips a struggling paid model and takes the next one", () => {
    const pick = pickAccount({
      current: onClaude,
      spentTodayUsd: 0,
      dailyCapUsd: 5,
      capability: "basic",
      paidUse: "stretch",
      accounts: [
        claudeAhead(),
        paid({ struggling: () => true }),
        paid({
          provider: provider("cheaperinference", "claudeAgent", [{ slug: "deepseek-v4.1-flash" }]),
          ladder: { basic: "deepseek-v4.1-flash" },
          rateOf: () => ({ input: 0.5e-6, cachedInput: 0.01e-6, output: 2e-6 }),
          checked: () => true,
        }),
      ],
    });
    expect(pick?.selection.instanceId).toBe("cheaperinference");
  });
});

describe("endpoint preference", () => {
  // Two gateways serving the same model, so only the order can tell them apart.
  const gateway = (instanceId: string, rate: Rate | null, over: Partial<PoolAccount> = {}) =>
    paid({
      provider: provider(instanceId, "claudeAgent", [{ slug: DEEPSEEK, isDefault: true }]),
      ladder: { basic: DEEPSEEK },
      rateOf: (model) => (model === DEEPSEEK ? rate : null),
      checked: () => true,
      ...over,
    });
  const times = (rate: Rate, factor: number): Rate => ({
    input: rate.input * factor,
    cachedInput: rate.cachedInput * factor,
    output: rate.output * factor,
  });
  const stretch = (accounts: ReadonlyArray<PoolAccount>, endpointOrder?: ReadonlyArray<string>) =>
    pickAccount({
      current: onClaude,
      spentTodayUsd: 0,
      dailyCapUsd: 5,
      capability: "basic",
      paidUse: "stretch",
      accounts: [claudeAhead(), ...accounts],
      ...(endpointOrder === undefined ? {} : { endpointOrder }),
    });

  it("follows the person's order between endpoints priced alike", () => {
    const both = [gateway("openrouter", FLASH_RATE), gateway("cheaperinference", FLASH_RATE)];
    // Registry order put OpenRouter first; the saved order says CheaperInference first.
    expect(stretch(both)?.selection.instanceId).toBe("openrouter");
    expect(stretch(both, ["cheaperinference", "openrouter"])?.selection.instanceId).toBe(
      "cheaperinference",
    );
  });

  it("accepts a listed endpoint slightly dearer, but not a third dearer", () => {
    const near = [
      gateway("openrouter", FLASH_RATE),
      gateway("cheaperinference", times(FLASH_RATE, 1.05)),
    ];
    expect(stretch(near, ["cheaperinference"])?.selection.instanceId).toBe("cheaperinference");
    const dear = [
      gateway("openrouter", FLASH_RATE),
      gateway("cheaperinference", times(FLASH_RATE, 3)),
    ];
    expect(stretch(dear, ["cheaperinference"])?.selection.instanceId).toBe("openrouter");
  });

  it("puts a free local model before any listed endpoint", () => {
    const pick = stretch(
      [
        gateway("cheaperinference", FLASH_RATE),
        gateway("local", null, {
          settings: { billing: "free", billingSet: true, use: true },
        }),
      ],
      ["cheaperinference", "local"],
    );
    expect(pick?.selection.instanceId).toBe("local");
  });
});

describe("spend limit", () => {
  const limits = (over: Partial<SpendLimits> = {}): SpendLimits => ({
    billing: "paid",
    spentTodayUsd: 0,
    capUsd: 5,
    unpricedToday: 0,
    estimateUsd: 0.02,
    ...over,
  });

  it("lets a plan or a local account through whatever the paid spend is", () => {
    for (const billing of ["subscription", "free"] as const)
      expect(
        spendRefusal({
          billing,
          spentTodayUsd: 100,
          capUsd: 5,
          unpricedToday: 3,
          estimateUsd: null,
        }),
      ).toBeNull();
  });

  it("stops the next paid turn once the estimate would pass the day's limit", () => {
    expect(spendRefusal(limits({ spentTodayUsd: 4.9 }))).toBeNull();
    const refusal = spendRefusal(limits({ spentTodayUsd: 4.99 }));
    expect(refusal?.title).toBe("Daily paid limit reached");
    expect(refusal?.message).toContain("$4.99 of the $5.00 daily limit");
    expect(refusal?.message).toContain("cost about $0.02");
  });

  it("gives a used-up day a reset time so the thread resumes, but not a turn over the whole limit", () => {
    const dayResetsAt = "2026-11-11T05:00:00.000Z";
    expect(spendRefusal(limits({ spentTodayUsd: 4.99, dayResetsAt }))).toMatchObject({
      failureClass: "usage_limit",
      code: "paid_spend_limit",
      resetAt: dayResetsAt,
    });
    expect(
      spendRefusal(
        limits({
          dayResetsAt,
          unattended: { spentTodayUsd: 1, capUsd: 1 },
        }),
      ),
    ).toMatchObject({
      title: "Unattended paid limit reached",
      failureClass: "usage_limit",
      resetAt: dayResetsAt,
    });
    // Tomorrow would refuse it again: no resume is promised to the recovery worker.
    const tooBig = spendRefusal(limits({ capUsd: 0.01, dayResetsAt }));
    expect(tooBig?.title).toBe("Daily paid limit reached");
    expect(tooBig?.failureClass).toBeUndefined();
    expect(tooBig?.resetAt).toBeUndefined();
    // Refusals that a new day does not fix carry no reset either.
    expect(spendRefusal(limits({ estimateUsd: null, dayResetsAt }))?.resetAt).toBeUndefined();
  });

  it("reads unpriced, unreadable and unpriceable spending as a reason not to spend", () => {
    expect(spendRefusal(limits({ unpricedToday: 2 }))?.title).toBe("Daily limit cannot be checked");
    expect(spendRefusal(limits({ spentTodayUsd: Number.POSITIVE_INFINITY }))?.title).toBe(
      "Paid spending could not be checked",
    );
    expect(spendRefusal(limits({ estimateUsd: null }))?.title).toBe(
      "Paid model has no known price",
    );
  });

  it("holds turns nobody started to their own, lower limit", () => {
    expect(spendRefusal(limits({ unattended: { spentTodayUsd: 1.9, capUsd: 2 } }))).toBeNull();
    expect(spendRefusal(limits({ unattended: { spentTodayUsd: 1.99, capUsd: 2 } }))?.title).toBe(
      "Unattended paid limit reached",
    );
    // Zero is off, not "no spending allowed".
    expect(spendRefusal(limits({ unattended: { spentTodayUsd: 9, capUsd: 0 } }))).toBeNull();
  });
});

describe("prices and spend", () => {
  it("prices a turn from uncached, cached and output tokens", () => {
    expect(turnCostUsd(FLASH_RATE, { input: 108_680, cached: 54_272, output: 81 })).toBeCloseTo(
      54_408 * 0.15e-6 + 54_272 * 0.003e-6 + 81 * 0.6e-6,
      12,
    );
    expect(turnEstimateUsd(FLASH_RATE)).toBeLessThan(0.03);
  });

  it("reads OpenRouter prices, keeping the dearest time-of-day override", () => {
    const rates = parseModelRates({
      data: [
        {
          id: DEEPSEEK,
          pricing: {
            prompt: "0.00000015",
            completion: "0.0000006",
            input_cache_read: "0.000000003",
            overrides: [
              { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" },
            ],
          },
        },
      ],
    });
    expect(rates.get(DEEPSEEK)).toEqual({ input: 0.3e-6, output: 1.2e-6, cachedInput: 0.006e-6 });
  });

  it("reads CheaperInference prices per million", () => {
    const rate = parseModelRates({
      data: [
        {
          id: "deepseek-v4.1-flash",
          pricing: {
            input_per_million: "0.067500",
            output_per_million: "0.270000",
            cache_read_input_per_million: "0.00135",
          },
        },
      ],
    }).get("deepseek-v4.1-flash");
    expect(rate?.input).toBeCloseTo(0.0675e-6, 15);
    expect(rate?.output).toBeCloseTo(0.27e-6, 15);
    expect(rate?.cachedInput).toBeCloseTo(0.00135e-6, 15);
  });

  it("ignores lists it cannot read", () => {
    expect(parseModelRates(null).size).toBe(0);
    expect(parseModelRates({ data: [{ id: "x", pricing: { prompt: "free" } }] }).size).toBe(0);
  });

  it("knows a tool call when it sees one", () => {
    expect(
      isToolCall({
        content: [{ type: "tool_use", name: "read_file", input: { path: "README.md" } }],
      }),
    ).toBe(true);
    expect(isToolCall({ content: [{ type: "text", text: "README.md says hi" }] })).toBe(false);
  });

  it("finds New York midnight across daylight saving", () => {
    // 2026-10-19 15:00 UTC is 11:00 EDT; midnight EDT is 04:00 UTC.
    expect(
      DateTime.formatIso(DateTime.makeUnsafe(newYorkDayStart(Date.UTC(2026, 9, 19, 15)))),
    ).toBe("2026-10-19T04:00:00.000Z");
    // 2026-12-01 03:00 UTC is 22:00 EST on Nov 30; midnight EST is 05:00 UTC.
    expect(DateTime.formatIso(DateTime.makeUnsafe(newYorkDayStart(Date.UTC(2026, 11, 1, 3))))).toBe(
      "2026-11-30T05:00:00.000Z",
    );
  });

  it("finds the next New York midnight, including the 25-hour day clocks go back", () => {
    const next = (now: number) => DateTime.formatIso(DateTime.makeUnsafe(newYorkNextDayStart(now)));
    expect(next(Date.UTC(2026, 9, 19, 15))).toBe("2026-10-20T04:00:00.000Z");
    // 2026-11-01 starts at 04:00 UTC (EDT) and ends at 05:00 UTC (EST).
    expect(next(Date.UTC(2026, 10, 1, 4))).toBe("2026-11-02T05:00:00.000Z");
    expect(next(Date.UTC(2026, 10, 2, 4, 59))).toBe("2026-11-02T05:00:00.000Z");
  });
});

describe("quota-aware fallback", () => {
  const pick = (accounts: PoolAccount[], current = onClaude) =>
    pickAccount({
      accounts,
      current,
      capability: "basic",
      currentFailed: true,
      paidUse: "stretch",
      dailyCapUsd: 10,
      spentTodayUsd: 0,
    });
  it("does not switch Sonnet to an exhausted paid Grok endpoint", () => {
    const grok = paid({ reason: "quota_reserved" });
    expect(pick([subscription("claude"), grok])).toBeNull();
  });
  it("stops when all accounts are exhausted", () => {
    expect(
      pick([
        subscription("claude", { reason: "quota_reserved" }),
        subscription("second", { reason: "quota_reserved" }),
        paid({ reason: "quota_reserved" }),
      ]),
    ).toBeNull();
  });
  it("retains normal switching to an available paid endpoint", () => {
    expect(pick([subscription("claude"), paid()])?.selection.instanceId).toBe("openrouter");
  });
  it("never retries the failed paid instance as its own fallback", () => {
    expect(pick([paid()], { instanceId: "openrouter", model: DEEPSEEK } as never)).toBeNull();
    expect(
      pick([paid(), subscription("claude")], { instanceId: "openrouter", model: DEEPSEEK } as never)
        ?.selection.instanceId,
    ).toBe("claude");
  });
  it("moves to another plan's working model when only one model's allowance is used up there", () => {
    // 2026-11-10: Claude 2 ran out for the session while the other plan had only Fable used up.
    const second = subscription("second", { limited: (model) => model === "claude-haiku" });
    expect(pick([subscription("claude"), second])?.selection).toEqual({
      instanceId: "second",
      model: "claude-sonnet",
    });
  });
  it("stays on the account with another model when its own model is the one used up", () => {
    const claude = subscription("claude", { limited: (model) => model === "claude-sonnet" });
    const routed = pickAccount({
      accounts: [claude, subscription("second", { reason: "quota_reserved" })],
      current: onClaude,
      capability: "standard",
      paidUse: "never",
      dailyCapUsd: 10,
      spentTodayUsd: 0,
    });
    expect(routed?.selection).toEqual({ instanceId: "claude", model: "claude-opus" });
    expect(routed?.reason).toContain("claude-sonnet on claude hit its usage limit");
  });
  it("prefers another plan with room over changing model on the same account", () => {
    const claude = subscription("claude", { limited: (model) => model === "claude-sonnet" });
    expect(
      pickAccount({
        accounts: [claude, subscription("second")],
        current: onClaude,
        capability: "standard",
        paidUse: "never",
        dailyCapUsd: 10,
        spentTodayUsd: 0,
      })?.selection,
    ).toEqual({ instanceId: "second", model: "claude-sonnet" });
  });
  it("never downgrades an advanced or standard task to a weaker tier when its rung is limited", () => {
    const opusOut = subscription("claude", { limited: (model) => model === "claude-opus" });
    const secondOpusOut = subscription("second", { limited: (model) => model === "claude-opus" });
    // Advanced task: neither account has an available advanced model -> return null to pause until reset.
    expect(
      pickAccount({
        accounts: [opusOut, secondOpusOut],
        current: { instanceId: "claude", model: "claude-opus" } as never,
        capability: "advanced",
        currentFailed: true,
        paidUse: "never",
        dailyCapUsd: 10,
        spentTodayUsd: 0,
      }),
    ).toBeNull();
    // Standard task: both standard and advanced are limited -> never drop down to basic (Haiku).
    const sonnetAndOpusOut = subscription("claude", {
      limited: (model) => model === "claude-sonnet" || model === "claude-opus",
    });
    expect(
      pickAccount({
        accounts: [sonnetAndOpusOut],
        current: onClaude,
        capability: "standard",
        paidUse: "never",
        dailyCapUsd: 10,
        spentTodayUsd: 0,
      }),
    ).toBeNull();
    // Another subscription that only defines basic/standard cannot absorb an advanced task.
    const noAdvanced = subscription("second", {
      ladder: { basic: "claude-haiku", standard: "claude-sonnet" },
    });
    expect(
      pickAccount({
        accounts: [subscription("claude", { reason: "quota_reserved" }), noAdvanced],
        current: { instanceId: "claude", model: "claude-opus" } as never,
        capability: "advanced",
        currentFailed: true,
        paidUse: "never",
        dailyCapUsd: 10,
        spentTodayUsd: 0,
      }),
    ).toBeNull();
  });
  it("preserves the paid spending prohibition", () => {
    expect(
      pickAccount({
        accounts: [subscription("claude"), paid()],
        current: onClaude,
        capability: "basic",
        currentFailed: true,
        paidUse: "never",
        dailyCapUsd: 10,
        spentTodayUsd: 0,
      }),
    ).toBeNull();
  });
});

describe("sameModelAccount (a limit move keeps the model, 2026-11-23)", () => {
  const thread = {
    instanceId: "claude",
    model: "claude-opus",
    options: [{ id: "effort", value: "high" }],
  } as unknown as ModelSelection;
  const failed = subscription("claude", { reason: "quota_reserved" });

  it("moves to another plan with that model, keeping the model and its options", () => {
    const pick = sameModelAccount({
      accounts: [
        failed,
        subscription("claude-2"),
        subscription("claude-3", { remainingPercent: 90 }),
      ],
      current: thread,
    });
    expect(pick?.selection).toEqual({
      instanceId: "claude-3",
      model: "claude-opus",
      options: [{ id: "effort", value: "high" }],
    });
    expect(pick?.reason).toContain("with the same model");
  });
  it("waits when the only other plan has used up that model, with others still running", () => {
    expect(
      sameModelAccount({
        accounts: [
          failed,
          subscription("claude-2", { limited: (model) => model === "claude-opus" }),
        ],
        current: thread,
      }),
    ).toBeNull();
  });
  it("never moves to a plan without the model, a paid account or one left unticked", () => {
    const codex: PoolAccount = {
      ...subscription("codex"),
      provider: provider("codex", "codex", [{ slug: "claude-opus" }]),
    };
    expect(
      sameModelAccount({
        accounts: [
          failed,
          codex,
          paid(),
          subscription("claude-2", {
            settings: { billing: "subscription", billingSet: false, use: false },
          }),
          subscription("claude-3", { reason: "quota_reserved" }),
        ],
        current: thread,
      }),
    ).toBeNull();
  });
  it("takes a plan running ahead of its week over waiting, but one on pace first", () => {
    const ahead = subscription(
      "claude-2",
      { remainingPercent: 90 },
      { usedPercent: 60, elapsedPercent: 20 },
    );
    expect(
      sameModelAccount({ accounts: [failed, ahead], current: thread })?.selection.instanceId,
    ).toBe("claude-2");
    expect(
      sameModelAccount({
        accounts: [failed, ahead, subscription("claude-3", { remainingPercent: 30 })],
        current: thread,
      })?.selection.instanceId,
    ).toBe("claude-3");
  });
});

describe("roomierAccount (fresh scheduled runs, 2026-11-12)", () => {
  const task = {
    instanceId: "claude",
    model: "claude-opus",
    options: [{ id: "effort", value: "high" }],
  } as unknown as ModelSelection;
  const second = (over: Partial<PoolAccount> = {}) =>
    subscription("claude-2", { remainingPercent: 90, ...over });

  it("moves to the plan with more room, keeping the model and its options", () => {
    const pick = roomierAccount({
      accounts: [subscription("claude", { remainingPercent: 20 }), second()],
      current: task,
    });
    expect(pick?.selection).toEqual({
      instanceId: "claude-2",
      model: "claude-opus",
      options: [{ id: "effort", value: "high" }],
    });
    expect(pick?.reason).toContain("more room");
  });
  it("stays sticky when the current plan is comfortable (>=25%) and the lead is under 15%", () => {
    expect(
      roomierAccount({
        accounts: [
          subscription("claude", { remainingPercent: 70 }),
          second({ remainingPercent: 84 }),
        ],
        current: task,
      }),
    ).toBeNull();
  });
  it("moves when the current plan is comfortable (>=25%) and another leads by at least 15%", () => {
    const pick = roomierAccount({
      accounts: [
        subscription("claude", { remainingPercent: 70 }),
        second({ remainingPercent: 85 }),
      ],
      current: task,
    });
    expect(pick?.selection).toMatchObject({ instanceId: "claude-2", model: "claude-opus" });
  });
  it("moves immediately on any lead once the current plan drops below 25%", () => {
    const pick = roomierAccount({
      accounts: [
        subscription("claude", { remainingPercent: 20 }),
        second({ remainingPercent: 22 }),
      ],
      current: task,
    });
    expect(pick?.selection).toMatchObject({ instanceId: "claude-2", model: "claude-opus" });
  });
  it("stays when its own plan has as much room or more", () => {
    expect(
      roomierAccount({
        accounts: [subscription("claude", { remainingPercent: 90 }), second()],
        current: task,
      }),
    ).toBeNull();
  });
  it("moves off a plan that has no room even when the other has less left", () => {
    const pick = roomierAccount({
      accounts: [
        subscription("claude", { remainingPercent: 50, reason: "quota_reserved" }),
        second({ remainingPercent: 40 }),
      ],
      current: task,
    });
    expect(pick?.selection).toMatchObject({ instanceId: "claude-2", model: "claude-opus" });
  });
  it("never moves to a plan without the model, a paid account, or another driver", () => {
    const noOpus = second();
    const withoutModel = {
      ...noOpus,
      provider: provider("claude-2", "claudeAgent", [{ slug: "claude-sonnet" }]),
    };
    expect(
      roomierAccount({
        accounts: [subscription("claude", { remainingPercent: 10 }), withoutModel, paid()],
        current: task,
      }),
    ).toBeNull();
    const codex = {
      ...second(),
      provider: provider("claude-2", "codex", [{ slug: "claude-opus" }]),
    };
    expect(
      roomierAccount({
        accounts: [subscription("claude", { remainingPercent: 10 }), codex],
        current: task,
      }),
    ).toBeNull();
    expect(
      roomierAccount({
        accounts: [paid(), second()],
        current: { ...task, instanceId: "openrouter" as ModelSelection["instanceId"] },
      }),
    ).toBeNull();
  });
});

describe("Auto-Pilot tier preservation, tie-breaking, and unmetered subscriptions", () => {
  const unmeteredCodex = (over: Partial<PoolAccount> = {}): PoolAccount => ({
    provider: {
      ...provider("codex", "codex", [
        { slug: "gpt-5.4-mini" },
        { slug: "gpt-6.1-sol", isDefault: true },
        { slug: "gpt-6.2-astra" },
      ]),
      usageLimits: {
        checkedAt: "2026-11-29T17:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported" },
      },
    } as unknown as ServerProvider,
    settings: { billing: "subscription", billingSet: false, use: true },
    reason: "quota_unknown",
    remainingPercent: null,
    pace: null,
    ladder: {
      basic: "gpt-5.4-mini",
      standard: "gpt-6.1-sol",
      advanced: "gpt-6.2-astra",
    },
    rateOf: () => null,
    checked: () => false,
    ...over,
  });

  const antigravity = (instanceId: string, remainingPercent = 100): PoolAccount => ({
    provider: provider(instanceId, "antigravity", [
      { slug: "gemini-3.8-flash" },
      { slug: "gemini-4-carbon", isDefault: true },
    ]),
    settings: { billing: "subscription", billingSet: false, use: true },
    reason: "available",
    remainingPercent,
    pace: null,
    ladder: {
      basic: "gemini-3.8-flash",
      standard: "gemini-3.8-flash",
      advanced: "gemini-4-carbon",
    },
    rateOf: () => null,
    checked: () => false,
  });

  it("preserves the current advanced tier when capability is unknown during an account move", () => {
    const blockedClaude = subscription("claudeAgent", {
      reason: "quota_reserved",
      remainingPercent: 0,
    });
    const ag = antigravity("antigravity_rm", 100);
    const pick = pickAccount({
      accounts: [blockedClaude, ag],
      current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
      capability: "unknown",
      paidUse: "never",
      spentTodayUsd: 0,
      dailyCapUsd: 5,
    });
    expect(pick?.selection).toEqual({
      instanceId: "antigravity_rm",
      model: "gemini-4-carbon",
    });
  });

  it("breaks subscription remainingPercent ties using endpointOrder instead of instanceId order", () => {
    const blockedClaude = subscription("claudeAgent", {
      reason: "quota_reserved",
      remainingPercent: 0,
    });
    const cs = antigravity("antigravity", 100);
    const rm = antigravity("antigravity_antigravity_rm", 100);
    // Without endpointOrder, alphabetical order picks "antigravity" first.
    expect(
      pickAccount({
        accounts: [blockedClaude, cs, rm],
        current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
        capability: "advanced",
        paidUse: "never",
        spentTodayUsd: 0,
        dailyCapUsd: 5,
      })?.selection.instanceId,
    ).toBe("antigravity");
    // With endpointOrder naming RM first, the tie breaks to RM.
    expect(
      pickAccount({
        accounts: [blockedClaude, cs, rm],
        current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
        capability: "advanced",
        paidUse: "never",
        spentTodayUsd: 0,
        dailyCapUsd: 5,
        endpointOrder: ["antigravity_antigravity_rm", "antigravity"],
      })?.selection.instanceId,
    ).toBe("antigravity_antigravity_rm");
  });

  it("uses an unmetered healthy subscription as last subscription resort when blocked, never beating metered room", () => {
    const blockedClaude = subscription("claudeAgent", {
      reason: "quota_reserved",
      remainingPercent: 0,
    });
    const codex = unmeteredCodex();
    const unprobed = subscription("broken", { reason: "quota_unknown", remainingPercent: null });
    // No metered plan has room -> falls back to unmetered-healthy Codex (not unprobed broken account).
    const fallback = pickAccount({
      accounts: [blockedClaude, unprobed, codex],
      current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
      capability: "unknown",
      paidUse: "never",
      spentTodayUsd: 0,
      dailyCapUsd: 5,
    });
    expect(fallback?.selection).toEqual({ instanceId: "codex", model: "gpt-6.2-astra" });
    // When a metered plan IS available, metered always wins over unmetered.
    const metered = antigravity("antigravity_rm", 50);
    const preferred = pickAccount({
      accounts: [blockedClaude, codex, metered],
      current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
      capability: "advanced",
      paidUse: "never",
      spentTodayUsd: 0,
      dailyCapUsd: 5,
    });
    expect(preferred?.selection.instanceId).toBe("antigravity_rm");
  });

  it("keeps a healthy unheld unmetered subscription on its own account in roomierAccount", () => {
    const codex = unmeteredCodex();
    const ag = antigravity("antigravity_rm", 100);
    // Healthy unheld Codex job should stay on Codex instead of overflowing to fallback.
    expect(
      roomierAccount({
        accounts: [codex, ag],
        current: { instanceId: "codex", model: "gpt-6.2-astra" } as never,
        fallback: { instanceId: "antigravity_rm", model: "gemini-4-carbon" } as never,
      }),
    ).toBeNull();
    // When Codex IS held, it overflows cleanly to fallback.
    expect(
      roomierAccount({
        accounts: [codex, ag],
        current: { instanceId: "codex", model: "gpt-6.2-astra" } as never,
        fallback: { instanceId: "antigravity_rm", model: "gemini-4-carbon" } as never,
        held: true,
      })?.selection,
    ).toEqual({ instanceId: "antigravity_rm", model: "gemini-4-carbon" });
  });

  it("starts a held item's named fallback on an unmetered healthy subscription (2026-11-28 board holds)", () => {
    // The pool at 10:02 on 2026-11-28 for item_8ab46b79: Antigravity CS held for Gemini, both
    // Antigravity readings stale, Codex a ChatGPT-managed plan with no usage meter.
    const stale = (instanceId: string) => ({
      ...antigravity(instanceId),
      reason: "quota_stale" as const,
    });
    const fallback = {
      instanceId: "codex",
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "low" }],
    } as never;
    const accounts = [stale("antigravity"), stale("antigravity_antigravity_rm"), unmeteredCodex()];
    const current = { instanceId: "antigravity", model: "gemini-3.8-flash" } as never;
    const pick = roomierAccount({ accounts, current, fallback, what: "this item", held: true });
    expect(pick?.selection).toEqual(fallback);
    expect(pick?.billing).toBe("subscription");
    // A Codex account that is merely unprobed, or switched off, is still not a fallback.
    const unprobed = unmeteredCodex({
      provider: { ...unmeteredCodex().provider, usageLimits: undefined } as never,
    });
    expect(
      roomierAccount({ accounts: [stale("antigravity"), unprobed], current, fallback, held: true }),
    ).toBeNull();
    const off = unmeteredCodex({
      settings: { billing: "subscription", billingSet: false, use: false },
    });
    expect(
      roomierAccount({ accounts: [stale("antigravity"), off], current, fallback, held: true }),
    ).toBeNull();
    // A fallback model the account does not offer is never started.
    expect(
      roomierAccount({
        accounts,
        current,
        fallback: { instanceId: "codex", model: "gpt-9" } as never,
        held: true,
      }),
    ).toBeNull();
  });

  it("breaks roomierAccount and sameModelAccount ties using endpointOrder", () => {
    const failed = subscription("claudeAgent", { reason: "quota_reserved", remainingPercent: 0 });
    const a = subscription("claude-a", { remainingPercent: 100 });
    const b = subscription("claude-b", { remainingPercent: 100 });
    expect(
      sameModelAccount({
        accounts: [failed, a, b],
        current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
        endpointOrder: ["claude-b", "claude-a"],
      })?.selection.instanceId,
    ).toBe("claude-b");
    expect(
      roomierAccount({
        accounts: [failed, a, b],
        current: { instanceId: "claudeAgent", model: "claude-opus" } as never,
        endpointOrder: ["claude-b", "claude-a"],
      })?.selection.instanceId,
    ).toBe("claude-b");
  });

  it("preserves an above-ladder model on same-driver subscription failover instead of downgrading to ladder.advanced", () => {
    const agWithNeon = (instanceId: string, over: Partial<PoolAccount> = {}): PoolAccount => ({
      ...antigravity(instanceId, 100),
      provider: provider(instanceId, "antigravity", [
        { slug: "gemini-3.8-flash" },
        { slug: "gemini-4-carbon", isDefault: true },
        { slug: "gemini-4-neon" },
      ]),
      ...over,
    });
    const failed = agWithNeon("antigravity", { reason: "quota_reserved", remainingPercent: 0 });
    const backup = agWithNeon("antigravity_rm", { remainingPercent: 100 });
    const failoverPick = pickAccount({
      accounts: [failed, backup],
      current: { instanceId: "antigravity", model: "gemini-4-neon" } as never,
      capability: "advanced",
      currentFailed: true,
      paidUse: "never",
      spentTodayUsd: 0,
      dailyCapUsd: 5,
    });
    expect(failoverPick?.selection).toEqual({
      instanceId: "antigravity_rm",
      model: "gemini-4-neon",
    });

    // If gemini-4-neon is model-limited on the backup, fall back to ladder.advanced.
    const neonLimitedBackup = agWithNeon("antigravity_rm", {
      limited: (model) => model === "gemini-4-neon",
    });
    expect(
      pickAccount({
        accounts: [failed, neonLimitedBackup],
        current: { instanceId: "antigravity", model: "gemini-4-neon" } as never,
        capability: "advanced",
        currentFailed: true,
        paidUse: "never",
        spentTodayUsd: 0,
        dailyCapUsd: 5,
      })?.selection,
    ).toEqual({ instanceId: "antigravity_rm", model: "gemini-4-carbon" });

    // On a non-failed new thread where the task only needs basic, still pick ladder.basic.
    const ahead = agWithNeon("antigravity", {
      remainingPercent: 40,
      pace: { usedPercent: 60, elapsedPercent: 20 },
    });
    expect(
      pickAccount({
        accounts: [ahead, backup],
        current: { instanceId: "antigravity", model: "gemini-4-neon" } as never,
        capability: "basic",
        currentFailed: false,
        paidUse: "never",
        spentTodayUsd: 0,
        dailyCapUsd: 5,
      })?.selection,
    ).toEqual({ instanceId: "antigravity_rm", model: "gemini-3.8-flash" });
  });

  it("fails over a held free local account to its explicit subscription fallback via overflow", () => {
    const localAccount: PoolAccount = {
      provider: provider("local", "claudeAgent", [{ slug: "qwen4-35b-a3b" }]),
      settings: { billing: "free", billingSet: false, use: false },
      reason: "quota_reserved",
      remainingPercent: 0,
      pace: null,
      ladder: { basic: "qwen4-35b-a3b" },
      rateOf: () => null,
      checked: () => false,
    };
    const alphaAhead: PoolAccount = {
      provider: provider("antigravity_antigravity_alpha", "antigravity", [
        { slug: "gemini-4-neon" },
      ]),
      settings: { billing: "subscription", billingSet: false, use: true },
      reason: "available",
      remainingPercent: 25,
      // aheadBy = 75 - 10 = 65 (>= 10), so hasRoom is false, yet available when held.
      pace: { usedPercent: 75, elapsedPercent: 10 },
      ladder: { advanced: "gemini-4-neon" },
      rateOf: () => null,
      checked: () => false,
    };
    const current = { instanceId: "local", model: "qwen4-35b-a3b" } as never;
    const fallback = {
      instanceId: "antigravity_antigravity_alpha",
      model: "gemini-4-neon",
    } as never;

    // When held, a free primary delegates directly to overflow(..., true) and uses its explicit fallback.
    expect(
      roomierAccount({
        accounts: [localAccount, alphaAhead],
        current,
        fallback,
        held: true,
      })?.selection,
    ).toEqual(fallback);

    // When NOT held, a free primary stays on local and does not overflow.
    expect(
      roomierAccount({
        accounts: [localAccount, alphaAhead],
        current,
        fallback,
        held: false,
      }),
    ).toBeNull();

    // Paid, disabled, or model-limited fallbacks are still rejected even when held.
    expect(
      roomierAccount({
        accounts: [localAccount, paid()],
        current,
        fallback: { instanceId: "openrouter", model: DEEPSEEK } as never,
        held: true,
      }),
    ).toBeNull();
    expect(
      roomierAccount({
        accounts: [localAccount, { ...alphaAhead, limited: (slug) => slug === "gemini-4-neon" }],
        current,
        fallback,
        held: true,
      }),
    ).toBeNull();
    expect(
      roomierAccount({
        accounts: [
          localAccount,
          { ...alphaAhead, settings: { billing: "subscription", billingSet: false, use: false } },
        ],
        current,
        fallback,
        held: true,
      }),
    ).toBeNull();
  });

  it("relaxes weekly pace in roomierAccount and overflow when held while preserving strict pace when unheld", () => {
    const ag = (instanceId: string, over: Partial<PoolAccount> = {}): PoolAccount => ({
      provider: provider(instanceId, "antigravity", [{ slug: "gemini-4-neon" }]),
      settings: { billing: "subscription", billingSet: false, use: true },
      reason: "available",
      remainingPercent: 80,
      pace: { usedPercent: 20, elapsedPercent: 50 },
      ladder: { advanced: "gemini-4-neon" },
      rateOf: () => null,
      checked: () => false,
      ...over,
    });
    const current = {
      instanceId: "antigravity_antigravity_rm_2",
      model: "gemini-4-neon",
    } as never;
    const heldPrimary = ag("antigravity_antigravity_rm_2", {
      reason: "quota_reserved",
      remainingPercent: 0,
      limited: (slug) => slug === "gemini-4-neon",
    });
    const aheadSibling = ag("antigravity_antigravity_rm", {
      remainingPercent: 30,
      pace: { usedPercent: 70, elapsedPercent: 10 },
    });
    const roomySibling = ag("antigravity_antigravity_alpha", {
      remainingPercent: 90,
      pace: { usedPercent: 10, elapsedPercent: 50 },
    });
    const unmeteredSibling = ag("antigravity_unmetered", {
      provider: {
        ...provider("antigravity_unmetered", "antigravity", [{ slug: "gemini-4-neon" }]),
        usageLimits: {
          fetchedAt: "2026-12-13T00:00:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported", message: "unsupported" },
        },
      } as never,
      reason: "quota_unknown",
      remainingPercent: null,
      pace: null,
    });

    // Held primary prefers a same-driver sibling with room over one running ahead of pace.
    expect(
      roomierAccount({
        accounts: [heldPrimary, aheadSibling, roomySibling],
        current,
        held: true,
      })?.selection.instanceId,
    ).toBe("antigravity_antigravity_alpha");

    // When only an ahead-of-pace available sibling exists, held failover picks it instead of deadlocking.
    expect(
      roomierAccount({
        accounts: [heldPrimary, aheadSibling],
        current,
        held: true,
      })?.selection.instanceId,
    ).toBe("antigravity_antigravity_rm");

    // When no available sibling exists, held failover picks an unmetered healthy sibling.
    expect(
      roomierAccount({
        accounts: [heldPrimary, unmeteredSibling],
        current,
        held: true,
      })?.selection.instanceId,
    ).toBe("antigravity_unmetered");

    // When NOT held, proactive balancing still requires hasRoom (does not move to ahead-of-pace sibling).
    const unheldPrimary = ag("antigravity_antigravity_rm_2", {
      remainingPercent: 40,
      pace: { usedPercent: 60, elapsedPercent: 50 },
    });
    expect(
      roomierAccount({
        accounts: [unheldPrimary, aheadSibling],
        current,
        held: false,
      }),
    ).toBeNull();

    // When all same-driver siblings are limited and held === true, overflow accepts an ahead-of-pace subscription fallback.
    const codexAhead: PoolAccount = {
      provider: provider("codex", "codex", [{ slug: "gpt-6.2-astra" }]),
      settings: { billing: "subscription", billingSet: false, use: true },
      reason: "available",
      remainingPercent: 20,
      pace: { usedPercent: 80, elapsedPercent: 10 },
      ladder: { advanced: "gpt-6.2-astra" },
      rateOf: () => null,
      checked: () => false,
    };
    const fallback = { instanceId: "codex", model: "gpt-6.2-astra" } as never;
    expect(
      roomierAccount({
        accounts: [heldPrimary, codexAhead],
        current,
        fallback,
        held: true,
      })?.selection,
    ).toEqual(fallback);

    // When NOT held, overflow still requires hasRoom/unmetered on the fallback.
    expect(
      roomierAccount({
        accounts: [
          ag("antigravity_antigravity_rm_2", {
            remainingPercent: 30,
            pace: { usedPercent: 70, elapsedPercent: 10 },
          }),
          codexAhead,
        ],
        current,
        fallback,
        held: false,
      }),
    ).toBeNull();
  });

  it("collects admitted failover candidates with same-driver preference, subscription safety, and lane isolation", () => {
    const providers = [
      provider("antigravity_rm_2", "antigravity", [{ slug: "gemini-4-neon" }]),
      provider("antigravity_rm", "antigravity", [{ slug: "gemini-4-neon" }]),
      provider("antigravity_alpha", "antigravity", [{ slug: "gemini-4-neon" }]),
      {
        ...provider("antigravity_off", "antigravity", [{ slug: "gemini-4-neon" }]),
        enabled: false,
      },
      {
        ...provider("antigravity_err", "antigravity", [{ slug: "gemini-4-neon" }]),
        status: "error" as const,
      },
      provider("codex", "codex", [{ slug: "gpt-6.2-astra" }]),
      provider("openrouter", "claudeAgent", [{ slug: "claude-opus" }]),
    ];

    // Prefers same-driver same-model explicit fallback first, then remaining ready same-driver siblings.
    expect(
      collectAdmitFailoverCandidates({
        providers,
        primary: { instanceId: "antigravity_rm_2", model: "gemini-4-neon" } as never,
        fallback: { instanceId: "antigravity_alpha", model: "gemini-4-neon" } as never,
      }).map((c) => `${c.instanceId}/${c.model}`),
    ).toEqual(["antigravity_alpha/gemini-4-neon", "antigravity_rm/gemini-4-neon"]);

    // Cross-driver explicit fallback comes after same-driver siblings and skips paid / disabled / unready / disallowed accounts.
    expect(
      collectAdmitFailoverCandidates({
        providers,
        primary: { instanceId: "antigravity_rm_2", model: "gemini-4-neon" } as never,
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" } as never,
        autoPilotAccounts: {
          antigravity_alpha: { use: false },
        },
      }).map((c) => `${c.instanceId}/${c.model}`),
    ).toEqual(["antigravity_rm/gemini-4-neon", "codex/gpt-6.2-astra"]);

    // allowInstance enforces Claude-only lane isolation.
    expect(
      collectAdmitFailoverCandidates({
        providers: [
          provider("claudeAgent", "claudeAgent", [{ slug: "claude-opus" }]),
          provider("claude-2", "claudeAgent", [{ slug: "claude-opus" }]),
          provider("codex", "codex", [{ slug: "gpt-6.2-astra" }]),
        ],
        primary: { instanceId: "claudeAgent", model: "claude-opus" } as never,
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" } as never,
        allowInstance: (id) => id === "local" || id === "claudeAgent" || id === "claude-2",
      }).map((c) => `${c.instanceId}/${c.model}`),
    ).toEqual(["claude-2/claude-opus"]);

    // allowOptedOutFallback permits an explicit guide fallback with use=false while still
    // skipping unsolicited use=false siblings, paid overrides, and disabled providerInstances.
    expect(
      collectAdmitFailoverCandidates({
        providers,
        primary: { instanceId: "antigravity_rm_2", model: "gemini-4-neon" } as never,
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" } as never,
        autoPilotAccounts: {
          antigravity_alpha: { use: false },
          codex: { use: false },
        },
        allowOptedOutFallback: true,
      }).map((c) => `${c.instanceId}/${c.model}`),
    ).toEqual(["antigravity_rm/gemini-4-neon", "codex/gpt-6.2-astra"]);

    expect(
      collectAdmitFailoverCandidates({
        providers,
        primary: { instanceId: "antigravity_rm_2", model: "gemini-4-neon" } as never,
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" } as never,
        providerInstances: {
          codex: { driver: "codex" as never, enabled: false },
        },
        autoPilotAccounts: {
          antigravity_alpha: { use: false },
          codex: { use: false },
        },
        allowOptedOutFallback: true,
      }).map((c) => `${c.instanceId}/${c.model}`),
    ).toEqual(["antigravity_rm/gemini-4-neon"]);
  });
});
