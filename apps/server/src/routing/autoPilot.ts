import type {
  AutoPilotAccount as AutoPilotAccountSetting,
  AutoPilotBilling,
  AutoPilotPaidUse,
  ModelSelection,
  OrchestrationV2ProviderFailureClass,
  ProviderInstanceConfig,
  RoutingAccountReason,
  RoutingLadder,
  ServerProvider,
} from "@t3tools/contracts";
import {
  claudeEndpointHostIsLocal,
  claudeUsesCustomEndpoint,
} from "../provider/ClaudeEndpointScope.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import type { WeeklyPace } from "./automaticSelection.ts";
import { BLOCKED } from "./routingPolicy.ts";

/**
 * Auto-Pilot across accounts. Inside one account the ladder picks the model (automaticSelection);
 * this decides which account a new thread starts on: the one it arrived on, another subscription
 * with room, or a pay-per-token or local account the user allowed. Pure, so every rule is tested.
 */

export type Tier = "basic" | "standard" | "advanced";
const TIERS: readonly Tier[] = ["basic", "standard", "advanced"];
const rank = (tier: Tier) => TIERS.indexOf(tier);

/** Dollars per token. */
export interface Rate {
  readonly input: number;
  readonly cachedInput: number;
  readonly output: number;
}

// Points of weekly allowance used beyond the share of the week gone; matches pacing.
const AHEAD = 10;
// What one turn through an agent CLI sends: its system prompt and tools alone are about 100k
// input tokens (half of them cached after the first request). Used only to keep a turn inside
// the daily cap, so it errs high.
const TURN_INPUT_TOKENS = 150_000;
const TURN_OUTPUT_TOKENS = 8_000;

/**
 * How an account is paid for, when the user has not said. A Claude account pointed at another
 * endpoint bills per token, unless that endpoint is on this machine or network (a local model).
 * Everything else is a sign-in to a plan: Claude, Codex, Cursor, Grok.
 */
export function detectBilling(
  provider: Pick<ServerProvider, "driver">,
  instance: ProviderInstanceConfig | undefined,
): AutoPilotBilling {
  const environment = mergeProviderInstanceEnvironment(instance?.environment, {});
  if (provider.driver === "claudeAgent" && claudeUsesCustomEndpoint(environment)) {
    return claudeEndpointHostIsLocal(environment) ? "free" : "paid";
  }
  return "subscription";
}

export interface AccountSettings {
  readonly billing: AutoPilotBilling;
  readonly billingSet: boolean;
  readonly use: boolean;
}

/**
 * A local model is left out until the user ticks it: it may refuse nothing, and nobody should find
 * their thread on it by surprise. Subscriptions and paid accounts are in; paid ones still need the
 * paid setting to allow them.
 */
export function accountSettings(
  provider: Pick<ServerProvider, "driver">,
  instance: ProviderInstanceConfig | undefined,
  setting: AutoPilotAccountSetting | undefined,
): AccountSettings {
  const billing = setting?.billing ?? detectBilling(provider, instance);
  return {
    billing,
    billingSet: setting?.billing !== undefined,
    use: setting?.use ?? billing !== "free",
  };
}

/** The tier a model holds on its account's ladder, highest rung first. */
export function tierOf(ladder: RoutingLadder, model: string): Tier | null {
  for (const tier of TIERS.toReversed()) if (ladder[tier] === model) return tier;
  return null;
}

/**
 * The capability tier represented by the model a thread is already on, so moving off an
 * unavailable account without a judge tier (e.g. `capability: "unknown"`, forecast preview, or
 * manual-thread failover) preserves the thread's tier instead of silently stepping down to
 * `standard`. Non-default models above the ladder (such as Fable) count as `advanced`.
 */
export function inferCurrentTier(account: PoolAccount, model: string): Tier | null {
  return (
    tierOf(account.ladder, model) ??
    (account.ladder.advanced !== undefined &&
    !account.provider.models.find((m) => m.slug === model)?.isDefault
      ? "advanced"
      : null)
  );
}

/**
 * True when an account cannot serve the given model right now because the account itself is
 * blocked (including `quota_reserved` <= 10% remaining, `unavailable`, `disabled`, or
 * `sign_in_required`) or the model's own allowance is depleted. Paid/local endpoints with
 * `auth.status === "unknown"` (no interactive sign-in probe) are not treated as blocked.
 */
