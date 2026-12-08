import { RoutingDailyDiagnostics } from "./routingOutcomes.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ManagedSkillCandidate } from "./managedSkills.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RouteQualification } from "./routeQualification.ts";
import {
  AutoPilotBilling,
  AutoPilotPaidUse,
  RoutingLadder,
  RoutingMode,
  RoutingPreference,
  SkillListing,
} from "./settings.ts";

export const RoutingPreviewInput = Schema.Struct({
  modelSelection: Schema.optional(ModelSelection),
  instanceId: Schema.NullOr(ProviderInstanceId),
  task: Schema.String.check(Schema.isMaxLength(8_000)),
  cwd: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_096))),
  /** Also return the router's recent picks for this thread. */
  threadId: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  /**
   * When `false`, skips historical `scorecard` and `autoPilot` spend/plan rollups for callers
   * that only need the live forecast, thread decisions, or skill routing metadata. Defaults to `true`.
   */
  includeAnalytics: Schema.optional(Schema.Boolean),
});
export type RoutingPreviewInput = typeof RoutingPreviewInput.Type;

export const RoutingAccountReason = Schema.Literals([
  "available",
  "disabled",
  "unavailable",
  "sign_in_required",
  "identity_unknown",
  "quota_unknown",
  "quota_failed",
  "quota_stale",
  "quota_reserved",
  "no_models",
  "shared_account",
]);
export type RoutingAccountReason = typeof RoutingAccountReason.Type;

export const SelectionBudgetSnapshot = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    timeZone: Schema.String,
    day: Schema.String,
    capMicroUsd: Schema.Number,
    spentMicroUsd: Schema.Number,
    heldMicroUsd: Schema.Number,
    availableMicroUsd: Schema.Number,
    unresolvedRequests: Schema.Number,
    halted: Schema.Boolean,
  }),
]);
export type SelectionBudgetSnapshot = typeof SelectionBudgetSnapshot.Type;

const RoutingCapability = Schema.Literals(["basic", "standard", "advanced", "unknown"]);
const RoutingEffort = Schema.Literals(["low", "medium", "high", "unknown"]);
const probability = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const JevAdvice = Schema.Struct({
  requestId: Schema.String,
  receiptId: Schema.String,
  model: Schema.String,
  costMicroUsd: Schema.Number,
  inputTokens: Schema.Number,
  capability: RoutingCapability,
  effort: RoutingEffort,
  skillName: Schema.NullOr(Schema.String),
  /** Every skill Jev rated relevant, best first. Older stored advice has only `skillName`. */
  skillNames: Schema.optional(Schema.Array(Schema.String)),
  /** Each pick's share of its skill vote, aligned with `skillNames`. */
  skillShares: Schema.optional(Schema.Array(probability)),
  confidence: Schema.Struct({ capability: probability, effort: probability, skill: probability }),
});
export type JevAdvice = typeof JevAdvice.Type;
// Omitted by older servers; null means recovery is unavailable, never a fresh request.
export const JevRequest = Schema.Struct({
  requestId: Schema.String,
  state: Schema.Literals(["new", "reserved", "dispatched", "settled", "released"]),
  advice: Schema.NullOr(JevAdvice),
});
export type JevRequest = typeof JevRequest.Type;

export const RoutingDiagnostics = Schema.Struct({
  taskId: Schema.optional(Schema.String),
  policyVersion: Schema.String,
  classificationMs: Schema.Number,
  classificationSource: Schema.Literals(["jev", "local", "cache", "reused", "timeout", "skipped"]),
  reasonCode: Schema.String,
  candidates: Schema.Array(
    Schema.Struct({
      instanceId: Schema.String,
      model: Schema.String,
      eligible: Schema.Boolean,
      reasons: Schema.Array(Schema.String),
    }),
  ),
  shadow: Schema.optional(
    Schema.Struct({
      model: Schema.String,
      instanceId: Schema.String,
      reason: Schema.String,
      changed: Schema.Boolean,
    }),
  ),
});
export type RoutingDiagnostics = typeof RoutingDiagnostics.Type;

