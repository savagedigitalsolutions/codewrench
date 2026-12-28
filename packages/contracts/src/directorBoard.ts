import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * Director 2.0 board: the outcomes the Director owns (initiatives), the work it splits them into
 * (items), the agents that do the work (lanes), and the append-only timeline of every wake,
 * decision and actor (events). A code kernel schedules items; the model only plans and judges.
 */

export const DirectorInitiativeId = TrimmedNonEmptyString.pipe(
  Schema.brand("DirectorInitiativeId"),
);
export type DirectorInitiativeId = typeof DirectorInitiativeId.Type;
export const DirectorItemId = TrimmedNonEmptyString.pipe(Schema.brand("DirectorItemId"));
export type DirectorItemId = typeof DirectorItemId.Type;
export const DirectorStandingRuleId = TrimmedNonEmptyString.pipe(
  Schema.brand("DirectorStandingRuleId"),
);
export type DirectorStandingRuleId = typeof DirectorStandingRuleId.Type;

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const Usd = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

export const DIRECTOR_GLOBAL_CONCURRENCY_MAX = 12;
export const DIRECTOR_LANE_CONCURRENCY_MAX = 6;
/** Helpers an item may fan out to, on top of the thread-hop cap. */
export const DIRECTOR_MAX_HELPERS_PER_ITEM = 3;
/** Answers a worker may offer Owner for one question. */
export const DIRECTOR_MAX_QUESTION_CHOICES = 4;

export const DirectorPriority = Schema.Literals(["low", "normal", "high", "urgent"]);
export type DirectorPriority = typeof DirectorPriority.Type;

export const DirectorTargetNumber = Schema.Literals([
  "bookings",
  "cash",
  "proposals",
  "clients",
  "delivery time",
  "reliability",
]);
export type DirectorTargetNumber = typeof DirectorTargetNumber.Type;

export const DirectorInitiativeStatus = Schema.Literals(["active", "paused", "done", "cancelled"]);
export type DirectorInitiativeStatus = typeof DirectorInitiativeStatus.Type;

