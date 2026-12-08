import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type OrgModelGuide } from "@t3tools/contracts";

import * as ModelGuide from "./ModelGuide.ts";

const job = (instanceId: string, model: string, effort?: string) => ({
  instanceId,
  model,
  ...(effort === undefined ? {} : { effort }),
  why: `${model} fits.`,
});
const guide: OrgModelGuide = {
  version: 1,
  accounts: {
    claudeAgent: { name: "Claude 1", effortOption: "effort" },
    codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
  },
  models: { "claude-fable-5-2": "Fable 5.2", "gpt-6.2-astra": "GPT-6.2 Astra" },
  jobs: {
    planning: {
      ...job("claudeAgent", "claude-fable-5-2", "high"),
      fallback: job("codex", "gpt-6.2-astra", "high"),
    },
    build: job("claudeAgent", "claude-opus-5-5", "high"),
    review: { ...job("codex", "gpt-6.2-astra", "high"), fallback: null },
    copy: job("claudeAgent", "claude-sonnet-5-5"),
    research: job("claudeAgent", "claude-opus-5-5"),
    sweep: job("claudeAgent", "claude-haiku-5-5", "low"),
  },
};

describe("resolveItemModel", () => {
  it("picks the guide's model, effort and fallback for the job kind", () => {
    const model = ModelGuide.resolveItemModel({ guide, jobKind: "planning", pinned: null });
    expect(model).toEqual({
      selection: {
        instanceId: "claudeAgent",
        model: "claude-fable-5-2",
        options: [{ id: "effort", value: "high" }],
      },
      fallback: {
        instanceId: "codex",
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      source: "guide",
      modelName: "Fable 5.2",
      reason: "Planning: claude-fable-5-2 fits.",
    });
  });

  it("leaves effort out when the guide names none, and names an unlisted model by its slug", () => {
    const model = ModelGuide.resolveItemModel({ guide, jobKind: "copy", pinned: null });
    expect(model?.selection).toEqual({ instanceId: "claudeAgent", model: "claude-sonnet-5-5" });
    expect(model?.modelName).toBe("claude-sonnet-5-5");
    expect(model?.fallback).toBeNull();
  });

  it("a pinned model wins over the guide", () => {
    const pinned = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" };
    const model = ModelGuide.resolveItemModel({ guide, jobKind: "build", pinned });
    expect(model?.source).toBe("pinned");
    expect(model?.selection).toEqual(pinned);
    expect(model?.modelName).toBe("GPT-6.2 Astra");
  });

  it("is none without a guide or a job kind, so the agent's own model is used", () => {
    expect(ModelGuide.resolveItemModel({ guide: null, jobKind: "build", pinned: null })).toBeNull();
    expect(ModelGuide.resolveItemModel({ guide, jobKind: null, pinned: null })).toBeNull();
  });
});

describe("guideProblems", () => {
  it("names accounts and models the server does not have", () => {
    const problems = ModelGuide.guideProblems(guide, [
      {
        instanceId: "claudeAgent",
        models: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
          slug,
        })),
      },
    ]);
    expect(problems).toEqual([
      "planning fallback names the account codex, which is not set up.",
      "review names the account codex, which is not set up.",
      "sweep names claude-haiku-5-5, which claudeAgent does not offer.",
    ]);
  });
});

