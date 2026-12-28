import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, OrgModelGuide } from "@t3tools/contracts";

import * as Schema from "effect/Schema";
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

  it("refuses an agent floor on an account that cannot report usage", () => {
    const floors: OrgModelGuide = {
      ...guide,
      accounts: {
        codex: { name: "ChatGPT", agentFloorPercent: 40 },
        "claude-2": { name: "Claude 2", agentFloorPercent: 40 },
        antigravity: { name: "Neon", agentFloorPercent: 0 },
        "not-set-up": { name: "Later", agentFloorPercent: 40 },
      },
      jobs: {} as OrgModelGuide["jobs"],
    };
    const account = (instanceId: string, reason?: string) => ({
      instanceId,
      models: [],
      ...(reason && { usageLimits: { unavailable: { reason } } }),
    });
    expect(
      ModelGuide.guideProblems(floors, [
        account("codex", "unsupported"),
        // A failed probe may answer next time, so the floor stays.
        account("claude-2", "probeFailed"),
        account("antigravity", "unsupported"),
      ]),
    ).toEqual([
      "codex has an agentFloorPercent but cannot report its usage, so the floor is ignored.",
    ]);
  });
});

describe("resolveItemModel in a local-only lane", () => {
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

  it.each(kinds)("refuses every legacy cloud-only %s route, including Claude", (kind) => {
    for (const instanceId of ["claudeAgent", "claude-2", "codex", "antigravity", null]) {
      const pinned =
        instanceId === null
          ? null
          : { instanceId: ProviderInstanceId.make(instanceId), model: "cloud" };
      expect(
        ModelGuide.resolveItemModel({ guide: live, jobKind: kind, pinned, laneAgentId: finance }),
      ).toBeNull();
      expect(
        ModelGuide.resolveItemModel({ guide: null, jobKind: null, pinned, laneAgentId: finance }),
      ).toBeNull();
    }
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

  it("substitutes only local for a cloud pin carried into the lane", () => {
    const local = job("local", "qwen4-35b-a3b-think");
    const configured = {
      ...live,
      jobs: { ...live.jobs, build: { ...live.jobs.build, fallback: local } },
    };
    for (const id of ["claudeAgent", "claude-2", "codex", "agy"]) {
      const pick = ModelGuide.resolveItemModel({
        guide: configured,
        jobKind: "review",
        laneAgentId: finance,
        pinned: { instanceId: ProviderInstanceId.make(id), model: "cloud" },
      });
      expect(pick?.selection.instanceId).toBe("local");
      expect(pick?.fallback).toBeNull();
      expect(pick?.reason).toContain("only on the on-premises local account");
    }
  });

  it.each(kinds)("%s in any other lane resolves exactly as before", (kind) => {
    const before = ModelGuide.resolveItemModel({ guide: live, jobKind: kind, pinned: null });
    for (const laneAgentId of ["org:acme-sales", "org:platform-engineering", null])
      expect(
        ModelGuide.resolveItemModel({ guide: live, jobKind: kind, pinned: null, laneAgentId }),
      ).toEqual(before);
    const pick = live.jobs[kind];
    expect(before?.selection.instanceId).toBe(pick.instanceId);
    expect(before?.fallback?.instanceId ?? null).toBe(
      pick.fallback && "instanceId" in pick.fallback ? pick.fallback.instanceId : null,
    );
  });

  it("refuses stored cloud items and agents when no local model is configured", () => {
    const stored = ModelGuide.resolveItemModel({ guide: live, jobKind: "review", pinned: null });
    expect(stored?.selection.instanceId).toBe("codex");
    const now = ModelGuide.claudeOnlyRunModel({
      guide: live,
      laneAgentId: finance,
      jobKind: "review",
      model: stored,
      own: null,
    });
    expect(now).toBeNull();
    const own = ModelGuide.claudeOnlyRunModel({
      guide: live,
      laneAgentId: finance,
      jobKind: null,
      model: null,
      own: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" },
    });
    expect(own).toBeNull();
    // No local pick means the worker waits.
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

  it("keeps retries local when the stored selection is local and the fallback is Claude", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen4-35b-a3b-think",
    };
    const cloud = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };
    expect(
      ModelGuide.claudeOnlyRunModel({
        guide: live,
        laneAgentId: finance,
        jobKind: "review",
        model: {
          selection,
          source: "guide",
          reason: "Local.",
          modelName: "Local",
          fallback: cloud,
          fallbacks: [cloud],
        },
        own: cloud,
      }),
    ).toEqual({ selection, reason: "Local." });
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
          fallback: job("antigravity_antigravity_rm", "gemini-4-neon", "high"),
        },
      },
    };
    expect(
      ModelGuide.fallbackForSelection(reciprocalGuide, {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
        model: "gemini-4-neon",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-6.2-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("drops all cloud fallbacks for a local-only lane", () => {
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

describe("subscription routes", () => {
  const neon = job("agy", "gemini-4-neon", "high");
  const codex = job("codex", "gpt-6.3-astra", "high");
  const claude = job("claudeAgent", "claude-opus-5-5", "medium");
  const retired = job("agy", "gemini-4-carbon");
  const local = job("local", "qwen4-35b-a3b-think");
  const decode = Schema.decodeUnknownSync(OrgModelGuide);
  const jobs = ["planning", "build", "review", "research"] as const;

  it.each(jobs)(
    "decodes ordered %s alternatives without losing effort or retrying duplicates",
    (kind) => {
      const configured = decode({
        ...guide,
        accounts: { ...guide.accounts, agy: { name: "Neon", effortOption: "effort" } },
        jobs: {
          ...guide.jobs,
          [kind]: { ...neon, fallback: [retired, neon, codex, codex, claude] },
        },
      });
      const pick = ModelGuide.resolveItemModel({ guide: configured, jobKind: kind, pinned: null });
      expect(pick?.selection).toEqual({
        instanceId: "agy",
        model: neon.model,
        options: [{ id: "effort", value: "high" }],
      });
      expect(pick?.fallbacks).toEqual([
        {
          instanceId: "codex",
          model: codex.model,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        {
          instanceId: "claudeAgent",
          model: claude.model,
          options: [{ id: "effort", value: "medium" }],
        },
      ]);
      expect(pick?.fallback).toEqual(pick?.fallbacks?.[0]);
      expect(ModelGuide.guideProblems(configured, []).join(" ")).toContain(kind + " fallback");
    },
  );

  it("uses the seat's own effort before a sibling with the same model", () => {
    const configured = decode({
      ...guide,
      accounts: { ...guide.accounts, agy: { name: "Neon", effortOption: "effort" } },
      jobs: { ...guide.jobs, planning: { ...job("agy2", neon.model, "low"), fallback: neon } },
    });
    expect(
      ModelGuide.withGuideEffort(configured, {
        instanceId: ProviderInstanceId.make("agy"),
        model: neon.model,
      }).options,
    ).toEqual([{ id: "effort", value: "high" }]);
  });

  it("never selects Carbon variants from pins or old single fallbacks", () => {
    const retiredPick = job("agy", "gemini-4-carbon.preview");
    const configured = decode({
      ...guide,
      jobs: { ...guide.jobs, planning: { ...neon, fallback: retiredPick } },
    });
    const pick = ModelGuide.resolveItemModel({
      guide: configured,
      jobKind: "planning",
      pinned: { instanceId: ProviderInstanceId.make("agy"), model: retiredPick.model },
    });
    expect(pick?.selection.model).toBe(neon.model);
    expect(pick?.fallback).toBeNull();
  });

  it("keeps local work local even when a Claude alternative precedes local", () => {
    const configured = decode({
      ...guide,
      jobs: { ...guide.jobs, build: { ...neon, fallbacks: [claude, codex, local] } },
    });
    const pick = ModelGuide.resolveItemModel({
      guide: configured,
      jobKind: "build",
      pinned: null,
      laneAgentId: "org:finance-admin",
    });
    expect(pick?.selection.instanceId).toBe("local");
    expect(pick?.fallback).toBeNull();
    expect(
      ModelGuide.fallbackForSelection(
        configured,
        { instanceId: ProviderInstanceId.make("local"), model: local.model },
        "org:finance-admin",
      ),
    ).toBeNull();
  });

  it("uses the planning chain for a managed seat and never infers a cloud route for local", () => {
    const configured = decode({
      ...guide,
      jobs: { ...guide.jobs, planning: { ...neon, fallbacks: [codex, claude] }, sweep: local },
    });
    const selection = { instanceId: ProviderInstanceId.make("agy"), model: neon.model };
    expect(ModelGuide.fallbacksForSelection(configured, selection).map((p) => p.model)).toEqual([
      codex.model,
      claude.model,
    ]);
    expect(ModelGuide.fallbackForSelection(configured, selection)?.model).toBe(codex.model);
    expect(ModelGuide.fallbacksForSelection(configured, selection, "org:finance-admin")).toEqual(
      [],
    );
    expect(
      ModelGuide.fallbacksForSelection(configured, {
        instanceId: ProviderInstanceId.make("local"),
        model: local.model,
      }),
    ).toEqual([]);
  });
});

describe("agent floor", () => {
  const decode = Schema.decodeUnknownSync(OrgModelGuide);
  const withFloor = (agentFloorPercent?: unknown) =>
    decode({
      ...guide,
      accounts: { "claude-2": { name: "Claude 2", agentFloorPercent } },
    }).accounts["claude-2"]?.agentFloorPercent;
  it("is optional and must be a percentage", () => {
    expect(decode(guide).accounts.codex?.agentFloorPercent).toBeUndefined();
    expect(withFloor(40)).toBe(40);
    for (const bad of [-1, 101, "40"]) expect(() => withFloor(bad)).toThrow();
  });
});

describe("department subscriptions", () => {
  const decode = Schema.decodeUnknownSync(OrgModelGuide);
  it("keeps wake alternatives through decoding without changing schedule, seat or board choices", () => {
    const spare = job("neon", "gemini-4-neon", "high");
    const decoded = decode({
      ...guide,
      wakeFallbacks: { build: [spare, job("codex", "gpt-6.3-astra")] },
    });
    expect(ModelGuide.guideProblems(decoded, []).filter((p) => p.startsWith("wake "))).toEqual([
      "wake build fallback 1 names the account neon, which is not set up.",
      "wake build fallback 2 names the account codex, which is not set up.",
    ]);
    const build = ModelGuide.resolveItemModel({ guide: decoded, jobKind: "build", pinned: null })!;
    expect(build.fallback).toBeNull();
    expect(ModelGuide.fallbacksForSelection(decoded, build.selection)).toEqual([]);
    expect(
      ModelGuide.resolveItemModel({
        guide: ModelGuide.boardGuide(decoded),
        jobKind: "build",
        pinned: null,
      }),
    ).toEqual(build);
    expect(() =>
      decode({
        ...guide,
        wakeFallbacks: { copy: [{ instanceId: "missing" }] },
      }),
    ).toThrow();
  });

  it("opts a job kind in only with a non-empty list", () => {
    const spare = job("neon", "gemini-4-neon", "high");
    const decoded = decode({ ...guide, wakeFallbacks: { build: [], copy: [spare] } });
    expect(ModelGuide.wakeChoices(decoded, "build")).toBeNull();
    expect(ModelGuide.wakeChoices(decoded, "planning")).toBeNull();
    expect(ModelGuide.wakeChoices(decoded, "copy")?.map((c) => c.instanceId)).toEqual([
      decoded.jobs.copy.instanceId,
      "neon",
    ]);
  });
});

const decodeOrgModelGuide = Schema.decodeUnknownSync(OrgModelGuide);

describe("auditorStandIn", () => {
  const standInGuide: OrgModelGuide = {
    ...guide,
    accounts: {
      ...guide.accounts,
      antigravity_antigravity_alpha: { name: "Neon Alpha", effortOption: "effort" },
    },
    models: {
      ...guide.models,
      "gemini-4-neon": "Gemini 4 Neon",
    },
    auditorStandIn: {
      instanceId: "antigravity_antigravity_alpha",
      model: "gemini-4-neon",
      effort: "high",
    },
  };

  it("decodes and resolves the single declared auditorStandIn with effort", () => {
    const decoded = decodeOrgModelGuide(standInGuide);
    expect(ModelGuide.auditorStandIn(decoded)).toEqual({
      instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "high" }],
    });
  });

  it("returns null when unset, local, or retired, and never leaks fallbacksForSelection to auditor", () => {
    expect(ModelGuide.auditorStandIn(guide)).toBeNull();
    expect(
      ModelGuide.auditorStandIn({
        ...standInGuide,
        auditorStandIn: { instanceId: "local", model: "qwen4-35b-a3b-think" },
      }),
    ).toBeNull();
    expect(
      ModelGuide.auditorStandIn({
        ...standInGuide,
        auditorStandIn: { instanceId: "antigravity_antigravity_alpha", model: "claude-carbon-4" },
      }),
    ).toBeNull();
    expect(
      ModelGuide.fallbacksForSelection(
        standInGuide,
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" },
        "org:system-auditor",
      ),
    ).toEqual([]);
  });

  it("validates auditorStandIn in guideProblems", () => {
    const problems = ModelGuide.guideProblems(standInGuide, [
      {
        instanceId: "claudeAgent",
        models: [
          "claude-fable-5-2",
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
        ].map((slug) => ({ slug })),
      },
      { instanceId: "codex", models: [{ slug: "gpt-6.2-astra" }] },
    ]);
    expect(problems).toContain(
      "auditorStandIn names the account antigravity_antigravity_alpha, which is not set up.",
    );
  });
});

describe("modelFamily and orderReviewChoices", () => {
  it.each([
    ["claude-opus-5-5", "claude"],
    ["claude-fable-5-2", "claude"],
    ["CLAUDE-HAIKU-5-5", "claude"],
    ["gpt-6.3-astra", "astra"],
    ["gpt-5.4", "astra"],
    ["gemini-4-neon", "neon"],
    ["gemini-3.8-flash-high", "neon"],
    ["qwen4-35b-a3b-think", "qwen"],
    ["qwen4-35b-a3b", "qwen"],
    ["llama-3-70b", null],
    ["", null],
  ] as const)("maps %s to family %s", (model, expected) => {
    expect(ModelGuide.modelFamily(model)).toBe(expected);
  });

  const astra = { instanceId: "codex", model: "gpt-6.3-astra" };
  const astraAlt = { instanceId: "codex-2", model: "gpt-6.2-astra" };
  const claude = { instanceId: "claude-2", model: "claude-opus-5-5" };
  const neon = { instanceId: "antigravity_rm", model: "gemini-4-neon" };
  const qwen = { instanceId: "local", model: "qwen4-35b-a3b-think" };

  it.each([
    {
      name: "keeps guide order when there is no known author",
      choices: [astra, claude, neon],
      authors: [],
      expected: [astra, claude, neon],
      reordered: false,
      avoided: [],
    },
    {
      name: "keeps guide order when author model family is unknown",
      choices: [astra, claude, neon],
      authors: ["llama-3-70b"],
      expected: [astra, claude, neon],
      reordered: false,
      avoided: [],
    },
    {
      name: "moves primary author family to last resort and preserves guide order inside each group",
      choices: [astra, claude, neon],
      authors: ["gpt-6.3-astra"],
      expected: [claude, neon, astra],
      reordered: true,
      avoided: ["astra"],
    },
    {
      name: "moves middle author family behind remaining different-family choices",
      choices: [astra, claude, neon],
      authors: ["claude-fable-5-2"],
      expected: [astra, neon, claude],
      reordered: true,
      avoided: ["claude"],
    },
    {
      name: "leaves order unchanged when author family is already last",
      choices: [astra, claude, neon],
      authors: ["gemini-4-neon"],
      expected: [astra, claude, neon],
      reordered: false,
      avoided: [],
    },
    {
      name: "groups multiple same-family choices together at the end in guide order",
      choices: [astra, astraAlt, claude, neon],
      authors: ["gpt-6.3-astra"],
      expected: [claude, neon, astra, astraAlt],
      reordered: true,
      avoided: ["astra"],
    },
    {
      name: "handles multiple dependency author families while preserving intra-group order",
      choices: [astra, claude, neon, qwen],
      authors: ["gpt-6.3-astra", "claude-opus-5-5"],
      expected: [neon, qwen, astra, claude],
      reordered: true,
      avoided: ["astra", "claude"],
    },
    {
      name: "keeps guide order when every choice is in an author family",
      choices: [astra, claude],
      authors: ["gpt-6.3-astra", "claude-opus-5-5"],
      expected: [astra, claude],
      reordered: false,
      avoided: [],
    },
    {
      name: "keeps single local Qwen guide choice unchanged",
      choices: [qwen],
      authors: ["qwen4-35b-a3b-think"],
      expected: [qwen],
      reordered: false,
      avoided: [],
    },
  ])("$name", ({ choices, authors, expected, reordered, avoided }) => {
    const result = ModelGuide.orderReviewChoices(choices, authors);
    expect(result.choices).toEqual(expected);
    expect(result.reordered).toBe(reordered);
    expect(result.avoidedFamilies).toEqual(avoided);
  });

  it("explains in plain words in resolveItemModel when review order changed, and leaves pins and non-review jobs untouched", () => {
    const cloudReviewGuide: OrgModelGuide = {
      ...guide,
      accounts: {
        ...guide.accounts,
        antigravity: { name: "Antigravity" },
      },
      jobs: {
        ...guide.jobs,
        review: {
          ...job("codex", "gpt-6.3-astra", "high"),
          fallbacks: [
            job("claudeAgent", "claude-opus-5-5", "high"),
            job("antigravity", "gemini-4-neon"),
          ],
        },
      },
    };

    const reordered = ModelGuide.resolveItemModel({
      guide: cloudReviewGuide,
      jobKind: "review",
      pinned: null,
      authorModels: ["gpt-6.3-astra"],
    });
    expect(reordered?.selection.model).toBe("claude-opus-5-5");
    expect(reordered?.fallback?.model).toBe("gemini-4-neon");
    expect(reordered?.fallbacks?.map((pick) => pick.model)).toEqual([
      "gemini-4-neon",
      "gpt-6.3-astra",
    ]);
    expect(reordered?.reason).toContain(
      "Moved Astra to last resort because it wrote the work being reviewed.",
    );

    const noAuthor = ModelGuide.resolveItemModel({
      guide: cloudReviewGuide,
      jobKind: "review",
      pinned: null,
    });
    expect(noAuthor?.selection.model).toBe("gpt-6.3-astra");
    expect(noAuthor?.reason).not.toContain("last resort");

    const pinned = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    };
    const pinnedResult = ModelGuide.resolveItemModel({
      guide: cloudReviewGuide,
      jobKind: "review",
      pinned,
      authorModels: ["gpt-6.3-astra"],
    });
    expect(pinnedResult?.selection.model).toBe("gpt-6.3-astra");
    expect(pinnedResult?.source).toBe("pinned");
  });

  it("never reorders review choices for org:system-auditor", () => {
    const cloudReviewGuide: OrgModelGuide = {
      version: 1,
      accounts: {
        codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
        "claude-2": { name: "Claude 2", effortOption: "effort" },
        antigravity_rm: { name: "Antigravity RM" },
      },
      models: {
        "gpt-6.3-astra": "GPT-6.3 Astra",
        "claude-opus-5-5": "Claude Opus 5.5",
        "gemini-4-neon": "Gemini 4 Neon",
      },
      jobs: {
        planning: job("claude-2", "claude-opus-5-5", "high"),
        build: job("codex", "gpt-6.3-astra", "high"),
        review: {
          ...job("codex", "gpt-6.3-astra", "high"),
          fallbacks: [
            job("claude-2", "claude-opus-5-5", "high"),
            job("antigravity_rm", "gemini-4-neon"),
          ],
        },
        copy: job("claude-2", "claude-opus-5-5"),
        research: job("antigravity_rm", "gemini-4-neon"),
        sweep: job("local", "qwen4-35b-a3b"),
      },
    };
    const auditorResult = ModelGuide.resolveItemModel({
      guide: cloudReviewGuide,
      jobKind: "review",
      pinned: null,
      laneAgentId: "org:system-auditor",
      authorModels: ["gpt-6.3-astra"],
    });
    expect(auditorResult?.selection.instanceId).toBe("codex");
    expect(auditorResult?.selection.model).toBe("gpt-6.3-astra");
    expect(auditorResult?.reason).not.toContain("last resort");
  });
});

describe("private lane stays on the thinking model across cloud review guides", () => {
  const finance = "org:finance-admin";
  const localThink = {
    instanceId: ProviderInstanceId.make("local"),
    model: "qwen4-35b-a3b-think",
  };
  const localPlain = job("local", "qwen4-35b-a3b");
  const cloudReview = {
    ...job("codex", "gpt-6.3-astra", "high"),
    fallbacks: [job("claudeAgent", "claude-opus-5-5", "high"), job("antigravity", "gemini-4-neon")],
  };

  it("prefers the lane own local thinking seat over sweep when every job except sweep is cloud", () => {
    const cloudExceptSweep: OrgModelGuide = {
      version: 1,
      accounts: {
        claudeAgent: { name: "Claude 1", effortOption: "effort" },
        codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
        antigravity: { name: "Antigravity" },
        local: { name: "Local" },
      },
      models: {
        "qwen4-35b-a3b-think": "Qwen 4 35B Thinking",
        "qwen4-35b-a3b": "Qwen 4 35B",
      },
      jobs: {
        planning: job("claudeAgent", "claude-opus-5-5", "high"),
        build: job("codex", "gpt-6.3-astra", "high"),
        review: cloudReview,
        copy: job("claudeAgent", "claude-sonnet-5-5"),
        research: job("antigravity", "gemini-4-neon"),
        sweep: localPlain,
      },
    };

    for (const kind of ["planning", "build", "review", "copy", "research"] as const) {
      // Does not silently drop non-sweep Finance work onto sweep's plain model or onto cloud.
      expect(
        ModelGuide.resolveItemModel({
          guide: cloudExceptSweep,
          jobKind: kind,
          pinned: null,
          laneAgentId: finance,
        }),
      ).toBeNull();
      const chosen = ModelGuide.claudeOnlyRunModel({
        guide: cloudExceptSweep,
        laneAgentId: finance,
        jobKind: kind,
        model: null,
        own: localThink,
      });
      expect(chosen?.selection).toEqual(localThink);
    }

    // Sweep itself still resolves to sweep's local plain model and has no cloud fallback.
    const sweepPick = ModelGuide.resolveItemModel({
      guide: cloudExceptSweep,
      jobKind: "sweep",
      pinned: null,
      laneAgentId: finance,
    });
    expect(sweepPick?.selection.instanceId).toBe("local");
    expect(sweepPick?.selection.model).toBe("qwen4-35b-a3b");
    expect(sweepPick?.fallback).toBeNull();
    expect(sweepPick?.fallbacks).toBeUndefined();
  });

  it("never returns a cloud selection or fallback when review is cloud with cloud fallbacks or when no local entry exists", () => {
    const allCloudGuide: OrgModelGuide = {
      version: 1,
      accounts: {
        claudeAgent: { name: "Claude 1", effortOption: "effort" },
        codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
        antigravity: { name: "Antigravity" },
      },
      models: {},
      jobs: {
        planning: job("claudeAgent", "claude-opus-5-5", "high"),
        build: job("codex", "gpt-6.3-astra", "high"),
        review: cloudReview,
        copy: job("claudeAgent", "claude-sonnet-5-5"),
        research: job("antigravity", "gemini-4-neon"),
        sweep: job("claudeAgent", "claude-haiku-5-5", "low"),
      },
    };

    for (const kind of ["planning", "build", "review", "copy", "research", "sweep"] as const) {
      expect(
        ModelGuide.resolveItemModel({
          guide: allCloudGuide,
          jobKind: kind,
          pinned: null,
          laneAgentId: finance,
        }),
      ).toBeNull();
      // With a local own seat, runs local; without a local own seat, waits (returns null), never cloud.
      expect(
        ModelGuide.claudeOnlyRunModel({
          guide: allCloudGuide,
          laneAgentId: finance,
          jobKind: kind,
          model: null,
          own: localThink,
        })?.selection,
      ).toEqual(localThink);
      expect(
        ModelGuide.claudeOnlyRunModel({
          guide: allCloudGuide,
          laneAgentId: finance,
          jobKind: kind,
          model: null,
          own: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" },
        }),
      ).toBeNull();
      expect(
        ModelGuide.claudeOnlyRunModel({
          guide: allCloudGuide,
          laneAgentId: finance,
          jobKind: kind,
          model: null,
          own: null,
        }),
      ).toBeNull();
    }
  });
});