export const DirectorInitiative = Schema.Struct({
  id: DirectorInitiativeId,
  /** The outcome, in the owner's words. */
  title: Title,
  detail: Text(8000),
  priority: DirectorPriority,
  status: DirectorInitiativeStatus,
  budgetCapUsd: Schema.NullOr(Usd),
  deadline: Schema.NullOr(IsoDateTime),
  /** The agent goal this initiative came from, when it replaced one. */
  goalId: Schema.NullOr(Schema.String),
  spentUsd: Usd,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type DirectorInitiative = typeof DirectorInitiative.Type;

export const DirectorItemState = Schema.Literals([
  "queued",
  "running",
  "verifying",
  "needs_owner",
  "done",
  "failed",
  "cancelled",
]);
export type DirectorItemState = typeof DirectorItemState.Type;

/**
 * What code checks before an item counts as done. The worker never grades its own work.
 * - `pr_merged`: `target` is a pull request URL; merged with green checks.
 * - `command`: `target` is a shell command that must exit 0 (`cwd` optional).
 * - `url`: `target` must return 200 and contain `expect`.
 * - `screenshot`: a screenshot of computer `target` is attached for review.
 * - `file`: `target` is a path that must exist.
 * - `owner_approval`: Owner approves it from Needs you.
 * - `source_cleared`: `target` is a scout source key; the problem the scout found is gone.
 */
export const DirectorEvidenceKind = Schema.Literals([
  "pr_merged",
  "command",
  "url",
  "screenshot",
  "file",
  "owner_approval",
  "source_cleared",
]);
export type DirectorEvidenceKind = typeof DirectorEvidenceKind.Type;
export const DirectorEvidenceSpec = Schema.Struct({
  kind: DirectorEvidenceKind,
  target: Text(2000),
  expect: Schema.optional(Schema.NullOr(Text(2000))),
  cwd: Schema.optional(Schema.NullOr(Text(2000))),
});
export type DirectorEvidenceSpec = typeof DirectorEvidenceSpec.Type;

/** Why the kernel is not starting an item right now. Every change is written to the timeline. */
export const DirectorHoldReason = Schema.Literals([
  "waiting_for_slot",
  "waiting_for_lane",
  "dependencies",
  "no_lane",
  "lane_paused",
  "lane_budget",
  "initiative_budget",
  "initiative_paused",
  "backoff",
  "provider_limit",
  "hard_stop",
]);
export type DirectorHoldReason = typeof DirectorHoldReason.Type;

/** Board-wide reasons nothing new starts. */
export const DirectorBoardHoldReason = Schema.Literals([
  "paused",
  "daily_budget",
  "host_memory",
  "questions_waiting",
]);
export type DirectorBoardHoldReason = typeof DirectorBoardHoldReason.Type;

/**
 * The board-wide reasons sent to apps as `hold`. Apps bundle their screens and can run a build
 * older than the server; a value they do not know would fail the whole board. Reasons added
 * later travel as their own optional field (`questionsHold`), which an older app ignores.
 */
export const DirectorBoardShownHoldReason = Schema.Literals([
  "paused",
  "daily_budget",
  "host_memory",
]);
export type DirectorBoardShownHoldReason = typeof DirectorBoardShownHoldReason.Type;

/**
 * What the owner's answer to a `needs_owner` item means.
 * - `confirm_done`: approve marks it done; retry runs it again.
 * - `run_again`: it failed, a dependency failed, or it hit its cap; retry runs it (anyway).
 * - `allow`: a hard stop; approve lets it start.
 * Cancel always works.
 */
export const DirectorQuestionKind = Schema.Literals(["confirm_done", "run_again", "allow"]);
export type DirectorQuestionKind = typeof DirectorQuestionKind.Type;

export const DirectorItemOrigin = Schema.Literals([
  "owner",
  "director",
  "worker",
  "schedule",
  "voice",
]);
export type DirectorItemOrigin = typeof DirectorItemOrigin.Type;

/**
 * The kind of work an item is, which the model guide (`org/models.json`) turns into a model.
 * - `planning`: judgement and department-owner work.
 * - `build`: code and pull requests.
 * - `review`: someone else's code, on a different model family from the one that wrote it.
 * - `copy`: writing and mechanical edits.
 * - `research`: finding things out and reporting.
 * - `sweep`: quick lookups.
 */
export const DirectorJobKind = Schema.Literals([
  "planning",
  "build",
  "review",
  "copy",
  "research",
  "sweep",
]);
export type DirectorJobKind = typeof DirectorJobKind.Type;
export const DIRECTOR_JOB_KIND_LABELS: Record<DirectorJobKind, string> = {
  planning: "Planning",
  build: "Build",
  review: "Review",
  copy: "Copy",
  research: "Research",
  sweep: "Sweep",
};

/** The model an item runs on: pinned by Owner, or picked by the guide for its job kind. */
export const DirectorItemModel = Schema.Struct({
  selection: ModelSelection,
  /** Where it runs when no account of the model's family has room. */
  fallback: Schema.NullOr(ModelSelection),
  /** Full ordered list when the guide provides multiple choices. Older readers use fallback. */
  fallbacks: Schema.optional(Schema.Array(ModelSelection)),
  source: Schema.Literals(["pinned", "guide"]),
  /** How people say the model, such as "Fable 5.2". */
  modelName: Text(120),
  reason: Text(1000),
});
export type DirectorItemModel = typeof DirectorItemModel.Type;

/** The model and account an item's latest run actually started on. */
export const DirectorItemRanOn = Schema.Struct({
  selection: ModelSelection,
  modelName: Text(120),
  /** How people say the account, such as "Claude 1". */
  accountName: Text(120),
  reason: Text(1000),
  runId: Schema.NullOr(Schema.String),
  at: IsoDateTime,
});
export type DirectorItemRanOn = typeof DirectorItemRanOn.Type;

/**
 * The review model's second read of a job the stop check flagged. `clear` lets the job run without
 * asking Owner; anything else (including a failed read) leaves the stop in place.
 */
export const DirectorStopSecondRead = Schema.Struct({
  verdict: Schema.Literals(["clear", "stop"]),
  /** The stop-check rule that tripped, e.g. `client_message`. */
  rule: Schema.String,
  /** The words that tripped it. */
  evidence: Text(400),
  /** The read's one-sentence reason. */
  reason: Text(600),
  model: Schema.String,
  /** The title and spec it read, hashed: a changed job is read again. */
  textHash: Schema.String,
  at: IsoDateTime,
});
export type DirectorStopSecondRead = typeof DirectorStopSecondRead.Type;

export const DirectorItem = Schema.Struct({
  id: DirectorItemId,
  initiativeId: Schema.NullOr(DirectorInitiativeId),
  /** Set on a helper item fanned out from another item. */
  parentItemId: Schema.NullOr(DirectorItemId),
  /** Where the work runs; null uses the lane agent's own project, else its personal workspace. */
  projectId: Schema.NullOr(ProjectId),
  title: Title,
  spec: Text(16000),
  acceptance: Schema.Array(DirectorEvidenceSpec).check(Schema.isMaxLength(10)),
  laneAgentId: Schema.NullOr(Schema.String),
  state: DirectorItemState,
  /** Parked in the queue while the Director chooses what to do next. */
  handlingReason: Schema.optional(
    Schema.Literals([
      "final_failure",
      "dependency_failed",
      "evidence_blocked",
      "director_triage",
      "director_review",
    ]),
  ),
  priority: DirectorPriority,
  origin: DirectorItemOrigin,
  attempts: NonNegativeInt,
  maxAttempts: PositiveInt,
  dependsOn: Schema.Array(DirectorItemId),
  threadId: Schema.NullOr(ThreadId),
  /** Human-readable title of the asking thread, when available. */
  threadTitle: Schema.optional(Schema.NullOr(Text(240))),
  /** Short plain-text excerpt of the latest assistant message in the thread, when available. */
  latestAssistantPreview: Schema.optional(Schema.NullOr(Text(240))),
  runId: Schema.NullOr(Schema.String),
  /** How long a run should take; the watchdog stops one past twice this. */
  expectedMinutes: PositiveInt,
  startedAt: Schema.NullOr(IsoDateTime),
  lastProgressAt: Schema.NullOr(IsoDateTime),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  nextAttemptAt: Schema.NullOr(IsoDateTime),
  holdReason: Schema.NullOr(DirectorHoldReason),
  /** The one question for Owner while the item is `needs_owner`. */
  question: Schema.NullOr(Text(2000)),
  questionKind: Schema.NullOr(DirectorQuestionKind),
  /**
   * Answers a worker offered for its question ("Promo covers it: send draft A"). Owner picks one,
   * or replies in his own words; either way the answer goes back to the worker on its next run.
   */
  questionChoices: Schema.optional(
    Schema.Array(Text(200)).check(Schema.isMaxLength(DIRECTOR_MAX_QUESTION_CHOICES)),
  ),
  /**
   * How many times this same question was asked: a bare "run it again" that brings the same
   * question back adds one here instead of a new ask. Absent from older servers.
   */
  questionTimesAsked: Schema.optional(PositiveInt),
  /** When the question was first asked, kept across bare retries. */
  questionFirstAskedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * Its department has more open questions for Owner than its cap, so only urgent work in it
   * starts. Sent beside `holdReason` (which is null then) so an older app still reads the item.
   */
  questionsHold: Schema.optional(Schema.Boolean),
  /** The review model's second read of a stop-check flag, when one ran for the current text. */
  stopSecondRead: Schema.optional(Schema.NullOr(DirectorStopSecondRead)),
  /** The Director's recommendation when escalating a decision to Owner. */
  directorRecommendation: Schema.optional(Schema.NullOr(Text(1000))),
  /** Summary of what the Director already verified in KB/codebase/output before escalating. */
  directorChecked: Schema.optional(Schema.NullOr(Text(2000))),
  /**
   * When the scout stopped seeing the problem behind this open question. Older servers kept the
   * question for Owner; the scout now closes such items and withdraws the question.
   */
  sourceClearedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** The department owner that asked another lane for this work; absent when nobody did. */
  requestedByAgentId: Schema.optional(Schema.NullOr(Schema.String)),
  /** Absent on items filed without one, and from servers that predate the model guide. */
  jobKind: Schema.optional(Schema.NullOr(DirectorJobKind)),
  /** Null runs the item on its agent's own model, as before the guide. */
  model: Schema.optional(Schema.NullOr(DirectorItemModel)),
  liveRun: Schema.optional(Schema.Struct({ step: Text(160), costUsd: Usd })),
  ranOn: Schema.optional(Schema.NullOr(DirectorItemRanOn)),
  /** Last failure or verification note, for the card. */
  lastError: Schema.NullOr(Text(4000)),
  costUsd: Usd,
  budgetCapUsd: Schema.NullOr(Usd),
  /**
   * When Owner said "Do it" (`item.dispatch`). In shadow (suggest) mode only these items, and
   * anything already running, take the live path; everything else is a suggestion.
   */
  dispatchAcceptedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  revision: NonNegativeInt,
});
export type DirectorItem = typeof DirectorItem.Type;

export const DirectorLane = Schema.Struct({
  agentId: TrimmedNonEmptyString,
  maxConcurrent: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DIRECTOR_LANE_CONCURRENCY_MAX }),
  ),
  dailyCapUsd: Schema.NullOr(Usd),
  paused: Schema.Boolean,
  computerId: Schema.NullOr(Schema.String),
  spentTodayUsd: Usd,
  updatedAt: IsoDateTime,
});
export type DirectorLane = typeof DirectorLane.Type;