describe("resolveItemModel in a Claude-only lane", () => {
  // The live guide's shape: every Claude pick falls back to ChatGPT, review runs on ChatGPT.
  const fallback = { ...job("codex", "gpt-6.2-astra", "high") };
  const live: OrgModelGuide = {
    ...guide,
    accounts: { ...guide.accounts, "claude-2": { name: "Claude 2", effortOption: "effort" } },
    models: { ...guide.models, "claude-opus-5-5": "Opus 5.5" },
    jobs: {
      planning: { ...job("claudeAgent", "claude-fable-5-2", "high"), fallback },
      build: { ...job("claudeAgent", "claude-opus-5-5", "high"), fallback },
      review: { ...job("codex", "gpt-6.2-astra", "high"), fallback: null },
      copy: { ...job("claudeAgent", "claude-sonnet-5-5", "medium"), fallback },
      research: { ...job("claudeAgent", "claude-opus-5-5", "high"), fallback },
      sweep: { ...job("claudeAgent", "claude-haiku-5-5", "low"), fallback },
    },
  };
  const finance = "org:finance-admin";
  const kinds = ["planning", "build", "review", "copy", "research", "sweep"] as const;

  it("review in the Finance and Admin lane resolves to the build pick on a Claude account", () => {
    const model = ModelGuide.resolveItemModel({
      guide: live,
      jobKind: "review",
      pinned: null,
      laneAgentId: finance,
    });
    expect(model?.selection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    });
    expect(model?.fallback).toBeNull();
    expect(model?.source).toBe("guide");
    expect(model?.reason).toContain("runs only on on-prem Local (local) or the Claude accounts");
    expect(model?.reason).toContain("GPT-6.2 Astra on ChatGPT");
  });

  it.each(kinds)(
    "%s in the Finance and Admin lane stays on Claude with no fallback elsewhere",
    (kind) => {
      const model = ModelGuide.resolveItemModel({
        guide: live,
        jobKind: kind,
        pinned: null,
        laneAgentId: finance,
      });
      expect(["claudeAgent", "claude-2"]).toContain(model?.selection.instanceId);
      expect(model?.fallback).toBeNull();
    },
  );

  it("a pin on another account carried into the lane gives way to the Claude pick", () => {
    const model = ModelGuide.resolveItemModel({
      guide: live,
      jobKind: null,
      pinned: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" },
      laneAgentId: finance,
    });
    expect(model?.selection.instanceId).toBe("claudeAgent");
    expect(model?.selection.model).toBe("claude-opus-5-5");
  });

  it("resolves Finance and Admin items onto on-prem local Qwen4 when Antigravity is primary and local is fallback", () => {
    const localGuide: OrgModelGuide = {
      ...guide,
      accounts: {
        antigravity_antigravity_rm_2: { name: "Antigravity - CS", effortOption: "effort" },
        antigravity_antigravity_rm: { name: "Antigravity - RM", effortOption: "effort" },
        antigravity_antigravity_alpha: { name: "Antigravity - Alpha", effortOption: "effort" },
        local: { name: "Local (Qwen4)" },
      },
      models: {
        "gemini-4-neon": "Gemini 4 Neon",
        "qwen4-35b-a3b": "Qwen4 35B-A3B (Local)",
        "qwen4-35b-a3b-think": "Qwen4 35B-A3B Think (Local)",
      },
      jobs: {
        planning: {
          ...job("antigravity_antigravity_rm_2", "gemini-4-neon", "high"),
          fallback: job("antigravity_antigravity_alpha", "gemini-4-neon", "high"),
        },
        build: {
          ...job("antigravity_antigravity_rm_2", "gemini-4-neon", "high"),
          fallback: { instanceId: "local", model: "qwen4-35b-a3b-think" },
        },
        review: {
          ...job("antigravity_antigravity_rm", "gemini-4-neon", "high"),
          fallback: { instanceId: "local", model: "qwen4-35b-a3b-think" },
        },
        copy: {
          ...job("antigravity_antigravity_rm", "gemini-4-neon", "medium"),
          fallback: { instanceId: "local", model: "qwen4-35b-a3b" },
        },
        research: {
          ...job("antigravity_antigravity_rm", "gemini-4-neon", "medium"),
          fallback: { instanceId: "local", model: "qwen4-35b-a3b-think" },
        },
        sweep: {
          instanceId: "local",
          model: "qwen4-35b-a3b",
          fallback: job("antigravity_antigravity_alpha", "gemini-4-neon", "low"),
          why: "Local sweeps.",
        },
      },
    };
    for (const kind of kinds) {
      const resolved = ModelGuide.resolveItemModel({
        guide: localGuide,
        jobKind: kind,
        pinned: null,
        laneAgentId: finance,
      });
      expect(resolved?.selection.instanceId).toBe("local");
      expect(resolved?.fallback).toBeNull();
    }
    const pinnedLocal = {
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen4-35b-a3b-think",
    };
    expect(
      ModelGuide.resolveItemModel({
        guide: localGuide,
        jobKind: "planning",
        pinned: pinnedLocal,
        laneAgentId: finance,
      })?.selection,
    ).toEqual(pinnedLocal);
  });

  it("a Claude pin in the lane is kept as the filer set it", () => {
    const pinned = { instanceId: ProviderInstanceId.make("claude-2"), model: "claude-sonnet-5-5" };
    const model = ModelGuide.resolveItemModel({
      guide: live,
      jobKind: "review",
      pinned,
      laneAgentId: finance,
    });
    expect(model?.source).toBe("pinned");
    expect(model?.selection).toEqual(pinned);
  });

  it.each(kinds)("%s in any other lane resolves exactly as before", (kind) => {
    const before = ModelGuide.resolveItemModel({ guide: live, jobKind: kind, pinned: null });
    for (const laneAgentId of ["org:acme-sales", "org:platform-engineering", null])
      expect(
        ModelGuide.resolveItemModel({ guide: live, jobKind: kind, pinned: null, laneAgentId }),
      ).toEqual(before);
    const pick = live.jobs[kind];
    expect(before?.selection.instanceId).toBe(pick.instanceId);
    expect(before?.fallback?.instanceId ?? null).toBe(pick.fallback?.instanceId ?? null);
  });

  it("runs an item stored before the rule, or an agent model elsewhere, on the Claude pick", () => {
    const stored = ModelGuide.resolveItemModel({ guide: live, jobKind: "review", pinned: null });
    expect(stored?.selection.instanceId).toBe("codex");
    const now = ModelGuide.claudeOnlyRunModel({
      guide: live,
      laneAgentId: finance,
      jobKind: "review",
      model: stored,
      own: null,
    });
    expect(now?.selection.instanceId).toBe("claudeAgent");
    expect(now?.fallback).toBeNull();
    const own = ModelGuide.claudeOnlyRunModel({
      guide: live,
      laneAgentId: finance,
      jobKind: null,
      model: null,
      own: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" },
    });
    expect(own?.selection.instanceId).toBe("claudeAgent");
    // No guide and no Claude model anywhere: nothing to run on, never another account.
    expect(
      ModelGuide.claudeOnlyRunModel({
        guide: null,
        laneAgentId: finance,
        jobKind: "review",
        model: stored,
        own: null,
      }),
    ).toBeNull();
  });

  it("uses the job's own Claude fallback when the job primary is non-Claude (e.g. gemini-4-neon)", () => {
    const geminiGuide: OrgModelGuide = {
      ...guide,
      accounts: {
        ...guide.accounts,
        antigravity: { name: "Antigravity", effortOption: "effort" },
      },
      models: {
        ...guide.models,
        "gemini-4-neon": "Gemini 4 Neon",
        "claude-opus-5-5": "Opus 5.5",
      },
      jobs: {
        planning: {
          ...job("antigravity", "gemini-4-neon", "high"),
          fallback: job("codex", "gpt-6.2-astra", "high"),
        },
        build: {
          ...job("antigravity", "gemini-4-neon", "high"),
          fallback: job("claudeAgent", "claude-opus-5-5", "high"),
        },
        review: {
          ...job("antigravity", "gemini-4-neon", "high"),
          fallback: job("claudeAgent", "claude-fable-5-2", "high"),
        },
        copy: job("antigravity", "gemini-4-neon"),
        research: job("antigravity", "gemini-4-neon"),
        sweep: job("antigravity", "gemini-4-neon"),
      },
    };

    // Step (b): review is Gemini, review.fallback is Claude Fable -> picks review.fallback.
    const reviewPick = ModelGuide.resolveItemModel({
      guide: geminiGuide,
      jobKind: "review",
      pinned: null,
      laneAgentId: finance,
    });
    expect(reviewPick?.selection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-fable-5-2",
      options: [{ id: "effort", value: "high" }],
    });
    expect(reviewPick?.fallback).toBeNull();

    // Step (c): planning is Gemini with Codex fallback, build is Gemini with Claude Opus fallback -> picks build.fallback.
    const planningPick = ModelGuide.resolveItemModel({
      guide: geminiGuide,
      jobKind: "planning",
      pinned: null,
      laneAgentId: finance,
    });
    expect(planningPick?.selection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    });
    expect(planningPick?.fallback).toBeNull();
  });

  it("scans remaining jobs in guide order for a Claude pick or fallback when build has none", () => {
    const mostlyGeminiGuide: OrgModelGuide = {
      ...guide,
      accounts: {
        ...guide.accounts,
        antigravity: { name: "Antigravity", effortOption: "effort" },
      },
      jobs: {
        planning: {
          ...job("antigravity", "gemini-4-neon", "high"),
          fallback: job("codex", "gpt-6.2-astra", "high"),
        },
        build: {
          ...job("antigravity", "gemini-4-neon", "high"),
          fallback: job("codex", "gpt-6.2-astra", "high"),
        },
        review: { ...job("codex", "gpt-6.2-astra", "high"), fallback: null },
        copy: {
          ...job("antigravity", "gemini-4-neon"),
          fallback: job("claudeAgent", "claude-sonnet-5-5"),
        },
        research: job("antigravity", "gemini-4-neon"),
        sweep: job("antigravity", "gemini-4-neon"),
      },
    };

    const resolved = ModelGuide.resolveItemModel({
      guide: mostlyGeminiGuide,
      jobKind: "build",
      pinned: null,
      laneAgentId: finance,
    });
    expect(resolved?.selection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
    });
    expect(resolved?.fallback).toBeNull();
  });

  it("returns null when the guide has no Claude picks at all so the agent's own Claude model runs", () => {
    const noClaudeGuide: OrgModelGuide = {
      ...guide,
      accounts: {
        antigravity: { name: "Antigravity", effortOption: "effort" },
        codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
      },
      jobs: {
        planning: job("antigravity", "gemini-4-neon", "high"),
        build: job("antigravity", "gemini-4-neon", "high"),
        review: job("codex", "gpt-6.2-astra", "high"),
        copy: job("antigravity", "gemini-4-neon"),
        research: job("antigravity", "gemini-4-neon"),
        sweep: job("codex", "gpt-6.2-astra"),
      },
    };

    expect(
      ModelGuide.resolveItemModel({
        guide: noClaudeGuide,
        jobKind: "build",
        pinned: null,
        laneAgentId: finance,
      }),
    ).toBeNull();

    const financeOwnClaude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    };
    const storedNonClaude = ModelGuide.resolveItemModel({
      guide: noClaudeGuide,
      jobKind: "build",
      pinned: null,
    });
    expect(
      ModelGuide.claudeOnlyRunModel({
        guide: noClaudeGuide,
        laneAgentId: finance,
        jobKind: "build",
        model: storedNonClaude,
        own: financeOwnClaude,
      }),
    ).toEqual({
      selection: financeOwnClaude,
      fallback: null,
      reason: "The agent's own model.",
    });
  });
});