export function isAccountDepleted(account: PoolAccount, model: string): boolean {
  const blocked =
    BLOCKED.has(account.reason) &&
    !(
      account.settings.billing !== "subscription" &&
      account.reason === "sign_in_required" &&
      account.provider.auth.status === "unknown"
    );
  return blocked || account.limited?.(model) === true;
}

export interface PoolAccount {
  readonly provider: ServerProvider;
  readonly settings: AccountSettings;
  readonly reason: RoutingAccountReason;
  readonly remainingPercent: number | null;
  readonly pace: WeeklyPace | null;
  readonly ladder: RoutingLadder;
  readonly rateOf: (model: string) => Rate | null;
  /** True when the model passed its check. Only paid and free accounts are asked. */
  readonly checked: (model: string) => boolean;
  /** True when recent picks on this model went badly often enough to stop sending it work. */
  readonly struggling?: (model: string) => boolean;
  /** True when this model's own allowance is used up while the account still has room. */
  readonly limited?: (model: string) => boolean;
}

// Learning from results: enough picks to mean something, and a clear share of them gone wrong.
const MIN_PICKS = 10;
const PROBLEM_SHARE = 0.4;

/** A model whose recent picks were moved back by hand or failed this often is held back. */
export const isStruggling = (record: { readonly picks: number; readonly problems: number }) =>
  record.picks >= MIN_PICKS && record.problems / record.picks >= PROBLEM_SHARE;

export interface PickInput {
  readonly accounts: ReadonlyArray<PoolAccount>;
  readonly current: ModelSelection;
  readonly capability: "basic" | "standard" | "advanced" | "unknown";
  readonly paidUse: AutoPilotPaidUse;
  readonly spentTodayUsd: number;
  readonly dailyCapUsd: number;
  /** The current account just failed this thread on a usage limit, whatever it reports now. */
  readonly currentFailed?: boolean;
  /** Instance ids in the order the person wants paid and local endpoints tried. */
  readonly endpointOrder?: ReadonlyArray<string>;
}

export interface AccountPick {
  readonly selection: ModelSelection;
  readonly billing: AutoPilotBilling;
  /** One sentence for the message line. */
  readonly reason: string;
  /** The cause alone ("Claude is near its limit"), for the composer's Auto forecast. */
  readonly why?: string;
}

const nameOf = (account: PoolAccount) =>
  account.provider.displayName ?? account.provider.instanceId;
const aheadBy = (account: PoolAccount) =>
  account.pace ? account.pace.usedPercent - account.pace.elapsedPercent : 0;

/** What one turn would cost on a model, for the daily cap. */
export function turnEstimateUsd(rate: Rate): number {
  return TURN_INPUT_TOKENS * rate.input + TURN_OUTPUT_TOKENS * rate.output;
}

/** Why a turn was not started, and what to show on it. */
export interface SpendRefusal {
  readonly failureClass?: OrchestrationV2ProviderFailureClass;
  readonly code?: string;
  readonly resetAt?: string | null;
  readonly title: string;
  readonly message: string;
}

export interface SpendLimits {
  readonly billing: AutoPilotBilling;
  /** What today's paid turns cost, across every paid account. Infinite when unreadable. */
  readonly spentTodayUsd: number;
  readonly capUsd: number;
  /** Today's turns on this account whose model has no known price. */
  readonly unpricedToday: number;
  /** What this turn is expected to cost; null when its model has no published price. */
  readonly estimateUsd: number | null;
  /** Set for a turn nobody started by hand, when a separate limit applies to those. */
  readonly unattended?: { readonly spentTodayUsd: number; readonly capUsd: number } | undefined;
  /** When today's spend starts again from zero (the same boundary `spentTodayUsd` uses). */
  readonly dayResetsAt?: string | undefined;
}

/**
 * A day's limit that is used up is a limit with a known reset, so the thread resumes when the
 * new day starts instead of only saying it will. A turn that costs more than the whole limit
 * would be refused again tomorrow, so it stays a plain refusal.
 */
const resumesNextDay = (limits: SpendLimits, capUsd: number, estimateUsd: number) =>
  limits.dayResetsAt === undefined || estimateUsd > capUsd
    ? {}
    : {
        failureClass: "usage_limit" as const,
        code: "paid_spend_limit",
        resetAt: limits.dayResetsAt,
      };

