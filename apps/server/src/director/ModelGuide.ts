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

export type ModelFamily = "claude" | "astra" | "neon" | "qwen";

const MODEL_FAMILY_LABELS: Record<ModelFamily, string> = {
  claude: "Claude",
  astra: "Astra",
  neon: "Neon",
  qwen: "Qwen",
};

/** Family bucket used to prefer a reviewer from a different model family than the author. */
export const modelFamily = (model: string): ModelFamily | null => {
  const slug = model.trim().toLowerCase();
  if (slug.startsWith("claude-")) return "claude";
  if (slug.startsWith("gpt-")) return "astra";
  if (slug.startsWith("gemini-")) return "neon";
  if (slug.startsWith("qwen")) return "qwen";
  return null;
};

const joinNames = (names: ReadonlyArray<string>): string => {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
};

/**
 * Order review choices so ones from a different family than the dependency authors come first,
 * keeping guide order inside each group and keeping same-family choices as last resorts.
 */
export const orderReviewChoices = <T extends { readonly model: string }>(
  choices: ReadonlyArray<T>,
  authorModels: ReadonlyArray<string>,
): {
  readonly choices: ReadonlyArray<T>;
  readonly reordered: boolean;
  readonly avoidedFamilies: ReadonlyArray<ModelFamily>;
} => {
  const authorFamilies = new Set<ModelFamily>();
  for (const model of authorModels) {
    const family = modelFamily(model);
    if (family !== null) authorFamilies.add(family);
  }
  if (authorFamilies.size === 0 || choices.length <= 1) {
    return { choices: [...choices], reordered: false, avoidedFamilies: [] };
  }
  const different: T[] = [];
  const same: T[] = [];
  for (const choice of choices) {
    const family = modelFamily(choice.model);
    if (family !== null && authorFamilies.has(family)) same.push(choice);
    else different.push(choice);
  }
  const ordered = [...different, ...same];
  const reordered = ordered.some((choice, index) => choice !== choices[index]);
  if (!reordered) {
    return { choices: ordered, reordered: false, avoidedFamilies: [] };
  }
  const avoidedFamilies: ModelFamily[] = [];
  const seen = new Set<ModelFamily>();
  for (const choice of same) {
    const family = modelFamily(choice.model);
    if (family !== null && !seen.has(family)) {
      seen.add(family);
      avoidedFamilies.push(family);
    }
  }
  return { choices: ordered, reordered: true, avoidedFamilies };
};

/**
 * Keep the scheduled model guide unchanged. Only the Director's board and planner
 * opt in. Explicitly select keys so a spread cannot carry copy, review or sweep
 * changes from a previously persisted or untyped object.
 */
export function boardGuide(
  guide: OrgModelGuide | null,
  laneAgentId?: string | null,
): OrgModelGuide | null {
  if (!guide?.boardJobs || isClaudeOnlyLane(laneAgentId) || laneAgentId === "org:system-auditor")
    return guide;
  const { jobs, boardJobs } = guide;
  return {
    ...guide,
    jobs: {
      ...jobs,
      planning: boardJobs.planning ?? jobs.planning,
      build: boardJobs.build ?? jobs.build,
      research: boardJobs.research ?? jobs.research,
    },
  };
}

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
 * A selection with no options takes the effort of its exact guide route, then the first
 * matching model with an effort in guide order. Used for an agent's scheduled goal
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
  const jobs = GUIDE_JOB_ORDER.map((kind) => guide.jobs[kind]);
  const matching = [...jobs, ...jobs.flatMap(alternatives)].filter(
    (candidate) => candidate.model === selection.model && candidate.effort !== undefined,
  );
  const job = matching.find((pick) => pick.instanceId === selection.instanceId) ?? matching[0];
  return job?.effort === undefined
    ? selection
    : { ...selection, options: [{ id: option, value: job.effort }] };
};

type PickModel = Pick<GuidePick, "instanceId" | "model" | "effort">;

export const retiredModel = (model: string) => /(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])/i.test(model);

const sameRoute = (a: PickModel, b: PickModel) =>
  a.instanceId === b.instanceId && a.model === b.model;

function alternatives(job: GuidePick): ReadonlyArray<PickModel> {
  const first = job.fallback;
  const picks = first == null ? [] : "model" in first ? [first] : first;
  const all = [...picks, ...(job.fallbacks ?? [])];
  return all.filter(
    (pick, index) =>
      !retiredModel(pick.model) &&
      !sameRoute(pick, job) &&
      all.findIndex((other) => sameRoute(other, pick)) === index,
  );
}

/** An explicit list, including any approved sibling accounts. Never infer a route from a
 * shared model slug: e.g. a copy wake and a build may start on the same model. */
