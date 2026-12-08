import {
  DIRECTOR_JOB_KIND_LABELS,
  ProviderInstanceId,
  type DirectorItemModel,
  type DirectorJobKind,
  type ModelSelection,
  type OrgModelGuide,
} from "@t3tools/contracts";
import { accountLabel } from "@t3tools/shared/accountMeters";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { claudeOnlyRule, isClaudeAccount, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";

/**
 * The model guide the organisation loader last read from `org/models.json`, or null when there
 * is none or it was refused. Null keeps the behaviour from before the guide: an item runs on its
 * agent's own model.
 */
export class ModelGuide extends Context.Service<
  ModelGuide,
  {
    readonly current: Effect.Effect<OrgModelGuide | null>;
    readonly set: (guide: OrgModelGuide | null) => Effect.Effect<void>;
  }
>()("t3/director/ModelGuide") {}

export const layer = Layer.effect(
  ModelGuide,
  Effect.gen(function* () {
    const ref = yield* Ref.make<OrgModelGuide | null>(null);
    return ModelGuide.of({ current: Ref.get(ref), set: (guide) => Ref.set(ref, guide) });
  }),
);

type GuidePick = OrgModelGuide["jobs"][DirectorJobKind];

/** How people say a model: the guide's name for it, else its slug. */
const modelName = (guide: OrgModelGuide | null, slug: string) => guide?.models[slug] ?? slug;

/** How people say an account: the guide's name for it, else the given name, else its id. */
export const accountName = (
  guide: OrgModelGuide | null,
  instanceId: string,
  otherwise?: string | null,
) => accountLabel(instanceId, guide?.accounts[instanceId]?.name ?? otherwise);

const selectionOf = (
  guide: OrgModelGuide,
  pick: Pick<GuidePick, "instanceId" | "model" | "effort">,
): ModelSelection => {
  const option = guide.accounts[pick.instanceId]?.effortOption;
  return {
    instanceId: ProviderInstanceId.make(pick.instanceId),
    model: pick.model,
    ...(pick.effort !== undefined && option !== undefined
      ? { options: [{ id: option, value: pick.effort }] }
      : {}),
  };
};

const GUIDE_JOB_ORDER: ReadonlyArray<DirectorJobKind> = [
  "planning",
  "build",
  "review",
  "copy",
  "research",
  "sweep",
];

/**
 * A selection with no options takes the effort the guide gives its model: the first job, in
 * guide order, that runs this model and names an effort. Used for an agent's scheduled goal
 * wakes, whose model comes from `org.json` without one. A selection that carries options, a
 * model the guide does not run, or an account with no effort option is returned unchanged.
 */
export const withGuideEffort = (
  guide: OrgModelGuide | null,
  selection: ModelSelection,
): ModelSelection => {
  if (guide === null || (selection.options !== undefined && selection.options.length > 0)) {
    return selection;
  }
  const option = guide.accounts[selection.instanceId]?.effortOption;
  if (option === undefined) return selection;
  const job = GUIDE_JOB_ORDER.map((kind) => guide.jobs[kind]).find(
    (candidate) => candidate.model === selection.model && candidate.effort !== undefined,
  );
  return job?.effort === undefined
    ? selection
    : { ...selection, options: [{ id: option, value: job.effort }] };
};

/**
 * The guide's cross-account fallback for a scheduled run's model selection when no account of its
 * driver has room: the fallback of the first job in guide order running this model, or (for models
 * named only as a fallback, such as Gemini 4 Carbon) the primary of the first job whose fallback
 * runs this model. In a Claude-only lane (`ClaudeOnlyLanes.ts`), any fallback off Claude is dropped.
 */
export const fallbackForSelection = (
  guide: OrgModelGuide | null,
  selection: ModelSelection,
  laneAgentId?: string | null,
): ModelSelection | null => {
  if (guide === null) return null;
  const claudeOnly = isClaudeOnlyLane(laneAgentId);
  const keep = (candidate: ModelSelection): ModelSelection | null =>
    !claudeOnly || isClaudeAccount(candidate.instanceId) ? candidate : null;
  for (const kind of GUIDE_JOB_ORDER) {
    const job = guide.jobs[kind];
    if (job.model === selection.model && job.fallback != null) {
      return keep(selectionOf(guide, job.fallback));
    }
  }
  for (const kind of GUIDE_JOB_ORDER) {
    const job = guide.jobs[kind];
    if (job.fallback?.model === selection.model) {
      return keep(selectionOf(guide, job));
    }
  }
  return null;
};

/**
 * The guide's pick for an item in a Claude-only lane (`ClaudeOnlyLanes.ts`):
 * 1. The pick for its job kind when that is on a Claude account.
 * 2. That job's fallback when that is on a Claude account.
 * 3. The guide's build pick or build fallback when on a Claude account.
 * 4. Any other job pick or fallback in guide order that is on a Claude account.
 * 5. Null when the guide names no Claude pick at all, letting the agent's own Claude model run.
 * Any fallback off Claude is dropped so the item never leaves the Claude accounts.
 */
const claudeOnlyGuidePick = (input: {
  readonly guide: OrgModelGuide;
  readonly jobKind: DirectorJobKind | null;
  readonly laneAgentId: string;
}): DirectorItemModel | null => {
  const { guide, jobKind, laneAgentId } = input;
  const rule = claudeOnlyRule(laneAgentId);
  const job = jobKind === null ? null : guide.jobs[jobKind];
  const label = jobKind === null ? "No job kind" : DIRECTOR_JOB_KIND_LABELS[jobKind];
  const claudeFallback = (pick: GuidePick) =>
    pick.fallback != null && isClaudeAccount(pick.fallback.instanceId)
      ? selectionOf(guide, pick.fallback)
      : null;
  const substitute = (
    pick: Pick<GuidePick, "instanceId" | "model" | "effort">,
    fallback: ModelSelection | null,
    targetLabel: string,
  ): DirectorItemModel => {
    const instead =
      job === null
        ? ""
        : ` The guide gives this job to ${modelName(guide, job.model)} on ${accountName(guide, job.instanceId)}, so it runs on ${targetLabel} instead.`;
    return {
      selection: selectionOf(guide, pick),
      fallback,
      source: "guide",
      modelName: modelName(guide, pick.model),
      reason: `${label}: ${rule}${instead}`.slice(0, 1000),
    };
  };

  // (a) Requested job pick is on a Claude account.
  if (job !== null && isClaudeAccount(job.instanceId)) {
    return {
      selection: selectionOf(guide, job),
      fallback: claudeFallback(job),
      source: "guide",
      modelName: modelName(guide, job.model),
      reason: `${label}: ${job.why} ${rule}`.slice(0, 1000),
    };
  }

  // (b) Requested job fallback is on a Claude account.
  if (job?.fallback != null && isClaudeAccount(job.fallback.instanceId)) {
    return substitute(job.fallback, null, "its Claude fallback");
  }

  // (c) Build pick or build fallback is on a Claude account.
  const build = guide.jobs.build;
  if (isClaudeAccount(build.instanceId)) {
    return substitute(build, claudeFallback(build), "the build pick");
  }
  if (build.fallback != null && isClaudeAccount(build.fallback.instanceId)) {
    return substitute(build.fallback, null, "the build fallback");
  }

  // (d) Any other job pick or fallback in deterministic guide order is on a Claude account.
  for (const kind of GUIDE_JOB_ORDER) {
    const candidate = guide.jobs[kind];
    if (isClaudeAccount(candidate.instanceId)) {
      return substitute(candidate, claudeFallback(candidate), `the ${kind} pick`);
    }
    if (candidate.fallback != null && isClaudeAccount(candidate.fallback.instanceId)) {
      return substitute(candidate.fallback, null, `the ${kind} fallback`);
    }
  }

  // (e) No Claude pick anywhere in the guide; caller falls back to the agent's own Claude model.
  return null;
};

/**
 * The model an item runs on. A model Owner pinned wins; otherwise the guide's pick for the job
 * kind; null when there is neither, which leaves the agent's own model. In a Claude-only lane a
 * pin on another account (filing refuses one; an item moved into the lane can still carry it) and
 * a guide pick on another account both give way to the guide's Claude pick.
 */
export const resolveItemModel = (input: {
  readonly guide: OrgModelGuide | null;
  readonly jobKind: DirectorJobKind | null;
  readonly pinned: ModelSelection | null;
  readonly laneAgentId?: string | null;
}): DirectorItemModel | null => {
  const { guide, jobKind, pinned } = input;
  const laneAgentId = input.laneAgentId ?? null;
  const claudeOnly = isClaudeOnlyLane(laneAgentId);
  if (pinned !== null && (!claudeOnly || isClaudeAccount(pinned.instanceId)))
    return {
      selection: pinned,
      fallback: null,
      source: "pinned",
      modelName: modelName(guide, pinned.model),
      reason: "Owner chose this model for the item.",
    };
  if (guide === null) return null;
  if (claudeOnly && laneAgentId !== null)
    return jobKind === null && pinned === null
      ? null
      : claudeOnlyGuidePick({ guide, jobKind, laneAgentId });
  if (jobKind === null) return null;
  const job = guide.jobs[jobKind];
  return {
    selection: selectionOf(guide, job),
    fallback: job.fallback == null ? null : selectionOf(guide, job.fallback),
    source: "guide",
    modelName: modelName(guide, job.model),
    reason: `${DIRECTOR_JOB_KIND_LABELS[jobKind]}: ${job.why}`.slice(0, 1000),
  };
};

/**
 * What an item in a Claude-only lane runs on now, read again at every dispatch so a model stored
 * before the rule, a pin carried in from another lane or an agent model on another account never
 * starts. Its own model when that is on a Claude account (any fallback off Claude dropped), else
 * the guide's Claude pick. Null when there is no Claude choice at all.
 */
export const claudeOnlyRunModel = (input: {
  readonly guide: OrgModelGuide | null;
  readonly laneAgentId: string;
  readonly jobKind: DirectorJobKind | null;
  readonly model: DirectorItemModel | null;
  /** The agent's own model, used when the item has none. */
  readonly own: ModelSelection | null;
}): {
  readonly selection: ModelSelection;
  readonly fallback: ModelSelection | null;
  readonly reason: string;
} | null => {
  const { guide, laneAgentId, model, own } = input;
  if (model !== null && isClaudeAccount(model.selection.instanceId))
    return {
      selection: model.selection,
      fallback:
        model.fallback !== null && isClaudeAccount(model.fallback.instanceId)
          ? model.fallback
          : null,
      reason: model.reason,
    };
  if (model === null && own !== null && isClaudeAccount(own.instanceId))
    return { selection: own, fallback: null, reason: "The agent's own model." };
  const pick =
    guide === null ? null : claudeOnlyGuidePick({ guide, jobKind: input.jobKind, laneAgentId });
  if (pick !== null) {
    return { selection: pick.selection, fallback: pick.fallback, reason: pick.reason };
  }
  if (own !== null && isClaudeAccount(own.instanceId)) {
    return { selection: own, fallback: null, reason: "The agent's own model." };
  }
  return null;
};

/**
 * Slugs and accounts the guide names that the running server does not have, so a typo shows up
 * as a warning when the file loads instead of as a failed run.
 */
export const guideProblems = (
  guide: OrgModelGuide,
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly models: ReadonlyArray<{ readonly slug: string }>;
  }>,
) => {
  const problems: string[] = [];
  const check = (where: string, pick: Pick<GuidePick, "instanceId" | "model">) => {
    const provider = providers.find((item) => item.instanceId === pick.instanceId);
    if (provider === undefined)
      problems.push(`${where} names the account ${pick.instanceId}, which is not set up.`);
    else if (!provider.models.some((model) => model.slug === pick.model))
      problems.push(`${where} names ${pick.model}, which ${pick.instanceId} does not offer.`);
  };
  for (const [kind, job] of Object.entries(guide.jobs)) {
    check(kind, job);
    if (job.fallback != null) check(`${kind} fallback`, job.fallback);
  }
  return problems;
};