/** `off` runs nothing, `shadow` only logs what it would do, `live` dispatches within limits. */
export const DirectorKernelMode = Schema.Literals(["off", "shadow", "live"]);
export type DirectorKernelMode = typeof DirectorKernelMode.Type;

export const DirectorLimits = Schema.Struct({
  globalConcurrency: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: DIRECTOR_GLOBAL_CONCURRENCY_MAX }),
  ),
  dailyBudgetUsd: Schema.NullOr(Usd),
  /** New work is refused while host memory use is above this percentage. */
  hostMemoryAdmissionPercent: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 99 })),
});
export type DirectorLimits = typeof DirectorLimits.Type;

export const DirectorEventActor = Schema.Literals([
  "kernel",
  "owner",
  "director",
  "worker",
  "voice",
  "system",
]);
export type DirectorEventActor = typeof DirectorEventActor.Type;

export const DirectorEvent = Schema.Struct({
  sequence: PositiveInt,
  at: IsoDateTime,
  /** Dotted kind, for example `item.created`, `kernel.wake`, `item.held`, `shadow.dispatch`. */
  kind: TrimmedNonEmptyString,
  actor: DirectorEventActor,
  itemId: Schema.NullOr(DirectorItemId),
  initiativeId: Schema.NullOr(DirectorInitiativeId),
  laneAgentId: Schema.NullOr(Schema.String),
  summary: Text(2000),
  /** JSON object text with kind-specific facts. */
  detail: Schema.NullOr(Schema.String),
});
export type DirectorEvent = typeof DirectorEvent.Type;