export function wakeChoices(guide: OrgModelGuide | null, kind: DirectorJobKind | null) {
  if (!guide || !kind || kind === "review" || kind === "sweep") return null;
  const jobs = guide.wakeFallbacks?.[kind];
  const primary = guide.jobs[kind];
  // An empty list opts nothing in: the wake keeps the regular scheduler routing.
  if (!jobs || jobs.length === 0 || primary.instanceId === "local") return null;
  return [primary, ...alternatives({ ...primary, fallback: null, fallbacks: jobs })]
    .filter((p) => p.instanceId !== "local" && !retiredModel(p.model))
    .map((p) => selectionOf(guide, p));
}

/**
 * The single declared stand-in for `org:system-auditor` fresh scheduled wakes when its primary
 * account (`codex`) is unavailable. Returns null when unset, retired, or local.
 */
export const auditorStandIn = (guide: OrgModelGuide | null): ModelSelection | null => {
  const pick = guide?.auditorStandIn;
  if (!pick || pick.instanceId === "local" || retiredModel(pick.model)) return null;
  return selectionOf(guide, pick);
};

/** Agent seats have no job kind. Prefer their exact guide entry, then the same model on a sibling. */
export const fallbacksForSelection = (
  guide: OrgModelGuide | null,
  selection: ModelSelection,
  laneAgentId?: string | null,
): ReadonlyArray<ModelSelection> => {
  if (
    guide === null ||
    isClaudeOnlyLane(laneAgentId) ||
    laneAgentId === "org:system-auditor" ||
    selection.instanceId === "local"
  )
    return [];
  const jobs = GUIDE_JOB_ORDER.map((kind) => guide.jobs[kind]);
  const primary =
    jobs.find((job) => sameRoute(job, selection) && alternatives(job).length > 0) ??
    jobs.find((job) => job.model === selection.model && alternatives(job).length > 0);
  const reciprocal =
    primary ?? jobs.find((job) => alternatives(job).some((p) => sameRoute(p, selection)));
  if (reciprocal === undefined) return [];
  const picks = primary ? alternatives(primary) : [reciprocal, ...alternatives(reciprocal)];
  return picks
    .filter((p) => !sameRoute(p, selection) && !retiredModel(p.model))
    .map((p) => selectionOf(guide, p));
};

/** Compatibility for callers that accept just one alternate. */
export const fallbackForSelection = (
  guide: OrgModelGuide | null,
  selection: ModelSelection,
  laneAgentId?: string | null,
): ModelSelection | null => fallbacksForSelection(guide, selection, laneAgentId)[0] ?? null;

/**
 * A private lane may use a local pick from the guide, never a cloud entry. For non-sweep work,
 * skip `jobs.sweep` unless explicitly allowed as a last resort so private planning, build and
 * review items prefer the lane's own thinking model over the plain sweep model.
 */
const claudeOnlyGuidePick = (input: {
  readonly guide: OrgModelGuide;
  readonly jobKind: DirectorJobKind | null;
  readonly laneAgentId: string;
  readonly includeSweep?: boolean;
}): DirectorItemModel | null => {
  const { guide, jobKind, laneAgentId } = input;
  const includeSweep = input.includeSweep ?? jobKind === "sweep";
  const job = jobKind === null ? null : guide.jobs[jobKind];
  const label = jobKind === null ? "No job kind" : DIRECTOR_JOB_KIND_LABELS[jobKind];
  const fallbackKinds = includeSweep
    ? GUIDE_JOB_ORDER
    : GUIDE_JOB_ORDER.filter((kind) => kind !== "sweep");
  const jobs = [
    ...(job ? [job] : []),
    guide.jobs.build,
    ...fallbackKinds.map((kind) => guide.jobs[kind]),
  ];
  const choices = jobs.flatMap((candidate) => [candidate, ...alternatives(candidate)]);
  const pick = choices.find((p) => isClaudeAccount(p.instanceId) && !retiredModel(p.model));
  if (!pick) return null;
  const rule = claudeOnlyRule(laneAgentId);
  const instead =
    job && job !== pick
      ? ` The guide gives this job to ${modelName(guide, job.model)} on ${accountName(guide, job.instanceId)}.`
      : "";
  return {
    selection: selectionOf(guide, pick),
    fallback: null,
    source: "guide",
    modelName: modelName(guide, pick.model),
    reason: `${label}: ${rule}${instead}`.slice(0, 1000),
  };
};

/**
 * A pin takes precedence over the job guide. A private lane ignores inherited cloud pins
 * and can use only a local pick or its own local seat, which dispatch checks again.
 */
