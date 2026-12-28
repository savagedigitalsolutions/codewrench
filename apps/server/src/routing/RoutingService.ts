import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import { evaluateQualityPolicy } from "./qualityPolicy.ts";
import {
  classificationContext,
  classificationKey,
  type ClassificationContext,
} from "./classificationContext.ts";
import type {
  ServerProvider,
  ServerSettings as ServerSettingsType,
  JevAdvice,
  ManagedSkillCandidate,
  ModelSelection,
  RoutingDecision,
  JevConnectionInput,
  JevConnectionState,
  RoutingJudgmentInput,
  RoutingJudgmentError,
  RoutingPreview,
  RoutingPreviewInput,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import { splitAgentMessage } from "@t3tools/shared/agentMessage";
import {
  countManagedSkillBlocks,
  managedSkillBlock,
  RoutingJudgmentError as JudgmentError,
} from "@t3tools/contracts";
import { type SkillOverride, lookupSkillOverride } from "../provider/Drivers/ClaudeSkills.ts";
import * as ManagedSkillCatalog from "../skills/ManagedSkillCatalog.ts";
import { LIBRARY_SOURCE_PREFIX } from "../skills/skillLibrary.ts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as RoutingDecisionStore from "./RoutingDecisionStore.ts";
import {
  adjustAdvice,
  chooseSelection,
  effortOf,
  isBareReply,
  isFollowUp,
  localAdvice,
  mergeAdvice,
  MIN_CONFIDENCE,
  offloadLadder,
  pickedOnPurpose,
  type PriceOf,
  resolveLadder,
  type SelectionAdvice,
  capSelection,
  ladderRank,
  spareModelAllowance,
  stepUpTarget,
  weeklyPace,
} from "./automaticSelection.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { claudeEndpointBillsAutoMode } from "../provider/ClaudeEndpointScope.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import * as SelectionBudgetStore from "./SelectionBudgetStore.ts";
import * as JevAdvisor from "./JevAdvisor.ts";
import { candidateRank, dropDuplicateCandidates } from "./candidateDuplicates.ts";
import { JEV_MAX_SKILLS } from "./jevProtocol.ts";
import * as Qualification from "./RouteQualificationService.ts";
import {
  MAX_QUOTA_AGE_MS,
  RESERVE_PERCENT,
  identityKeys,
  previewRouting,
} from "./routingPolicy.ts";
import * as AutoPilotEndpoints from "./AutoPilotEndpoints.ts";
import {
  accountSettings,
  cheapestJudgeModel,
  inferCurrentTier,
  isAccountDepleted,
  isStruggling,
  pickAccount,
  roomierAccount,
  sameModelAccount,
  type PoolAccount,
  type Rate,
  type SpendRefusal,
  spendRefusal,
  tierOf,
  turnEstimateUsd,
} from "./autoPilot.ts";
import { forecastAccount } from "./autoForecast.ts";
import { predictSelection } from "./routingPrediction.ts";
import {
  couldHoldSeveralProblems,
  readSplitReply,
  SPLIT_SYSTEM_PROMPT,
  splitChildThreadId,
  type SplitPlan,
  splitUserPrompt,
} from "./threadSplit.ts";
import { summarizeSavings } from "./routingSavings.ts";
import { planAdvice } from "./subscriptionAdvice.ts";
import { explicitSkillNames, leadingSlashName } from "../skills/explicitSkillNames.ts";
import { hidesSkillListing } from "../skills/skillListing.ts";

export class RoutingService extends Context.Service<
  RoutingService,
  {
    readonly skillsAdmitStarters: ManagedSkillCatalog.ManagedSkillCatalog["Service"]["admitStarters"];
    readonly skillsSyncLibrary: ManagedSkillCatalog.ManagedSkillCatalog["Service"]["syncLibrary"];
    readonly skillsAdmit: ManagedSkillCatalog.ManagedSkillCatalog["Service"]["admit"];
    readonly skillsSetEnabled: ManagedSkillCatalog.ManagedSkillCatalog["Service"]["setEnabled"];
    readonly skillsList: ManagedSkillCatalog.ManagedSkillCatalog["Service"]["list"];
    readonly skillsLoad: ManagedSkillCatalog.ManagedSkillCatalog["Service"]["load"];
    readonly configure: (
      input: JevConnectionInput,
    ) => Effect.Effect<JevConnectionState, RoutingJudgmentError>;
    readonly judge: (input: RoutingJudgmentInput) => Effect.Effect<JevAdvice, RoutingJudgmentError>;
    readonly preview: (input: RoutingPreviewInput) => Effect.Effect<RoutingPreview>;
    /**
     * Decides the model for one sent message and records the decision. Returns
     * the selection to run with: the router's pick in automatic mode, the
     * arriving selection otherwise. Never fails; any fault keeps the arriving selection.
     */
    readonly select: (input: SelectInput) => Effect.Effect<RoutedSelection>;
    /**
     * Where a thread whose account just hit its usage limit should continue, or null to wait for
     * the reset as before. Records the move under `commandId`, and returns the same target when
     * asked again for it, so a sweep that stopped half way finishes the same move.
     */
    readonly failoverTarget: (input: {
      readonly commandId: string;
      readonly threadId: string;
      readonly messageId: string;
      readonly current: ModelSelection;
      /**
       * The only accounts the thread may move to, for work that must stay on them (a Claude-only
       * Director lane). Absent lets it move to any account, as before.
       */
      readonly onlyInstanceIds?: ReadonlyArray<string>;
    }) => Effect.Effect<{ readonly selection: ModelSelection; readonly reason: string } | null>;
    /**
     * Whether a provider turn may start now, given what paid turns have already cost today. Null
     * lets it go ahead; a refusal is shown on the thread instead of starting it. Every turn is
     * asked, so the daily limit binds mid-thread and not only when a thread starts.
     */
    /**
     * The account a scheduled run that starts a new thread should use: the same model on the
     * subscription with the most room, or null to keep the task's own. Never fails.
     */
    readonly scheduledRunAccount: (input: {
      readonly current: ModelSelection;
      /** Started instead when no account of the same driver has room for `current`. */
      readonly fallback?: ModelSelection | null;
      /** What started, for the reason text; "this scheduled run" by default. */
      readonly what?: string;
      /**
       * Moves the run only when its own account cannot run its model now (a usage hold that
       * blocks that model), and then with Auto-Pilot routing on or off: to the same model on
       * another account first, else to `fallback`. No load balancing. A Director board item
       * uses it so a hold does not park work another account or its named fallback could run
       * (2026-11-23, Owner: "it can switch to another account as long as it is the same exact
       * model"; the fallback is the one the item or the approved model guide names).
       */
      readonly onlyWhenHeld?: boolean;
      /**
       * Load-balances across healthy subscription accounts of the same driver offering the exact
       * same model even when interactive `routingMode` is `manual`. Never switches to another
       * model while `current` is healthy; still falls back to `fallback` when all same-driver
       * accounts are held.
       */
      readonly balanceSameDriver?: boolean;
    }) => Effect.Effect<{ readonly selection: ModelSelection; readonly reason: string } | null>;
    readonly admitTurn: (input: {
      readonly threadId?: string;
      readonly instanceId: string;
      readonly model: string;
      /** False for a scheduled task, a subagent's send or a continuation. */
      readonly startedByUser: boolean;
    }) => Effect.Effect<SpendRefusal | null>;
  }
>()("t3/routing/RoutingService") {}

/** The model a message will run on, and the skill text Auto adds to it, if any. */
export interface RoutedSelection {
  readonly selection: ModelSelection;
  readonly skill: string | null;
  /**
   * The message as the provider should read it, when it differs from what was typed. A leading
   * `/name` that stands for a managed skill becomes `$name`: with the provider's own list hidden,
   * its CLI would otherwise try to run `/name` as a command it does not know.
   */
  readonly text?: string;
  /**
   * Set when the message holds several independent problems: the caller opens one thread per task
   * and does not run the message in this thread. `selection` is then the arriving one.
   */
  readonly split?: SplitPlan;
}

export interface SelectInput extends ClassificationContext {
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId?: string;
  readonly text: string;
  readonly attachmentCount: number;
  readonly current: ModelSelection;
  /** The user chose this model for this message. */
  readonly pinned: boolean;
  readonly newThread: boolean;
  /** Selection-only callers do not deliver managed skill blocks. */
  readonly attachSkills?: boolean;
  /** Dispatch capabilities can restrict the provider pool before a decision is recorded. */
  readonly eligibleInstanceIds?: readonly string[];
  /**
   * The caller can act on a split: a person's own first message, with no attachments or context,
   * that they did not ask to keep together. Without it the message is never offered for splitting.
   */
  readonly splitEligible?: boolean;
  /**
   * When the provider last finished compacting this thread's context, if it ever did. A thread
   * that compacted since its last decision is cheap to re-read, so its model may change again.
   */
  readonly compactedAt?: string;
  /**
   * The thread's provider process still has background agents or commands. A change of model or
   * effort replaces that process and ends them, so the selection is held until they finish.
   */
  readonly backgroundWorkLive?: boolean;
  /** The thread was split off another one: its first message starts on a short context. */
  readonly splitChild?: boolean;
  /**
   * Work an agent created without naming a model (delegate_task, create_threads,
   * t3_thread_launch): its own task picks the rung, never above this selection (the parent's)
   * nor above the account's top rung, so a Fable parent's children run on Opus at most.
   */
  readonly ceiling?: ModelSelection;
}

// A held thread steps up to its account's top only on a judge this sure the work is hard.
const STEP_UP_CONFIDENCE = 0.8;

/**
 * True when the thread's current model was actively chosen (or accepted without override) by
 * Auto-Pilot, rather than pinned or overridden by the user. `thread_held` and same-model
 * `usage_limit_failover` rows only carry forward whatever model the thread was already on and
 * must not overwrite an earlier user pin/override.
 */
function wasThreadAutoRouted(
  threadDecisions: ReadonlyArray<RoutingDecision>,
  current?: Pick<ModelSelection, "model">,
): boolean {
  const index = threadDecisions.findIndex((decision) => {
    if (decision.split !== undefined) return false;
    const reasonCode = decision.diagnostics?.reasonCode;
    if (reasonCode === "thread_held" || reasonCode === "classification_timeout") return false;
    if (reasonCode === "usage_limit_failover" && decision.fromModel === decision.toModel) {
      return false;
    }
    return true;
  });
  if (index === -1) return false;
  const substantive = threadDecisions[index]!;
  if (!substantive.applied || substantive.overridden) return false;
  // If a newer `thread_held` row held a different model than the one Auto-Pilot picked,
  // the user switched the thread away from Auto-Pilot's choice in between.
  const newerHeld = threadDecisions
    .slice(0, index)
    .find((decision) => decision.diagnostics?.reasonCode === "thread_held");
  if (newerHeld && newerHeld.toModel !== substantive.toModel) return false;
  if (current !== undefined && newerHeld && newerHeld.toModel !== current.model) return false;
  return true;
}

const carryCompatibleOptions = (
  current: ModelSelection,
  from: ServerProvider | undefined,
  to: ServerProvider | undefined,
  targetModel: string,
): ModelSelection => {
  const base: ModelSelection = {
    instanceId: to?.instanceId ?? current.instanceId,
    model: targetModel,
  };
  if (!current.options || current.options.length === 0) return base;
  const targetModelInfo = to?.models.find((item) => item.slug === targetModel);
  const descriptors = targetModelInfo?.capabilities?.optionDescriptors;
  if (descriptors && descriptors.length > 0) {
    const compatible = current.options.filter((option) => {
      const descriptor = descriptors.find((item) => item.id === option.id);
      if (!descriptor) return false;
      if (descriptor.type === "select") {
        return (
          typeof option.value === "string" &&
          descriptor.options.some((choice) => choice.id === option.value)
        );
      }
      if (descriptor.type === "boolean") return typeof option.value === "boolean";
      return true;
    });
    return compatible.length > 0 ? { ...base, options: compatible } : base;
  }
  if (from && to && from.driver === to.driver && targetModel === current.model) {
    return { ...base, options: current.options };
  }
  return base;
};
// Sending waits on the judge for at most this long before local rules decide.
const JEV_WAIT = "4 seconds";
// Splitting a message is judged within the same wait, then the message runs as written.
const SPLIT_WAIT = JEV_WAIT;
const SPLIT_MAX_TOKENS = 1_500;
// Admission under the paid daily cap for a judgment; real ones cost a small fraction of this.
const SPLIT_ESTIMATE_USD = 0.03;
const SPLIT_MAX_RESERVATION_MICRO_USD = 100_000;
// A named skill and Jev's picks together; more than this crowds the message.
const MAX_ATTACHED_SKILLS = 4;
const SKILL_RESYNC_MS = 10 * 60 * 1000;

const isDownloadedSkill = (skill: Pick<ManagedSkillCandidate, "source" | "dependencies">) =>
  skill.source.startsWith(LIBRARY_SOURCE_PREFIX) &&
  /\/skill-library\//.test(skill.dependencies[0]?.path ?? "");

const managedRank = (skill: Pick<ManagedSkillCandidate, "source" | "dependencies">) =>
  skill.source.startsWith("plugin-library:")
    ? candidateRank.plugin
    : !skill.source.startsWith(LIBRARY_SOURCE_PREFIX)
      ? candidateRank.reviewed
      : isDownloadedSkill(skill)
        ? candidateRank.downloaded
        : candidateRank.own;

const managedSkillOverride = (
  skill: Pick<ManagedSkillCandidate, "id" | "name" | "source" | "dependencies">,
  overrides: ReadonlyMap<string, SkillOverride>,
): SkillOverride | undefined => {
  const keys: string[] = [];
  if (skill.source.startsWith(LIBRARY_SOURCE_PREFIX)) {
    const folder = skill.source.slice(LIBRARY_SOURCE_PREFIX.length).replace(/\/SKILL\.md$/, "");
    if (folder) keys.push(folder);
  }
  keys.push(skill.id);
  if (!isDownloadedSkill(skill)) keys.push(skill.name);
  return lookupSkillOverride(overrides, keys);
};

const SKILL_RANK_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "for",
  "from",
  "get",
  "have",
  "how",
  "in",
  "into",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "please",
  "some",
  "that",
  "the",
  "then",
  "this",
  "to",
  "use",
  "we",
  "what",
  "with",
  "you",
  "your",
]);

function normalizeSkillTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (raw.length < 2 || SKILL_RANK_STOP_WORDS.has(raw)) continue;
    tokens.add(raw);
    if (raw.length >= 4 && raw.endsWith("s")) {
      tokens.add(raw.slice(0, -1));
    }
  }
  return tokens;
}

function scoreSkillCandidateRelevance(
  candidate: {
    readonly name: string;
    readonly description: string;
    readonly matchedTerms: readonly string[];
  },
  taskTokens: ReadonlySet<string>,
): number {
  let score = candidate.matchedTerms.length * 2;
  if (taskTokens.size === 0) return score;
  const bareName = candidate.name.startsWith("managed:")
    ? candidate.name.slice("managed:".length)
    : candidate.name;
  const nameTokens = normalizeSkillTokens(bareName);
  let nameHits = 0;
  for (const token of nameTokens) {
    if (taskTokens.has(token)) nameHits++;
  }
  const descTokens = normalizeSkillTokens(candidate.description);
  let descHits = 0;
  for (const token of descTokens) {
    if (!nameTokens.has(token) && taskTokens.has(token)) descHits++;
  }
  return score + nameHits * 3 + descHits;
}

export function rankJevSkillCandidates<
  T extends {
    readonly name: string;
    readonly description: string;
    readonly matchedTerms: readonly string[];
  },