/** A pull request labelled `needs-owner` that the scout leaves for Owner. */
export const DirectorWaitingPullRequest = Schema.Struct({
  repo: Schema.String,
  number: PositiveInt,
  title: Schema.String,
  url: Schema.String,
});
export type DirectorWaitingPullRequest = typeof DirectorWaitingPullRequest.Type;

/** A problem the scout found but holds back until its caps on new items leave room. */
export const DirectorDeferredFinding = Schema.Struct({
  title: Schema.String,
  source: Schema.String,
  priority: DirectorPriority,
});
export type DirectorDeferredFinding = typeof DirectorDeferredFinding.Type;

/** A recent thread message shown inline for context on a Team Inbox question. */
export const DirectorWaitingExternalThreadMessage = Schema.Struct({
  direction: Schema.Literals(["INBOUND", "OUTBOUND"]),
  authorType: Schema.optional(Schema.NullOr(Text(80))),
  body: Text(4000),
  createdAt: IsoDateTime,
});
export type DirectorWaitingExternalThreadMessage = typeof DirectorWaitingExternalThreadMessage.Type;

/** A non-holding message that went to the client after the question was asked. */
export const DirectorExternalRepliedSinceAsked = Schema.Struct({
  at: IsoDateTime,
  by: Text(200),
});
export type DirectorExternalRepliedSinceAsked = typeof DirectorExternalRepliedSinceAsked.Type;

/** An open client question waiting on the owner. The type keeps its first name because older apps use it. */
export const DirectorWaitingExternalQuestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** What the source of these questions calls itself, read out on a call. */
  sourceLabel: Schema.optional(Schema.NullOr(Schema.String)),
  lane: TrimmedNonEmptyString,
  question: Text(2000),
  clientName: Schema.NullOr(Text(200)),
  clientMessage: Schema.NullOr(Text(4000)),
  proposedReply: Schema.NullOr(Text(4000)),
  reasons: Schema.optional(Schema.Array(Text(500))),
  recentMessages: Schema.optional(Schema.Array(DirectorWaitingExternalThreadMessage)),
  channel: Schema.NullOr(TrimmedNonEmptyString),
  subject: Schema.NullOr(Text(500)),
  urgent: Schema.Boolean,
  portalUrl: Schema.String,
  createdAt: IsoDateTime,
  ageMinutes: NonNegativeInt,
  /** The portal conversation the question is about; questions sharing one show as one card. */
  conversationId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** How many open questions this card stands for (1 when it is alone). */
  collapsedCount: Schema.optional(PositiveInt),
  /** The other open questions this card stands for; closing the card closes them too. */
  collapsedQuestionIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Set when someone already replied to the client after the question was asked. */
  repliedSinceAsked: Schema.optional(Schema.NullOr(DirectorExternalRepliedSinceAsked)),
});
export type DirectorWaitingExternalQuestion = typeof DirectorWaitingExternalQuestion.Type;