export const resolveItemModel = (input: {
  readonly guide: OrgModelGuide | null;
  readonly jobKind: DirectorJobKind | null;
  readonly pinned: ModelSelection | null;
  readonly laneAgentId?: string | null;
  readonly authorModels?: ReadonlyArray<string>;
}): DirectorItemModel | null => {
  const { guide, jobKind, pinned } = input;
  const laneAgentId = input.laneAgentId ?? null;
  const claudeOnly = isClaudeOnlyLane(laneAgentId);
  if (
    pinned !== null &&
    !retiredModel(pinned.model) &&
    (!claudeOnly || isClaudeAccount(pinned.instanceId))
  )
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
  const baseChoices = [job, ...alternatives(job)].filter((p) => !retiredModel(p.model));
  const ordered =
    jobKind === "review" &&
    laneAgentId !== "org:system-auditor" &&
    input.authorModels &&
    input.authorModels.length > 0
      ? orderReviewChoices(baseChoices, input.authorModels)
      : {
          choices: baseChoices,
          reordered: false,
          avoidedFamilies: [] as ReadonlyArray<ModelFamily>,
        };
  const first = ordered.choices[0];
  if (!first) return null;
  const fallbacks = ordered.choices.slice(1).map((pick) => selectionOf(guide, pick));
  const reorderNote = ordered.reordered
    ? ` Moved ${joinNames(ordered.avoidedFamilies.map((family) => MODEL_FAMILY_LABELS[family]))} to last resort because ${ordered.avoidedFamilies.length === 1 ? "it" : "they"} wrote the work being reviewed.`
    : "";
  return {
    selection: selectionOf(guide, first),
    fallback: fallbacks[0] ?? null,
    ...(fallbacks.length > 1 ? { fallbacks } : {}),
    source: "guide",
    modelName: modelName(guide, first.model),
    reason: `${DIRECTOR_JOB_KIND_LABELS[jobKind]}: ${job.why}${reorderNote}`.slice(0, 1000),
  };
};

/** Re-check even legacy board records and pins. A private worker has no cloud fallback. */
export const claudeOnlyRunModel = (input: {
  readonly guide: OrgModelGuide | null;
  readonly laneAgentId: string;
  readonly jobKind: DirectorJobKind | null;
  readonly model: DirectorItemModel | null;
  readonly own: ModelSelection | null;
}) => {
  const { guide, laneAgentId, model, own } = input;
  if (model && isClaudeAccount(model.selection.instanceId) && !retiredModel(model.selection.model))
    return { selection: model.selection, reason: model.reason };
  if (own && isClaudeAccount(own.instanceId) && !retiredModel(own.model))
    return { selection: own, reason: "The agent's own model." };
  const pick =
    guide &&
    claudeOnlyGuidePick({ guide, jobKind: input.jobKind, laneAgentId, includeSweep: true });
  return pick ? { selection: pick.selection, reason: pick.reason } : null;
};

type UsageReporter = {
  readonly usageLimits?:
    | { readonly unavailable?: { readonly reason: string } | undefined }
    | null
    | undefined;
};

/** The provider itself says it has no usage to report, which a failed probe does not. */
export const cannotReportUsage = (provider: UsageReporter | undefined) =>
  provider?.usageLimits?.unavailable?.reason === "unsupported";

/**
 * Slugs and accounts the guide names that the running server does not have, and agent floors on
 * accounts with no usage to measure them by, so a mistake shows up as a warning when the file
 * loads instead of as a failed or endlessly waiting run.
 */
export const guideProblems = (
  guide: OrgModelGuide,
  providers: ReadonlyArray<
    UsageReporter & {
      readonly instanceId: string;
      readonly models: ReadonlyArray<{ readonly slug: string }>;
    }
  >,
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
    alternatives(job).forEach((pick, i) =>
      check(`${kind} fallback${i === 0 ? "" : " " + (i + 1)}`, pick),
    );
  }
  for (const [kind, picks] of Object.entries(guide.wakeFallbacks ?? {})) {
    picks?.forEach((pick, i) => check("wake " + kind + " fallback " + (i + 1), pick));
  }
  for (const [kind, job] of Object.entries(guide.boardJobs ?? {})) {
    if (!job) continue;
    check("board " + kind, job);
    alternatives(job).forEach((pick, i) => check("board " + kind + " fallback " + (i + 1), pick));
  }
  if (guide.auditorStandIn) {
    check("auditorStandIn", guide.auditorStandIn);
  }
  for (const [id, account] of Object.entries(guide.accounts)) {
    if (
      account.agentFloorPercent &&
      cannotReportUsage(providers.find((item) => item.instanceId === id))
    )
      problems.push(
        `${id} has an agentFloorPercent but cannot report its usage, so the floor is ignored.`,
      );
  }
  return problems;
};