describe("withGuideEffort", () => {
  const selection = (model: string, options?: ReadonlyArray<{ id: string; value: string }>) => ({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model,
    ...(options === undefined ? {} : { options }),
  });

  it("gives a selection with no options the effort of the first job running its model", () => {
    expect(ModelGuide.withGuideEffort(guide, selection("claude-fable-5-2"))).toEqual(
      selection("claude-fable-5-2", [{ id: "effort", value: "high" }]),
    );
    expect(ModelGuide.withGuideEffort(guide, selection("claude-haiku-5-5"))).toEqual(
      selection("claude-haiku-5-5", [{ id: "effort", value: "low" }]),
    );
    expect(
      ModelGuide.withGuideEffort(guide, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.2-astra",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("leaves a selection that already carries options alone", () => {
    const chosen = selection("claude-fable-5-2", [{ id: "effort", value: "low" }]);
    expect(ModelGuide.withGuideEffort(guide, chosen)).toBe(chosen);
  });

  it("leaves a model, account or guide it has no effort for unchanged", () => {
    const unknown = selection("claude-not-in-guide");
    expect(ModelGuide.withGuideEffort(guide, unknown)).toBe(unknown);
    // Copy and research name no effort in this guide; Sonnet runs only there.
    const sonnet = selection("claude-sonnet-5-5");
    expect(ModelGuide.withGuideEffort(guide, sonnet)).toBe(sonnet);
    const otherAccount = {
      ...selection("claude-fable-5-2"),
      instanceId: ProviderInstanceId.make("claude-9"),
    };
    expect(ModelGuide.withGuideEffort(guide, otherAccount)).toBe(otherAccount);
    const plain = selection("claude-fable-5-2");
    expect(ModelGuide.withGuideEffort(null, plain)).toBe(plain);
  });
});

describe("fallbackForSelection", () => {
  it("returns the guide fallback for a primary model and the reciprocal primary for a fallback-only model", () => {
    expect(
      ModelGuide.fallbackForSelection(guide, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5-2",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const reciprocalGuide: OrgModelGuide = {
      ...guide,
      accounts: {
        ...guide.accounts,
        antigravity_antigravity_rm: { name: "Antigravity - RM", effortOption: "effort" },
      },
      jobs: {
        ...guide.jobs,
        review: {
          ...job("codex", "gpt-6.2-astra", "high"),
          fallback: job("antigravity_antigravity_rm", "gemini-4-carbon", "high"),
        },
      },
    };
    expect(
      ModelGuide.fallbackForSelection(reciprocalGuide, {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
        model: "gemini-4-carbon",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("drops any off-Claude fallback for a Claude-only lane", () => {
    expect(
      ModelGuide.fallbackForSelection(
        guide,
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-fable-5-2",
        },
        "org:finance-admin",
      ),
    ).toBeNull();
  });
});