/** What the scout last saw waiting on Owner that is not an item on the board. */
export const DirectorWaitingOnYou = Schema.Struct({
  /** Null until a pull request scan succeeds. */
  pullRequests: Schema.NullOr(Schema.Array(DirectorWaitingPullRequest)),
  /** Open Team Inbox questions from Team Inbox Team Chat; absent until they have been read once. */
  externalQuestions: Schema.optional(Schema.Array(DirectorWaitingExternalQuestion)),
  deferred: Schema.Array(DirectorDeferredFinding),
  /** The scout's caps on new items: per scan and per day for each source, and open at once. */
  caps: Schema.Struct({ perScan: PositiveInt, perDay: PositiveInt, open: PositiveInt }),
  scannedAt: Schema.NullOr(IsoDateTime),
});
export type DirectorWaitingOnYou = typeof DirectorWaitingOnYou.Type;

export const DirectorStandingRuleScope = Schema.Literals(["board", "lane"]);
export type DirectorStandingRuleScope = typeof DirectorStandingRuleScope.Type;

export const DirectorStandingRuleCreatedBy = Schema.Literals(["owner", "director"]);
export type DirectorStandingRuleCreatedBy = typeof DirectorStandingRuleCreatedBy.Type;

/**
 * A persisted standing preference or delegation rule taught by Owner (or recorded by the Director).
 * Injected into worker prompts, planner prompts, and trusted second-read instructions so the
 * Director stops re-asking settled preferences. Cannot override ironclad hard stops.
 */
export const DirectorStandingRule = Schema.Struct({
  id: DirectorStandingRuleId,
  scope: DirectorStandingRuleScope,
  laneAgentId: Schema.NullOr(Schema.String),
  category: Schema.NullOr(Schema.String),
  ruleText: Schema.String,
  sourceItemId: Schema.NullOr(DirectorItemId),
  sourceQuestion: Schema.NullOr(Schema.String),
  createdBy: DirectorStandingRuleCreatedBy,
  active: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type DirectorStandingRule = typeof DirectorStandingRule.Type;

export const DirectorStandingRuleCreateInput = Schema.Struct({
  scope: Schema.optional(DirectorStandingRuleScope),
  laneAgentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  category: Schema.optional(Schema.NullOr(Text(100))),
  ruleText: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  sourceItemId: Schema.optional(Schema.NullOr(DirectorItemId)),
  sourceQuestion: Schema.optional(Schema.NullOr(Text(2000))),
  createdBy: Schema.optional(DirectorStandingRuleCreatedBy),
});
export type DirectorStandingRuleCreateInput = typeof DirectorStandingRuleCreateInput.Type;

export const DirectorStandingRuleUpdateInput = Schema.Struct({
  ruleId: DirectorStandingRuleId,
  scope: Schema.optional(DirectorStandingRuleScope),
  laneAgentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  category: Schema.optional(Schema.NullOr(Text(100))),
  ruleText: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
  active: Schema.optional(Schema.Boolean),
});
export type DirectorStandingRuleUpdateInput = typeof DirectorStandingRuleUpdateInput.Type;

export const DirectorStandingRuleDeleteInput = Schema.Struct({
  ruleId: DirectorStandingRuleId,
});
export type DirectorStandingRuleDeleteInput = typeof DirectorStandingRuleDeleteInput.Type;

export const DirectorBoard = Schema.Struct({
  mode: DirectorKernelMode,
  /** The agent the kernel asks to plan, judge unclear evidence, and pick agents. */
  directorAgentId: Schema.NullOr(Schema.String),
  paused: Schema.Boolean,
  hold: Schema.NullOr(DirectorBoardShownHoldReason),
  /** More than 10 questions wait for Owner, so only urgent work starts. */
  questionsHold: Schema.optional(Schema.Boolean),
  limits: DirectorLimits,
  spentTodayUsd: Usd,
  initiatives: Schema.Array(DirectorInitiative),
  /** Every open item and the most recent finished ones. */
  items: Schema.Array(DirectorItem),
  lanes: Schema.Array(DirectorLane),
  /** Active and inactive standing rules (delegation memory). Defaults empty on older servers. */
  standingRules: Schema.Array(DirectorStandingRule).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  recentEvents: Schema.Array(DirectorEvent),
  /**
   * The latest daily digest (`digest.daily`): what the Director did, is doing, and what needs
   * Owner. Omitted by servers that predate the scout.
   */
  digest: Schema.optional(Schema.NullOr(DirectorEvent)),
  /** Live view of the scout's last scan. Omitted by servers that predate it. */
  waitingOnYou: Schema.optional(DirectorWaitingOnYou),
  /** Latest timeline sequence; 0 when the timeline is empty. */
  sequence: NonNegativeInt,
  generatedAt: IsoDateTime,
});
export type DirectorBoard = typeof DirectorBoard.Type;

export const DirectorEventsPageInput = Schema.Struct({
  /** Return events older than this sequence. Absent starts from the newest. */
  beforeSequence: Schema.optional(PositiveInt),
  itemId: Schema.optional(DirectorItemId),
  initiativeId: Schema.optional(DirectorInitiativeId),
  /** Kind prefix such as `item.` or `shadow.`. */
  kindPrefix: Schema.optional(Text(80)),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type DirectorEventsPageInput = typeof DirectorEventsPageInput.Type;
export const DirectorEventsPage = Schema.Struct({
  events: Schema.Array(DirectorEvent),
  /** Pass as `beforeSequence` for the next page; null at the start of the timeline. */
  nextBeforeSequence: Schema.NullOr(PositiveInt),
});
export type DirectorEventsPage = typeof DirectorEventsPage.Type;

const ItemFields = {
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  title: Title,
  spec: Text(16000),
  acceptance: Schema.optional(Schema.Array(DirectorEvidenceSpec).check(Schema.isMaxLength(10))),
  laneAgentId: Schema.optional(Schema.NullOr(Schema.String)),
  priority: Schema.optional(DirectorPriority),
  dependsOn: Schema.optional(Schema.Array(DirectorItemId).check(Schema.isMaxLength(20))),
  expectedMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 })),
  ),
  maxAttempts: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  budgetCapUsd: Schema.optional(Schema.NullOr(Usd)),
  /** The model guide turns it into a model, unless `model` pins one. */
  jobKind: Schema.optional(Schema.NullOr(DirectorJobKind)),
  /** A model Owner chose for this item; it wins over the guide. Null clears the pin. */
  model: Schema.optional(Schema.NullOr(ModelSelection)),
};