const money = (usd: number) => `$${(Math.round(usd * 100) / 100).toFixed(2)}`;

/**
 * Whether one paid turn may start now. The daily cap used to be read only when a new thread
 * started, so a paid thread already running spent past it for the rest of the day; this is the
 * check every turn goes through. A subscription, or a free local account, is never refused.
 */
export function spendRefusal(limits: SpendLimits): SpendRefusal | null {
  if (limits.billing !== "paid") return null;
  if (!Number.isFinite(limits.spentTodayUsd))
    return {
      title: "Paid spending could not be checked",
      message:
        "Auto-Pilot could not read today's paid spend, so it will not start another paid turn. Try again shortly; if it keeps failing, check the server logs.",
    };
  if (limits.estimateUsd === null)
    return {
      title: "Paid model has no known price",
      message:
        "Auto-Pilot has no published price for this model, so it cannot keep turns on it inside the daily limit. Add a price for it on the account's endpoint, or move this thread to a priced model.",
    };
  if (limits.unpricedToday > 0)
    return {
      title: "Daily limit cannot be checked",
      message: `${limits.unpricedToday === 1 ? "A turn" : `${limits.unpricedToday} turns`} today ran on a model with no known price, so today's spend is unknown. Auto-Pilot will not start another paid turn until that model has a price or a new day begins.`,
    };
  if (limits.spentTodayUsd + limits.estimateUsd > limits.capUsd)
    return {
      ...resumesNextDay(limits, limits.capUsd, limits.estimateUsd),
      title: "Daily paid limit reached",
      message: `Paid turns have used ${money(limits.spentTodayUsd)} of the ${money(limits.capUsd)} daily limit, and this turn is expected to cost about ${money(limits.estimateUsd)}. It resumes tomorrow, or raise the limit in the Auto-Pilot panel.`,
    };
  if (
    limits.unattended !== undefined &&
    limits.unattended.capUsd > 0 &&
    limits.unattended.spentTodayUsd + limits.estimateUsd > limits.unattended.capUsd
  )
    return {
      ...resumesNextDay(limits, limits.unattended.capUsd, limits.estimateUsd),
      title: "Unattended paid limit reached",
      message: `Turns nobody started by hand have used ${money(limits.unattended.spentTodayUsd)} of their ${money(limits.unattended.capUsd)} daily limit. A message you send yourself is not counted against it; raise the unattended limit in the Auto-Pilot panel, or it resumes tomorrow.`,
    };
  return null;
}

/** A subscription with room: reporting, above the reserve, and not running ahead of its week. */
function hasRoom(account: PoolAccount): boolean {
  return (
    account.settings.billing === "subscription" &&
    account.settings.use &&
    account.reason === "available" &&
    aheadBy(account) < AHEAD
  );
}

/**
 * A healthy, enabled subscription whose provider explicitly declares usage metering unsupported
 * (e.g. ChatGPT-managed Codex) and has no active quota hold (which maps `reason` to
 * `quota_reserved`). Never matches failed, stale, or unprobed meters.
 */
function isUnmeteredHealthy(account: PoolAccount): boolean {
  return (
    account.settings.billing === "subscription" &&
    account.settings.use &&
    account.reason === "quota_unknown" &&
    account.provider.usageLimits?.unavailable?.reason === "unsupported"
  );
}

function subscriptionModel(account: PoolAccount, need: Tier): string | null {
  const models = account.provider.models;
  const usable = (slug: string | undefined): slug is string =>
    slug !== undefined && models.some((model) => model.slug === slug) && !account.limited?.(slug);
  // Only consider rungs at or above the needed tier: a model whose allowance is used up may step
  // up to a stronger rung, never down to a weaker tier (e.g. Opus/Fable -> Haiku). When no
  // appropriate rung is available, return null so the job pauses until usage resets.
  const hasLadder = TIERS.some((tier) => account.ladder[tier] !== undefined);
  if (hasLadder) {
    return (
      TIERS.slice(rank(need))
        .map((tier) => account.ladder[tier])
        .find(usable) ?? null
    );
  }
  const fallback = models.find((model) => model.isDefault)?.slug ?? models[0]?.slug;
  return usable(fallback) ? fallback : null;
}