/** One router pick for a sent message. `applied` is false in shadow mode. */
export const RoutingDecision = Schema.Struct({
  diagnostics: Schema.optional(RoutingDiagnostics),
  commandId: Schema.String,
  threadId: Schema.String,
  messageId: Schema.optional(Schema.String),
  decidedAt: Schema.String,
  mode: RoutingMode,
  judge: Schema.Literals(["jev", "local", "reused"]),
  capability: RoutingCapability,
  effort: RoutingEffort,
  fromInstanceId: ProviderInstanceId,
  fromModel: Schema.String,
  fromEffort: Schema.NullOr(Schema.String),
  toInstanceId: ProviderInstanceId,
  toModel: Schema.String,
  toModelName: Schema.optional(Schema.String),
  toEffort: Schema.NullOr(Schema.String),
  applied: Schema.Boolean,
  reason: Schema.String,
  /** The managed skill Auto attached to the message, when it attached one. */
  skillName: Schema.optional(Schema.String),
  /** Every managed skill Auto attached, when it attached more than one. */
  skillNames: Schema.optional(Schema.Array(Schema.String)),
  /** Stable managed catalog IDs in the same order as attached skill names. */
  skillIds: Schema.optional(Schema.Array(Schema.String)),
  /** Selection source and documented scope, aligned with skill IDs. */
  skillReasons: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The judge's share of the vote for each attached skill, aligned with skill IDs; null for a
   * skill the person named. Kept so the attach bar can be tuned from data.
   */
  skillShares: Schema.optional(Schema.Array(Schema.NullOr(probability))),
  /** Set when the next message in the thread was hand-picked onto another model. */
  overridden: Schema.Boolean,
  /**
   * Set when the message held several independent problems and was split into one thread each
   * instead of running here. Such a decision has `applied: true` and keeps the arriving model.
   */
  split: Schema.optional(
    Schema.Struct({
      confidence: probability,
      children: Schema.Array(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
    }),
  ),
});
export type RoutingDecision = typeof RoutingDecision.Type;

/** Threads Auto moved one way, the tokens they then ran, and what that was worth. */
const RoutingSavingsSide = Schema.Struct({
  threads: Schema.Number,
  /** Tokens those threads ran on the model Auto picked. A floor: see `RoutingSavings`. */
  tokens: Schema.Number,
  /**
   * The difference at list prices between the model the thread arrived on and the one Auto
   * picked, in millionths of a dollar.
   */
  microUsd: Schema.Number,
});

/**
 * What Auto's picks were worth, counted only from picks that were applied, changed the model, and
 * were not moved back by hand. Token counts are a floor: a turn reports the size of its last
 * request, not every request it made while using tools.
 */
export const RoutingSavings = Schema.Struct({
  /** Moved to a cheaper model. `microUsd` is what that saved. */
  lighter: RoutingSavingsSide,
  /** Moved to a dearer model. `microUsd` is what that cost. */
  stronger: RoutingSavingsSide,
  /** Moves left out of both sides because one of the two models has no known price. */
  unpricedThreads: Schema.Number,
  /** What Jev itself has been paid for judging. */
  jevMicroUsd: Schema.Number,
  /** When the earliest counted pick was made; null when none has been. */
  since: Schema.NullOr(Schema.String),
});
export type RoutingSavings = typeof RoutingSavings.Type;

export const RoutingScorecard = Schema.Struct({
  daily: Schema.optional(RoutingDailyDiagnostics),
  total: Schema.Number,
  /** Decisions whose pick differed from the model the message arrived with. */
  changed: Schema.Number,
  overridden: Schema.Number,
  /** Messages that were split into separate threads. */
  split: Schema.optional(Schema.Number),
  recent: Schema.Array(RoutingDecision),
  savings: Schema.optional(RoutingSavings),
  /** What Trial Run's picks would have been worth had they been applied. */
  trialSavings: Schema.optional(RoutingSavings),
});
export type RoutingScorecard = typeof RoutingScorecard.Type;

/**
 * What Auto would start a new thread on for the typed task, worked out with the same rules the
 * send uses and without a paid request. `jev` means an already-recovered Jev judgment was used;
 * `local` means built-in rules only, which Jev may still refine when the message is sent.
 */
export const RoutingPrediction = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.String,
  modelName: Schema.String,
  effort: Schema.NullOr(Schema.String),
  basis: Schema.Literals(["local", "jev"]),
  /** The account Auto would start on, by its display name. */
  accountName: Schema.optional(Schema.String),
  /** Why that account, in a few words ("Claude at 84% this week"). */
  accountReason: Schema.optional(Schema.String),
});
export type RoutingPrediction = typeof RoutingPrediction.Type;

/**
 * A model check: one small tool-use request that shows the model can drive an agent. The server
 * runs it the first time a paid or local model is allowed, and again a day after a failure.
 */