// The inputs below are shared by `director.command` and the Director's MCP tools.
export const DirectorInitiativeCreateInput = Schema.Struct({
  title: Title,
  detail: Schema.optional(Text(8000)),
  priority: Schema.optional(DirectorPriority),
  budgetCapUsd: Schema.optional(Schema.NullOr(Usd)),
  deadline: Schema.optional(Schema.NullOr(IsoDateTime)),
  goalId: Schema.optional(Schema.NullOr(Schema.String)),
});
export const DirectorInitiativeUpdateInput = Schema.Struct({
  initiativeId: DirectorInitiativeId,
  title: Schema.optional(Title),
  detail: Schema.optional(Text(8000)),
  priority: Schema.optional(DirectorPriority),
  status: Schema.optional(DirectorInitiativeStatus),
  budgetCapUsd: Schema.optional(Schema.NullOr(Usd)),
  deadline: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export const DirectorItemCreateInput = Schema.Struct({
  initiativeId: Schema.optional(Schema.NullOr(DirectorInitiativeId)),
  parentItemId: Schema.optional(Schema.NullOr(DirectorItemId)),
  /** Optional business number this item should move; missing warns in item_create rather than refusing. */
  targetNumber: Schema.optional(Schema.NullOr(DirectorTargetNumber)),
  ...ItemFields,
});
export const DirectorItemUpdateInput = Schema.Struct({
  itemId: DirectorItemId,
  title: Schema.optional(Title),
  spec: Schema.optional(Text(16000)),
  acceptance: ItemFields.acceptance,
  priority: ItemFields.priority,
  dependsOn: ItemFields.dependsOn,
  expectedMinutes: ItemFields.expectedMinutes,
  maxAttempts: ItemFields.maxAttempts,
  budgetCapUsd: ItemFields.budgetCapUsd,
  jobKind: ItemFields.jobKind,
  model: ItemFields.model,
});
export const DirectorItemReassignInput = Schema.Struct({
  handoffNote: Schema.optional(Text(2000)),
  itemId: DirectorItemId,
  laneAgentId: Schema.NullOr(Schema.String),
});
export const DirectorItemDirectorAnswerInput = Schema.Struct({
  itemId: DirectorItemId,
  answer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  decision: Schema.optional(Schema.Literals(["answer", "approve", "cancel"])),
  note: Schema.optional(Schema.NullOr(Text(2000))),
});
export const DirectorItemDelegateInput = Schema.Struct({
  itemId: DirectorItemId,
  note: Schema.optional(Schema.NullOr(Text(2000))),
});

/**
 * Every owner change to the board, one member per action. The transport carries it as the flat
 * `DirectorCommandWire` (see `CampaignCommandWire` for why).
 */
export const DirectorCommand = Schema.Union([
  Schema.TaggedStruct("initiative.create", DirectorInitiativeCreateInput.fields),
  Schema.TaggedStruct("initiative.update", DirectorInitiativeUpdateInput.fields),
  Schema.TaggedStruct("item.create", DirectorItemCreateInput.fields),
  /** Changes a queued or waiting item; it asks the planner again if it fails again. */
  Schema.TaggedStruct("item.update", DirectorItemUpdateInput.fields),
  /**
   * the owner's "Do it" on a suggestion: starts this queued item through the live path, within the
   * same limits, holds and hard stops, even while the board only suggests (shadow mode).
   */
  Schema.TaggedStruct("item.dispatch", { itemId: DirectorItemId }),
  Schema.TaggedStruct("item.retry", { itemId: DirectorItemId }),
  Schema.TaggedStruct("item.cancel", { itemId: DirectorItemId, note: Schema.optional(Text(500)) }),
  Schema.TaggedStruct("item.reassign", DirectorItemReassignInput.fields),
  /**
   * the owner's answer to a `needs_owner` item: approve its result, run it again, or cancel it. With
   * `note` (his reply, or the choice he picked) the next run is told what he answered.
   */
  Schema.TaggedStruct("item.answer", {
    itemId: DirectorItemId,
    decision: Schema.Literals(["approve", "retry", "cancel"]),
    note: Schema.optional(Text(4000)),
    /** When non-empty, save this answer as an active standing rule in the same transaction. */
    rememberRule: Schema.optional(Schema.NullOr(Text(2000))),
    rememberRuleScope: Schema.optional(DirectorStandingRuleScope),
  }),
  /** Director answers a non-hard-stop worker question or completion review directly. */
  Schema.TaggedStruct("item.director_answer", DirectorItemDirectorAnswerInput.fields),
  /** Owner delegates a non-hard-stop question back to the Director to decide. */
  Schema.TaggedStruct("item.delegate_to_director", DirectorItemDelegateInput.fields),
  Schema.TaggedStruct("rule.create", DirectorStandingRuleCreateInput.fields),
  Schema.TaggedStruct("rule.update", DirectorStandingRuleUpdateInput.fields),
  Schema.TaggedStruct("rule.delete", DirectorStandingRuleDeleteInput.fields),
  Schema.TaggedStruct("lane.update", {
    agentId: TrimmedNonEmptyString,
    maxConcurrent: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: DIRECTOR_LANE_CONCURRENCY_MAX })),
    ),
    dailyCapUsd: Schema.optional(Schema.NullOr(Usd)),
    paused: Schema.optional(Schema.Boolean),
    computerId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  /** Board-wide settings: limits, and which agent plans and judges as the Director. */
  Schema.TaggedStruct("board.update", {
    directorAgentId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    globalConcurrency: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: DIRECTOR_GLOBAL_CONCURRENCY_MAX })),
    ),
    dailyBudgetUsd: Schema.optional(Schema.NullOr(Usd)),
    hostMemoryAdmissionPercent: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 99 })),
    ),
  }),
  Schema.TaggedStruct("external_inbox.answer", {
    questionId: TrimmedNonEmptyString,
    answer: Text(4000),
    thisClientOnly: Schema.optional(Schema.Boolean),
    noReplyNeeded: Schema.optional(Schema.Boolean),
  }),
  Schema.TaggedStruct("pause", { reason: Schema.optional(Text(500)) }),
  Schema.TaggedStruct("resume", {}),
]);
export type DirectorCommand = typeof DirectorCommand.Type;