/**
 * How much more per turn the person's preferred endpoint may cost before price wins. Two providers
 * serving the same model differ by rounding, not by this much; anything larger is a preference to
 * revisit, not a licence to spend a third more.
 */
const PREFERENCE_MARGIN = 0.1;

const rankIn = (order: ReadonlyArray<string>, account: PoolAccount) => {
  const index = order.indexOf(account.provider.instanceId);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
};

const compareSubscriptions = (
  a: PoolAccount,
  b: PoolAccount,
  order: ReadonlyArray<string> = [],
): number =>
  (b.remainingPercent ?? 0) - (a.remainingPercent ?? 0) ||
  rankIn(order, a) - rankIn(order, b) ||
  a.provider.instanceId.localeCompare(b.provider.instanceId);

/**
 * Whether `a` beats `b`: endpoints priced within the margin of each other follow the person's
 * order (local and cheaper gateways first), and beyond it the cheaper turn wins. A free account
 * costs nothing, so it clears the margin and is always preferred to a paid one.
 */
function betterOffload(
  order: ReadonlyArray<string>,
  a: { account: PoolAccount; cost: number },
  b: { account: PoolAccount; cost: number },
): boolean {
  const floor = Math.min(a.cost, b.cost) * (1 + PREFERENCE_MARGIN);
  if (a.cost <= floor + 1e-9 && b.cost <= floor + 1e-9) {
    const rankA = rankIn(order, a.account);
    const rankB = rankIn(order, b.account);
    if (rankA !== rankB) return rankA < rankB;
  }
  return a.cost < b.cost;
}

/**
 * The cheapest model on a paid or local account that is strong enough, checked, priced (paid
 * only) and, for paid, inside today's cap.
 */
function cheapestOffload(
  input: PickInput,
  need: Tier,
  allowPaid: boolean,
): { account: PoolAccount; model: string; cost: number } | null {
  const order = input.endpointOrder ?? [];
  let best: { account: PoolAccount; model: string; cost: number } | null = null;
  for (const account of input.accounts) {
    const { billing, use } = account.settings;
    if (!use || billing === "subscription" || (billing === "paid" && !allowPaid)) continue;
    if (
      BLOCKED.has(account.reason) &&
      !(account.reason === "sign_in_required" && account.provider.auth.status === "unknown")
    )
      continue;
    if (input.currentFailed && account.provider.instanceId === input.current.instanceId) continue;
    if (!account.provider.enabled || !account.provider.installed) continue;
    if (account.provider.status !== "ready" || account.provider.availability === "unavailable")
      continue;
    for (const model of account.provider.models) {
      const tier = tierOf(account.ladder, model.slug);
      if (!tier || rank(tier) < rank(need) || !account.checked(model.slug)) continue;
      if (account.struggling?.(model.slug)) continue;
      const rate = account.rateOf(model.slug);
      if (billing === "paid") {
        if (!rate) continue;
        if (input.spentTodayUsd + turnEstimateUsd(rate) > input.dailyCapUsd) continue;
      }
      const cost = rate ? turnEstimateUsd(rate) : 0;
      const candidate = { account, model: model.slug, cost };
      if (!best || betterOffload(order, candidate, best)) best = candidate;
    }
  }
  return best;
}

const offloadPick = (
  found: { account: PoolAccount; model: string; cost: number },
  why: string,
): AccountPick => ({
  selection: { instanceId: found.account.provider.instanceId, model: found.model },
  billing: found.account.settings.billing,
  why,
  reason:
    found.account.settings.billing === "paid"
      ? `${why}, so this went to ${nameOf(found.account)} (paid, about $${found.cost.toFixed(3)} a turn).`
      : `${why}, so this went to ${nameOf(found.account)} (local).`,
});

/**
 * Where a new thread should start, or null to leave it on the account it arrived on (where the
 * ladder then picks the model as before). A thread that arrived on a paid or local account was
 * put there on purpose and stays.
 */