export const AutoPilotModelCheck = Schema.Struct({
  state: Schema.Literals(["unchecked", "passed", "failed"]),
  checkedAt: Schema.NullOr(Schema.String),
  /** Why a check failed, in plain words. */
  detail: Schema.NullOr(Schema.String),
});
export type AutoPilotModelCheck = typeof AutoPilotModelCheck.Type;

/** What Auto-Pilot knows about one account it could start threads on. */
export const AutoPilotAccountView = Schema.Struct({
  instanceId: ProviderInstanceId,
  name: Schema.String,
  billing: AutoPilotBilling,
  /** True when the user set the billing type rather than the server working it out. */
  billingSet: Schema.Boolean,
  use: Schema.Boolean,
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      name: Schema.String,
      tier: Schema.NullOr(Schema.Literals(["basic", "standard", "advanced"])),
      /** Dollars per million tokens, when the account publishes or LiteLLM lists a price. */
      inputPerMillionUsd: Schema.NullOr(Schema.Number),
      outputPerMillionUsd: Schema.NullOr(Schema.Number),
      /** Only paid and free accounts need a check; subscriptions show null. */
      check: Schema.NullOr(AutoPilotModelCheck),
      /** Auto-Pilot's picks of this model in the last 30 days, and how many went badly. */
      record: Schema.optional(Schema.Struct({ picks: Schema.Number, problems: Schema.Number })),
      /** Held back from paid and local picks because too many recent ones went badly. */
      heldBack: Schema.optional(Schema.Boolean),
    }),
  ),
  /** The provider driver, so the panel can add a model to the account's own settings. */
  driver: Schema.optional(Schema.String),
  /**
   * True when a Claude turn on this endpoint in Auto permission mode bills one classifier request
   * per turn. The panel says so, and points at Accept Edits.
   */
  autoModeBills: Schema.optional(Schema.Boolean),
  /** Models the account's endpoint lists that it does not offer yet (paid accounts only). */
  available: Schema.optional(Schema.Array(Schema.String)),
});
export type AutoPilotAccountView = typeof AutoPilotAccountView.Type;

/**
 * Pay-per-token spend next to what a monthly plan costs. Advisory only: it never changes a
 * setting, model or permission, and the notice behind it is shown at most once a week.
 */
export const AutoPilotPlanAdvice = Schema.Struct({
  /** The plan price the projection is compared with, as set. */
  planUsdPerMonth: Schema.Number,
  /** The last seven days of billed paid turns, projected over a month. */
  projectedUsdPerMonth: Schema.Number,
  /** Billed paid spend since the first of this month, New York time. */
  monthToDateUsd: Schema.Number,
  /** True when the projection is above the plan price. */
  suggestsPlan: Schema.Boolean,
  /** What a plan would save at this pace, a month; zero when it would cost more. */
  savingsUsdPerMonth: Schema.Number,
  /** Where the billed spend went over the last seven days, dearest first. */
  byInstance: Schema.Array(
    Schema.Struct({ instanceId: ProviderInstanceId, usd: Schema.Number, turns: Schema.Number }),
  ),
  /** The last seven days, oldest first, so the projection's cause is visible. */
  days: Schema.Array(
    Schema.Struct({
      day: Schema.String,
      usd: Schema.Number,
      turns: Schema.Number,
      inputTokens: Schema.Number,
      cachedTokens: Schema.Number,
    }),
  ),
  /** Turns in the window whose model has no known price, so the projection is a floor. */
  unpricedTurns: Schema.Number,
  /** True when this is the first time in a week the advice has crossed the plan price. */
  notice: Schema.Boolean,
});
export type AutoPilotPlanAdvice = typeof AutoPilotPlanAdvice.Type;

export const AutoPilotView = Schema.Struct({
  paidUse: AutoPilotPaidUse,
  dailyCapUsd: Schema.Number,
  /** Paid-account spend since midnight New York time, priced from each turn's token totals. */
  spentTodayUsd: Schema.Number,
  /**
   * Today's paid turns that ran on a model with no known price. Their cost is not in
   * `spentTodayUsd`, and while there are any, the daily cap treats spending as unknown and stops
   * new paid work.
   */
  unpricedToday: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /**
   * The limit on paid turns nobody started by hand, and what those turns have cost today. Zero
   * means that separate limit is off.
   */
  unattendedCapUsd: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  unattendedTodayUsd: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  failover: Schema.Boolean,
  /**
   * Whether Auto-Pilot may change the model picked in the composer. Off, a pick holds from a
   * thread's first message; on, Auto-Pilot chooses as it did before picks were kept.
   */
  changeModelChoice: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The order the person put pay-per-token and local accounts in, as saved. */
  endpointOrder: Schema.Array(ProviderInstanceId),
  accounts: Schema.Array(AutoPilotAccountView),
  /** What a monthly plan costs, as set. Zero turns the comparison off. */
  planUsdPerMonth: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /** Pay-per-token spend next to a monthly plan. Absent until paid accounts have billed turns. */
  plan: Schema.optional(AutoPilotPlanAdvice),
  /** The last seven days: threads moved, where to, and what paid models cost. */
  week: Schema.optional(
    Schema.Struct({
      moves: Schema.Number,
      toPlans: Schema.Number,
      toPaid: Schema.Number,
      afterLimit: Schema.Number,
      paidUsd: Schema.Number,
    }),
  ),
});
export type AutoPilotView = typeof AutoPilotView.Type;