export const DirectorCommandResult = Schema.Struct({
  /** The item or initiative the command created or changed, when there is one. */
  initiativeId: Schema.NullOr(DirectorInitiativeId),
  itemId: Schema.NullOr(DirectorItemId),
  ruleId: Schema.optional(Schema.NullOr(DirectorStandingRuleId)),
  /** For `external_inbox.answer`: whether Team Inbox kept the answer for future clients (null: unknown). */
  externalSharedAnswerSaved: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** Plain-language note returned alongside the command result (e.g. existing open check notice). */
  message: Schema.optional(Schema.String),
  /** Non-blocking warning (e.g. missing targetNumber on item_create). */
  warning: Schema.optional(Schema.String),
  board: DirectorBoard,
});
export type DirectorCommandResult = typeof DirectorCommandResult.Type;

export const DirectorSessionRow = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  group: Schema.Literals(["stopped", "waiting", "running", "finished"]),
  startedBy: Schema.Literals(["agent", "you"]),
  agentId: Schema.NullOr(Schema.String),
  itemId: Schema.NullOr(Schema.String),
  lastActivity: IsoDateTime,
  pendingRequests: Schema.Array(Schema.String),
  modelLabel: Schema.NullOr(Schema.String),
});
export type DirectorSessionRow = typeof DirectorSessionRow.Type;
export const DirectorSessionAction = Schema.Literals(["resume", "settle", "archive"]);
export const DirectorSessionsScope = Schema.Literals(["agents", "all"]);