export function pickAccount(input: PickInput): AccountPick | null {
  const current = input.accounts.find(
    (account) => account.provider.instanceId === input.current.instanceId,
  );
  if (
    !current ||
    (current.settings.billing !== "subscription" &&
      !input.currentFailed &&
      !BLOCKED.has(current.reason))
  )
    return null;
  const need: Tier =
    input.capability === "unknown"
      ? (inferCurrentTier(current, input.current.model) ?? "standard")
      : input.capability;
  // The thread's model is out while the account is not: the same account may carry on with another.
  const modelOut =
    current.settings.billing === "subscription" &&
    current.limited?.(input.current.model) === true &&
    !BLOCKED.has(current.reason);
  const blocked = input.currentFailed === true || BLOCKED.has(current.reason) || modelOut;
  const ahead = !blocked && aheadBy(current) >= AHEAD;

  if (input.paidUse === "cheapest" && need !== "advanced" && !input.currentFailed) {
    const found = cheapestOffload(input, need, true);
    if (found) return offloadPick(found, `A ${need} task on the cheapest good option`);
  }
  if (!blocked && !ahead) return null;

  const why = modelOut
    ? `${input.current.model} on ${nameOf(current)} hit its usage limit`
    : input.currentFailed
      ? `${nameOf(current)} hit its usage limit`
      : blocked
        ? current.reason === "quota_reserved"
          ? `${nameOf(current)} is near its limit`
          : `${nameOf(current)} is not available`
        : `${nameOf(current)} is ahead of its weekly pace (${Math.round(current.pace!.usedPercent)}% used, ${current.pace!.elapsedPercent}% of the week gone)`;

  const order = input.endpointOrder ?? [];
  const currentTier = inferCurrentTier(current, input.current.model);
  const subscriptions = (room: (account: PoolAccount) => boolean) =>
    input.accounts
      .filter((account) => account !== current && room(account))
      .map((account) => {
        const hasLadder = TIERS.some((tier) => account.ladder[tier] !== undefined);
        const supportsNeed =
          !hasLadder || TIERS.slice(rank(need)).some((tier) => account.ladder[tier] !== undefined);
        // When moving between subscriptions of the same driver (e.g. Antigravity -> Antigravity RM)
        // whose ladder allows `need`, keep the exact current model if the target offers it
        // un-limited and it meets the needed tier, instead of downgrading an above-ladder model
        // (like gemini-4-neon) to ladder.advanced.
        const keepSameModel =
          supportsNeed &&
          account.provider.driver === current.provider.driver &&
          account.provider.models.some((model) => model.slug === input.current.model) &&
          account.limited?.(input.current.model) !== true &&
          (currentTier === need ||
            (input.currentFailed === true &&
              (currentTier === null || rank(currentTier) >= rank(need))));
        return {
          account,
          model: keepSameModel ? input.current.model : subscriptionModel(account, need),
        };
      })
      .filter((item): item is { account: PoolAccount; model: string } => item.model !== null)
      .sort((a, b) => compareSubscriptions(a.account, b.account, order))[0];
  // A thread that cannot run where it is takes any working plan, even one running ahead, and as a
  // last subscription resort a healthy unmetered plan (metering unsupported, no active hold).
  const other =
    subscriptions(hasRoom) ??
    (blocked
      ? (subscriptions(
          (account) =>
            account.settings.billing === "subscription" &&
            account.settings.use &&
            account.reason === "available",
        ) ?? subscriptions(isUnmeteredHealthy))
      : undefined);
  if (other)
    return {
      selection: { instanceId: other.account.provider.instanceId, model: other.model },
      billing: "subscription",
      why,
      reason: `${why}, so this started on ${nameOf(other.account)}.`,
    };
  // No other plan has room, and only this model's allowance is gone: stay on the account.
  const sameAccount = modelOut && current.settings.use ? subscriptionModel(current, need) : null;
  if (sameAccount)
    return {
      selection: { instanceId: current.provider.instanceId, model: sameAccount },
      billing: current.settings.billing,
      why,
      reason: `${why}, so this continued on ${sameAccount}.`,
    };

  // Blocked: any allowed paid account will do. Ahead of pace: only when the user chose to stretch.
  const allowPaid = blocked
    ? input.paidUse !== "never"
    : input.paidUse === "stretch" || input.paidUse === "cheapest";
  const found = cheapestOffload(input, need, allowPaid);
  return found ? offloadPick(found, why) : null;
}

/**
 * The subscription a fresh scheduled run should start on: of the accounts with room that run the
 * same driver and offer the task's model, the one with the most left. Only the account changes;
 * the model and its options stay as the task set them. Null keeps the task's own account, which
 * also wins ties (2026-11-12, Owner: "do it"; every Claude task sat on one account while another
 * had room). When no account of that driver has room and a `fallback` is given (the Director's
 * model guide names one per job), the run starts on the fallback if its account has room.
 */