>(
  candidates: readonly T[],
  task: string,
  explicit: (name: string) => boolean,
  limit: number = JEV_MAX_SKILLS,
): T[] {
  const taskTokens = normalizeSkillTokens(task);
  return candidates
    .map((candidate) => ({
      candidate,
      explicit: explicit(candidate.name),
      score: scoreSkillCandidateRelevance(candidate, taskTokens),
    }))
    .toSorted(
      (a, b) =>
        Number(b.explicit) - Number(a.explicit) ||
        b.score - a.score ||
        a.candidate.name.localeCompare(b.candidate.name),
    )
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

const make = Effect.gen(function* () {
  const classificationCache = new Map<string, { advice: JevAdvice; expires: number }>();
  const settings = yield* ServerSettings.ServerSettingsService;
  const decisions = yield* RoutingDecisionStore.RoutingDecisionStore;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const quota = yield* Effect.serviceOption(ProviderQuotaStore.ProviderQuotaStore);
  const quotaEligibility = (
    provider: ServerProvider,
  ): Effect.Effect<ProviderQuotaStore.QuotaEligibility, ProviderQuotaStore.ProviderQuotaError> =>
    Option.isSome(quota)
      ? quota.value.inspect(provider)
      : Effect.succeed({ blocked: false, resetAt: null });
  const wholeAccountBlocked = (eligibility: ProviderQuotaStore.QuotaEligibility) =>
    eligibility.blocked && eligibility.scope === undefined;
  const budget = yield* SelectionBudgetStore.SelectionBudgetStore;
  const advisor = yield* JevAdvisor.JevAdvisor;
  const qualification = yield* Qualification.RouteQualificationService;
  const endpoints = yield* AutoPilotEndpoints.AutoPilotEndpoints;
  const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
  // Prices order the models of a family whose names do not. Without the usage service (tests,
  // a stripped-down server) the ladder falls back to names alone.
  const usage = yield* Effect.serviceOption(UsageService.UsageService);
  const modelRates = Option.isSome(usage)
    ? usage.value.modelRates.pipe(Effect.catchCause(() => Effect.succeed(() => null)))
    : Effect.succeed(() => null);
  const modelPrices = modelRates.pipe(
    Effect.map((rateOf): PriceOf => (model) => {
      const rate = rateOf(model);
      return rate ? rate.inputCostPerToken + rate.outputCostPerToken : null;
    }),
  );
  const listedRate = modelRates.pipe(
    Effect.map((rateOf) => (model: string): Rate | null => {
      const rate = rateOf(model);
      return rate
        ? {
            input: rate.inputCostPerToken,
            cachedInput: rate.cacheReadCostPerToken,
            output: rate.outputCostPerToken,
          }
        : null;
    }),
  );
  /**
   * Every account as Auto-Pilot sees it. Paid accounts' own published prices come first, then
   * LiteLLM's list; their endpoints are only asked when paid use is allowed at all.
   */
  // Model checks run in the background, once per model, and again a day after a failure. Until a
  // model passes, Auto-Pilot does not start threads on it.
  const checking = yield* Ref.make(new Set<string>());
  const staleQuotaRefreshedAt = yield* Ref.make(new Map<string, number>());
  const STALE_QUOTA_REFRESH_COOLDOWN_MS = 2 * 60_000;
  // Bounded wait for on-demand quota refreshes of stale same-driver candidates before
  // falling back or giving up during held-account dispatch or usage-limit failover.
  const ON_DEMAND_STALE_QUOTA_REFRESH_WAIT = "4 seconds";
  // Proactively refresh active subscription quotas before they cross MAX_QUOTA_AGE_MS so
  // providers polled on the 5-minute health interval do not flicker into quota_stale.
  const PROACTIVE_QUOTA_REFRESH_AGE_MS = MAX_QUOTA_AGE_MS - STALE_QUOTA_REFRESH_COOLDOWN_MS;
  const RECHECK_FAILED_MS = 24 * 60 * 60_000;
  const RECORD_WINDOW_MS = 30 * 24 * 60 * 60_000;
  const WEEK_MS = 7 * 24 * 60 * 60_000;
  /** Long enough to hold this month's turns wherever the month starts. */
  const ADVICE_WINDOW_MS = 32 * 24 * 60 * 60_000;
  const checkInBackground = (instanceId: string, model: string) =>
    Effect.gen(function* () {
      const key = AutoPilotEndpoints.checkKey(instanceId, model);
      const started = yield* Ref.modify(checking, (set) =>
        set.has(key) ? [false, set] : [true, new Set(set).add(key)],
      );
      if (!started) return;
      yield* Effect.forkDetach(
        endpoints.check(instanceId, model).pipe(
          Effect.ensuring(
            Ref.update(checking, (set) => {
              const next = new Set(set);
              next.delete(key);
              return next;
            }),
          ),
        ),
      );
    });
  const refreshStaleQuotaInBackground = (instanceId: ServerProvider["instanceId"], now: number) =>
    Effect.gen(function* () {
      const shouldRefresh = yield* Ref.modify(staleQuotaRefreshedAt, (map) => {
        const last = map.get(instanceId);
        if (last !== undefined && now - last < STALE_QUOTA_REFRESH_COOLDOWN_MS) {
          return [false, map] as const;
        }
        const next = new Map(map);
        next.set(instanceId, now);
        return [true, next] as const;
      });
      if (!shouldRefresh) return;
      yield* Effect.forkDetach(registry.refreshInstance(instanceId).pipe(Effect.ignore));
    });
  const refreshStaleCandidatesOnDemand = (
    instanceIds: ReadonlyArray<ServerProvider["instanceId"]>,
    now: number,
  ) =>
    Effect.gen(function* () {
      if (instanceIds.length === 0) return;
      yield* Ref.update(staleQuotaRefreshedAt, (map) => {
        const next = new Map(map);
        for (const id of instanceIds) next.set(id, now);
        return next;
      });
      yield* Effect.forEach(
        instanceIds,
        (instanceId) =>
          registry.refreshInstance(instanceId).pipe(Effect.catchCause(() => Effect.void)),
        { concurrency: "unbounded" },
      ).pipe(Effect.timeoutOption(ON_DEMAND_STALE_QUOTA_REFRESH_WAIT), Effect.asVoid);
    });
  type AutoPilotPoolAccount = PoolAccount & {
    readonly quotaBlocked: (model: string) => boolean;
    readonly record: (model: string) => { picks: number; problems: number } | undefined;
    readonly published: ReadonlyMap<string, Rate>;
  };
  const staleSameDriverCandidates = (
    pool: ReadonlyArray<AutoPilotPoolAccount>,
    allPool: ReadonlyArray<AutoPilotPoolAccount>,
    selection: ModelSelection,
    endpointOrder?: ReadonlyArray<string>,
  ): ReadonlyArray<AutoPilotPoolAccount> => {
    const currentAccount = allPool.find(
      (account) => account.provider.instanceId === selection.instanceId,
    );
    if (!currentAccount || currentAccount.settings.billing !== "subscription") return [];
    const currentDriver = currentAccount.provider.driver;
    const currentIdentities = new Set(identityKeys(currentAccount.provider));
    const order = (instanceId: string) => {
      if (!endpointOrder || endpointOrder.length === 0) return Number.MAX_SAFE_INTEGER;
      const index = endpointOrder.indexOf(instanceId);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    return pool
      .filter((account) => {
        if (account.provider.instanceId === selection.instanceId) return false;
        if (account.provider.driver !== currentDriver) return false;
        if (account.settings.billing !== "subscription" || !account.settings.use) return false;
        if (account.reason !== "quota_stale") return false;
        if (!account.provider.models.some((model) => model.slug === selection.model)) return false;
        if (account.quotaBlocked(selection.model)) return false;
        if (
          currentIdentities.size > 0 &&
          identityKeys(account.provider).some((key) => currentIdentities.has(key))
        ) {
          return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          (b.remainingPercent ?? -1) - (a.remainingPercent ?? -1) ||
          order(a.provider.instanceId) - order(b.provider.instanceId) ||
          a.provider.instanceId.localeCompare(b.provider.instanceId),
      );
  };
  const autoPilotPool = Effect.fn("RoutingService.autoPilotPool")(function* (
    current: ServerSettingsType,
    providers: ReadonlyArray<ServerProvider>,
    now: number,
    readOnly = false,
    priceInstanceId?: string,
    refreshStaleQuotas = false,
    skipStaleBackgroundRefreshFor?: (provider: ServerProvider) => boolean,
  ) {
    const priceOf: PriceOf = readOnly ? () => null : yield* modelPrices;
    const listed: (model: string) => Rate | null = readOnly ? () => null : yield* listedRate;
    const checks = yield* endpoints.checks;
    const records = yield* decisions
      .modelRecords(DateTime.formatIso(DateTime.makeUnsafe(now - RECORD_WINDOW_MS)))
      .pipe(Effect.orElseSucceed(() => []));
    const recordOf = (instanceId: string, model: string) =>
      records.find((item) => item.instanceId === instanceId && item.model === model);
    // An account's standing is read from its account-wide windows. A model's own weekly window
    // limits that model alone (`limited`, below), not the account's other models.
    const modelWindows = (provider: ServerProvider) =>
      (provider.usageLimits?.windows ?? []).flatMap((window) => {
        const scope = ProviderQuotaStore.windowScope(provider, window.id);
        return scope === null ? [] : [{ scope, window }];
      });
    const accountWide = (provider: ServerProvider): ServerProvider => {
      const limits = provider.usageLimits;
      if (!limits || limits.windows.length === 0) return provider;
      const applicable = limits.windows.filter((w) =>
        ProviderQuotaStore.windowAppliesToModels(provider, w.id),
      );
      const active = applicable.length > 0 ? applicable : limits.windows;
      const partialScoped = new Set(
        active
          .filter((w) => !ProviderQuotaStore.windowCoversAllModels(provider, w.id))
          .map((w) => w.id),
      );
      const selected =
        partialScoped.size > 0 && partialScoped.size < active.length
          ? active.filter((w) => !partialScoped.has(w.id))
          : active;
      if (selected.length === limits.windows.length) return provider;
      return {
        ...provider,
        usageLimits: { ...limits, windows: selected },
      };
    };
    const status = previewRouting(
      providers.map(accountWide),
      { instanceId: null, task: "", cwd: null },
      now,
    );
    return yield* Effect.forEach(
      providers,
      (provider) =>
        Effect.gen(function* () {
          const eligibility = yield* quotaEligibility(provider);
          const nearModelLimit = (model: string) =>
            modelWindows(provider).some(
              ({ scope, window }) =>
                ProviderQuotaStore.modelInScope(model, scope) &&
                100 - window.usedPercent <= RESERVE_PERCENT,
            );
          const id = provider.instanceId;
          const settings = accountSettings(
            provider,
            current.providerInstances[id],
            current.autoPilotAccounts[id],
          );
          const published =
            !readOnly &&
            settings.billing === "paid" &&
            ((settings.use && current.autoPilotPaidUse !== "never") || id === priceInstanceId)
              ? yield* endpoints.rates(id)
              : new Map<string, Rate>();
          const account = status.accounts.find((item) => item.instanceId === id);
          // A paid or free account that names and prices say nothing about still needs one rung
          // to be eligible at all (a local gateway serving unpriced custom models). Subscriptions
          // keep an empty ladder: there Auto only trims effort.
          const ladder =
            settings.billing === "subscription"
              ? resolveLadder(provider, current.routingLadders[id], priceOf)
              : offloadLadder(provider, current.routingLadders[id], priceOf);
          // When no browser tab is open, periodic provider refreshes pause and a subscription
          // account's usageLimits can age past MAX_QUOTA_AGE_MS. Even with periodic 5-minute
          // refreshes running, probe latency pushes checkedAt just past MAX_QUOTA_AGE_MS.
          // Kick a throttled background refresh once quota is stale or approaching expiry so
          // healthy subscription accounts stay fresh and background runs self-heal.
          const quotaCheckedAtMs =
            account?.quotaCheckedAt != null ? Date.parse(account.quotaCheckedAt) : Number.NaN;
          const quotaApproachingStale =
            (account?.reason === "available" || account?.reason === "quota_reserved") &&
            Number.isFinite(quotaCheckedAtMs) &&
            now - quotaCheckedAtMs >= PROACTIVE_QUOTA_REFRESH_AGE_MS;
          if (
            refreshStaleQuotas &&
            settings.use &&
            settings.billing === "subscription" &&
            provider.enabled &&
            ((account?.reason === "quota_stale" && !skipStaleBackgroundRefreshFor?.(provider)) ||
              quotaApproachingStale)
          ) {
            yield* refreshStaleQuotaInBackground(provider.instanceId, now);
          }
          if (
            !readOnly &&
            !eligibility.blocked &&
            settings.use &&
            settings.billing !== "subscription"
          )
            for (const model of provider.models) {
              if (!tierOf(ladder, model.slug)) continue;
              const known = checks.get(AutoPilotEndpoints.checkKey(id, model.slug));
              if (
                !known ||
                (known.state === "failed" &&
                  now - Date.parse(known.checkedAt ?? "") > RECHECK_FAILED_MS)
              )
                yield* checkInBackground(id, model.slug);
            }
          return {
            provider,
            settings,
            // A limit on one model's allowance leaves the account in the pool for its others,
            // while a block covering every listed model (e.g. Gemini on a Gemini-only account)
            // marks the account quota-reserved.
            reason: ProviderQuotaStore.blocksAllModels(eligibility, provider)
              ? ("quota_reserved" as const)
              : (account?.reason ?? "unavailable"),
            limited: (model: string) =>
              ProviderQuotaStore.blocksModel(eligibility, model) || nearModelLimit(model),
            quotaBlocked: (model: string) => ProviderQuotaStore.blocksModel(eligibility, model),
            remainingPercent: account?.remainingPercent ?? null,
            // Pacing off (Settings, routingPacing): no account counts as ahead of pace, so Auto never
            // moves a thread off a plan that still has room (2026-10-27: 11 of 11 pace moves failed on Grok).
            pace: current.routingPacing === false ? null : weeklyPace(provider, now),
            ladder,
            rateOf: (model: string) => published.get(model) ?? listed(model),
            checked: (model: string) =>
              checks.get(AutoPilotEndpoints.checkKey(id, model))?.state === "passed",
            struggling: (model: string) => {
              const record = recordOf(id, model);
              return record !== undefined && isStruggling(record);
            },
            record: (model: string) => recordOf(id, model),
            published,
          } satisfies AutoPilotPoolAccount;
        }),
      { concurrency: 4 },
    );
  });
  // With the provider's own skill list hidden, or Jev connected to pick from it, the library is
  // the list that matters, so the user's own and plugin skills are switched on for them.
  // Downloads stay off until their group is switched on. Safe to repeat and never fatal: a
  // failure only means the library is as it was.
  const lastSync = yield* Ref.make(0);
  const enableOwnSkills = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    if (current.skillListing !== "selected" && !(yield* advisor.configured)) return;
    yield* Ref.set(lastSync, yield* Clock.currentTimeMillis);
    yield* catalog.syncLibrary({ enable: true });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("could not switch on the user's skills", { cause }),
    ),
  );
  // A message picks up a skill added since the last sync, at most once every ten minutes. This
  // is the fallback for what the folder watch below cannot see, such as a symlinked skill.
  const refreshOwnSkills = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    if (at - (yield* Ref.get(lastSync)) >= SKILL_RESYNC_MS) yield* enableOwnSkills;
  });
  const changes = yield* settings.subscribeChanges;
  const listing = yield* Ref.make<string | null>(null);
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      yield* settings.ready;
      yield* enableOwnSkills;
      yield* Ref.set(listing, (yield* settings.getSettings).skillListing);
      yield* changes.pipe(
        Stream.runForEach((next) =>
          Ref.getAndSet(listing, next.skillListing).pipe(
            Effect.flatMap((before) =>
              before === next.skillListing ? Effect.void : enableOwnSkills,
            ),
          ),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("skill auto-enable stopped", { cause })),
    ),
  );
  // New or edited skill files switch on without a restart or a message.
  yield* Effect.forkScoped(
    catalog.libraryChanges().pipe(
      Stream.runForEach(() => enableOwnSkills),
      Effect.catchCause((cause) => Effect.logWarning("skill folder watch stopped", { cause })),
    ),
  );
  const candidateState = Effect.fn("RoutingService.candidateState")(function* (
    input: RoutingPreviewInput,
  ) {
    const local = previewRouting(
      yield* registry.getProviders,
      input,
      yield* Clock.currentTimeMillis,
    );
    const overrides = yield* catalog.skillOverrides({ cwd: input.cwd });
    const managed = yield* catalog.candidates(input);
    const references = explicitSkillNames(input.task);
    const slash = leadingSlashName(input.task);
    const explicit = (name: string) => {
      const lower = name.toLowerCase();
      const bare = lower.startsWith("managed:") ? lower.slice("managed:".length) : lower;
      return references.has(lower) || references.has(bare) || (slash !== null && bare === slash);
    };
    const isManagedAllowedForAuto = (skill: ManagedSkillCandidate) => {
      const override = managedSkillOverride(skill, overrides);
      if (override?.enabled === false) return false;
      if (override?.userInvocationOnly) {
        return explicit(`managed:${skill.id}`) || explicit(skill.name);
      }
      return true;
    };
    const eligible = managed.filter(
      (skill) => skill.missingDependencies.length === 0 && isManagedAllowedForAuto(skill),
    );
    const skills = [
      ...eligible.map((skill) => ({
        name: `managed:${skill.id}`,
        description: skill.description,
        matchedTerms: skill.matchedTerms,
      })),
      ...local.skills,
    ]
      .sort((a, b) => Number(explicit(b.name)) - Number(explicit(a.name)))
      .slice(0, 3);
    // Jev judges against every usable skill, not only the keyword matches shown while
    // typing: with a large library the right skill often shares no words with the task.
    yield* refreshOwnSkills;
    const usable = yield* catalog.usable({ cwd: input.cwd });
    const judgeableUsable = usable.filter(isManagedAllowedForAuto);
    // The same skill often arrives twice: a copy in the user's folder and the plugin's own, or a
    // provider listing either. Jev sees it once, under the copy the user wrote.
    const deduped = dropDuplicateCandidates<{
      name: string;
      description: string;
      matchedTerms: readonly string[];
      rank: number;
      sha256?: string;
    }>(
      [
        ...judgeableUsable.map((skill) => ({
          name: `managed:${skill.id}`,
          description: skill.description,
          matchedTerms: skill.matchedTerms,
          rank: managedRank(skill),
          sha256: skill.sourceSha256,
        })),
        ...local.skills.map((skill) => ({ ...skill, rank: candidateRank.provider })),
      ],
      explicit,
    );
    const judged = rankJevSkillCandidates(deduped, input.task, explicit, JEV_MAX_SKILLS).map(
      ({ rank: _rank, sha256: _sha256, ...skill }) => skill,
    );
    const judgedNames = new Set(judged.map((s) => s.name));
    const revisions = usable
      .filter((skill) => judgedNames.has(`managed:${skill.id}`))
      .map((skill) => skill.revision);
    const catalogRevision = revisions.length
      ? NodeCrypto.createHash("sha256").update(revisions.join(":")).digest("hex")
      : undefined;
    return {
      local,
      managed,
      usable,
      skills,
      judged,
      scope: { ...input, ...(catalogRevision ? { catalogRevision } : {}) },
    };
  });
  const preview = Effect.fn("RoutingService.preview")(function* (input: RoutingPreviewInput) {
    const state = yield* candidateState(input).pipe(
      Effect.catchTag("ManagedSkillError", () => Effect.succeed(null)),
    );
    const result =
      state?.local ??
      previewRouting(yield* registry.getProviders, input, yield* Clock.currentTimeMillis);
    const skills = state?.skills ?? result.skills;
    const selectionBudget = yield* budget.snapshot.pipe(
      Effect.catchTag("SelectionBudgetError", () =>
        Effect.succeed({ status: "unavailable" as const }),
      ),
    );
    const jevRequest = input.task.trim()
      ? yield* advisor
          .recover({
            task: input.task,
            skills: state?.judged ?? skills,
            scope: state?.scope ?? input,
          })
          .pipe(Effect.catchTag("RoutingJudgmentError", () => Effect.succeed(null)))
      : null;
    const routingSettings = yield* settings.getSettings.pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    const mode = routingSettings?.routingMode ?? "manual";
    const ladders = routingSettings?.routingLadders ?? {};
    const providers = yield* registry.getProviders;
    const priceOf = yield* modelPrices;
    const now = yield* Clock.currentTimeMillis;
    const includeAnalytics = input.includeAnalytics !== false;
    const counts = includeAnalytics
      ? yield* decisions.scorecard.pipe(Effect.catch(() => Effect.succeed(null)))
      : null;
    const moved = includeAnalytics
      ? yield* decisions.movedThreads.pipe(Effect.catch(() => Effect.succeed(null)))
      : null;
    const trial = includeAnalytics
      ? yield* decisions.trialThreads.pipe(Effect.catch(() => Effect.succeed(null)))
      : null;
    const scorecard =
      counts && moved
        ? {
            ...counts,
            savings: summarizeSavings(moved.moves, moved.jevMicroUsd, yield* modelRates),
            ...(trial && trial.length > 0
              ? { trialSavings: summarizeSavings(trial, 0, yield* modelRates) }
              : {}),
          }
        : counts;
    // New threads always preview their destination. Existing threads normally keep their account,
    // so they only preview a move when their current account is depleted/blocked and Auto-Pilot
    // would move the next turn to another subscription.
    const predicted =
      mode !== "manual" && input.modelSelection && routingSettings
        ? yield* Effect.gen(function* () {
            const current = input.modelSelection!;
            const existingThread = Boolean(input.threadId);
            const pool = yield* autoPilotPool(routingSettings, providers, now, true).pipe(
              Effect.orElseSucceed(() => [] as readonly PoolAccount[]),
            );
            if (existingThread) {
              const currentAccount = pool.find(
                (account) => account.provider.instanceId === current.instanceId,
              );
              if (!currentAccount || !isAccountDepleted(currentAccount, current.model)) {
                return null;
              }
            }
            const rawPick = pickAccount({
              accounts: pool,
              current,
              capability: "unknown",
              paidUse: routingSettings.autoPilotPaidUse,
              dailyCapUsd: routingSettings.autoPilotDailyCapUsd,
              // Read-only: the paid spend is not summed here, so a paid pick is not shown.
              spentTodayUsd: 0,
              endpointOrder: routingSettings.autoPilotEndpointOrder,
            });
            const pick = rawPick?.billing === "subscription" ? rawPick : null;
            if (existingThread && (!pick || pick.selection.instanceId === current.instanceId)) {
              return null;
            }
            const movedAccount = pick !== null && pick.selection.instanceId !== current.instanceId;
            const prediction = predictSelection({
              providers,
              current: pick?.selection ?? current,
              task: input.task,
              preference: routingSettings.routingPreference ?? "balanced",
              pacing: routingSettings.routingPacing ?? true,
              ladders,
              recoveredJev: state ? (jevRequest?.advice ?? null) : null,
              priceOf,
              now,
              pinned:
                !movedAccount &&
                pickedOnPurpose(current, false, routingSettings.defaultModelSelection),
            });
            return prediction
              ? { ...prediction, ...forecastAccount({ providers, current, pick, now }) }
              : null;
          })
        : null;
    const autoPilot =
      includeAnalytics && routingSettings
        ? yield* Effect.gen(function* () {
            const pool = yield* autoPilotPool(routingSettings, providers, now);
            const checks = yield* endpoints.checks;
            const paid = pool.filter((account) => account.settings.billing === "paid");
            const perMillion = (value: number | undefined) =>
              value === undefined ? null : Math.round(value * 1_000_000 * 10_000) / 10_000;
            const spendAccounts = paid.map((account) => ({
              instanceId: account.provider.instanceId,
              rateOf: account.rateOf,
            }));
            const spent = yield* endpoints.spentToday(spendAccounts);
            return {
              paidUse: routingSettings.autoPilotPaidUse,
              dailyCapUsd: routingSettings.autoPilotDailyCapUsd,
              spentTodayUsd: spent.usd,
              unpricedToday: spent.unpriced,
              unattendedCapUsd: routingSettings.autoPilotUnattendedCapUsd,
              unattendedTodayUsd:
                routingSettings.autoPilotUnattendedCapUsd > 0
                  ? (yield* endpoints.spentToday(spendAccounts, "unattended")).usd
                  : 0,
              failover: routingSettings.autoPilotFailover,
              changeModelChoice: routingSettings.autoPilotChangeModelChoice,
              endpointOrder: routingSettings.autoPilotEndpointOrder,
              week: yield* Effect.gen(function* () {
                const moves = yield* decisions
                  .movesSince(DateTime.formatIso(DateTime.makeUnsafe(now - WEEK_MS)))
                  .pipe(Effect.orElseSucceed(() => []));
                const billingOf = (instanceId: string) =>
                  pool.find((account) => account.provider.instanceId === instanceId)?.settings
                    .billing;
                return {
                  moves: moves.length,
                  toPlans: moves.filter((move) => billingOf(move.toInstanceId) === "subscription")
                    .length,
                  toPaid: moves.filter((move) => billingOf(move.toInstanceId) === "paid").length,
                  afterLimit: moves.filter((move) => move.commandId.startsWith("limit-move:"))
                    .length,
                  paidUsd: yield* endpoints.spentSinceUsd(
                    paid.map((account) => ({
                      instanceId: account.provider.instanceId,
                      rateOf: account.rateOf,
                    })),
                    now - WEEK_MS,
                  ),
                };
              }),
              planUsdPerMonth: routingSettings.autoPilotPlanUsdPerMonth,
              plan: yield* Effect.gen(function* () {
                const price = routingSettings.autoPilotPlanUsdPerMonth;
                if (price <= 0 || paid.length === 0) return undefined;
                // Over a month, so the month-to-date figure is whole; the advice itself only reads
                // the last seven days for the projection.
                const billed = yield* endpoints.billedSince(spendAccounts, now - ADVICE_WINDOW_MS);
                if (!billed) return undefined;
                const advice = planAdvice(billed, { now, planUsdPerMonth: price });
                if (!advice.suggestsPlan) return advice;
                // One notice a week, keyed on the comparison rather than the total, so a figure
                // that moves between reads does not repeat the same advice.
                return {
                  ...advice,
                  notice: yield* endpoints.claimAdviceNotice(`plan:${price}`, now),
                };
              }),
              accounts: pool.map((account) => ({
                driver: account.provider.driver,
                // Auto permission mode asks a model whether each action is safe; on an endpoint that
                // bills per token that question is another request on the bill.
                autoModeBills:
                  account.provider.driver === "claudeAgent" &&
                  claudeEndpointBillsAutoMode(
                    mergeProviderInstanceEnvironment(
                      routingSettings.providerInstances[account.provider.instanceId]?.environment,
                      {},
                    ),
                  ),
                ...(account.settings.billing === "paid" && account.published.size > 0
                  ? {
                      available: [...account.published.keys()]
                        .filter((slug) => !account.provider.models.some((m) => m.slug === slug))
                        .toSorted()
                        .slice(0, 500),
                    }
                  : {}),
                instanceId: account.provider.instanceId,
                name: account.provider.displayName ?? account.provider.instanceId,
                billing: account.settings.billing,
                billingSet: account.settings.billingSet,
                use: account.settings.use,
                models: account.provider.models.map((model) => {
                  const rate = account.rateOf(model.slug);
                  return {
                    slug: model.slug,
                    name: model.name,
                    tier: tierOf(account.ladder, model.slug),
                    inputPerMillionUsd: perMillion(rate?.input),
                    outputPerMillionUsd: perMillion(rate?.output),
                    check:
                      account.settings.billing === "subscription"
                        ? null
                        : (checks.get(
                            AutoPilotEndpoints.checkKey(account.provider.instanceId, model.slug),
                          ) ?? { state: "unchecked" as const, checkedAt: null, detail: null }),
                    ...(account.record(model.slug)
                      ? {
                          record: account.record(model.slug)!,
                          heldBack: account.struggling(model.slug),
                        }
                      : {}),
                  };
                }),
              })),
            };
          }).pipe(Effect.option)
        : Option.none();
    return {
      ...result,
      autoPilotPolicy: routingSettings?.autoPilotPolicy ?? "quality-shadow",
      dismissedSkills: input.threadId
        ? (routingSettings?.autoPilotDismissedSkills?.[input.threadId] ?? [])
        : [],
      ...(Option.isSome(autoPilot) ? { autoPilot: autoPilot.value } : {}),
      ...(predicted ? { predicted } : {}),
      mode: mode === "manual" ? ("advisory" as const) : mode,
      automaticExecution: mode === "automatic",
      ...(scorecard ? { scorecard } : {}),
      ...(input.threadId
        ? {
            threadDecisions: yield* decisions
              .forThread(input.threadId)
              .pipe(Effect.catch(() => Effect.succeed([]))),
          }
        : {}),
      preference: routingSettings?.routingPreference ?? "balanced",
      pacing: routingSettings?.routingPacing ?? true,
      skillListing: routingSettings?.skillListing ?? "all",
      pace: (() => {
        const selected = providers.find((item) => item.instanceId === input.instanceId);
        return selected ? weeklyPace(selected, now) : null;
      })(),
      ladders,
      accounts: yield* Effect.forEach(result.accounts, (account) =>
        Effect.gen(function* () {
          const provider = providers.find((item) => item.instanceId === account.instanceId);
          return provider
            ? {
                ...account,
                ...(wholeAccountBlocked(
                  yield* quotaEligibility(provider).pipe(
                    Effect.orElseSucceed(() => ({ blocked: true, resetAt: null })),
                  ),
                )
                  ? { reason: "quota_reserved" as const, remainingPercent: 0 }
                  : {}),
                ladder: resolveLadder(provider, ladders[provider.instanceId], priceOf),
                models: provider.models.map(({ slug, name }) => ({ slug, name })),
              }
            : account;
        }),
      ),
      ...(input.modelSelection && input.modelSelection.instanceId === input.instanceId
        ? { qualification: yield* qualification.inspect(input.modelSelection) }
        : {}),
      skills,
      // Jev may choose a skill the keyword match never surfaced; show it so it can be loaded.
      managedSkills: [
        ...(state?.managed ?? []),
        ...(state?.usable ?? []).filter(
          (skill) =>
            jevRequest?.advice?.skillName === `managed:${skill.id}` &&
            !state?.managed.some((shown) => shown.id === skill.id),
        ),
      ],
      managedCatalogAvailable: state !== null,
      starterSkillsAvailable: true,
      selectionBudget,
      jevConfigured: yield* advisor.configured,
      jevRequest: state ? jevRequest : null,
    };
  });
  const judge = Effect.fn("RoutingService.judge")(function* (input: RoutingJudgmentInput) {
    const state = yield* candidateState(input).pipe(
      Effect.mapError(() => new JudgmentError({ reason: "storage" })),
    );
    return yield* advisor.assess({
      requestId: input.requestId,
      task: input.task,
      skills: state.judged,
      scope: state.scope,
    });
  });
  // Jev is billed once it is sent, so a slow reply is left to settle on its own
  // fiber rather than interrupted into an unresolved reservation.
  const jevAdvice = Effect.fn("RoutingService.jevAdvice")(function* (
    input: RoutingPreviewInput,
    contextKey: string,
    modelHeld: boolean,
  ) {
    if (!(yield* advisor.configured)) return { advice: null, source: "local" as const };
    const state = yield* candidateState(input);
    if (modelHeld && state.usable.length === 0) return { advice: null, source: "skipped" as const };
    const key = classificationKey([contextKey, state.scope.catalogRevision, state.judged]);
    const now = yield* Clock.currentTimeMillis;
    const cached = classificationCache.get(key);
    if (cached && cached.expires > now) return { advice: cached.advice, source: "cache" as const };
    const request = {
      task: input.task,
      skills: state.judged,
      scope: { ...state.scope, catalogRevision: key },
    };
    const known = yield* advisor.recover(request);
    let advice = known.advice;
    if (!advice && known.state === "new") {
      const fiber = yield* Effect.forkDetach(
        advisor.assess({ ...request, requestId: known.requestId }),
      );
      advice = yield* Fiber.join(fiber);
    }
    if (advice) {
      classificationCache.delete(key);
      classificationCache.set(key, { advice, expires: now + 5 * 60_000 });
      while (classificationCache.size > 128)
        classificationCache.delete(classificationCache.keys().next().value!);
    }
    return {
      advice,
      source: known.advice ? ("cache" as const) : advice ? ("jev" as const) : ("local" as const),
    };
  });
  const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
  /**
   * Asks the cheapest allowed paid or local model whether a message holds independent problems.
   * It spends from the same daily judging budget as Jev, reserved before the request and settled
   * after it, and a slow reply is left to settle on its own fiber rather than interrupted. Null
   * for anything but a confident, well-formed split: no usable model, budget used up, timeout,
   * error, or low confidence.
   */
  const judgeSplit = Effect.fn("RoutingService.judgeSplit")(function* (input: {
    readonly commandId: string;
    readonly task: string;
    readonly settings: ServerSettingsType;
    readonly providers: ReadonlyArray<ServerProvider>;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const pool = yield* autoPilotPool(input.settings, input.providers, now, false, undefined, true);
    const paid = pool.filter((account) => account.settings.billing === "paid");
    const spentTodayUsd =
      input.settings.autoPilotPaidUse === "never" || paid.length === 0
        ? 0
        : AutoPilotEndpoints.capSpendUsd(
            yield* endpoints.spentToday(
              paid.map((account) => ({
                instanceId: account.provider.instanceId,
                rateOf: account.rateOf,
              })),
            ),
          );
    const target = cheapestJudgeModel({
      accounts: pool,
      paidUse: input.settings.autoPilotPaidUse,
      spentTodayUsd,
      dailyCapUsd: input.settings.autoPilotDailyCapUsd,
      estimateUsd: SPLIT_ESTIMATE_USD,
    });
    if (!target) return null;
    const user = splitUserPrompt(input.task);
    // Two characters a token errs high, so the reservation covers the bill.
    const inputTokens = Math.ceil((SPLIT_SYSTEM_PROMPT.length + user.length) / 2);
    const reserved = target.rate
      ? Math.max(
          1,
          Math.ceil(
            1_000_000 * (inputTokens * target.rate.input + SPLIT_MAX_TOKENS * target.rate.output),
          ),
        )
      : 1;
    if (reserved > SPLIT_MAX_RESERVATION_MICRO_USD) return null;
    const requestId = `split1_${sha256(input.commandId)}`;
    const admitted = yield* Effect.gen(function* () {
      const reservation = yield* budget.reserve({
        requestId,
        fingerprint: sha256(
          [target.instanceId, target.model, SPLIT_SYSTEM_PROMPT, user].join("\n"),
        ),
        maxCostMicroUsd: reserved,
      });
      if (!reservation.created) return false;
      const claimed = yield* budget
        .beginDispatch(requestId)
        .pipe(Effect.onError(() => budget.releaseUnsent(requestId).pipe(Effect.ignore)));
      if (!claimed) yield* budget.releaseUnsent(requestId).pipe(Effect.ignore);
      return claimed;
    }).pipe(
      Effect.uninterruptible,
      Effect.orElseSucceed(() => false),
    );
    if (!admitted) return null;
    const settle = (actualMicroUsd: number, receiptId: string) =>
      budget
        .settle({ requestId, receiptId, actualMicroUsd: Math.min(reserved, actualMicroUsd) })
        .pipe(Effect.ignore);
    const fiber = yield* Effect.forkDetach(
      Effect.gen(function* () {
        const completion = yield* endpoints.complete({
          instanceId: target.instanceId,
          model: target.model,
          system: SPLIT_SYSTEM_PROMPT,
          user,
          maxTokens: SPLIT_MAX_TOKENS,
        });
        if (!completion) {
          // The request may have been billed; count the whole reservation rather than none.
          yield* settle(reserved, `split_unknown_${requestId}`);
          return null;
        }
        const actual = target.rate
          ? Math.max(
              1,
              Math.ceil(
                1_000_000 *
                  (completion.inputTokens * target.rate.input +
                    completion.outputTokens * target.rate.output),
              ),
            )
          : 1;
        yield* settle(actual, `split_${requestId}`);
        return readSplitReply(completion.text, input.task);
      }),
    );
    return Option.getOrNull(yield* Fiber.join(fiber).pipe(Effect.timeoutOption(SPLIT_WAIT)));
  });
  const decide = Effect.fn("RoutingService.select")(function* (input: SelectInput) {
    const routingSettings = yield* settings.getSettings;
    const { routingMode, routingLadders, routingPreference, routingPacing } = routingSettings;
    const keep: RoutedSelection = { selection: input.current, skill: null };
    if (input.messageId && input.text === "That didn't work. Please try that again.")
      yield* decisions
        .recordUserCorrection({
          threadId: input.threadId,
          messageId: input.messageId,
          text: input.text,
        })
        .pipe(Effect.orElseSucceed(() => false));

    if (routingMode === "manual") return keep;
    const previous = yield* decisions.lastForThread(input.threadId);
    // A pick that changed something is counted either way: it says whether the router's last
    // move held. Whether the pick itself holds is the person's call.
    if (input.pinned) {
      // Only a pick that changed something can be overridden, and it is usually several messages
      // back: the thread's first. Counting the latest decision instead made every mid-thread
      // model change look like the router being overruled.
      const picked = (yield* decisions.forThread(input.threadId)).find(
        (decision) =>
          decision.applied &&
          (decision.fromInstanceId !== decision.toInstanceId ||
            decision.fromModel !== decision.toModel ||
            decision.fromEffort !== decision.toEffort),
      );
      if (
        picked &&
        !picked.overridden &&
        (picked.toModel !== input.current.model || picked.toEffort !== effortOf(input.current))
      )
        yield* decisions.markOverridden(picked.commandId);
      // Picking a model is asking for that model, unless the person also said Auto-Pilot may
      // choose. The pick is still what the turn starts from when the router moves it.
      if (!routingSettings.autoPilotChangeModelChoice) return keep;
    }
    const providers = (yield* registry.getProviders).filter(
      (provider) =>
        !input.eligibleInstanceIds || input.eligibleInstanceIds.includes(provider.instanceId),
    );
    const priceOf = yield* modelPrices;
    // An agent's thread arrives with its history ahead of the request. Everything Auto reads
    // (the judge, `$name`, `/name`) comes from what the person typed, never from that history.
    const { request } = splitAgentMessage(input.text);
    const task = classificationContext(request, input);
    const classificationStarted = yield* Clock.currentTimeMillis;
    let classificationSource: NonNullable<RoutingDecision["diagnostics"]>["classificationSource"] =
      "local";
    let current = input.current;
    let moved: string | null = null;
    const provider = providers.find((item) => item.instanceId === current.instanceId);
    if (!provider) return keep;
    // A first message that holds several independent problems becomes one thread each. This is
    // judged before Jev, so a message that will not run here costs no skill or model pick.
    if (
      input.splitEligible === true &&
      input.newThread &&
      routingMode === "automatic" &&
      routingSettings.autoSplitThreads &&
      couldHoldSeveralProblems(request)
    ) {
      const plan = yield* judgeSplit({
        commandId: input.commandId,
        task: request,
        settings: routingSettings,
        providers,
      }).pipe(Effect.orElseSucceed(() => null));
      if (plan) {
        const children = plan.tasks.map((task, index) => ({
          threadId: splitChildThreadId(input.commandId, index),
          title: task.title,
        }));
        yield* decisions.record({
          commandId: input.commandId,
          threadId: input.threadId,
          ...(input.messageId ? { messageId: input.messageId } : {}),
          decidedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
          mode: routingMode,
          judge: "local",
          capability: "unknown",
          effort: "unknown",
          fromInstanceId: input.current.instanceId,
          fromModel: input.current.model,
          fromEffort: effortOf(input.current, provider),
          toInstanceId: input.current.instanceId,
          toModel: input.current.model,
          toModelName:
            provider.models.find((item) => item.slug === input.current.model)?.name ??
            input.current.model,
          toEffort: effortOf(input.current, provider),
          applied: true,
          reason: `Split into ${children.length} threads, one per independent problem, so none pays for the others' conversation: ${children.map((child) => child.title).join("; ")}.`,
          overridden: false,
          split: { confidence: plan.confidence, children },
        });
        return { selection: input.current, skill: null, split: plan };
      }
    }
    const compacted =
      !input.newThread &&
      input.compactedAt !== undefined &&
      (previous === null || Date.parse(input.compactedAt) > Date.parse(previous.decidedAt));
    const currentQuotaBlocked = ProviderQuotaStore.blocksModel(
      yield* quotaEligibility(provider),
      input.current.model,
    );
    let shadowPool: readonly PoolAccount[] = [];
    let currentDepleted = currentQuotaBlocked;
    if (!input.newThread && !currentDepleted && input.backgroundWorkLive !== true) {
      shadowPool = yield* autoPilotPool(
        routingSettings,
        providers,
        yield* Clock.currentTimeMillis,
        true,
      );
      const currentPoolAccount = shadowPool.find(
        (account) => account.provider.instanceId === provider.instanceId,
      );
      if (currentPoolAccount && isAccountDepleted(currentPoolAccount, input.current.model)) {
        currentDepleted = true;
      }
    }
    const ownLadder = resolveLadder(provider, routingLadders[provider.instanceId], priceOf);
    // A held thread may only step up (see below). One already at the top of its account has
    // nowhere to go, so the judge is not asked at all: its answer would be thrown away.
    const stepUp =
      !input.newThread && !compacted && !currentDepleted && input.backgroundWorkLive !== true
        ? stepUpTarget({
            provider,
            current: input.current,
            ladder: ownLadder,
            defaultSelection: routingSettings.defaultModelSelection,
            priceOf,
          })
        : null;
    const heldAtTop =
      !input.newThread &&
      !compacted &&
      !currentDepleted &&
      (input.backgroundWorkLive === true || stepUp === null);
    let advice: SelectionAdvice | null = null;
    let jevSkills: readonly string[] = [];
    // Each picked skill's share of the judge's vote, by managed skill id.
    const jevSkillShares = new Map<string, number>();
    if ((isFollowUp(request) || isBareReply(request)) && previous && input.attachmentCount === 0) {
      classificationSource = "reused";
      advice = {
        judge: "reused",
        capability: previous.capability,
        effort: previous.effort,
        capabilityConfidence: 1,
        effortConfidence: 1,
      };
    }
    if (!advice) {
      // Jev is asked whenever it is connected. Keyword rules used to wave short questions past it
      // as trivial, and "why is this broken?" is a short question.
      const result =
        heldAtTop || (!input.newThread && isBareReply(request) && input.attachmentCount === 0)
          ? { advice: null, source: "skipped" as const }
          : yield* jevAdvice(
              { instanceId: current.instanceId, task, cwd: input.cwd ?? null },
              classificationKey({
                request,
                latestTaskSummary: input.latestTaskSummary,
                projectContext: input.projectContext,
                delegationObjective: input.delegationObjective,
                attachments: input.attachmentMetadata,
                attachmentCount: input.attachmentCount,
                cwd: input.cwd,
                current: input.current,
                providers,
                policy: routingSettings,
              }),
              // A held thread below its account's top is judged even without skills to pick: the
              // judge is what lets it step up. Other held threads only ask when skills are usable.
              !input.newThread && stepUp === null,
            ).pipe(
              Effect.catchCause(() => Effect.succeed({ advice: null, source: "local" as const })),
              Effect.timeoutOption(JEV_WAIT),
              Effect.map(Option.getOrElse(() => ({ advice: null, source: "timeout" as const }))),
            );
      classificationSource = result.source;
      const jev = result.advice;
      advice = jev ? mergeAdvice(jev) : localAdvice(task, input.attachmentCount, request.length);
      // Text Jev calls no task of its own has no skill either, whatever the skill vote said. Only
      // a thread's first message gets skills picked for it: a follow-up inherits the skills
      // already in the conversation, and attaching more re-sends tens of kilobytes every turn.
      jevSkills =
        !input.newThread || !jev || jev.capability === "unknown"
          ? []
          : (jev.skillNames ?? (jev.skillName ? [jev.skillName] : []));
      jevSkills.forEach((name, index) => {
        const share = jev?.skillShares?.[index];
        if (share !== undefined && name.startsWith("managed:"))
          jevSkillShares.set(name.slice("managed:".length), share);
      });
    }
    const classificationMs = Math.max(0, (yield* Clock.currentTimeMillis) - classificationStarted);
    // Skills are attached only when Auto is on, only from the managed catalog, and never on
    // top of a skill the user already put in the message. A skill named in the message
    // (`$name`) is always attached; Jev's picks follow. One that cannot be loaded (changed
    // on disk, missing file) is left out rather than blocking the send.
    let slashId: string | null = null;
    let slashAttached = false;
    // A skill already attached to this thread is in its context; sending it again only adds cost.
    const alreadyAttached = new Set(
      (yield* decisions.forThread(input.threadId).pipe(Effect.orElseSucceed(() => []))).flatMap(
        (decision) => decision.skillNames ?? (decision.skillName ? [decision.skillName] : []),
      ),
    );
    const attached =
      input.attachSkills !== false &&
      routingMode === "automatic" &&
      countManagedSkillBlocks(request) === 0
        ? yield* Effect.gen(function* () {
            const overrides = yield* catalog.skillOverrides({ cwd: input.cwd ?? null });
            const usable = (yield* catalog.usable({ cwd: input.cwd ?? null })).filter(
              (skill) => managedSkillOverride(skill, overrides)?.enabled !== false,
            );
            const named = new Set(explicitSkillNames(request));
            // With the list hidden, `/name` is how a person asks for a skill by hand. A name that
            // is not a usable managed skill is left alone: it may be a real slash command.
            const slash = hidesSkillListing(routingSettings) ? leadingSlashName(request) : null;
            const slashSkill = slash
              ? usable.find((skill) => skill.id === slash || skill.name.toLowerCase() === slash)
              : undefined;
            if (slash && slashSkill) {
              named.add(slashSkill.id);
              slashId = slashSkill.id;
            }
            const dismissed = new Set(
              routingSettings.autoPilotDismissedSkills?.[input.threadId] ?? [],
            );
            const wanted = [
              ...usable
                .filter((skill) => named.has(skill.id) || named.has(skill.name.toLowerCase()))
                .map((skill) => skill.id),
              ...jevSkills
                .filter((name) => name.startsWith("managed:"))
                .map((name) => name.slice("managed:".length))
                .filter((id) => {
                  const skill = usable.find((item) => item.id === id);
                  if (!skill) return false;
                  if (managedSkillOverride(skill, overrides)?.userInvocationOnly) return false;
                  return !dismissed.has(id) && !dismissed.has(skill.name);
                }),
            ];
            const blocks: {
              id: string;
              name: string;
              block: string;
              reason: string;
              share: number | null;
            }[] = [];
            for (const id of [...new Set(wanted)].slice(0, MAX_ATTACHED_SKILLS)) {
              const skill = usable.find((item) => item.id === id);
              const stage =
                skill?.stages.find((item) => item.stage === "implement") ?? skill?.stages[0];
              if (!skill || !stage) continue;
              if (alreadyAttached.has(skill.name)) {
                // `/name` still has to become `$name`, or the provider reads it as a command.
                if (id === slashId) slashAttached = true;
                continue;
              }
              const loaded = yield* catalog
                .load({ id, revision: skill.revision, stage: stage.stage, cwd: input.cwd ?? null })
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (loaded) {
                const requested = named.has(skill.id) || named.has(skill.name.toLowerCase());
                blocks.push({
                  id: skill.id,
                  name: skill.name,
                  block: managedSkillBlock(loaded, { picked: !requested }),
                  reason: requested
                    ? "Explicitly requested."
                    : `Selected by Jev for this request. Skill scope: ${skill.description.slice(0, 300)}`,
                  share: requested ? null : (jevSkillShares.get(skill.id) ?? null),
                });
                if (id === slashId) slashAttached = true;
              }
            }
            return blocks;
          }).pipe(Effect.catch(() => Effect.succeed([])))
        : [];
    // Auto-Pilot: a new thread may start on another account (a plan with room, or a paid or local
    // model the user allowed). The ladder below then picks the model and effort on that account.
    let routed = provider;
    if (
      shadowPool.length === 0 &&
      !input.newThread &&
      routingSettings.autoPilotPolicy !== "legacy"
    ) {
      shadowPool = yield* autoPilotPool(
        routingSettings,
        providers,
        yield* Clock.currentTimeMillis,
        true,
      );
    }
    let spentTodayUsd = 0;
    if (input.newThread || currentDepleted) {
      const now = yield* Clock.currentTimeMillis;
      const pool = yield* autoPilotPool(routingSettings, providers, now, false, undefined, true);
      shadowPool = pool;
      const paid = pool.filter((account) => account.settings.billing === "paid");
      spentTodayUsd =
        routingSettings.autoPilotPaidUse === "never" || paid.length === 0
          ? 0
          : AutoPilotEndpoints.capSpendUsd(
              yield* endpoints.spentToday(
                paid.map((account) => ({
                  instanceId: account.provider.instanceId,
                  rateOf: account.rateOf,
                })),
              ),
            );
      const pick = pickAccount({
        accounts: pool,
        current,
        capability: advice.capabilityConfidence >= MIN_CONFIDENCE ? advice.capability : "unknown",
        paidUse: routingSettings.autoPilotPaidUse,
        dailyCapUsd: routingSettings.autoPilotDailyCapUsd,
        spentTodayUsd,
        endpointOrder: routingSettings.autoPilotEndpointOrder,
      });
      const target =
        pick && providers.find((item) => item.instanceId === pick.selection.instanceId);
      if (pick && target) {
        current = pick.selection;
        routed = target;
        moved = `${pick.reason} `;
      }
    }
    const adjusted = adjustAdvice(
      advice,
      routingPreference,
      routingPacing ? weeklyPace(routed, yield* Clock.currentTimeMillis) : null,

      task,
    );
    const pickedModel =
      input.ceiling === undefined &&
      routed === provider &&
      pickedOnPurpose(input.current, input.pinned, routingSettings.defaultModelSelection);
    const routedLadder =
      routed === provider
        ? ownLadder
        : resolveLadder(routed, routingLadders[routed.instanceId], priceOf);
    const chosen = chooseSelection({
      provider: routed,
      current,
      advice: adjusted.advice,
      ladder: routedLadder,
      priceOf,
      pinned: pickedModel,
      // A model picked above the top rung is not carried into a fresh context unasked.
      ...(compacted
        ? { stepDownAfter: "compaction" as const }
        : input.newThread && input.splitChild
          ? { stepDownAfter: "split" as const }
          : {}),
    });
    // Fable has its own weekly allowance, capped at half the week. When it is used faster than the
    // week passes, work nobody pinned to it starts on the top rung (Opus) instead. This runs with
    // pacing on or off: it swaps the model on the same account and never moves accounts, which is
    // what Settings' routingPacing turns on.
    const spared = !pickedModel
      ? spareModelAllowance({
          provider: routed,
          selection: chosen.selection,
          ladder: routedLadder,
          now: yield* Clock.currentTimeMillis,
        })
      : null;
    const sparedChoice = spared
      ? { selection: spared.selection, reason: `${chosen.reason} ${spared.note}.` }
      : chosen;
    const ceiling = input.ceiling;
    const ceilingProvider =
      ceiling === undefined
        ? undefined
        : providers.find((item) => item.instanceId === ceiling.instanceId);
    const capped =
      ceiling === undefined
        ? null
        : capSelection({
            provider: routed,
            selection: sparedChoice.selection,
            ladder: routedLadder,
            priceOf,
            maxRank: Math.min(
              3,
              (ceilingProvider &&
                ladderRank(
                  ceilingProvider,
                  ceiling.model,
                  resolveLadder(
                    ceilingProvider,
                    routingLadders[ceilingProvider.instanceId],
                    priceOf,
                  ),
                  priceOf,
                )) ??
                3,
            ),
          });
    const choice = capped
      ? { selection: capped.selection, reason: `${sparedChoice.reason} ${capped.note}.` }
      : sparedChoice;
    // A provider caches a conversation per model and per reasoning setting. Changing either in a
    // thread that already ran makes it read the whole conversation again at full price, which
    // costs far more than any one message saves. Only a thread's first message is routed.
    // Once the provider has compacted the thread, what it would re-read is a short summary, so the
    // reason for holding no longer applies until the next decision.
    // A live provider process with background work cannot take a new model or effort at all.
    const held =
      !input.newThread && moved === null && (input.backgroundWorkLive === true || !compacted);
    const decidedNow = yield* Clock.currentTimeMillis;
    // Held threads may step up, never down: a thread that opened with a routine ask would
    // otherwise stay on Sonnet when the work turns hard. Only a confident judge moves it, and
    // never over a model the person picked for this message.
    const steppedUp =
      held &&
      stepUp !== null &&
      !input.pinned &&
      (classificationSource === "jev" || classificationSource === "cache") &&
      advice.capability === "advanced" &&
      advice.capabilityConfidence >= STEP_UP_CONFIDENCE
        ? (() => {
            // Same Fable guard as a new thread, with pacing on or off.
            const spareUp = spareModelAllowance({
              provider,
              selection: stepUp,
              ladder: ownLadder,
              now: decidedNow,
            });
            const target = spareUp?.selection ?? stepUp;
            return target.model === input.current.model ? null : { selection: target, spareUp };
          })()
        : null;
    const selection = steppedUp ? steppedUp.selection : held ? input.current : choice.selection;
    const reason = steppedUp
      ? `Stepped up from ${input.current.model} to ${steppedUp.selection.model}: the judge called this hard work (${Math.round(advice.capabilityConfidence * 100)}% sure), and a held thread may move up, never down.${steppedUp.spareUp ? ` ${steppedUp.spareUp.note}.` : ""}`
      : held
        ? input.backgroundWorkLive === true
          ? "Kept this thread's model and effort: its background agents or commands are still running, and a change would end them."
          : "Kept this thread's model and effort: changing them mid-thread re-reads the whole conversation."
        : `${moved ?? ""}${compacted ? "The thread was compacted, so a change is cheap. " : ""}${choice.reason}${
            adjusted.notes.length > 0 ? ` Adjusted: ${adjusted.notes.join("; ")}.` : ""
          }`;
    // Explicit task boundaries reset the shadow escalation allowance; ordinary follow-ups do not.
    const newTask =
      input.newThread || /^\s*(?:new task|switch tasks?|different task)\b/i.test(request);
    const taskId = input.newThread
      ? input.threadId
      : newTask
        ? input.commandId
        : (previous?.diagnostics?.taskId ?? input.threadId);
    const qualityRank = { unknown: 0, basic: 1, standard: 2, advanced: 3 };
    const harder =
      previous !== null &&
      previous.capability !== "unknown" &&
      advice.capabilityConfidence >= 0.7 &&
      !newTask &&
      qualityRank[advice.capability] > qualityRank[previous.capability];
    const history =
      routingSettings.autoPilotPolicy === "quality-shadow"
        ? yield* decisions
            .qualityHistoryForThread(input.threadId, taskId)
            .pipe(Effect.orElseSucceed(() => ({ outcomes: [], escalationsForTask: 0 })))
        : { outcomes: [], escalationsForTask: 0 };
    // The evaluator only produces diagnostics. Dispatch below always uses legacy selection.
    const shadow =
      routingSettings.autoPilotPolicy === "quality-shadow"
        ? evaluateQualityPolicy({
            current: input.current,
            legacy: selection,
            candidates: shadowPool.flatMap((account) =>
              account.provider.models.map((model) => {
                const reasons: string[] = [];
                if (!account.settings.use) reasons.push("account_disabled");
                if (
                  !account.provider.enabled ||
                  !account.provider.installed ||
                  account.provider.status !== "ready" ||
                  account.provider.availability === "unavailable"
                )
                  reasons.push("provider_unavailable");
                if (account.settings.billing === "subscription" && account.reason !== "available")
                  reasons.push(account.reason);
                if (account.settings.billing !== "subscription" && !account.checked(model.slug))
                  reasons.push("model_unchecked");
                if (account.struggling?.(model.slug)) reasons.push("model_held_back");
                if (account.settings.billing === "paid") {
                  if (routingSettings.autoPilotPaidUse === "never")
                    reasons.push("paid_use_disabled");
                  if (selection.instanceId !== account.provider.instanceId)
                    reasons.push("paid_route_not_authorized");
                  const rate = account.rateOf(model.slug);
                  if (
                    !rate ||
                    spentTodayUsd + turnEstimateUsd(rate) > routingSettings.autoPilotDailyCapUsd
                  )
                    reasons.push("paid_budget");
                }
                const ladder = routingSettings.routingLadders[account.provider.instanceId];
                const requestedTier =
                  adjusted.advice.capability === "unknown"
                    ? "standard"
                    : adjusted.advice.capability;
                const ranks = ladder
                  ? [ladder[requestedTier], ladder.standard, ladder.advanced, ladder.basic]
                  : [];
                const rank = ranks.indexOf(model.slug);
                return {
                  instanceId: account.provider.instanceId,
                  model: model.slug,
                  blockedReasons: reasons,
                  ...(rank >= 0 ? { userLadderRank: rank } : {}),
                };
              }),
            ),
            profiles: routingSettings.autoPilotCapabilities ?? {},
            requirements: {
              taskClass: input.delegationObjective
                ? "delegation"
                : input.attachmentCount > 0
                  ? "attachments"
                  : /debug|bug|error|fix/i.test(request)
                    ? "debugging"
                    : /write|copy|article/i.test(request)
                      ? "writing"
                      : /investigat|research|review/i.test(request)
                        ? "repo-investigation"
                        : "editing",
              minimumQuality:
                advice.capability === "advanced" ? 3 : advice.capability === "basic" ? 1 : 2,
              tools: input.delegationObjective
                ? ["read", "edit", "shell", "delegate"]
                : /write|copy|article/i.test(request)
                  ? []
                  : /investigat|research|review/i.test(request)
                    ? ["read", "shell"]
                    : ["read", "edit", "shell"],
              attachments: [
                ...new Set(
                  input.attachmentMetadata?.map(
                    (attachment) => attachment.mediaType ?? "unknown",
                  ) ?? (input.attachmentCount ? ["unknown"] : []),
                ),
              ],
              contextTokens: Math.ceil(
                (request.length + (input.latestTaskSummary?.length ?? 0)) / 4,
              ),
              effort: effortOf(selection, held ? provider : routed) ?? "default",
            },
            now: yield* Clock.currentTimeMillis,
            pinned: input.pinned,
            newThread: input.newThread,
            atTurnBoundary: true,
            taskId,
            ...(harder
              ? { taskChange: { harder: true, evidence: "classified_capability_increased" } }
              : {}),
            outcomes: history.outcomes.map((outcome) => ({
              ...outcome,
              kind:
                outcome.kind === "user_correction" || outcome.kind === "task_quality_failure"
                  ? ("quality-failure" as const)
                  : outcome.kind === "verified_success"
                    ? ("success" as const)
                    : outcome.kind === "cancellation"
                      ? ("cancel" as const)
                      : outcome.kind === "auth_failure"
                        ? ("auth" as const)
                        : ("infra" as const),
            })),
            escalationsForTask: history.escalationsForTask,
          })
        : undefined;
    const decision: RoutingDecision = {
      diagnostics: {
        taskId,
        policyVersion: `${routingSettings.autoPilotPolicy ?? "quality-shadow"}-v1`,
        classificationMs,
        classificationSource,
        reasonCode:
          classificationSource === "timeout"
            ? "classification_timeout"
            : steppedUp
              ? "held_thread_stepped_up"
              : held
                ? "thread_held"
                : "legacy_selection",
        candidates: shadow?.candidates ?? [],
        ...(shadow ? { shadow: shadow.shadow } : {}),
      },
      commandId: input.commandId,
      threadId: input.threadId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      decidedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      mode: routingMode,
      judge: advice.judge,
      capability: adjusted.advice.capability,
      effort: adjusted.advice.effort,
      fromInstanceId: input.current.instanceId,
      fromModel: input.current.model,
      fromEffort: effortOf(input.current, provider),
      toInstanceId: selection.instanceId,
      toModel: selection.model,
      toModelName:
        (held ? provider : routed).models.find((item) => item.slug === selection.model)?.name ??
        selection.model,
      toEffort: effortOf(selection, held ? provider : routed),
      applied: routingMode === "automatic",
      reason,
      ...(attached[0]
        ? {
            skillName: attached[0].name,
            skillNames: attached.map((skill) => skill.name),
            skillIds: attached.map((skill) => skill.id),
            skillReasons: attached.map((skill) => skill.reason),
            ...(attached.some((skill) => skill.share !== null)
              ? { skillShares: attached.map((skill) => skill.share) }
              : {}),
          }
        : {}),
      overridden: false,
    };
    yield* decisions.record(decision);
    return routingMode === "automatic"
      ? {
          selection: selection,
          skill: attached.length ? attached.map((skill) => skill.block).join("\n\n") : null,
          // The agent's history stays ahead of the request, untouched.
          ...(slashAttached
            ? {
                text:
                  input.text.slice(0, input.text.length - request.length) +
                  request.replace(/^(\s*)\//, (_, space: string) => `${space}$`),
              }
            : {}),
        }
      : keep;
  });
  const lastNoTargetByThread = new Map<string, string>();
  const failoverTarget: RoutingService["Service"]["failoverTarget"] = (input) =>
    Effect.gen(function* () {
      const threadDecisions = yield* decisions.forThread(input.threadId);
      const recorded = threadDecisions.find((decision) => decision.commandId === input.commandId);
      const allowed = (instanceId: string) =>
        input.onlyInstanceIds === undefined || input.onlyInstanceIds.includes(instanceId);
      if (recorded) {
        if (!allowed(recorded.toInstanceId)) return null;
        const providers = yield* registry.getProviders;
        const from = providers.find((p) => p.instanceId === input.current.instanceId);
        const target = providers.find((p) => p.instanceId === recorded.toInstanceId);
        if (
          !target ||
          ProviderQuotaStore.blocksModel(yield* quotaEligibility(target), recorded.toModel)
        )
          return null;
        return {
          selection: carryCompatibleOptions(input.current, from, target, recorded.toModel),
          reason: recorded.reason,
        };
      }
      const current = yield* settings.getSettings;
      if (!current.autoPilotFailover) return null;
      let providers = yield* registry.getProviders;
      let now = yield* Clock.currentTimeMillis;
      const currentProvider = providers.find((p) => p.instanceId === input.current.instanceId);
      const currentDriver = currentProvider?.driver;
      const skipStaleSameDriverBg = (provider: ServerProvider) =>
        currentDriver !== undefined &&
        provider.driver === currentDriver &&
        provider.instanceId !== input.current.instanceId &&
        allowed(provider.instanceId);
      let allPool = yield* autoPilotPool(
        current,
        providers,
        now,
        false,
        undefined,
        true,
        skipStaleSameDriverBg,
      );
      let pool = allPool.filter((account) => allowed(account.provider.instanceId));
      const previous = threadDecisions[0] ?? null;
      const currentAccount = allPool.find(
        (account) => account.provider.instanceId === input.current.instanceId,
      );
      const inferredTier = currentAccount
        ? inferCurrentTier(currentAccount, input.current.model)
        : null;
      const tierRank = { basic: 0, standard: 1, advanced: 2 } as const;
      const previousTier =
        previous && previous.capability !== "unknown" ? previous.capability : null;
      const capability =
        previousTier && inferredTier
          ? tierRank[previousTier] >= tierRank[inferredTier]
            ? previousTier
            : inferredTier
          : (previousTier ?? inferredTier ?? "standard");
      // Moving to another model requires Auto-Pilot to be on, and either permission to change
      // a user's chosen model or a thread whose model Auto-Pilot itself chose (not user-pinned).
      const threadWasAutoRouted = wasThreadAutoRouted(threadDecisions, input.current);
      const mayChangeModel =
        current.routingMode === "automatic" &&
        (current.autoPilotChangeModelChoice || threadWasAutoRouted);
      const selectFailover = (accounts: ReadonlyArray<AutoPilotPoolAccount>) =>
        Effect.gen(function* () {
          if (!mayChangeModel) {
            return sameModelAccount({
              accounts,
              current: input.current,
              endpointOrder: current.autoPilotEndpointOrder,
            });
          }
          const paid = accounts.filter((account) => account.settings.billing === "paid");
          return pickAccount({
            accounts,
            current: input.current,
            capability,
            currentFailed: true,
            paidUse: current.autoPilotPaidUse,
            dailyCapUsd: current.autoPilotDailyCapUsd,
            endpointOrder: current.autoPilotEndpointOrder,
            spentTodayUsd:
              current.autoPilotPaidUse === "never" || paid.length === 0
                ? 0
                : AutoPilotEndpoints.capSpendUsd(
                    yield* endpoints.spentToday(
                      paid.map((account) => ({
                        instanceId: account.provider.instanceId,
                        rateOf: account.rateOf,
                      })),
                    ),
                  ),
          });
        });
      let pick = yield* selectFailover(pool);
      const pickedInstanceId = pick?.selection.instanceId ?? null;
      const pickedSameDriver =
        pickedInstanceId !== null &&
        pickedInstanceId !== input.current.instanceId &&
        currentDriver !== undefined &&
        providers.find((provider) => provider.instanceId === pickedInstanceId)?.driver ===
          currentDriver;
      const staleCandidates = staleSameDriverCandidates(
        pool,
        allPool,
        input.current,
        current.autoPilotEndpointOrder,
      );
      if (pickedSameDriver) {
        for (const candidate of staleCandidates) {
          yield* refreshStaleQuotaInBackground(candidate.provider.instanceId, now);
        }
      } else if (staleCandidates.length > 0) {
        yield* refreshStaleCandidatesOnDemand(
          staleCandidates.map((candidate) => candidate.provider.instanceId),
          now,
        );
        providers = yield* registry.getProviders;
        now = yield* Clock.currentTimeMillis;
        allPool = yield* autoPilotPool(current, providers, now, false, undefined, false);
        pool = allPool.filter((account) => allowed(account.provider.instanceId));
        pick = yield* selectFailover(pool);
        if (!pick) {
          const staleFallback = staleSameDriverCandidates(
            pool,
            allPool,
            input.current,
            current.autoPilotEndpointOrder,
          )[0];
          if (staleFallback) {
            const fromName = currentProvider?.displayName ?? input.current.instanceId;
            const toName = staleFallback.provider.displayName ?? staleFallback.provider.instanceId;
            const why = `${input.current.model} on ${fromName} hit its usage limit`;
            pick = {
              selection: {
                ...input.current,
                instanceId: staleFallback.provider.instanceId,
              },
              billing: "subscription",
              why,
              reason: `${why}, so this continued on ${toName} with the same model while its quota snapshot refreshes.`,
            };
          }
        }
      } else {
        for (const account of pool) {
          if (
            skipStaleSameDriverBg(account.provider) &&
            account.settings.use &&
            account.settings.billing === "subscription" &&
            account.provider.enabled &&
            account.reason === "quota_stale"
          ) {
            yield* refreshStaleQuotaInBackground(account.provider.instanceId, now);
          }
        }
      }
      if (!pick) {
        // Why each account was passed over, so a thread left waiting can be explained.
        // Deduplicate unchanged retry polls so waiting threads do not flood INFO logs.
        const accounts = pool.map((account) => ({
          instanceId: account.provider.instanceId,
          billing: account.settings.billing,
          use: account.settings.use,
          reason: account.reason,
          remainingPercent: account.remainingPercent,
        }));
        const fingerprint = [
          input.current.instanceId,
          input.current.model,
          String(mayChangeModel),
          current.autoPilotPaidUse,
          ...accounts.map(
            (account) =>
              `${account.instanceId}:${account.billing}:${account.use}:${account.reason}`,
          ),
        ].join("|");
        const payload = {
          threadId: input.threadId,
          current: input.current,
          mayChangeModel,
          paidUse: current.autoPilotPaidUse,
          accounts,
        };
        if (lastNoTargetByThread.get(input.threadId) !== fingerprint) {
          if (lastNoTargetByThread.size >= 500) {
            const oldest = lastNoTargetByThread.keys().next().value;
            if (oldest !== undefined) lastNoTargetByThread.delete(oldest);
          }
          lastNoTargetByThread.set(input.threadId, fingerprint);
          yield* Effect.logInfo("routing.failover.no-target", payload);
        } else {
          yield* Effect.logDebug("routing.failover.no-target", payload);
        }
        return null;
      }
      lastNoTargetByThread.delete(input.threadId);
      const from = providers.find((item) => item.instanceId === input.current.instanceId);
      const to = providers.find((item) => item.instanceId === pick.selection.instanceId);
      const selection =
        pick.selection.options !== undefined
          ? pick.selection
          : carryCompatibleOptions(input.current, from, to, pick.selection.model);
      const reason = `${pick.reason} The conversation so far was handed over.`;
      yield* decisions.record({
        commandId: input.commandId,
        threadId: input.threadId,
        messageId: input.messageId,
        diagnostics: {
          taskId: previous?.diagnostics?.taskId ?? input.threadId,
          policyVersion: `${current.autoPilotPolicy ?? "quality-shadow"}-v1`,
          classificationMs: 0,
          classificationSource: "reused",
          reasonCode: "usage_limit_failover",
          candidates: [],
        },
        decidedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        mode: "automatic",
        judge: "reused",
        capability,
        effort: "unknown",
        fromInstanceId: input.current.instanceId,
        fromModel: input.current.model,
        fromEffort: effortOf(input.current, from),
        toInstanceId: selection.instanceId,
        toModel: selection.model,
        toModelName:
          to?.models.find((item) => item.slug === selection.model)?.name ?? selection.model,
        toEffort: effortOf(selection, to),
        applied: true,
        reason,
        overridden: false,
      });
      return { selection, reason };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("routing.failover.failed", { threadId: input.threadId, cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
  const select = (input: SelectInput) =>
    decide(input).pipe(
      Effect.catch(() => Effect.succeed({ selection: input.current, skill: null })),
      Effect.catchDefect(() => Effect.succeed({ selection: input.current, skill: null })),
    );
  /**
   * The limit check every provider turn goes through. It reads the same accounts, prices and spend
   * the panel shows, so a turn is refused exactly when the panel says the day is used up. A fault
   * here lets the turn through: a broken check must not stop work that the person can see running.
   */
  const scheduledRunAccount: RoutingService["Service"]["scheduledRunAccount"] = (input) =>
    Effect.gen(function* () {
      const current = yield* settings.getSettings;
      const heldOnly = input.onlyWhenHeld === true;
      const balanceSameDriver = input.balanceSameDriver === true;
      if (current.routingMode !== "automatic" && !heldOnly && !balanceSameDriver) return null;
      let providers = yield* registry.getProviders;
      const own = providers.find((provider) => provider.instanceId === input.current.instanceId);
      // An account that is gone, does not offer the requested model, or whose quota cannot
      // be read, counts as held so the run can move to another account or the fallback.
      const ownHeld =
        own === undefined ||
        (own.models.length > 0 &&
          !own.models.some((model) => model.slug === input.current.model)) ||
        (yield* quotaEligibility(own).pipe(
          Effect.map((eligibility) =>
            ProviderQuotaStore.blocksModel(eligibility, input.current.model),
          ),
          Effect.orElseSucceed(() => true),
        ));
      if (heldOnly && !ownHeld) return null;
      let now = yield* Clock.currentTimeMillis;
      const ownDriver = own?.driver;
      const skipStaleSameDriverBg = ownHeld
        ? (provider: ServerProvider) =>
            ownDriver !== undefined &&
            provider.driver === ownDriver &&
            provider.instanceId !== input.current.instanceId
        : undefined;
      // Read only for pricing: subscriptions are compared on room, so no prices are fetched,
      // while stale subscription quotas still trigger a throttled background refresh.
      let pool = yield* autoPilotPool(
        current,
        providers,
        now,
        true,
        undefined,
        true,
        skipStaleSameDriverBg,
      );
      const runRoomier = (accounts: ReadonlyArray<AutoPilotPoolAccount>) =>
        roomierAccount({
          accounts,
          current: input.current,
          fallback: input.fallback ?? null,
          ...(input.what === undefined ? {} : { what: input.what }),
          held: heldOnly || ownHeld,
          endpointOrder: current.autoPilotEndpointOrder,
        });
      let pick = runRoomier(pool);
      if (ownHeld) {
        const pickedInstanceId = pick?.selection.instanceId ?? null;
        const pickedSameDriver =
          pickedInstanceId !== null &&
          pickedInstanceId !== input.current.instanceId &&
          ownDriver !== undefined &&
          providers.find((provider) => provider.instanceId === pickedInstanceId)?.driver ===
            ownDriver;
        const staleCandidates = staleSameDriverCandidates(
          pool,
          pool,
          input.current,
          current.autoPilotEndpointOrder,
        );
        if (pickedSameDriver) {
          for (const candidate of staleCandidates) {
            yield* refreshStaleQuotaInBackground(candidate.provider.instanceId, now);
          }
        } else if (staleCandidates.length > 0) {
          yield* refreshStaleCandidatesOnDemand(
            staleCandidates.map((candidate) => candidate.provider.instanceId),
            now,
          );
          providers = yield* registry.getProviders;
          now = yield* Clock.currentTimeMillis;
          pool = yield* autoPilotPool(current, providers, now, true, undefined, false);
          pick = runRoomier(pool);
          if (pick === null) {
            const staleFallback = staleSameDriverCandidates(
              pool,
              pool,
              input.current,
              current.autoPilotEndpointOrder,
            )[0];
            if (staleFallback) {
              const what = input.what ?? "this scheduled run";
              const fromName = own?.displayName ?? input.current.instanceId;
              const toName =
                staleFallback.provider.displayName ?? staleFallback.provider.instanceId;
              return {
                selection: {
                  ...input.current,
                  instanceId: staleFallback.provider.instanceId,
                },
                reason: `${fromName} is held for ${input.current.model}; running ${what} on ${toName} with the same model while its quota snapshot refreshes.`,
              };
            }
          }
        } else {
          for (const account of pool) {
            if (
              skipStaleSameDriverBg?.(account.provider) &&
              account.settings.use &&
              account.settings.billing === "subscription" &&
              account.provider.enabled &&
              account.reason === "quota_stale"
            ) {
              yield* refreshStaleQuotaInBackground(account.provider.instanceId, now);
            }
          }
        }
      }
      return pick === null ? null : { selection: pick.selection, reason: pick.reason };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("routing.scheduled-run-account.failed", { cause }).pipe(Effect.as(null)),
      ),
    );

  const admitTurn: RoutingService["Service"]["admitTurn"] = (input) =>
    Effect.gen(function* () {
      const current = yield* settings.getSettings;
      const providers = yield* registry.getProviders;
      const provider = providers.find((item) => item.instanceId === input.instanceId);
      if (provider === undefined) return null;
      const eligibility = yield* quotaEligibility(provider);
      if (ProviderQuotaStore.blocksModel(eligibility, input.model)) {
        const threadDecisions = input.threadId ? yield* decisions.forThread(input.threadId) : [];
        const threadWasAutoRouted = wasThreadAutoRouted(threadDecisions, { model: input.model });
        const mayChangeModel =
          current.routingMode === "automatic" &&
          (current.autoPilotChangeModelChoice || threadWasAutoRouted);
        return {
          title: "Provider usage limit reached",
          failureClass: "usage_limit" as const,
          code: "provider_quota_exhausted",
          resetAt: eligibility.resetAt,
          message: `${provider.displayName ?? provider.instanceId} / ${input.model} is exhausted. ${
            eligibility.resetAt
              ? `Available after ${eligibility.resetAt}.`
              : "Reset time is unknown; refresh quota availability or explicitly retry this account."
          } ${
            !current.autoPilotFailover
              ? "Moving a thread when its plan hits a limit is switched off in the Auto-Pilot panel, so it waits for the reset."
              : mayChangeModel
                ? "Auto-Pilot moves this thread as soon as another account or model has room, and otherwise resumes it at the reset."
                : `This thread moves as soon as another account has room for ${input.model}, and otherwise resumes at the reset. It is never moved to another model.`
          }`,
        };
      }
      const billing = accountSettings(
        provider,
        current.providerInstances[provider.instanceId],
        current.autoPilotAccounts[provider.instanceId],
      ).billing;
      // A plan or a local account costs nothing per turn. Only a paid one is read for prices and
      // spend, so a subscription thread never pays for this check.
      if (billing !== "paid") return null;
      const now = yield* Clock.currentTimeMillis;
      // Manual paid selections still need endpoint prices when automatic paid routing is off.
      const pool = yield* autoPilotPool(current, providers, now, false, input.instanceId);
      const account = pool.find((item) => item.provider.instanceId === input.instanceId);
      if (account === undefined || account.settings.billing !== "paid") return null;
      const spendAccounts = pool
        .filter((item) => item.settings.billing === "paid")
        .map((item) => ({ instanceId: item.provider.instanceId, rateOf: item.rateOf }));
      const today = yield* endpoints.spentToday(spendAccounts);
      // An unpriced turn on another account says nothing about this one, so the unknown is read
      // again for the account that is about to spend.
      const unpricedToday =
        today.unpriced === 0
          ? 0
          : (yield* endpoints.spentToday([
              {
                instanceId: input.instanceId,
                rateOf: account.rateOf,
              },
            ])).unpriced;
      const rate = account.rateOf(input.model);
      const unattendedCapUsd = current.autoPilotUnattendedCapUsd;
      return spendRefusal({
        billing: account.settings.billing,
        spentTodayUsd: today.usd,
        capUsd: current.autoPilotDailyCapUsd,
        unpricedToday,
        estimateUsd: rate === null ? null : turnEstimateUsd(rate),
        dayResetsAt: DateTime.formatIso(
          DateTime.makeUnsafe(AutoPilotEndpoints.newYorkNextDayStart(now)),
        ),
        ...(input.startedByUser || unattendedCapUsd === 0
          ? {}
          : {
              unattended: {
                spentTodayUsd: (yield* endpoints.spentToday(spendAccounts, "unattended")).usd,
                capUsd: unattendedCapUsd,
              },
            }),
      });
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed({
          title: "Provider eligibility unavailable",
          message:
            "Could not verify provider quota or spending controls. The run was stopped; retry after refreshing provider availability.",
        }),
      ),
    );
  return RoutingService.of({
    preview,
    judge,
    select,
    failoverTarget,
    scheduledRunAccount,
    admitTurn,
    configure: (input) =>
      advisor
        .configure(input)
        .pipe(Effect.tap((state) => (state.configured ? enableOwnSkills : Effect.void))),
    skillsAdmit: catalog.admit,
    skillsAdmitStarters: catalog.admitStarters,
    skillsSyncLibrary: catalog.syncLibrary,
    skillsSetEnabled: catalog.setEnabled,
    skillsList: catalog.list,
    skillsLoad: catalog.load,
  });
});

export const layer = Layer.effect(RoutingService, make);