export class DirectorBoardError extends Schema.TaggedError<DirectorBoardError>()(
  "DirectorBoardError",
  {
    reason: Schema.Literals([
      "storage",
      "not_found",
      "invalid_state",
      "invalid_agent",
      "invalid_dependency",
      "invalid_evidence",
      "fan_out_limit",
      "conflict",
      "model_not_allowed",
    ]),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message() {
    return `Director board: ${this.reason.replaceAll("_", " ")}${this.detail ? ` (${this.detail})` : ""}.`;
  }
}

// What the transport carries. The RPC group is at the size TypeScript can check; see campaigns.ts.
export const DirectorBoardWire: Schema.Codec<DirectorBoard, unknown> = DirectorBoard;
export interface DirectorCommandEnvelope {
  readonly _tag: DirectorCommand["_tag"];
  readonly [field: string]: unknown;
}
export const DirectorCommandWire: Schema.Codec<DirectorCommandEnvelope, unknown> =
  DirectorCommand as unknown as Schema.Codec<DirectorCommandEnvelope, unknown>;
/** The decoded payload of `director.command` is always a `DirectorCommand`. */
export const asDirectorCommand = (envelope: DirectorCommandEnvelope): DirectorCommand =>
  envelope as unknown as DirectorCommand;
export const DirectorCommandResultWire: Schema.Codec<DirectorCommandResult, unknown> =
  DirectorCommandResult;
export const DirectorEventsPageWire: Schema.Codec<DirectorEventsPage, unknown> = DirectorEventsPage;

const GuidePick = Schema.Struct({
  instanceId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** The value of the account's effort option, such as "high". */
  effort: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(40))),
});

const GuideFallbacks = Schema.Array(GuidePick).check(Schema.isMaxLength(32));
const GuideJob = Schema.Struct({
  ...GuidePick.fields,
  fallback: Schema.optional(Schema.NullOr(Schema.Union([GuidePick, GuideFallbacks]))),
  fallbacks: Schema.optional(GuideFallbacks),
  /** Shown on the item card as the reason for the pick. */
  why: Text(1000),
});

/**
 * `<userdata>/org/models.json`: which model each kind of job runs on. The account named on a
 * pick is where it starts; the router may move it to another account of the same family with
 * more room this week, and to `fallback` when none has any.
 */
export const OrgModelGuide = Schema.Struct({
  version: Schema.Literal(1),
  /** Provider instance id to how people say it, and the id of its effort option. */
  accounts: Schema.Record(
    Schema.String,
    Schema.Struct({
      name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
      effortOption: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
      /** Percent of the week agents leave on this account for people's own threads. Department
       * wakes, board items and automatic moves skip it from there down. Absent means no floor. */
      agentFloorPercent: Schema.optional(
        Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
      ),
    }),
  ),
  /** Model slug to how people say it, such as "Fable 5.2". */
  models: Schema.Record(Schema.String, TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  /** Only explicitly typed, active organization goals may use these subscription alternatives.
   * Keep them separate from schedule creation, board jobs and permanent account placement. */
  wakeFallbacks: Schema.optional(
    Schema.Struct({
      planning: Schema.optional(GuideFallbacks),
      build: Schema.optional(GuideFallbacks),
      copy: Schema.optional(GuideFallbacks),
      research: Schema.optional(GuideFallbacks),
    }),
  ),
  /** Only board items and the planner can opt into these routes. Schedules read jobs. */
  boardJobs: Schema.optional(
    Schema.Struct({
      planning: Schema.optional(GuideJob),
      build: Schema.optional(GuideJob),
      research: Schema.optional(GuideJob),
    }),
  ),
  jobs: Schema.Struct({
    planning: GuideJob,
    build: GuideJob,
    review: GuideJob,
    copy: GuideJob,
    research: GuideJob,
    sweep: GuideJob,
  }),
  /**
   * The single declared stand-in for `org:system-auditor` fresh scheduled wakes when its primary
   * account (`codex`) is unavailable (limit hold, auth expired, or provider not ready). Never
   * applies to other agents, board jobs, or existing/resumed conversations.
   */
  auditorStandIn: Schema.optional(Schema.NullOr(GuidePick)),
  /** Models whose place in the guide a trial will decide; listed so nobody guesses. */
  underTrial: Schema.optional(
    Schema.Array(Schema.Struct({ model: TrimmedNonEmptyString, note: Text(1000) })),
  ),
});
export type OrgModelGuide = typeof OrgModelGuide.Type;