/**
 * When the current subscription still has comfortable quota left, another account of the same
 * driver must lead by at least this many percentage points to justify switching away. Prevents
 * ping-ponging across accounts over tiny 1-14% differences while preserving prompt cache locality;
 * once below the comfortable floor (or held/limited), any roomier account wins immediately.
 */
const STICKY_COMFORTABLE_REMAINING = 25;
const STICKY_ROOM_MARGIN = 15;

export function roomierAccount(input: {
  readonly accounts: ReadonlyArray<PoolAccount>;
  readonly current: ModelSelection;
  readonly fallback?: ModelSelection | null;
  /** What started, for the reason text. */
  readonly what?: string;
  /**
   * The caller has found that the run's own account cannot run its model now (a usage hold), so
   * it never stays there: the same model on another account, else the fallback, else null.
   */
  readonly held?: boolean;
  /** Preferred instance ordering for breaking ties between equally roomy subscriptions. */
  readonly endpointOrder?: ReadonlyArray<string>;
}): AccountPick | null {
  const what = input.what ?? "this scheduled run";
  const held = input.held === true;
  const current = input.accounts.find(
    (account) => account.provider.instanceId === input.current.instanceId,
  );
  if (!current) return null;
  if (current.settings.billing !== "subscription") {
    return current.settings.billing === "free" && held
      ? overflow(input.accounts, input.current, input.fallback, what, true)
      : null;
  }
  const offers = (account: PoolAccount) =>
    account.provider.models.some((model) => model.slug === input.current.model) &&
    account.limited?.(input.current.model) !== true;
  const left = (account: PoolAccount) => account.remainingPercent ?? 0;
  const candidates = input.accounts
    .filter(
      (account) =>
        account !== current &&
        account.provider.driver === current.provider.driver &&
        offers(account) &&
        (held
          ? account.settings.billing === "subscription" &&
            account.settings.use &&
            (account.reason === "available" || isUnmeteredHealthy(account))
          : hasRoom(account)),
    )
    .sort(
      (a, b) =>
        Number(b.reason === "available") - Number(a.reason === "available") ||
        compareSubscriptions(a, b, input.endpointOrder),
    );
  // A held run takes an available or unmetered healthy sibling running ahead of its pace over waiting.
  const best = held ? (candidates.find(hasRoom) ?? candidates[0]) : candidates[0];
  const currentFits = !held && (hasRoom(current) || isUnmeteredHealthy(current)) && offers(current);
  if (!best)
    return currentFits ? null : overflow(input.accounts, input.current, input.fallback, what, held);
  const requiredLead = left(current) >= STICKY_COMFORTABLE_REMAINING ? STICKY_ROOM_MARGIN : 1;
  if (currentFits && left(best) - left(current) < requiredLead) return null;
  return {
    selection: { ...input.current, instanceId: best.provider.instanceId },
    billing: "subscription",
    reason: currentFits
      ? `${nameOf(best)} has more room (${Math.round(left(best))}% left against ${Math.round(left(current))}% on ${nameOf(current)}), so ${what} started there.`
      : `${nameOf(current)} has no room for ${input.current.model}, so ${what} started on ${nameOf(best)}.`,
  };
}

/**
 * Where a thread stopped by a usage limit carries on without changing its model: another plan of
 * the same driver that offers that exact model and has allowance for it, the one with the most
 * left. Only the account changes; the model and its options stay as the thread had them. Null
 * leaves the thread waiting for its reset (2026-11-23, Owner: "it can switch to another account as
 * long as it is the same exact model").
 */