export const RoutingPreview = Schema.Struct({
  autoPilotPolicy: Schema.optional(Schema.Literals(["legacy", "quality-shadow"])),
  dismissedSkills: Schema.optional(Schema.Array(Schema.String)),
  autoPilot: Schema.optional(AutoPilotView),
  /** Present when Auto is on and the request named the model the message would start on. */
  predicted: Schema.optional(RoutingPrediction),
  qualification: Schema.optional(RouteQualification),
  checkedAt: Schema.String,
  mode: Schema.Literals(["advisory", "shadow", "automatic"]),
  automaticExecution: Schema.Boolean,
  judge: Schema.Literal("local"),
  scorecard: Schema.optional(RoutingScorecard),
  threadDecisions: Schema.optional(Schema.Array(RoutingDecision)),
  preference: Schema.optional(RoutingPreference),
  pacing: Schema.optional(Schema.Boolean),
  /** `selected` when sessions list no skills and each message carries its own. */
  skillListing: Schema.optional(SkillListing),
  /** Weekly usage against the calendar for the selected account, when it reports both. */
  pace: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        usedPercent: Schema.Number,
        elapsedPercent: Schema.Number,
        resetsAt: Schema.optional(Schema.String),
      }),
    ),
  ),
  /** Ladders the user has set; sent back whole when one changes. */
  ladders: Schema.optional(Schema.Record(ProviderInstanceId, RoutingLadder)),
  managedSkills: Schema.optional(Schema.Array(ManagedSkillCandidate)),
  managedCatalogAvailable: Schema.optional(Schema.Boolean),
  starterSkillsAvailable: Schema.optional(Schema.Boolean),
  jevRequest: Schema.optional(Schema.NullOr(JevRequest)),
  jevConfigured: Schema.optional(Schema.Boolean),
  selectionBudget: Schema.optional(SelectionBudgetSnapshot),
  reservePercent: Schema.Number,
  recommendedInstanceId: Schema.NullOr(ProviderInstanceId),
  accounts: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      name: Schema.String,
      reason: RoutingAccountReason,
      remainingPercent: Schema.NullOr(Schema.Number),
      quotaCheckedAt: Schema.NullOr(Schema.String),
      sharedWith: Schema.NullOr(ProviderInstanceId),
      /** The ladder the router would use: configured, or seeded for this provider. */
      ladder: Schema.optional(RoutingLadder),
      models: Schema.optional(
        Schema.Array(Schema.Struct({ slug: Schema.String, name: Schema.String })),
      ),
    }),
  ),
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      matchedTerms: Schema.Array(Schema.String),
    }),
  ),
  skillCatalogAvailable: Schema.Boolean,
});
export type RoutingPreview = typeof RoutingPreview.Type;

export const RoutingJudgmentInput = Schema.Struct({
  ...RoutingPreviewInput.fields,
  requestId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,100}$/)),
});
export type RoutingJudgmentInput = typeof RoutingJudgmentInput.Type;
export const JevConnectionInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("connect"),
    key: Schema.RedactedFromValue(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal("disconnect") }),
]);
export type JevConnectionInput = typeof JevConnectionInput.Type;
export const JevConnectionState = Schema.Struct({ configured: Schema.Boolean });
export type JevConnectionState = typeof JevConnectionState.Type;

export class RoutingJudgmentError extends Schema.TaggedError<RoutingJudgmentError>()(
  "RoutingJudgmentError",
  {
    reason: Schema.Literals([
      "not_configured",
      "invalid_input",
      "stale_preview",
      "price_unavailable",
      "budget_blocked",
      "already_requested",
      "request_uncertain",
      "invalid_response",
      "storage",
    ]),
  },
) {
  override get message() {
    return `Jev recommendation: ${this.reason}.`;
  }
}