export function sameModelAccount(input: {
  readonly accounts: ReadonlyArray<PoolAccount>;
  readonly current: ModelSelection;
  /** Preferred instance ordering for breaking ties between equally roomy subscriptions. */
  readonly endpointOrder?: ReadonlyArray<string>;
}): AccountPick | null {
  const current = input.accounts.find(
    (account) => account.provider.instanceId === input.current.instanceId,
  );
  if (!current) return null;
  const candidates = input.accounts
    .filter(
      (account) =>
        account !== current &&
        account.provider.driver === current.provider.driver &&
        account.settings.billing === "subscription" &&
        account.settings.use &&
        (account.reason === "available" || isUnmeteredHealthy(account)) &&
        account.provider.models.some((model) => model.slug === input.current.model) &&
        account.limited?.(input.current.model) !== true,
    )
    .sort(
      (a, b) =>
        Number(b.reason === "available") - Number(a.reason === "available") ||
        compareSubscriptions(a, b, input.endpointOrder),
    );
  // A thread that cannot run where it is takes a plan running ahead of its week over waiting.
  const best = candidates.find(hasRoom) ?? candidates[0];
  if (!best) return null;
  const why = `${input.current.model} on ${nameOf(current)} hit its usage limit`;
  return {
    selection: { ...input.current, instanceId: best.provider.instanceId },
    billing: "subscription",
    why,
    reason: `${why}, so this continued on ${nameOf(best)} with the same model.`,
  };
}

/**
 * The fallback model, when its account has room for it; null otherwise. A healthy subscription
 * whose usage cannot be metered (ChatGPT-managed Codex reports `unsupported`) counts as having
 * room here, the same as for a blocked thread's last resort: otherwise a fallback the model guide
 * names on such an account could never start, and a held board item waited for its own reset
 * (2026-11-28: four Antigravity items naming Codex gpt-6.2-astra waited for December 3).
 */
function overflow(
  accounts: ReadonlyArray<PoolAccount>,
  current: ModelSelection,
  fallback: ModelSelection | null | undefined,
  what: string,
  held = false,
): AccountPick | null {
  if (!fallback) return null;
  const account = accounts.find((item) => item.provider.instanceId === fallback.instanceId);
  // Both hold only for subscriptions, so overflow never starts paid use.
  const eligible =
    account !== undefined &&
    (held
      ? account.settings.billing === "subscription" &&
        account.settings.use &&
        (account.reason === "available" || isUnmeteredHealthy(account))
      : hasRoom(account) || isUnmeteredHealthy(account));
  if (
    !account ||
    !eligible ||
    account.limited?.(fallback.model) === true ||
    !account.provider.models.some((model) => model.slug === fallback.model)
  )
    return null;
  return {
    selection: fallback,
    billing: "subscription",
    reason: `No account has room for ${current.model}, so ${what} started on ${fallback.model} on ${nameOf(account)}.`,
  };
}

/**
 * Candidate non-metered subscription selections to probe via `admitTurn` when `scheduledRunAccount`
 * returns null and the primary account fails `admitTurn`. Preserves same-driver, same-model
 * siblings before falling back to an explicit cross-driver fallback, and skips disabled, unready,
 * switched-off, or paid accounts.
 */
export function collectAdmitFailoverCandidates(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly primary: ModelSelection;
  readonly fallback: ModelSelection | null;
  readonly providerInstances?: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly autoPilotAccounts?: Readonly<Record<string, AutoPilotAccountSetting>>;
  readonly allowInstance?: (instanceId: string) => boolean;
  /**
   * When true, an explicitly configured `fallback` remains eligible even when its
   * interactive Auto-Pilot pool toggle (`autoPilotAccounts[id].use`) is false.
   * Unsolicited same-driver siblings still require `acct.use`.
   */
  readonly allowOptedOutFallback?: boolean;
}): ReadonlyArray<ModelSelection> {
  const candidates: Array<ModelSelection> = [];
  const seen = new Set<string>([`${input.primary.instanceId}\0${input.primary.model}`]);
  const currentProvider = input.providers.find(
    (provider) => provider.instanceId === input.primary.instanceId,
  );
  const isEligibleProvider = (
    target: ServerProvider | undefined,
    explicitFallback = false,
  ): target is ServerProvider => {
    if (target === undefined || !target.enabled || target.status !== "ready") return false;
    if (input.allowInstance && !input.allowInstance(target.instanceId)) return false;
    const instance = input.providerInstances?.[target.instanceId];
    if (instance?.enabled === false || instance?.removed) return false;
    const acct = accountSettings(target, instance, input.autoPilotAccounts?.[target.instanceId]);
    return (
      acct.billing === "subscription" &&
      (acct.use || (explicitFallback && input.allowOptedOutFallback === true))
    );
  };
  const offersSameModel = (target: ServerProvider): boolean =>
    target.models.length > 0
      ? target.models.some((model) => model.slug === input.primary.model)
      : target.instanceId !== "local" && input.primary.instanceId !== "local";
  const offersFallbackModel = (target: ServerProvider, modelSlug: string): boolean =>
    target.models.length === 0 || target.models.some((model) => model.slug === modelSlug);
  const add = (selection: ModelSelection) => {
    const key = `${selection.instanceId}\0${selection.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(selection);
  };

  // 1. Prefer the explicit fallback first when it is a ready same-driver, same-model sibling.
  if (input.fallback !== null && currentProvider !== undefined) {
    const fallbackProvider = input.providers.find(
      (provider) => provider.instanceId === input.fallback!.instanceId,
    );
    if (
      isEligibleProvider(fallbackProvider, true) &&
      fallbackProvider.driver === currentProvider.driver &&
      input.fallback.model === input.primary.model &&
      offersSameModel(fallbackProvider)
    ) {
      add(input.fallback);
    }
  }

  // 2. Remaining ready same-driver siblings offering the exact same model.
  if (currentProvider !== undefined) {
    for (const provider of input.providers) {
      if (provider.instanceId === input.primary.instanceId) continue;
      if (provider.driver !== currentProvider.driver) continue;
      if (!isEligibleProvider(provider)) continue;
      if (!offersSameModel(provider)) continue;
      add({ ...input.primary, instanceId: provider.instanceId });
    }
  }

  // 3. Explicit fallback (including cross-driver / cross-model fallbacks).
  if (input.fallback !== null) {
    const fallbackProvider = input.providers.find(
      (provider) => provider.instanceId === input.fallback!.instanceId,
    );
    if (
      isEligibleProvider(fallbackProvider, true) &&
      offersFallbackModel(fallbackProvider, input.fallback.model)
    ) {
      add(input.fallback);
    }
  }

  return candidates;
}

export interface JudgeModelInput {
  readonly accounts: ReadonlyArray<PoolAccount>;
  readonly paidUse: AutoPilotPaidUse;
  readonly spentTodayUsd: number;
  readonly dailyCapUsd: number;
  /** What one judgment may cost at most, in dollars, to be admitted under the daily cap. */
  readonly estimateUsd: number;
}

/**
 * The cheapest checked model on a paid or local account for a short judgment that has to answer
 * in a few seconds, or null. Paid accounts count only when the user allows paid use at all, the
 * model has a published price, and the judgment fits under today's cap; subscriptions never
 * count, since a judgment there would start a full agent session.
 */
export function cheapestJudgeModel(
  input: JudgeModelInput,
): { instanceId: string; model: string; rate: Rate | null } | null {
  let best: { instanceId: string; model: string; rate: Rate | null; cost: number } | null = null;
  for (const account of input.accounts) {
    const { billing, use } = account.settings;
    if (!use || billing === "subscription") continue;
    if (billing === "paid" && input.paidUse === "never") continue;
    if (
      BLOCKED.has(account.reason) &&
      !(account.reason === "sign_in_required" && account.provider.auth.status === "unknown")
    )
      continue;
    if (!account.provider.enabled || !account.provider.installed) continue;
    if (account.provider.status !== "ready" || account.provider.availability === "unavailable")
      continue;
    for (const model of account.provider.models) {
      if (!tierOf(account.ladder, model.slug) || !account.checked(model.slug)) continue;
      if (account.struggling?.(model.slug)) continue;
      const rate = account.rateOf(model.slug);
      if (billing === "paid") {
        if (!rate) continue;
        if (input.spentTodayUsd + input.estimateUsd > input.dailyCapUsd) continue;
      }
      const cost = rate ? rate.input + rate.output : 0;
      if (!best || cost < best.cost)
        best = { instanceId: account.provider.instanceId, model: model.slug, rate, cost };
    }
  }
  return best && { instanceId: best.instanceId, model: best.model, rate: best.rate };
}

/** What paid turns cost, from their token totals: uncached input, cached input, output. */
export function turnCostUsd(
  rate: Rate,
  usage: { readonly input: number; readonly cached: number; readonly output: number },
): number {
  const cached = Math.min(usage.cached, usage.input);
  return (
    (usage.input - cached) * rate.input + cached * rate.cachedInput + usage.output * rate.output
  );
}
