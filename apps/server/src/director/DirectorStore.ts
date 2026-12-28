import {
  DIRECTOR_MAX_HELPERS_PER_ITEM,
  DirectorBoardError,
  DirectorEvidenceSpec,
  DirectorItemId,
  DirectorItemModel,
  DirectorItemRanOn,
  DirectorJobKind,
  DirectorStopSecondRead,
  ProjectId,
  ThreadId,
  type DirectorBoard,
  type DirectorBoardHoldReason,
  type DirectorHoldReason,
  type DirectorCommand,
  type DirectorCommandResult,
  type DirectorEvent,
  type DirectorEventActor,
  type DirectorEventsPage,
  type DirectorEventsPageInput,
  type DirectorInitiative,
  type DirectorInitiativeId,
  type DirectorItem,
  type DirectorQuestionKind,
  type DirectorItemState,
  type DirectorKernelMode,
  type DirectorLane,
  type DirectorLimits,
  type DirectorStandingRule,
  type DirectorStandingRuleCreatedBy,
  type DirectorStandingRuleId,
  type DirectorStandingRuleScope,
  type DirectorWaitingOnYou,
  type ModelSelection,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import {
  loadThreadContextMapBestEffort,
  pickThreadContext,
} from "../agents/threadContextEnrichment.ts";
import { claudeOnlyRefusal, isClaudeAccount, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import {
  duplicateOpenCheckMessage,
  findOpenDuplicateCheck,
  resolveTargetNumber,
} from "./DirectorCheckFold.ts";
import { OUTCOME_DUPLICATE_WINDOW_MS, outcomeFingerprint } from "./DirectorFrontDoor.ts";
import { INTAKE_QUESTION_LIMIT, isUrgentWork } from "./DirectorUrgency.ts";
import { dispatchCounts } from "./BackgroundAllocation.ts";
import {
  draftAwaitsApproval,
  draftQuestion,
  draftSpec,
  draftTitle,
  isDraftItem,
  type DraftRequest,
} from "./draftItems.ts";
import * as ModelGuide from "./ModelGuide.ts";
import {
  activeStandingRuleTextsFor,
  DIAGNOSIS_STEP,
  itemHardStop,
  itemStopCheck,
  objectiveKey,
  stopTextHash,
} from "./DirectorPolicy.ts";
import { externalDismissSiblingIds } from "./ExternalInboxTriage.ts";
import {
  PULL_REQUEST_URL,
  actionKind,
  askRecord,
  currentSecondRead,
  describeAction,
  iso,
  reduceActions,
  type DirectorAction,
  type KernelInitiative,
  type KernelItem,
  type KernelLane,
  type KernelState,
} from "./DirectorDecide.ts";

/** Finished items kept on the board snapshot; older ones are in the timeline. */
const RECENT_FINISHED_ITEMS = 50;
const RECENT_EVENTS = 30;
const DEFAULT_EVENTS_PAGE = 50;

export interface DirectorEventDraft {
  readonly kind: string;
  readonly actor: DirectorEventActor;
  readonly summary: string;
  readonly itemId?: DirectorItemId | null;
  readonly initiativeId?: DirectorInitiativeId | null;
  readonly laneAgentId?: string | null;
  readonly detail?: Record<string, unknown> | null;
}

/**
 * A department owner filing work from its own conversation. Its requests into other lanes are
 * recorded and limited, and so are the items it files in its own lane from one conversation.
 */
export interface DirectorFiler {
  readonly agentId: string;
  readonly threadId: string;
}

/** Open requests one owner may have waiting in other departments' lanes. */
const DIRECTOR_MAX_OPEN_REQUESTS = 3;
/** Items an owner may file in its own lane from one conversation (one wake). */
const DIRECTOR_MAX_OWN_ITEMS_PER_WAKE = 3;
/**
 * `sweep` lookups an owner may file in its own lane from one wake, counted apart from its other
 * items, so handing narrow checks to the local model never costs a department one of its other
 * items (2026-12-20).
 */
const DIRECTOR_MAX_SWEEPS_PER_WAKE = 3;
const OWN_ITEMS_WINDOW_MS = 12 * 60 * 60_000;

export class DirectorStore extends Context.Service<
  DirectorStore,
  {
    readonly noteLiveRun: (
      itemId: DirectorItemId,
      runId: string,
      status: NonNullable<DirectorItem["liveRun"]>,
    ) => Effect.Effect<void>;
    readonly board: Effect.Effect<DirectorBoard, DirectorBoardError>;
    /** The board on subscribe, then again after every change. */
    readonly boardStream: Stream.Stream<DirectorBoard, DirectorBoardError>;
    /** Emits after every change to the board; the kernel wakes on it. */
    readonly changes: Stream.Stream<void>;
    readonly command: (
      command: DirectorCommand,
      actor: DirectorEventActor,
      filer?: DirectorFiler,
      /** Trusted scout context before the finding has a ledger link. */
      scoutSourceKey?: string,
    ) => Effect.Effect<DirectorCommandResult, DirectorBoardError>;
    /**
     * Makes one item for a draft message, already waiting for its approval on screen, so it is
     * never queued before it. See `draftItems.ts`.
     */
    readonly createDraft: (
      request: DraftRequest,
      laneAgentId: string,
    ) => Effect.Effect<DirectorItemId, DirectorBoardError>;
    /**
     * Charges a goal wake or a Director planner turn to the board's day and to the agent's lane.
     * Once per run: charging the same run again changes nothing.
     */
    readonly chargeTurn: (input: {
      readonly runId: string;
      readonly agentId: string;
      readonly threadId: string;
      readonly kind: "goal" | "planner";
      readonly usd: number;
    }) => Effect.Effect<void, DirectorBoardError>;
    readonly eventsPage: (
      input: DirectorEventsPageInput,
    ) => Effect.Effect<DirectorEventsPage, DirectorBoardError>;
    readonly appendEvent: (draft: DirectorEventDraft) => Effect.Effect<void, DirectorBoardError>;
    /** Whether this item has already used its one free unstarted restart. */
    readonly hasRestartRefund: (
      itemId: DirectorItemId,
    ) => Effect.Effect<boolean, DirectorBoardError>;
    /** What `decide` reads. */
    readonly kernelState: (input: {
      readonly hostMemoryUsedPercent: number | null;
      readonly hostMemoryAvailableBytes?: number | null;
    }) => Effect.Effect<KernelState, DirectorBoardError>;
    /** The scout's source key for each of these items it filed; others are absent. */
    readonly sourceKeys: (
      itemIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, string>, DirectorBoardError>;
    /**
     * Persists the state `applyAction` derives from `actions` and writes one timeline event per
     * action, in one transaction. Fails with `conflict`, writing nothing, when an owner command
     * changed one of the same items since `state` was read; the kernel decides again.
     */
    readonly applyActions: (
      state: KernelState,
      actions: ReadonlyArray<DirectorAction>,
      now: number,
    ) => Effect.Effect<void, DirectorBoardError>;
    /** Records the thread and run a dispatch started. */
    readonly attachRun: (input: {
      readonly itemId: DirectorItemId;
      readonly threadId: string;
      readonly runId: string | null;
      /** The project the run started in, kept when the item named none. */
      readonly projectId?: string | null;
      /** The model and account the run started on; recorded on the item and the timeline. */
      readonly ranOn?: DirectorItemRanOn;
    }) => Effect.Effect<void, DirectorBoardError>;
    /**
     * What shadow mode last recorded for each target (`shadowKey` to `shadowSignature`), read
     * from the timeline, so a restart or a switch off and on again does not record it twice.
     */
    readonly shadowSignatures: Effect.Effect<ReadonlyMap<string, string>, DirectorBoardError>;
    /** Reads full diagnostic state for one item (for Director inspection). */
    readonly inspectItem: (itemId: DirectorItemId) => Effect.Effect<
      {
        readonly item: KernelItem;
        readonly initiative: DirectorInitiative | null;
        readonly recentEvents: ReadonlyArray<DirectorEvent>;
        readonly standingRules: ReadonlyArray<DirectorStandingRule>;
      },
      DirectorBoardError
    >;
    /** Asks Owner about queued or verifying work; active workers report before ending their turn. */
    readonly escalate: (input: {
      readonly itemId: DirectorItemId;
      readonly question: string;
      readonly kind: DirectorQuestionKind;
      /** Answers Owner can tap; empty when the card's own answers apply. */
      readonly choices?: ReadonlyArray<string>;
      /** Director's clear recommendation when escalating a decision to Owner. */
      readonly recommendation?: string | null;
      /** Summary of what the Director already verified before escalating. */
      readonly checkedSummary?: string | null;
      readonly actor: DirectorEventActor;
    }) => Effect.Effect<DirectorItem, DirectorBoardError>;
    /** Read only the current item's criteria without loading board history or standing rules. */
    readonly workerEvidence: (
      itemId: DirectorItemId,
    ) => Effect.Effect<
      Pick<KernelItem, "state" | "acceptance" | "projectId" | "revision">,
      DirectorBoardError
    >;
    /**
     * A worker's account of its own running item, written to the timeline. With `needsOwner` the
     * kernel asks Owner after the run ends and its cost is recorded. Does not complete the item.
     */
    readonly workerReport: (input: {
      readonly itemId: DirectorItemId;
      readonly summary: string;
      readonly needsOwner: string | null;
      /** Answers Owner may pick instead of writing his own. */
      readonly choices?: ReadonlyArray<string>;
    }) => Effect.Effect<DirectorItem, DirectorBoardError>;
    /**
     * The scout's problem behind an item went away. Queued work and work waiting on Owner end:
     * work that ran is done, work that never ran is cancelled, and an open question is
     * withdrawn. Running and verifying work is left to finish, and queued work Owner already
     * answered or approved keeps going. False when nothing changed, so it is safe to repeat.
     */
    readonly closeFromSource: (input: {
      readonly itemId: DirectorItemId;
      readonly verifiedRevision?: number;
      readonly reason: string;
    }) => Effect.Effect<boolean, DirectorBoardError>;
    /**
     * Withdraws stop-check questions the stop check no longer matches: an item the kernel parked
     * as a hard stop, that Owner has neither approved nor answered, whose current title and spec
     * no longer read as one, goes back to the queue with an event saying so. Also returns
     * first-time routine Director questions to internal triage without answering them.
     * Runs at startup and after a model guide load. Returns the items put back.
     */
    readonly clearStaleStops: Effect.Effect<ReadonlyArray<DirectorItemId>, DirectorBoardError>;
    /**
     * Records the review model's second read of a stop-check flag on an item (`item.stop_second_read`
     * on the timeline). A clear read of the item's current text also withdraws its stop-check
     * question. False when the item was edited since the read.
     */
    readonly recordStopSecondRead: (input: {
      readonly itemId: DirectorItemId;
      readonly read: DirectorStopSecondRead;
    }) => Effect.Effect<boolean, DirectorBoardError>;
    /** The kernel reports its mode so the board shows it. */
    readonly setMode: (mode: DirectorKernelMode) => Effect.Effect<void>;
    /** The scout reports what it last saw waiting on Owner that is not an item. */
    readonly setWaitingOnYou: (waiting: DirectorWaitingOnYou) => Effect.Effect<void>;
    /**
     * The folded questions a No Reply Needed on the card for `questionId` also closes: only when
     * that card was already replied to after its newest question (`externalDismissSiblingIds`).
     */
    readonly externalSiblingQuestionIds: (
      questionId: string,
    ) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/director/DirectorStore") {}

const failure = (reason: DirectorBoardError["reason"], detail?: string) =>
  new DirectorBoardError({ reason, ...(detail === undefined ? {} : { detail }) });
const storage = () => failure("storage");

/** Turns down a model set on another account for an item in a Claude-only lane. */
const claudeOnlyModel = (laneAgentId: string | null, model: ModelSelection | null) =>
  laneAgentId !== null &&
  model !== null &&
  isClaudeOnlyLane(laneAgentId) &&
  !isClaudeAccount(model.instanceId)
    ? Effect.fail(failure("model_not_allowed", claudeOnlyRefusal(laneAgentId, model.instanceId)))
    : Effect.void;

/**
 * Turns down a `pr_merged` line whose target is not a pull request link: code cannot check it,
 * so it would sit in verifying as "ambiguous" with nobody able to read the merge.
 */
const checkAcceptance = (acceptance: ReadonlyArray<DirectorEvidenceSpec> | undefined) => {
  const bad = acceptance?.find(
    (spec) => spec.kind === "pr_merged" && !PULL_REQUEST_URL.test(spec.target.trim()),
  );
  return bad === undefined
    ? Effect.void
    : Effect.fail(
        failure(
          "invalid_evidence",
          `pr_merged needs the pull request's link, in the form https://github.com/<owner>/<repo>/pull/<number> (for example https://github.com/example/codewrench/pull/267). "${bad.target.slice(0, 200)}" is not one.`,
        ),
      );
};

interface StandingRuleRow {
  id: string;
  scope: DirectorStandingRuleScope;
  lane_agent_id: string | null;
  category: string | null;
  rule_text: string;
  source_item_id: string | null;
  source_question: string | null;
  created_by: DirectorStandingRuleCreatedBy;
  active: number;
  created_at: string;
  updated_at: string;
}

const toStandingRule = (row: StandingRuleRow): DirectorStandingRule => ({
  id: row.id as DirectorStandingRuleId,
  scope: row.scope,
  laneAgentId: row.lane_agent_id,
  category: row.category,
  ruleText: row.rule_text,
  sourceItemId: (row.source_item_id ?? null) as DirectorItemId | null,
  sourceQuestion: row.source_question,
  createdBy: row.created_by,
  active: row.active === 1,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

interface ItemRow {
  id: string;
  initiative_id: string | null;
  parent_item_id: string | null;
  project_id: string | null;
  title: string;
  spec: string;
  acceptance_json: string;
  lane_agent_id: string | null;
  state: DirectorItemState;
  priority: KernelItem["priority"];
  origin: KernelItem["origin"];
  attempts: number;
  max_attempts: number;
  depends_on_json: string;
  thread_id: string | null;
  created_by_thread_id: string | null;
  run_id: string | null;
  expected_minutes: number;
  started_at: string | null;
  last_progress_at: string | null;
  lease_expires_at: string | null;
  next_attempt_at: string | null;
  hold_reason: DirectorHoldReason | null;
  questions_hold: number;
  usage_limit_hold: number;
  question: string | null;
  question_kind: KernelItem["questionKind"];
  handling_reason: NonNullable<DirectorItem["handlingReason"]> | null;
  last_error: string | null;
  planner_requested_at: string | null;
  owner_approved_at: string | null;
  hard_stop_approved_at: string | null;
  question_choices_json: string | null;
  source_cleared_at: string | null;
  owner_answer: string | null;
  run_agains: number;
  asked_question: string | null;
  question_times_asked: number;
  question_first_asked_at: string | null;
  stop_second_read_json: string | null;
  triage_count: number;
  director_recommendation: string | null;
  director_checked: string | null;
  requested_by_agent_id: string | null;
  job_kind: string | null;
  model_json: string | null;
  ran_on_json: string | null;
  cost_usd: number;
  budget_cap_usd: number | null;
  created_at: string;
  updated_at: string;
  revision: number;
}

const toItem = (row: ItemRow): KernelItem => ({
  id: row.id as DirectorItemId,
  initiativeId: row.initiative_id as DirectorInitiativeId | null,
  parentItemId: row.parent_item_id as DirectorItemId | null,
  projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
  title: row.title,
  spec: row.spec,
  acceptance: decodeAcceptance(row.acceptance_json),
  laneAgentId: row.lane_agent_id,
  state: row.state,
  ...(row.handling_reason ? { handlingReason: row.handling_reason } : {}),
  priority: row.priority,
  origin: row.origin,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  dependsOn: decodeDependsOn(row.depends_on_json),
  threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
  runId: row.run_id,
  expectedMinutes: row.expected_minutes,
  startedAt: row.started_at,
  lastProgressAt: row.last_progress_at,
  leaseExpiresAt: row.lease_expires_at,
  nextAttemptAt: row.next_attempt_at,
  holdReason: row.questions_hold === 1 ? "questions_waiting" : row.hold_reason,
  ...(row.questions_hold !== 1 && row.hold_reason === "provider_limit" && row.usage_limit_hold === 1
    ? { usageLimitHold: true }
    : {}),
  question: row.question,
  questionKind: row.question_kind,
  ...(row.question !== null && row.question_choices_json !== null
    ? { questionChoices: decodeChoices(row.question_choices_json) }
    : {}),
  sourceClearedAt: row.state === "needs_owner" ? row.source_cleared_at : null,
  requestedByAgentId: row.requested_by_agent_id,
  jobKind: decodeJobKind(row.job_kind),
  model: decodeItemModel(row.model_json),
  ranOn: decodeRanOn(row.ran_on_json),
  lastError: row.last_error,
  costUsd: row.cost_usd,
  budgetCapUsd: row.budget_cap_usd,
  dispatchAcceptedAt: null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  revision: row.revision,
  plannerRequestedAt: row.planner_requested_at,
  ownerApprovedAt: row.owner_approved_at,
  hardStopApprovedAt: row.hard_stop_approved_at,
  ownerAnswer: row.owner_answer,
  runAgains: row.run_agains,
  askedQuestion: row.asked_question,
  ...(row.question_times_asked > 0
    ? {
        questionTimesAsked: row.question_times_asked,
        questionFirstAskedAt: row.question_first_asked_at,
      }
    : {}),
  stopSecondRead: decodeSecondRead(row.stop_second_read_json),
  triageCount: row.triage_count ?? 0,
  ...(row.director_recommendation != null
    ? { directorRecommendation: row.director_recommendation }
    : {}),
  ...(row.director_checked != null ? { directorChecked: row.director_checked } : {}),
});

/**
 * The board's public view of an item drops the kernel's bookkeeping. A department question hold
 * travels as `questionsHold`: an app older than this server cannot read it as a hold reason.
 */
/** The timeline line for a question asked again unchanged, or null for a first ask. */
const repeatAsk = (item: KernelItem): string | null =>
  (item.questionTimesAsked ?? 1) > 1
    ? `"${item.title}" asked the same question again (${item.questionTimesAsked} times since ${item.questionFirstAskedAt}); it stays one question for you: ${item.question}`
    : null;

const publicItem = ({
  plannerRequestedAt: _p,
  ownerApprovedAt: _o,
  hardStopApprovedAt: _h,
  ownerAnswer: _a,
  runAgains: _r,
  sourceKey: _s,
  askedQuestion: _q,
  triageCount: _t,
  usageLimitHold: _u,
  holdReason,
  ...item
}: KernelItem): DirectorItem =>
  holdReason === "questions_waiting"
    ? { ...item, holdReason: null, questionsHold: true }
    : { ...item, holdReason };

interface InitiativeRow {
  id: string;
  title: string;
  detail: string;
  priority: DirectorInitiative["priority"];
  status: DirectorInitiative["status"];
  budget_cap_usd: number | null;
  deadline: string | null;
  goal_id: string | null;
  planner_requested_at: string | null;
  created_at: string;
  updated_at: string;
  spent_usd: number;
  item_count: number;
}

interface BoardRow {
  paused: number;
  global_concurrency: number;
  daily_budget_usd: number | null;
  host_memory_admission_percent: number;
  hold_reason: DirectorBoardHoldReason | null;
  director_agent_id: string | null;
}

interface EventRow {
  sequence: number;
  at: string;
  kind: string;
  actor: DirectorEventActor;
  item_id: string | null;
  initiative_id: string | null;
  lane_agent_id: string | null;
  summary: string;
  detail_json: string | null;
}

const toEvent = (row: EventRow): DirectorEvent => ({
  sequence: row.sequence,
  at: row.at,
  kind: row.kind,
  actor: row.actor,
  itemId: row.item_id as DirectorItemId | null,
  initiativeId: row.initiative_id as DirectorInitiativeId | null,
  laneAgentId: row.lane_agent_id,
  summary: row.summary,
  detail: row.detail_json,
});

const Acceptance = Schema.fromJsonString(Schema.Array(DirectorEvidenceSpec));
const DependsOn = Schema.fromJsonString(Schema.Array(DirectorItemId));
const decodeAcceptance = Schema.decodeSync(Acceptance);
const encodeAcceptance = Schema.encodeSync(Acceptance);
const decodeDependsOn = Schema.decodeSync(DependsOn);
const Choices = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeChoices = Schema.decodeSync(Choices);
const encodeChoices = Schema.encodeSync(Choices);
const defaultExpectedMinutes = (jobKind: DirectorJobKind | null): number => {
  switch (jobKind) {
    case "build":
    case "review":
      return 45;
    case "research":
      return 35;
    default:
      return 30;
  }
};

const encodeDependsOn = Schema.encodeSync(DependsOn);
const SecondReadJson = Schema.fromJsonString(DirectorStopSecondRead);
const encodeSecondRead = Schema.encodeSync(SecondReadJson);
const decodeSecondReadOption = Schema.decodeUnknownOption(SecondReadJson);
/** An unreadable read counts as none, so the item is read again rather than cleared. */
const decodeSecondRead = (json: string | null): DirectorStopSecondRead | null =>
  json === null ? null : Option.getOrNull(decodeSecondReadOption(json));
const ItemModelJson = Schema.fromJsonString(DirectorItemModel);
const RanOnJson = Schema.fromJsonString(DirectorItemRanOn);
const encodeItemModel = Schema.encodeSync(ItemModelJson);
const encodeRanOn = Schema.encodeSync(RanOnJson);
// Unreadable model columns read as none: the item then runs on its agent's model, as before.
const decodeOr =
  <A>(decode: (text: string) => Option.Option<A>) =>
  (text: string | null) =>
    text === null ? null : Option.getOrNull(decode(text));
const decodeItemModel = decodeOr(Schema.decodeUnknownOption(ItemModelJson));
const decodeRanOn = decodeOr(Schema.decodeUnknownOption(RanOnJson));
const decodeJobKind = decodeOr(Schema.decodeUnknownOption(DirectorJobKind));
const encodeDetail = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeDetail = decodeOr(
  Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))),
);

const decodeShadowDetail = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ shadowKey: Schema.String, shadowSignature: Schema.String }),
  ),
);
/** Shadow events read back to rebuild shadow memory; older ones are long settled. */
const SHADOW_MEMORY = 2000;

const OPEN_STATES = [
  "queued",
  "running",
  "verifying",
  "needs_owner",
] as const satisfies ReadonlyArray<DirectorItemState>;
const CLOSED_STATES = [
  "done",
  "failed",
  "cancelled",
] as const satisfies ReadonlyArray<DirectorItemState>;
/** Literal SQL list matching `director_items_closed_updated` partial index predicate. */
const CLOSED_STATES_SQL = CLOSED_STATES.map((state) => `'${state}'`).join(", ");

// Compile-time check that OPEN_STATES and CLOSED_STATES exhaustively and disjointly
// partition DirectorItemState. Adding a new state without classifying it fails typecheck.
const assertDirectorItemStatePartition = (
  missing: [
    Exclude<DirectorItemState, (typeof OPEN_STATES)[number] | (typeof CLOSED_STATES)[number]>,
  ] extends [never]
    ? true
    : never,
  overlap: [Extract<(typeof OPEN_STATES)[number], (typeof CLOSED_STATES)[number]>] extends [never]
    ? true
    : never,
): void => {
  void missing;
  void overlap;
};
assertDirectorItemStatePartition(true, true);
const dayStart = (now: number) => `${iso(now).slice(0, 10)}T00:00:00.000Z`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  // Sliding(1) coalesces the dirty signal: every notification rebuilds the board anyway.
  const changed = yield* PubSub.sliding<void>(1);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const mode = yield* Ref.make<DirectorKernelMode>("off");
  const waitingOnYou = yield* Ref.make<DirectorWaitingOnYou | null>(null);
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);
  const guide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  const currentGuide = Option.isSome(guide) ? guide.value.current : Effect.succeed(null);
  /** The guide's pick for the job kind, unless someone pinned a model; a pin says who chose it. */
  const itemModel = (
    jobKind: DirectorJobKind | null,
    pinned: ModelSelection | null,
    actor: DirectorEventActor,
    laneAgentId: string | null,
  ) =>
    currentGuide.pipe(
      Effect.map((current) => {
        const model = ModelGuide.resolveItemModel({
          guide: ModelGuide.boardGuide(current, laneAgentId),
          jobKind,
          pinned,
          laneAgentId,
        });
        return model !== null && model.source === "pinned" && actor !== "owner"
          ? { ...model, reason: "The agent that filed this item chose this model." }
          : model;
      }),
    );

  const randomId = (prefix: string) =>
    crypto.randomUUIDv4.pipe(
      Effect.map((uuid) => `${prefix}_${uuid}`),
      Effect.mapError(storage),
    );

  const insertEvent = (draft: DirectorEventDraft, at: string) =>
    sql`INSERT INTO director_events ${sql.insert({
      at,
      kind: draft.kind,
      actor: draft.actor,
      item_id: draft.itemId ?? null,
      initiative_id: draft.initiativeId ?? null,
      lane_agent_id: draft.laneAgentId ?? null,
      summary: draft.summary.slice(0, 2000),
      detail_json: draft.detail ? encodeDetail(draft.detail) : null,
    })}`;

  const readBoardRow = sql<BoardRow>`SELECT * FROM director_board WHERE id = 1`.pipe(
    Effect.flatMap((rows) => (rows[0] ? Effect.succeed(rows[0]) : Effect.fail(storage()))),
  );
  const limitsOf = (row: BoardRow): DirectorLimits => ({
    globalConcurrency: row.global_concurrency,
    dailyBudgetUsd: row.daily_budget_usd,
    hostMemoryAdmissionPercent: row.host_memory_admission_percent,
  });

  const readInitiatives = (openOnly: boolean) =>
    sql<InitiativeRow>`
      SELECT i.*,
        COALESCE((SELECT SUM(usd) FROM director_spend s WHERE s.initiative_id = i.id), 0) AS spent_usd,
        (SELECT COUNT(*) FROM director_items it WHERE it.initiative_id = i.id) AS item_count
      FROM director_initiatives i
      ${
        openOnly
          ? sql`WHERE i.status IN ('active', 'paused') OR i.id IN (
        SELECT initiative_id FROM director_items WHERE state IN ${sql.in(OPEN_STATES)} AND initiative_id IS NOT NULL
      )`
          : sql``
      }
      ORDER BY i.updated_at DESC ${openOnly ? sql`` : sql`LIMIT 200`}`;

  const readLanes = (now: number) =>
    sql<{
      agent_id: string;
      max_concurrent: number;
      daily_cap_usd: number | null;
      paused: number;
      computer_id: string | null;
      updated_at: string;
      spent_today_usd: number;
    }>`
      SELECT l.*, COALESCE((SELECT SUM(usd) FROM director_spend s
        WHERE s.lane_agent_id = l.agent_id AND s.at >= ${dayStart(now)}), 0)
        + COALESCE((SELECT SUM(usd) FROM director_turn_spend t
        WHERE t.agent_id = l.agent_id AND t.at >= ${dayStart(now)}), 0) AS spent_today_usd
      FROM director_lanes l ORDER BY l.agent_id`;

  // Goal wakes and planner turns (`director_turn_spend`) count toward the same day.
  const spentToday = (now: number) =>
    sql<{ usd: number }>`SELECT
        COALESCE((SELECT SUM(usd) FROM director_spend WHERE at >= ${dayStart(now)}), 0)
        + COALESCE((SELECT SUM(usd) FROM director_turn_spend WHERE at >= ${dayStart(now)}), 0)
        AS usd`.pipe(Effect.map((rows) => rows[0]?.usd ?? 0));

  const openItems = sql<ItemRow>`
    SELECT * FROM director_items WHERE state IN ${sql.in(OPEN_STATES)} ORDER BY created_at, id`;

  /** "Do it" is recorded on the timeline; each item keeps its first acceptance. */
  const withAcceptance = (items: ReadonlyArray<KernelItem>) =>
    Effect.gen(function* () {
      if (items.length === 0) return items;
      const rows = yield* sql<{ item_id: string; at: string }>`
        SELECT item_id, MIN(at) AS at FROM director_events
        WHERE kind = 'item.accepted' AND item_id IN ${sql.in(items.map((item) => item.id))}
        GROUP BY item_id`;
      if (rows.length === 0) return items;
      const accepted = new Map(rows.map((row) => [row.item_id, row.at]));
      return items.map((item) => ({ ...item, dispatchAcceptedAt: accepted.get(item.id) ?? null }));
    });

  const readSourceKeys = (itemIds: ReadonlyArray<string>) =>
    itemIds.length === 0
      ? Effect.succeed(new Map<string, string>())
      : sql<{ item_id: string; source_key: string }>`
          SELECT item_id, source_key FROM director_scout_findings
          WHERE item_id IN ${sql.in([...itemIds])}`.pipe(
          Effect.map((rows) => new Map(rows.map((row) => [row.item_id, row.source_key]))),
        );

  const sourceKeys = (itemIds: ReadonlyArray<string>) =>
    readSourceKeys(itemIds).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const readStandingRules = () =>
    sql<StandingRuleRow>`
      SELECT * FROM director_standing_rules
      ORDER BY active DESC, updated_at DESC, id ASC`.pipe(
      Effect.map((rows) => rows.map(toStandingRule)),
    );

  const readStandingRule = (id: string) =>
    sql<StandingRuleRow>`SELECT * FROM director_standing_rules WHERE id = ${id}`.pipe(
      Effect.flatMap((rows) =>
        rows[0] ? Effect.succeed(toStandingRule(rows[0])) : Effect.fail(failure("not_found", id)),
      ),
    );

  const readItem = (id: string) =>
    sql<ItemRow>`SELECT * FROM director_items WHERE id = ${id}`.pipe(
      Effect.flatMap((rows) =>
        rows[0] ? Effect.succeed(toItem(rows[0])) : Effect.fail(failure("not_found", id)),
      ),
    );

  const checkInitiative = (id: DirectorInitiativeId | null | undefined) =>
    Effect.gen(function* () {
      if (!id) return;
      const [row] = yield* sql<{ status: DirectorInitiative["status"] }>`
        SELECT status FROM director_initiatives WHERE id = ${id}`;
      if (!row) return yield* failure("not_found", id);
      if (row.status === "cancelled" || row.status === "done")
        return yield* failure("invalid_state", `${id} is ${row.status}`);
    });

  // Read inside the write transaction, including items outside Scout's ledger. A scout
  // must never acquire another filer's item and later close it when its source clears.
  const existingObjective = (key: string, owner: boolean, except?: DirectorItemId) =>
    Effect.gen(function* () {
      const open = yield* sql<
        Pick<
          ItemRow,
          "id" | "initiative_id" | "acceptance_json" | "lane_agent_id" | "requested_by_agent_id"
        >
      >`
        SELECT id, initiative_id, acceptance_json, lane_agent_id, requested_by_agent_id FROM director_items
        WHERE state IN ${sql.in(OPEN_STATES)} ORDER BY created_at, id`;
      const same = open.find(
        (row) => row.id !== except && objectiveKey(decodeAcceptance(row.acceptance_json)) === key,
      );
      if (
        same &&
        !owner &&
        (isClaudeOnlyLane(same.lane_agent_id) || isClaudeOnlyLane(same.requested_by_agent_id))
      )
        return yield* failure("invalid_state", "Another department already tracks this objective.");
      if (same || owner || !key.startsWith("pr:")) return same;
      // An owner cancellation can finish as 'failed' after a run. Source withdrawals
      // and Director housekeeping are not owner decisions.
      const dismissed = yield* sql<
        Pick<ItemRow, "id" | "acceptance_json" | "lane_agent_id" | "requested_by_agent_id">
      >`
        SELECT id, acceptance_json, lane_agent_id, requested_by_agent_id FROM director_items i
        WHERE state IN ('cancelled','failed') AND json_extract(acceptance_json,'$[0].kind') = 'pr_merged'
        AND EXISTS (SELECT 1 FROM director_events e WHERE e.item_id = i.id
          AND e.actor IN ('owner','voice') AND (e.kind = 'item.cancelled' OR
            (e.kind = 'item.answered' AND json_extract(e.detail_json,'$.decision') = 'cancel')))`;
      const cancelled = dismissed.find(
        (row) => objectiveKey(decodeAcceptance(row.acceptance_json)) === key,
      );
      if (cancelled)
        return yield* failure(
          "invalid_state",
          isClaudeOnlyLane(cancelled.lane_agent_id) ||
            isClaudeOnlyLane(cancelled.requested_by_agent_id)
            ? "Only Owner can restart this cancelled work."
            : `Owner cancelled ${cancelled.id}. Only Owner can restart it.`,
        );
      return undefined;
    });

  const liveRuns = new Map<
    DirectorItemId,
    { runId: string; status: NonNullable<DirectorItem["liveRun"]> }
  >();
  const board = Effect.gen(function* () {
    const now = yield* nowMs;
    const row = yield* readBoardRow;
    const initiatives = yield* readInitiatives(false);
    const open = yield* openItems;
    const finished = yield* sql.unsafe<ItemRow>(
      `SELECT * FROM director_items INDEXED BY director_items_closed_updated
       WHERE state IN (${CLOSED_STATES_SQL})
       ORDER BY updated_at DESC LIMIT ?`,
      [RECENT_FINISHED_ITEMS],
    );
    const lanes = yield* readLanes(now);
    const standingRules = yield* readStandingRules();
    const events = yield* sql<EventRow>`
      SELECT * FROM director_events ORDER BY sequence DESC LIMIT ${RECENT_EVENTS}`;
    const latest = yield* sql<{ sequence: number | null }>`
      SELECT MAX(sequence) AS sequence FROM director_events`;
    const digest = yield* sql<EventRow>`
      SELECT * FROM director_events WHERE kind = 'digest.daily' ORDER BY sequence DESC LIMIT 1`;
    // The board can open the filing conversation before dispatch. The kernel still sees an unattached run.
    const acceptedItems = yield* withAcceptance(
      [...open, ...finished].map((itemRow) =>
        toItem({ ...itemRow, thread_id: itemRow.thread_id ?? itemRow.created_by_thread_id }),
      ),
    );
    const threadContexts = yield* loadThreadContextMapBestEffort(
      sql,
      acceptedItems.map((item) => item.threadId),
    );
    return {
      mode: yield* Ref.get(mode),
      directorAgentId: row.director_agent_id,
      paused: row.paused === 1,
      // An app older than this server cannot read `questions_waiting` as a hold.
      hold: row.hold_reason === "questions_waiting" ? null : row.hold_reason,
      questionsHold: row.hold_reason === "questions_waiting",
      limits: limitsOf(row),
      spentTodayUsd: yield* spentToday(now),
      initiatives: initiatives.map((i): DirectorInitiative => ({
        id: i.id as DirectorInitiativeId,
        title: i.title,
        detail: i.detail,
        priority: i.priority,
        status: i.status,
        budgetCapUsd: i.budget_cap_usd,
        deadline: i.deadline,
        goalId: i.goal_id,
        spentUsd: i.spent_usd,
        createdAt: i.created_at,
        updatedAt: i.updated_at,
      })),
      items: acceptedItems.map((row) => {
        const item = {
          ...publicItem(row),
          ...(row.threadId ? pickThreadContext(threadContexts.get(row.threadId)) : {}),
        };
        const live = liveRuns.get(item.id);
        if (live && item.state === "running" && item.runId === live.runId)
          return { ...item, liveRun: live.status };
        if (live) liveRuns.delete(item.id);
        return item;
      }),
      lanes: lanes.map((l): DirectorLane => ({
        agentId: l.agent_id,
        maxConcurrent: l.max_concurrent,
        dailyCapUsd: l.daily_cap_usd,
        paused: l.paused === 1,
        computerId: l.computer_id,
        spentTodayUsd: l.spent_today_usd,
        updatedAt: l.updated_at,
      })),
      standingRules,
      recentEvents: events.map(toEvent),
      digest: digest[0] ? toEvent(digest[0]) : null,
      ...Option.match(Option.fromNullishOr(yield* Ref.get(waitingOnYou)), {
        onNone: () => ({}),
        onSome: (waiting) => ({ waitingOnYou: waiting }),
      }),
      sequence: latest[0]?.sequence ?? 0,
      generatedAt: iso(now),
    } satisfies DirectorBoard;
  }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const kernelState = (input: {
    readonly hostMemoryUsedPercent: number | null;
    readonly hostMemoryAvailableBytes?: number | null;
  }) =>
    Effect.gen(function* () {
      const now = yield* nowMs;
      const row = yield* readBoardRow;
      const open = yield* withAcceptance((yield* openItems).map(toItem));
      const keys = yield* readSourceKeys(open.map((item) => item.id));
      const items = open.map((item) => ({ ...item, sourceKey: keys.get(item.id) ?? null }));
      // Opt in through the board-specific guide only. Count launches, never prompt text or spend.
      const balance =
        items.filter((item) => item.state === "queued" && item.origin === "director").length > 1 &&
        (yield* currentGuide)?.boardJobs !== undefined;
      // Whose goal each outcome is. An unreadable agent only loses the outcome half of the rule.
      const goalOwners = new Map(
        balance
          ? (yield* agents.list.pipe(Effect.orElseSucceed(() => []))).flatMap((agent) =>
              (agent.goals ?? []).map((goal) => [goal.id, agent.profile.id] as const),
            )
          : [],
      );
      const recentDispatches = balance
        ? dispatchCounts(
            yield* sql<{
              lane_agent_id: string | null;
              job_kind: string | null;
              goal_id: string | null;
              checks_work: number;
              launches: number;
            }>`
          SELECT i.lane_agent_id, i.job_kind, o.goal_id,
            i.depends_on_json <> '[]' AS checks_work, count(*) AS launches
          FROM director_events e JOIN director_items i ON i.id = e.item_id
          LEFT JOIN director_initiatives o ON o.id = i.initiative_id
          WHERE e.kind = 'item.dispatch' AND e.at >= ${iso(now - 7 * 86_400_000)}
            AND i.priority <> 'urgent' AND i.owner_approved_at IS NULL
            AND i.origin = 'director'
          GROUP BY i.lane_agent_id, i.job_kind, o.goal_id, checks_work
        `,
            goalOwners,
          )
        : null;
      const dependencies = [...new Set(items.flatMap((item) => item.dependsOn))];
      const finished =
        dependencies.length === 0
          ? []
          : yield* sql<{ id: string; state: DirectorItemState }>`
              SELECT id, state FROM director_items
              WHERE id IN ${sql.in(dependencies)} AND state IN ${sql.in(CLOSED_STATES)}`;
      const initiatives = yield* readInitiatives(true);
      const lanes = yield* readLanes(now);
      const standingRules = yield* readStandingRules();
      return {
        paused: row.paused === 1,
        hold: row.hold_reason,
        limits: limitsOf(row),
        spentTodayUsd: yield* spentToday(now),
        hostMemoryUsedPercent: input.hostMemoryUsedPercent,
        ...(input.hostMemoryAvailableBytes !== undefined
          ? { hostMemoryAvailableBytes: input.hostMemoryAvailableBytes }
          : {}),
        initiatives: initiatives.map((i): KernelInitiative => ({
          id: i.id as DirectorInitiativeId,
          status: i.status,
          budgetCapUsd: i.budget_cap_usd,
          spentUsd: i.spent_usd,
          plannerRequestedAt: i.planner_requested_at,
          itemCount: i.item_count,
          ...(balance
            ? { ownerAgentId: i.goal_id === null ? null : (goalOwners.get(i.goal_id) ?? null) }
            : {}),
        })),
        ...(recentDispatches ? { recentDispatches } : {}),
        items,
        finished: new Map(finished.map((f) => [f.id as DirectorItemId, f.state])),
        lanes: lanes.map((l): KernelLane => ({
          agentId: l.agent_id,
          maxConcurrent: l.max_concurrent,
          paused: l.paused === 1,
          dailyCapUsd: l.daily_cap_usd,
          spentTodayUsd: l.spent_today_usd,
        })),
        standingRules,
        directorAgentId: row.director_agent_id,
      } satisfies KernelState;
    }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const writeItem = (item: KernelItem, expectedRevision: number) =>
    sql`UPDATE director_items SET
        lane_agent_id = ${item.laneAgentId}, state = ${item.state}, attempts = ${item.attempts},
        thread_id = ${item.threadId}, run_id = ${item.runId}, started_at = ${item.startedAt},
        last_progress_at = ${item.lastProgressAt}, lease_expires_at = ${item.leaseExpiresAt},
        next_attempt_at = ${item.nextAttemptAt},
        hold_reason = ${item.holdReason === "questions_waiting" ? null : item.holdReason},
        questions_hold = ${item.holdReason === "questions_waiting" ? 1 : 0},
        usage_limit_hold = ${item.holdReason === "provider_limit" && item.usageLimitHold === true ? 1 : 0},
        question = ${item.question}, question_kind = ${item.questionKind},
        question_choices_json = ${
          item.question !== null && item.questionChoices && item.questionChoices.length > 0
            ? encodeChoices(item.questionChoices)
            : null
        },
        source_cleared_at = ${item.state === "needs_owner" ? (item.sourceClearedAt ?? null) : null},
        owner_answer = ${item.ownerAnswer ?? null}, run_agains = COALESCE(${item.runAgains ?? null}, run_agains),
        asked_question = ${item.askedQuestion ?? null},
        question_times_asked = ${item.questionTimesAsked ?? 0},
        question_first_asked_at = ${item.questionFirstAskedAt ?? null},
        triage_count = ${item.triageCount ?? 0},
        director_recommendation = ${item.directorRecommendation ?? null},
        director_checked = ${item.directorChecked ?? null},
        handling_reason = ${item.handlingReason ?? null}, last_error = ${item.lastError}, planner_requested_at = ${item.plannerRequestedAt},
        owner_approved_at = ${item.ownerApprovedAt},
        hard_stop_approved_at = ${item.hardStopApprovedAt}, cost_usd = ${item.costUsd},
        updated_at = ${item.updatedAt}, revision = ${item.revision}
      WHERE id = ${item.id} AND revision = ${expectedRevision}
      RETURNING id`.pipe(
      Effect.flatMap((rows) =>
        rows.length === 1 ? Effect.void : Effect.fail(failure("conflict")),
      ),
    );

  const applyActions = (state: KernelState, actions: ReadonlyArray<DirectorAction>, now: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if (actions.length === 0) return;
          const at = iso(now);
          if (actions.some((action) => action.type === "planner")) {
            const board = yield* readBoardRow;
            if (board.paused || board.hold_reason !== state.hold) return yield* failure("conflict");
          }
          // Pausing a lane, board or outcome does not bump its items' revisions.
          // Check those gates again inside the dispatch transaction.
          for (const action of actions) {
            if (action.type !== "dispatch") continue;
            const allowed = yield* sql`SELECT 1 FROM director_items i
              JOIN director_board b ON b.id = 1
              LEFT JOIN director_lanes l ON l.agent_id = ${action.laneAgentId}
              LEFT JOIN director_initiatives o ON o.id = i.initiative_id
              WHERE i.id = ${action.itemId} AND b.paused = 0 AND COALESCE(l.paused, 0) = 0
                AND (i.initiative_id IS NULL OR o.status = 'active')`;
            if (allowed.length === 0) return yield* failure("conflict");
          }
          const { state: after, touched } = reduceActions(state, actions, now);
          const before = new Map(state.items.map((item) => [item.id, item]));
          for (const [id, item] of touched) {
            const original = before.get(id);
            if (original !== undefined) yield* writeItem(item, original.revision);
          }
          if (after.hold !== state.hold)
            yield* sql`UPDATE director_board SET hold_reason = ${after.hold}, updated_at = ${at} WHERE id = 1`;
          for (const initiative of after.initiatives) {
            const previous = state.initiatives.find((i) => i.id === initiative.id);
            if (previous && previous.plannerRequestedAt !== initiative.plannerRequestedAt)
              yield* sql`UPDATE director_initiatives SET planner_requested_at = ${initiative.plannerRequestedAt} WHERE id = ${initiative.id}`;
          }
          for (const action of actions) {
            const target =
              "itemId" in action && action.itemId ? before.get(action.itemId) : undefined;
            if (action.type === "charge" && target)
              yield* sql`INSERT INTO director_spend ${sql.insert({
                at,
                item_id: target.id,
                lane_agent_id: target.laneAgentId,
                initiative_id: target.initiativeId,
                usd: action.usd,
              })}`;
            // Lease renewals happen on every provider event; the item row is the record.
            if (action.type === "renew") continue;
            const initiativeId =
              action.type === "planner" ? action.initiativeId : (target?.initiativeId ?? null);
            const asked = action.type === "escalate" ? touched.get(action.itemId) : undefined;
            const repeat = asked === undefined ? null : repeatAsk(asked);
            yield* insertEvent(
              {
                kind: actionKind(action),
                actor: "kernel",
                summary: repeat ?? describeAction(action, target?.title ?? null),
                itemId: target?.id ?? null,
                initiativeId,
                laneAgentId:
                  action.type === "dispatch" ? action.laneAgentId : (target?.laneAgentId ?? null),
                detail:
                  repeat === null
                    ? actionDetail(action, target)
                    : { ...actionDetail(action, target), repeatOfAsk: asked?.questionTimesAsked },
              },
              at,
            );
          }
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        Effect.tap(() => (actions.length === 0 ? Effect.void : notify)),
      );

  const appendEvent = (draft: DirectorEventDraft) =>
    Effect.gen(function* () {
      yield* insertEvent(draft, iso(yield* nowMs));
      yield* notify;
    }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const chargeTurn: DirectorStore["Service"]["chargeTurn"] = (input) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ run_id: string }>`INSERT INTO director_turn_spend ${sql.insert({
        run_id: input.runId,
        at: iso(yield* nowMs),
        agent_id: input.agentId,
        thread_id: input.threadId,
        kind: input.kind,
        usd: Math.max(0, input.usd),
      })} ON CONFLICT (run_id) DO NOTHING RETURNING run_id`;
      if (rows.length > 0) yield* notify;
    }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const attachRun = (input: {
    readonly itemId: DirectorItemId;
    readonly threadId: string;
    readonly runId: string | null;
    readonly projectId?: string | null;
    readonly ranOn?: DirectorItemRanOn;
  }) =>
    Effect.gen(function* () {
      const at = iso(yield* nowMs);
      const ranOn = input.ranOn === undefined ? null : encodeRanOn(input.ranOn);
      const rows = yield* sql<{
        title: string;
        lane_agent_id: string | null;
        job_kind: string | null;
        initiative_id: string | null;
      }>`UPDATE director_items SET thread_id = ${input.threadId}, run_id = ${input.runId},
        project_id = COALESCE(project_id, ${input.projectId ?? null}),
        ran_on_json = COALESCE(${ranOn}, ran_on_json),
        updated_at = ${at}, revision = revision + 1 WHERE id = ${input.itemId} AND state = 'running'
        RETURNING title, lane_agent_id, job_kind, initiative_id`;
      const row = rows[0];
      // One line per run naming its model and account, so a scorecard can compare models.
      if (row !== undefined && input.ranOn !== undefined)
        yield* insertEvent(
          {
            kind: "item.model",
            actor: "kernel",
            summary: `"${row.title}" started on ${input.ranOn.modelName} on ${input.ranOn.accountName}.`,
            itemId: input.itemId,
            initiativeId: row.initiative_id as DirectorInitiativeId | null,
            laneAgentId: row.lane_agent_id,
            detail: {
              runId: input.runId,
              threadId: input.threadId,
              jobKind: row.job_kind,
              instanceId: input.ranOn.selection.instanceId,
              model: input.ranOn.selection.model,
              options: input.ranOn.selection.options ?? null,
              reason: input.ranOn.reason,
            },
          },
          at,
        );
      yield* notify;
    }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  /** Every dependency exists, and none leads back to `itemId` (a new item cannot be in a cycle). */
  const validDependencies = (
    itemId: DirectorItemId | null,
    dependsOn: ReadonlyArray<DirectorItemId>,
  ) =>
    Effect.gen(function* () {
      if (dependsOn.length === 0) return;
      const unique = [...new Set(dependsOn)];
      const found = yield* sql<{ id: string }>`
        SELECT id FROM director_items WHERE id IN ${sql.in(unique)}`;
      if (found.length !== unique.length) return yield* failure("invalid_dependency");
      if (itemId === null) return;
      const seen = new Set<string>();
      const stack: Array<string> = [...unique];
      while (stack.length > 0) {
        const next = stack.pop()!;
        if (next === itemId) return yield* failure("invalid_dependency", "it would wait on itself");
        if (seen.has(next)) continue;
        seen.add(next);
        const rows = yield* sql<{ depends_on_json: string }>`
          SELECT depends_on_json FROM director_items WHERE id = ${next}`;
        if (rows[0]) stack.push(...decodeDependsOn(rows[0].depends_on_json));
      }
    });

  const validAgent = (agentId: string) =>
    agents.read(agentId).pipe(
      Effect.mapError(() => failure("invalid_agent", agentId)),
      Effect.flatMap((agent) =>
        agent.archivedAt ? Effect.fail(failure("invalid_agent", agentId)) : Effect.void,
      ),
    );

  /**
   * Puts back in the queue an item parked by the stop check that the stop check no longer
   * matches (2026-11-27). The question must be the kernel's own hard-stop question, still
   * unanswered: an agent's `escalate`, an approved stop, an owner note or a "No" stays as it is.
   * It does not approve anything: the kernel checks the wording again before the item starts.
   * Runs inside the caller's transaction.
   */
  const clearStaleStop = (item: KernelItem, at: string, cleared?: DirectorStopSecondRead) =>
    Effect.gen(function* () {
      if (item.state !== "needs_owner" || item.questionKind !== "allow" || item.question === null)
        return false;
      if (item.hardStopApprovedAt !== null || item.ownerAnswer != null) return false;
      const asked = yield* sql<{ kind: string; actor: string; detail_json: string | null }>`
        SELECT kind, actor, detail_json FROM director_events
        WHERE item_id = ${item.id} AND kind IN ('item.escalate', 'item.escalated')
        ORDER BY sequence DESC LIMIT 1`;
      const last = asked[0];
      if (last === undefined || last.kind !== "item.escalate" || last.actor !== "kernel")
        return false;
      const detail = decodeDetail(last.detail_json);
      if (
        detail === null ||
        detail.kind !== "allow" ||
        typeof detail.error !== "string" ||
        !detail.error.startsWith("Hard stop:") ||
        detail.question !== item.question
      )
        return false;
      const answers = yield* sql<{ detail_json: string | null }>`
        SELECT detail_json FROM director_events
        WHERE item_id = ${item.id} AND kind = 'item.answered'`;
      if (answers.some((row) => decodeDetail(row.detail_json)?.decision === "cancel")) return false;
      const sourceKey = (yield* readSourceKeys([item.id])).get(item.id) ?? null;
      const stillStops = itemStopCheck({ ...item, sourceKey }) !== null;
      // A stop the wording still trips is withdrawn only by a clear second read of this text
      // under the item's current active standing rules.
      const activeRuleTexts =
        cleared !== undefined && cleared.verdict === "clear"
          ? activeStandingRuleTextsFor(yield* readStandingRules(), item.laneAgentId)
          : [];
      const readClears =
        cleared !== undefined &&
        cleared.verdict === "clear" &&
        cleared.textHash === stopTextHash(item, activeRuleTexts);
      if (stillStops && !readClears) return false;
      yield* writeItem(
        {
          ...item,
          state: "queued",
          question: null,
          questionKind: null,
          questionChoices: undefined,
          sourceClearedAt: null,
          handlingReason: undefined,
          holdReason: null,
          lastError: null,
          nextAttemptAt: null,
          leaseExpiresAt: null,
          updatedAt: at,
          revision: item.revision + 1,
        },
        item.revision,
      );
      yield* insertEvent(
        {
          kind: "item.stop_cleared",
          actor: "system",
          summary: stillStops
            ? `"${item.title}" (${item.id}) is back in the queue: the second read found it sends, buys and deletes nothing (${cleared?.reason ?? ""}), so its question to you was withdrawn.`
            : `"${item.title}" (${item.id}) is back in the queue: the stop check no longer matches its title and spec, so its question to you was withdrawn.`,
          itemId: item.id,
          initiativeId: item.initiativeId,
          laneAgentId: item.laneAgentId,
          detail: {
            withdrawnQuestion: item.question,
            error: detail.error,
            ...(stillStops ? { secondRead: cleared } : {}),
          },
        },
        at,
      );
      return true;
    });

  // A direct planner escalation can skip worker triage. Give routine engineering
  // questions one internal pass, never an approval or a worker dispatch.
  const routeRoutineQuestion = (item: KernelItem, at: string) =>
    Effect.gen(function* () {
      if (
        item.state !== "needs_owner" ||
        item.questionKind !== "run_again" ||
        !item.question ||
        item.origin !== "director" ||
        item.ownerAnswer != null ||
        item.ownerApprovedAt != null ||
        item.hardStopApprovedAt != null ||
        item.sourceClearedAt != null ||
        (item.triageCount ?? 0) > 0 ||
        (item.questionTimesAsked ?? 0) > 1 ||
        item.acceptance.some((a) => a.kind === "owner_approval" || a.kind === "screenshot")
      )
        return null;
      const review =
        item.jobKind === "review" &&
        item.model?.source === "guide" &&
        /^May (?:the )?Director (?:assign|use) local Qwen4 (?:to|for) (?:a one-time |an )independent (?:code )?review of [^?\n]+\?$/i.test(
          item.question,
        );
      const merge =
        item.jobKind === "build" &&
        /^Approve (?:squash-)?merging savagedigitalsolutions\/codewrench#\d+ [^?\n]+ (?:after|once) [^?\n]+green CI\?$/i.test(
          item.question,
        );
      if ((!review && !merge) || itemStopCheck(item) || itemHardStop(item.question)) return null;
      if (!(yield* readBoardRow).director_agent_id) return null;
      if (review) {
        const current = yield* itemModel("review", null, "system", item.laneAgentId);
        if (current?.selection.instanceId !== "local" || !/^qwen4-/i.test(current.selection.model))
          return null;
      }
      const next: KernelItem = {
        ...item,
        state: "queued",
        handlingReason: "director_triage",
        triageCount: 1,
        plannerRequestedAt: null,
        nextAttemptAt: null,
        leaseExpiresAt: null,
        holdReason: null,
        updatedAt: at,
        revision: item.revision + 1,
        lastError: review
          ? "Check the current PR head or commit and the live review guide. Refresh stale review targets and guide selections before assigning an independent reviewer. Never transfer a prior review."
          : "Check for an existing conflict repair on this PR. Coordinate one repair, recheck the current head and independent review, then follow scripts/thread finish. Preserve every owner hard stop.",
      };
      yield* writeItem(next, item.revision);
      yield* insertEvent(
        {
          kind: "item.delegated",
          actor: "system",
          itemId: item.id,
          initiativeId: item.initiativeId,
          laneAgentId: item.laneAgentId,
          summary: `Returned "${item.title}" to Director for internal review.`,
          detail: { question: item.question, from: item.state },
        },
        at,
      );
      return next;
    });

  const clearStaleStops: DirectorStore["Service"]["clearStaleStops"] = Effect.gen(function* () {
    const candidates = yield* sql<{ id: string; revision: number }>`
      SELECT id, revision FROM director_items
      WHERE state = 'needs_owner' AND hard_stop_approved_at IS NULL
        AND (question_kind = 'allow' OR (question_kind = 'run_again' AND triage_count = 0
          AND (SELECT actor FROM director_events WHERE item_id = director_items.id
            AND kind IN ('item.escalate', 'item.escalated') ORDER BY sequence DESC LIMIT 1) = 'director'))
        AND owner_answer IS NULL
      ORDER BY created_at`;
    const cleared: DirectorItemId[] = [];
    for (const { id, revision } of candidates) {
      const done = yield* sql.withTransaction(
        Effect.gen(function* () {
          const at = iso(yield* nowMs);
          const item = yield* readItem(id);
          if (item.revision !== revision) return false;
          if (item.questionKind === "run_again")
            return (yield* routeRoutineQuestion(item, at)) !== null;
          return yield* clearStaleStop(item, at);
        }),
      );
      if (done) cleared.push(id as DirectorItemId);
    }
    if (cleared.length > 0) yield* notify;
    return cleared;
  }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const recordStopSecondRead: DirectorStore["Service"]["recordStopSecondRead"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const at = iso(yield* nowMs);
          const item = yield* readItem(input.itemId);
          const rules = yield* readStandingRules();
          const expectedHash = stopTextHash(
            item,
            activeStandingRuleTextsFor(rules, item.laneAgentId),
          );
          // The job or applicable standing rules changed while it was read: the read no longer covers it.
          if (input.read.textHash !== expectedHash) return false;
          // A read that kept the stop is final for that exact wording and standing rules.
          // If the item is edited or standing rules change (new textHash), a fresh read may record.
          if (
            item.stopSecondRead?.verdict === "stop" &&
            item.stopSecondRead.textHash === input.read.textHash
          )
            return false;
          const rows = yield* sql`UPDATE director_items SET
              stop_second_read_json = ${encodeSecondRead(input.read)},
              updated_at = ${at}, revision = revision + 1
            WHERE id = ${item.id} AND revision = ${item.revision} RETURNING id`;
          if (rows.length !== 1) return yield* failure("conflict");
          const read = input.read;
          yield* insertEvent(
            {
              kind: "item.stop_second_read",
              actor: "kernel",
              summary:
                read.verdict === "clear"
                  ? `The stop check flagged "${item.title}" (${read.rule.replaceAll("_", " ")}: "${read.evidence}"); the second read cleared it to run: ${read.reason}`
                  : `The stop check flagged "${item.title}" (${read.rule.replaceAll("_", " ")}: "${read.evidence}"); the second read kept the stop, so it waits for you: ${read.reason}`,
              itemId: item.id,
              initiativeId: item.initiativeId,
              laneAgentId: item.laneAgentId,
              detail: read,
            },
            at,
          );
          if (read.verdict === "clear")
            yield* clearStaleStop(
              { ...item, revision: item.revision + 1, updatedAt: at, stopSecondRead: read },
              at,
              read,
            );
          return true;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        Effect.tap(() => notify),
      );

  const createDraft: DirectorStore["Service"]["createDraft"] = (request, laneAgentId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const at = iso(yield* nowMs);
          yield* validAgent(laneAgentId);
          const id = (yield* randomId("item")) as DirectorItemId;
          const title = draftTitle(request);
          const question = draftQuestion(request);
          const model = yield* itemModel("copy", null, "voice", laneAgentId);
          yield* sql`INSERT INTO director_items ${sql.insert({
            id,
            title,
            spec: draftSpec(request),
            acceptance_json: encodeAcceptance([
              { kind: "owner_approval", target: "The draft is written and saved unsent" },
            ]),
            lane_agent_id: laneAgentId,
            state: "queued",
            priority: "normal",
            origin: actorOrigin("voice"),
            max_attempts: 3,
            depends_on_json: encodeDependsOn([]),
            expected_minutes: defaultExpectedMinutes("copy"),
            job_kind: "copy",
            model_json: model === null ? null : encodeItemModel(model),
            created_at: at,
            updated_at: at,
          })}`;
          const item = yield* readItem(id);
          yield* writeItem(
            {
              ...item,
              ...askRecord(item, question, at),
              state: "needs_owner",
              question,
              questionKind: "allow",
              questionChoices: [],
              revision: item.revision + 1,
            },
            item.revision,
          );
          yield* insertEvent(
            {
              kind: "item.created",
              actor: "voice",
              summary: `Asked for on a call: "${title}". It waits for your approval on screen.`,
              itemId: id,
              initiativeId: null,
              laneAgentId,
            },
            at,
          );
          return id;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        Effect.tap(() => notify),
      );

  const inspectItem: DirectorStore["Service"]["inspectItem"] = (itemId) =>
    Effect.gen(function* () {
      const item = yield* readItem(itemId);
      const sourceKeys = yield* readSourceKeys([item.id]);
      const fullItem: KernelItem = { ...item, sourceKey: sourceKeys.get(item.id) ?? null };
      const initiatives = item.initiativeId === null ? [] : yield* readInitiatives(false);
      const initRow =
        item.initiativeId === null
          ? undefined
          : initiatives.find((candidate) => candidate.id === item.initiativeId);
      const initiative: DirectorInitiative | null =
        initRow === undefined
          ? null
          : {
              id: initRow.id as DirectorInitiativeId,
              title: initRow.title,
              detail: initRow.detail,
              priority: initRow.priority,
              status: initRow.status,
              budgetCapUsd: initRow.budget_cap_usd,
              deadline: initRow.deadline,
              goalId: initRow.goal_id,
              spentUsd: initRow.spent_usd,
              createdAt: initRow.created_at,
              updatedAt: initRow.updated_at,
            };
      const events = yield* sql<EventRow>`
        SELECT * FROM director_events
        WHERE item_id = ${item.id}
        ORDER BY sequence DESC LIMIT 20`;
      const standingRules = yield* readStandingRules();
      return {
        item: fullItem,
        initiative,
        recentEvents: events.map(toEvent),
        standingRules,
      };
    }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const escalate: DirectorStore["Service"]["escalate"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const at = iso(yield* nowMs);
          const item = yield* readItem(input.itemId);
          if (!(["queued", "verifying"] as const).includes(item.state as never))
            return yield* failure("invalid_state", `${item.id} is ${item.state}`);
          const question = input.question.slice(0, 2000);
          const recommendation = input.recommendation?.trim().slice(0, 1000) || null;
          const checkedSummary = input.checkedSummary?.trim().slice(0, 2000) || null;
          const next: KernelItem = {
            ...item,
            ...askRecord(item, question, at),
            state: "needs_owner",
            handlingReason: undefined,
            question,
            questionKind: input.kind,
            questionChoices: input.choices ?? [],
            directorRecommendation: recommendation,
            directorChecked: checkedSummary,
            leaseExpiresAt: null,
            holdReason: null,
            updatedAt: at,
            revision: item.revision + 1,
          };
          if (input.actor === "director" && item.state === "queued") {
            const routed = yield* routeRoutineQuestion({ ...next, revision: item.revision }, at);
            if (routed) return publicItem(routed);
          }
          yield* writeItem(next, item.revision);
          yield* insertEvent(
            {
              kind: "item.escalated",
              actor: input.actor,
              summary:
                repeatAsk(next) ??
                `"${item.title}" needs you: ${next.question}${recommendation ? ` (Recommendation: ${recommendation})` : ""}`,
              itemId: item.id,
              initiativeId: item.initiativeId,
              laneAgentId: item.laneAgentId,
              detail: {
                kind: input.kind,
                from: item.state,
                ...(recommendation ? { recommendation } : {}),
                ...(checkedSummary ? { checkedSummary } : {}),
                ...((next.questionTimesAsked ?? 1) > 1
                  ? { repeatOfAsk: next.questionTimesAsked }
                  : {}),
              },
            },
            at,
          );
          return publicItem(next);
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        Effect.tap(() => notify),
      );

  const workerReport: DirectorStore["Service"]["workerReport"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const item = yield* readItem(input.itemId);
          if (item.state !== "running")
            return yield* failure("invalid_state", `${item.id} is ${item.state}`);
          yield* insertEvent(
            {
              kind: "item.reported",
              actor: "worker",
              summary: `${item.laneAgentId ?? "The worker"} on "${item.title}": ${input.summary}`,
              itemId: item.id,
              initiativeId: item.initiativeId,
              laneAgentId: item.laneAgentId,
              detail: { needsOwner: input.needsOwner, choices: input.choices ?? [] },
            },
            iso(yield* nowMs),
          );
          // Keep the run admitted until its terminal event records cost. The kernel surfaces
          // this question then, before checking evidence or admitting more work in its lane.
          if (input.needsOwner !== null)
            yield* writeItem(
              {
                ...item,
                question: input.needsOwner,
                questionKind: "run_again",
                questionChoices: input.choices ?? [],
                revision: item.revision + 1,
              },
              item.revision,
            );
          return publicItem(item);
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        // The committed event is item-scoped. Board state at commit does not
        // identify the submitting provider attempt or native tool invocation.
        Effect.tap((item) =>
          Effect.logInfo("director.review-tool", {
            stage: "item.reported",
            itemId: item.id,
            boardRunId: item.runId,
            boardAttempt: item.attempts,
            attemptId: null,
            toolUseId: null,
          }),
        ),
        Effect.tap(() => notify),
      );

  /**
   * An owner's limits on filing: requests into other lanes, and its own items per wake, with
   * `sweep` lookups counted apart from the rest.
   */
  const checkFiler = (
    filer: DirectorFiler,
    laneAgentId: string | null,
    jobKind: DirectorJobKind | null,
    now: number,
  ) =>
    Effect.gen(function* () {
      if (laneAgentId !== null && laneAgentId !== filer.agentId) {
        const open = yield* sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM director_items
          WHERE requested_by_agent_id = ${filer.agentId} AND state IN ${sql.in(OPEN_STATES)}`;
        if ((open[0]?.n ?? 0) >= DIRECTOR_MAX_OPEN_REQUESTS)
          return yield* failure(
            "fan_out_limit",
            `${filer.agentId} already has ${DIRECTOR_MAX_OPEN_REQUESTS} open requests in other departments' lanes. Wait for one to finish, or cancel one, before asking for more.`,
          );
        return { requestedBy: filer.agentId };
      }
      const sweep = jobKind === "sweep";
      const filed = yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM director_items
        WHERE created_by_thread_id = ${filer.threadId} AND lane_agent_id = ${filer.agentId}
          AND created_at >= ${iso(now - OWN_ITEMS_WINDOW_MS)}
          AND (job_kind IS 'sweep') = ${sweep ? 1 : 0}`;
      if (sweep && (filed[0]?.n ?? 0) >= DIRECTOR_MAX_SWEEPS_PER_WAKE)
        return yield* failure(
          "fan_out_limit",
          `This wake already filed ${DIRECTOR_MAX_SWEEPS_PER_WAKE} sweep lookups in ${filer.agentId}'s lane. File the rest on the next wake, or add the question to a lookup you already filed.`,
        );
      if (!sweep && (filed[0]?.n ?? 0) >= DIRECTOR_MAX_OWN_ITEMS_PER_WAKE)
        return yield* failure(
          "fan_out_limit",
          `This wake already filed ${DIRECTOR_MAX_OWN_ITEMS_PER_WAKE} items in ${filer.agentId}'s lane, not counting sweep lookups. File the rest on the next wake, or update an item you already filed.`,
        );
      return { requestedBy: null };
    });

  const command: DirectorStore["Service"]["command"] = (input, actor, filer, scoutSourceKey) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const at = iso(yield* nowMs);
          const owner = actor === "owner" || actor === "voice";
          // An owner's changes name the owner: the timeline's actor says only "director".
          const event = (draft: Omit<DirectorEventDraft, "actor">) =>
            insertEvent(
              filer === undefined
                ? { ...draft, actor }
                : { ...draft, actor, detail: { ...draft.detail, byAgentId: filer.agentId } },
              at,
            );
          let initiativeId: DirectorInitiativeId | null = null;
          let itemId: DirectorItemId | null = null;
          let ruleId: DirectorStandingRuleId | undefined = undefined;
          let message: string | undefined = undefined;
          let warning: string | undefined = undefined;
          const updateItem = (
            id: DirectorItemId,
            allowed: ReadonlyArray<DirectorItemState>,
            change: (item: KernelItem) => Partial<KernelItem>,
          ) =>
            Effect.gen(function* () {
              const item = yield* readItem(id);
              if (!allowed.includes(item.state))
                return yield* failure("invalid_state", `${id} is ${item.state}`);
              const next = { ...item, ...change(item), updatedAt: at, revision: item.revision + 1 };
              yield* writeItem(next, item.revision);
              itemId = id;
              return { before: item, after: next };
            });
          const requeue = (item: KernelItem): Partial<KernelItem> => ({
            state: "queued",
            attempts: 0,
            nextAttemptAt: null,
            holdReason: null,
            question: null,
            questionKind: null,
            runId: null,
            leaseExpiresAt: null,
            startedAt: null,
            ownerApprovedAt: at,
            plannerRequestedAt: null,
            handlingReason: undefined,
            lastError: null,
            triageCount: 0,
            directorRecommendation: null,
            directorChecked: null,
            // Attempts start over, so the next run ids must differ from the earlier ones.
            runAgains: (item.runAgains ?? 0) + 1,
          });
          const cancel = (item: KernelItem): Partial<KernelItem> => ({
            handlingReason: undefined,
            state: item.attempts > 0 && item.state === "needs_owner" ? "failed" : "cancelled",
            leaseExpiresAt: null,
            question: null,
            questionKind: null,
            questionChoices: undefined,
            triageCount: 0,
            directorRecommendation: null,
            directorChecked: null,
          });

          switch (input._tag) {
            case "initiative.create": {
              // The same request from Today's box and the Director's conversation is one outcome.
              const fingerprint = outcomeFingerprint(input.title, input.detail);
              const recent = yield* sql<{ id: string; title: string; detail: string }>`
                SELECT id, title, detail FROM director_initiatives
                WHERE status IN ('active', 'paused')
                  AND created_at >= ${iso(Date.parse(at) - OUTCOME_DUPLICATE_WINDOW_MS)}
                ORDER BY created_at DESC`;
              const same = recent.find(
                (row) => outcomeFingerprint(row.title, row.detail) === fingerprint,
              );
              if (same !== undefined) {
                initiativeId = same.id as DirectorInitiativeId;
                break;
              }
              const id = (yield* randomId("init")) as DirectorInitiativeId;
              yield* sql`INSERT INTO director_initiatives ${sql.insert({
                id,
                title: input.title,
                detail: input.detail ?? "",
                priority: input.priority ?? "normal",
                status: "active",
                budget_cap_usd: input.budgetCapUsd ?? null,
                deadline: input.deadline ?? null,
                goal_id: input.goalId ?? null,
                created_at: at,
                updated_at: at,
              })}`;
              initiativeId = id;
              yield* event({
                kind: "initiative.created",
                summary: `New outcome: "${input.title}".`,
                initiativeId: id,
              });
              break;
            }
            case "initiative.update": {
              const rows = yield* sql<{ title: string; status: string }>`
                SELECT title, status FROM director_initiatives WHERE id = ${input.initiativeId}`;
              const current = rows[0];
              if (!current) return yield* failure("not_found", input.initiativeId);
              yield* sql`UPDATE director_initiatives SET
                  title = COALESCE(${input.title ?? null}, title),
                  detail = COALESCE(${input.detail ?? null}, detail),
                  priority = COALESCE(${input.priority ?? null}, priority),
                  status = COALESCE(${input.status ?? null}, status),
                  budget_cap_usd = ${input.budgetCapUsd === undefined ? sql`budget_cap_usd` : input.budgetCapUsd},
                  deadline = ${input.deadline === undefined ? sql`deadline` : input.deadline},
                  updated_at = ${at}
                WHERE id = ${input.initiativeId}`;
              initiativeId = input.initiativeId;
              if (input.status === "cancelled") {
                const open = yield* sql<ItemRow>`SELECT * FROM director_items
                  WHERE initiative_id = ${input.initiativeId} AND state IN ${sql.in(OPEN_STATES)}`;
                for (const row of open) {
                  const item = toItem(row);
                  yield* writeItem(
                    { ...item, ...cancel(item), updatedAt: at, revision: item.revision + 1 },
                    item.revision,
                  );
                  yield* event({
                    kind: "item.cancelled",
                    summary: `Cancelled "${item.title}" with its outcome.`,
                    itemId: item.id,
                    initiativeId: input.initiativeId,
                    laneAgentId: item.laneAgentId,
                    detail:
                      item.runId === null ? null : { runId: item.runId, threadId: item.threadId },
                  });
                }
              }
              yield* event({
                kind: "initiative.updated",
                summary:
                  input.status !== undefined && input.status !== current.status
                    ? `Outcome "${input.title ?? current.title}" is now ${input.status}.`
                    : `Updated outcome "${input.title ?? current.title}".`,
                initiativeId: input.initiativeId,
              });
              break;
            }
            case "item.create": {
              yield* checkInitiative(input.initiativeId);
              if (input.parentItemId) yield* readItem(input.parentItemId);
              yield* checkAcceptance(input.acceptance);
              const dependsOn = [...new Set(input.dependsOn ?? [])];
              yield* validDependencies(null, dependsOn);
              if (input.laneAgentId) yield* validAgent(input.laneAgentId);
              const laneAgentId = input.laneAgentId ?? null;
              if (
                actor !== "owner" &&
                actor !== "voice" &&
                scoutSourceKey === undefined &&
                filer !== undefined &&
                input.jobKind === "review" &&
                dependsOn.length === 1 &&
                !isClaudeOnlyLane(filer.agentId) &&
                !isClaudeOnlyLane(laneAgentId)
              ) {
                const singleDep = dependsOn[0]!;
                const [depRow] = yield* sql<ItemRow>`
                  SELECT * FROM director_items WHERE id = ${singleDep}`;
                const depItem = depRow ? toItem(depRow) : null;
                const depSourceKey =
                  depItem && !isClaudeOnlyLane(depItem.laneAgentId)
                    ? ((yield* readSourceKeys([depItem.id])).get(depItem.id) ?? null)
                    : null;
                const candidateRows = yield* sql<ItemRow>`
                  SELECT * FROM director_items
                  WHERE job_kind = 'review'
                    AND state = 'queued'
                  ORDER BY created_at ASC, id ASC`;
                const existing = findOpenDuplicateCheck({
                  callerLaneAgentId: filer.agentId,
                  laneAgentId,
                  projectId: input.projectId ?? null,
                  initiativeId: input.initiativeId ?? null,
                  jobKind: input.jobKind ?? null,
                  title: input.title,
                  spec: input.spec,
                  dependsOn,
                  dependency: depItem ? { ...depItem, sourceKey: depSourceKey } : null,
                  candidates: candidateRows.map(toItem),
                });
                if (existing !== null) {
                  itemId = existing.id;
                  initiativeId = existing.initiativeId;
                  message = duplicateOpenCheckMessage(existing.id);
                  break;
                }
              }
              if (input.parentItemId) {
                const helpers = yield* sql<{ n: number }>`
                  SELECT COUNT(*) AS n FROM director_items WHERE parent_item_id = ${input.parentItemId}`;
                if ((helpers[0]?.n ?? 0) >= DIRECTOR_MAX_HELPERS_PER_ITEM)
                  return yield* failure("fan_out_limit", input.parentItemId);
              }
              const key = objectiveKey(input.acceptance);
              const same = key && (yield* existingObjective(key, owner));
              if (same) {
                if (scoutSourceKey !== undefined)
                  return yield* failure("invalid_state", `Already tracked by ${same.id}`);
                if (
                  filer &&
                  same.lane_agent_id !== filer.agentId &&
                  same.requested_by_agent_id !== filer.agentId
                )
                  return yield* failure(
                    "invalid_state",
                    "Another department already tracks this objective.",
                  );
                itemId = same.id as DirectorItemId;
                initiativeId = same.initiative_id as DirectorInitiativeId | null;
                break;
              }
              const requestedBy =
                filer === undefined
                  ? null
                  : (yield* checkFiler(
                      filer,
                      input.laneAgentId ?? null,
                      input.jobKind ?? null,
                      Date.parse(at),
                    )).requestedBy;
              yield* claudeOnlyModel(input.laneAgentId ?? null, input.model ?? null);
              // Read inside the insertion transaction, after the other filing gates.
              if (
                actor !== "owner" &&
                actor !== "voice" &&
                !isUrgentWork({
                  priority: input.priority ?? "normal",
                  sourceKey: actor === "system" ? (scoutSourceKey ?? null) : null,
                })
              ) {
                // director_items has one row per ID, regardless of repeated questions.
                const [open] = yield* sql<{ n: number }>`
                  SELECT COUNT(*) AS n FROM director_items WHERE state = 'needs_owner'`;
                if ((open?.n ?? 0) > INTAKE_QUESTION_LIMIT)
                  return yield* failure(
                    "invalid_state",
                    `Routine intake deferred. Wait until Owner has ${INTAKE_QUESTION_LIMIT} or fewer open questions before filing again`,
                  );
              }
              const id = (yield* randomId("item")) as DirectorItemId;
              const model = yield* itemModel(
                input.jobKind ?? null,
                input.model ?? null,
                actor,
                input.laneAgentId ?? null,
              );
              yield* sql`INSERT INTO director_items ${sql.insert({
                id,
                initiative_id: input.initiativeId ?? null,
                parent_item_id: input.parentItemId ?? null,
                project_id: input.projectId ?? null,
                title: input.title,
                spec: input.spec,
                acceptance_json: encodeAcceptance(input.acceptance ?? []),
                lane_agent_id: input.laneAgentId ?? null,
                state: "queued",
                priority: input.priority ?? "normal",
                origin: actor === "kernel" || actor === "system" ? "director" : actorOrigin(actor),
                max_attempts: input.maxAttempts ?? 3,
                depends_on_json: encodeDependsOn(dependsOn),
                expected_minutes:
                  input.expectedMinutes ?? defaultExpectedMinutes(input.jobKind ?? null),
                budget_cap_usd: input.budgetCapUsd ?? null,
                requested_by_agent_id: requestedBy,
                created_by_thread_id: filer?.threadId ?? null,
                job_kind: input.jobKind ?? null,
                model_json: model === null ? null : encodeItemModel(model),
                created_at: at,
                updated_at: at,
              })}`;
              const targetNumberResolution = resolveTargetNumber({
                targetNumber: input.targetNumber ?? null,
                spec: input.spec,
              });
              if (
                actor !== "owner" &&
                actor !== "voice" &&
                scoutSourceKey === undefined &&
                targetNumberResolution.warning !== null
              ) {
                warning = targetNumberResolution.warning;
              }
              const createdDetail: Record<string, unknown> = {
                ...(filer === undefined ? {} : { requestedBy, threadId: filer.threadId }),
                ...(targetNumberResolution.number === null
                  ? {}
                  : {
                      targetNumber: targetNumberResolution.number,
                      targetNumberSource: targetNumberResolution.source,
                    }),
              };
              itemId = id;
              initiativeId = input.initiativeId ?? null;
              yield* event({
                kind: "item.created",
                summary:
                  requestedBy === null
                    ? `New work: "${input.title}"${input.laneAgentId ? ` for ${input.laneAgentId}` : ""}.`
                    : `${requestedBy} asked ${input.laneAgentId} for "${input.title}".`,
                itemId: id,
                initiativeId,
                laneAgentId: input.laneAgentId ?? null,
                ...(Object.keys(createdDetail).length === 0 ? {} : { detail: createdDetail }),
              });
              break;
            }
            case "item.dispatch": {
              const item = yield* readItem(input.itemId);
              if (item.state !== "queued")
                return yield* failure("invalid_state", `${item.id} is ${item.state}`);
              itemId = item.id;
              yield* event({
                kind: "item.accepted",
                summary: `Owner said do "${item.title}".`,
                itemId: item.id,
                initiativeId: item.initiativeId,
                laneAgentId: item.laneAgentId,
              });
              break;
            }
            case "item.update": {
              const current = yield* readItem(input.itemId);
              if (
                isDraftItem(current) &&
                (input.title !== undefined ||
                  input.spec !== undefined ||
                  input.acceptance !== undefined)
              )
                return yield* failure(
                  "invalid_state",
                  "A draft message keeps the request it was approved for. Ask for a new draft instead.",
                );
              yield* checkAcceptance(input.acceptance);
              const key = objectiveKey(input.acceptance);
              if (key && key !== objectiveKey(current.acceptance)) {
                const same = yield* existingObjective(key, owner, current.id);
                if (same) return yield* failure("invalid_state", `Already tracked by ${same.id}`);
              }
              // Verifying work can have its evidence corrected (a line code cannot check would
              // otherwise hold it for good); the kernel then checks it again. Nothing else changes.
              if (current.state === "verifying") {
                const other = (
                  [
                    "title",
                    "spec",
                    "priority",
                    "dependsOn",
                    "expectedMinutes",
                    "maxAttempts",
                    "budgetCapUsd",
                    "jobKind",
                    "model",
                  ] as const
                ).filter((field) => input[field] !== undefined);
                if (input.acceptance === undefined || other.length > 0)
                  return yield* failure(
                    "invalid_state",
                    `${current.id} is verifying: only its acceptance can be corrected now${other.length > 0 ? `, not ${other.join(", ")}` : ""}`,
                  );
                const next = {
                  ...current,
                  acceptance: input.acceptance,
                  plannerRequestedAt: null,
                  lastProgressAt: at,
                  updatedAt: at,
                  revision: current.revision + 1,
                };
                yield* writeItem(next, current.revision);
                yield* sql`UPDATE director_items SET
                    acceptance_json = ${encodeAcceptance(next.acceptance)}
                  WHERE id = ${next.id}`;
                itemId = next.id;
                yield* event({
                  kind: "item.updated",
                  summary: `Corrected the evidence for "${next.title}"; it is checked again.`,
                  itemId: next.id,
                  initiativeId: next.initiativeId,
                  laneAgentId: next.laneAgentId,
                  detail: { acceptance: next.acceptance, from: current.acceptance },
                });
                break;
              }
              if (current.state !== "queued" && current.state !== "needs_owner")
                return yield* failure("invalid_state", `${current.id} is ${current.state}`);
              // A wake's sweep lookups are counted apart from its other items (checkFiler), so a
              // department may not turn one into the other once filed.
              if (
                filer !== undefined &&
                input.jobKind !== undefined &&
                (input.jobKind === "sweep") !== (current.jobKind === "sweep")
              )
                return yield* failure(
                  "fan_out_limit",
                  `${current.id} was filed ${current.jobKind === "sweep" ? "as a sweep lookup" : "as other work, not a sweep lookup"}, and the two are counted apart. Cancel it and file the work again as the kind it needs.`,
                );
              yield* claudeOnlyModel(current.laneAgentId, input.model ?? null);
              if (input.dependsOn !== undefined)
                yield* validDependencies(current.id, input.dependsOn);
              const dependsOn = input.dependsOn ? [...new Set(input.dependsOn)] : current.dependsOn;
              const jobKind =
                input.jobKind === undefined ? (current.jobKind ?? null) : input.jobKind;
              const jobChanged = jobKind !== (current.jobKind ?? null);
              const pin = current.model?.source === "pinned" ? current.model.selection : null;
              const pinChanged =
                input.model !== undefined &&
                (input.model === null || pin === null
                  ? input.model !== pin
                  : !modelSelectionsEqual(input.model, pin));
              // Replaying an unchanged update must not reset a parked item's retries.
              const requirementsChanged =
                (input.title !== undefined && input.title !== current.title) ||
                (input.spec !== undefined && input.spec !== current.spec) ||
                (input.acceptance !== undefined &&
                  encodeAcceptance(input.acceptance) !== encodeAcceptance(current.acceptance)) ||
                (input.dependsOn !== undefined &&
                  encodeDependsOn(dependsOn) !== encodeDependsOn(current.dependsOn));
              const refile =
                current.handlingReason && (requirementsChanged || pinChanged || jobChanged);
              const next = {
                ...current,
                ...(refile ? { ...requeue(current), ownerApprovedAt: null } : {}),
                ...(requirementsChanged ? { ownerApprovedAt: null } : {}),
                ...(requirementsChanged && current.questionKind === "confirm_done"
                  ? {
                      questionKind: "run_again" as const,
                      question: "The requirements changed. Should this item run again?",
                    }
                  : {}),
                title: input.title ?? current.title,
                spec: input.spec ?? current.spec,
                acceptance: input.acceptance ?? current.acceptance,
                priority: input.priority ?? current.priority,
                dependsOn,
                expectedMinutes: input.expectedMinutes ?? current.expectedMinutes,
                maxAttempts: input.maxAttempts ?? current.maxAttempts,
                budgetCapUsd:
                  input.budgetCapUsd === undefined ? current.budgetCapUsd : input.budgetCapUsd,
                // A changed item gets a fresh look: the planner may be asked about it again, and a
                // hard-stop approval covered the old wording only.
                plannerRequestedAt:
                  current.handlingReason && !refile ? current.plannerRequestedAt : null,
                hardStopApprovedAt:
                  input.title === undefined && input.spec === undefined
                    ? current.hardStopApprovedAt
                    : null,
                // An edit ends an ordinary hold, but an item still waiting on a provider usage hold
                // keeps saying so: the kernel then releases it once that hold no longer stops the
                // model it runs on, rather than reading a days-long wait as a backoff.
                holdReason: current.holdReason === "provider_limit" ? current.holdReason : null,
                updatedAt: at,
                revision: current.revision + 1,
              };
              // A new pin, or a new job kind on an item nobody pinned, is resolved again; a pin
              // stays as it was (with who chose it) until the model itself is changed or cleared.
              const keepModel = !pinChanged && (!jobChanged || pin !== null);
              const model = keepModel
                ? (current.model ?? null)
                : yield* itemModel(jobKind, input.model ?? null, actor, current.laneAgentId);
              yield* writeItem(next, current.revision);
              yield* sql`UPDATE director_items SET title = ${next.title}, spec = ${next.spec},
                  acceptance_json = ${encodeAcceptance(next.acceptance)}, priority = ${next.priority},
                  depends_on_json = ${encodeDependsOn(next.dependsOn)},
                  expected_minutes = ${next.expectedMinutes}, max_attempts = ${next.maxAttempts},
                  budget_cap_usd = ${next.budgetCapUsd}, job_kind = ${jobKind},
                  model_json = ${model === null ? null : encodeItemModel(model)}
                WHERE id = ${next.id}`;
              itemId = next.id;
              yield* event({
                kind: "item.updated",
                summary: `Updated "${next.title}".`,
                itemId: next.id,
                initiativeId: next.initiativeId,
                laneAgentId: next.laneAgentId,
              });
              // New wording the stop check no longer reads as a hard stop withdraws its question.
              if (input.title !== undefined || input.spec !== undefined)
                yield* clearStaleStop(next, at);
              break;
            }
            case "item.retry": {
              const current = yield* readItem(input.itemId);
              yield* checkInitiative(current.initiativeId);
              if (!owner && (current.state === "failed" || current.state === "cancelled"))
                return yield* failure("invalid_state", "Only Owner can restart closed work.");
              if (draftAwaitsApproval(current))
                return yield* failure(
                  "invalid_state",
                  current.state === "needs_owner"
                    ? "This draft starts only when its card is approved on screen."
                    : "This draft was never approved. Ask for a new draft instead.",
                );
              const key = objectiveKey(current.acceptance);
              const same = key && (yield* existingObjective(key, owner, current.id));
              if (same) return yield* failure("invalid_state", `Already tracked by ${same.id}`);
              const { after } = yield* updateItem(
                input.itemId,
                ["queued", "needs_owner", "failed", "cancelled"],
                requeue,
              );
              yield* event({
                kind: "item.retried",
                summary: `"${after.title}" will run again.`,
                itemId: after.id,
                initiativeId: after.initiativeId,
                laneAgentId: after.laneAgentId,
              });
              break;
            }
            case "item.cancel": {
              const target = yield* readItem(input.itemId);
              if (actor === "director") {
                if (!input.note?.trim())
                  return yield* failure(
                    "invalid_state",
                    "Closing an item as the Director requires an explicit note explaining why.",
                  );
                const rules = yield* readStandingRules();
                const sourceKeys = yield* readSourceKeys([target.id]);
                const targetWithKey = { ...target, sourceKey: sourceKeys.get(target.id) ?? null };
                const unapprovedHardStop =
                  target.questionKind === "allow" ||
                  (target.hardStopApprovedAt === null &&
                    itemStopCheck(targetWithKey) !== null &&
                    currentSecondRead(targetWithKey, rules)?.verdict !== "clear");
                const allowedForDirector =
                  target.state === "failed" ||
                  target.state === "queued" ||
                  (target.state === "needs_owner" && !unapprovedHardStop);
                if (!allowedForDirector)
                  return yield* failure(
                    "invalid_state",
                    unapprovedHardStop
                      ? "Hard-stop approvals must be decided by Owner and cannot be closed by the Director."
                      : `Director cannot close an item while it is ${target.state}.`,
                  );
              }
              const { before, after } = yield* updateItem(
                input.itemId,
                [...OPEN_STATES, "failed"],
                cancel,
              );
              yield* event({
                kind: "item.cancelled",
                summary: input.note
                  ? `Closed "${after.title}". ${input.note}`
                  : `Cancelled "${after.title}".`,
                itemId: after.id,
                initiativeId: after.initiativeId,
                laneAgentId: after.laneAgentId,
                detail:
                  before.runId === null ? null : { runId: before.runId, threadId: before.threadId },
              });
              break;
            }
            case "item.reassign": {
              if (input.handoffNote && input.laneAgentId === null)
                return yield* failure("invalid_agent", "A handoff note needs a receiving lane.");
              if (input.laneAgentId !== null) yield* validAgent(input.laneAgentId);
              const moved = yield* readItem(input.itemId);
              if (isDraftItem(moved) && input.handoffNote)
                return yield* failure(
                  "invalid_state",
                  "A draft message keeps the request it was approved for. Ask for a new draft instead.",
                );
              // Another agent may write it, but it goes on waiting for its own approval.
              const waits = draftAwaitsApproval(moved);
              const { after } = yield* updateItem(
                input.itemId,
                ["queued", "needs_owner"],
                (item) => ({
                  ...(item.handlingReason &&
                  input.laneAgentId !== null &&
                  (input.laneAgentId !== item.laneAgentId || input.handoffNote)
                    ? { ...requeue(item), ownerApprovedAt: null }
                    : {}),
                  laneAgentId: input.laneAgentId,
                  ...(input.handoffNote
                    ? {
                        spec: item.spec + "\n\nDepartment handoff:\n" + input.handoffNote,
                        hardStopApprovedAt: null,
                        ownerApprovedAt: null,
                        ...(item.questionKind === "confirm_done" || item.questionKind === "allow"
                          ? {
                              questionKind: "run_again" as const,
                              question:
                                "The requirements changed. Run this item with the handoff note? " +
                                input.handoffNote.slice(0, 1800),
                              questionChoices: [],
                              sourceClearedAt: null,
                            }
                          : {}),
                      }
                    : {}),
                  ...(actor === "owner" && !waits
                    ? item.state === "needs_owner"
                      ? requeue(item)
                      : { holdReason: null }
                    : {}),
                }),
              );
              if (input.handoffNote) {
                if (after.spec.length > 16000)
                  return yield* failure(
                    "invalid_state",
                    "The handoff exceeds the item spec limit.",
                  );
                yield* sql`UPDATE director_items SET spec = ${after.spec} WHERE id = ${after.id}`;
              }
              yield* event({
                kind: "item.reassigned",
                summary: `"${after.title}" is now ${input.laneAgentId === null ? "unassigned" : `with ${input.laneAgentId}`}.`,
                itemId: after.id,
                initiativeId: after.initiativeId,
                laneAgentId: input.laneAgentId,
              });
              break;
            }
            case "item.answer": {
              const item = yield* readItem(input.itemId);
              if (item.state !== "needs_owner")
                return yield* failure("invalid_state", `${item.id} is ${item.state}`);
              const kind = item.questionKind ?? "run_again";
              // Its problem went away: Owner may close it as handled, whatever was asked.
              const handled = input.decision === "approve" && item.sourceClearedAt != null;
              const valid =
                input.decision === "cancel" ||
                handled ||
                (input.decision === "retry" && kind !== "allow") ||
                (input.decision === "approve" && kind !== "run_again");
              if (!valid)
                return yield* failure("invalid_state", `${input.decision} does not answer ${kind}`);
              const note = input.note?.trim() || null;
              // "owner" is a tap on the web or the phone. A spoken note would reach the writer of a
              // draft as an instruction.
              if (
                (input.decision === "approve" && actor !== "owner" && draftAwaitsApproval(item)) ||
                (actor === "voice" &&
                  note !== null &&
                  input.decision !== "cancel" &&
                  isDraftItem(item))
              )
                return yield* failure("invalid_state", "Answer this draft on screen.");
              const answered = (change: Partial<KernelItem>): Partial<KernelItem> =>
                note === null || item.question === null
                  ? change
                  : {
                      ...change,
                      ownerAnswer: `Owner was asked: ${item.question}\nHe answered: ${note}`,
                      // He said something new, so the next question is a new ask.
                      askedQuestion: null,
                      questionTimesAsked: 0,
                      questionFirstAskedAt: null,
                    };
              const { after } = yield* updateItem(input.itemId, ["needs_owner"], (current) =>
                input.decision === "cancel"
                  ? cancel(current)
                  : handled || (input.decision === "approve" && kind === "confirm_done")
                    ? {
                        state: "done",
                        handlingReason: undefined,
                        question: null,
                        questionKind: null,
                        questionChoices: undefined,
                        triageCount: 0,
                        directorRecommendation: null,
                        directorChecked: null,
                        ownerApprovedAt: at,
                        lastError: null,
                      }
                    : kind === "allow"
                      ? // A hard stop's "go ahead" is not a "run it anyway" for anything else.
                        answered({
                          ...requeue(current),
                          ownerApprovedAt: current.ownerApprovedAt,
                          hardStopApprovedAt: at,
                        })
                      : answered(requeue(current)),
              );
              const rememberedRuleText = input.rememberRule?.trim() || null;
              let rememberedRuleId: DirectorStandingRuleId | null = null;
              if (rememberedRuleText !== null) {
                const scope: DirectorStandingRuleScope =
                  input.rememberRuleScope ?? (after.laneAgentId ? "lane" : "board");
                if (scope === "lane" && after.laneAgentId === null)
                  return yield* failure(
                    "invalid_agent",
                    "Lane-scoped standing rules require an assigned lane.",
                  );
                const ruleLaneAgentId = scope === "lane" ? after.laneAgentId : null;
                const newRuleId = (yield* randomId("rule")) as DirectorStandingRuleId;
                yield* sql`INSERT INTO director_standing_rules ${sql.insert({
                  id: newRuleId,
                  scope,
                  lane_agent_id: ruleLaneAgentId,
                  rule_text: rememberedRuleText,
                  source_item_id: after.id,
                  source_question: item.question,
                  created_by: "owner",
                  active: 1,
                  created_at: at,
                  updated_at: at,
                })}`;
                rememberedRuleId = newRuleId;
                ruleId = newRuleId;
                yield* event({
                  kind: "rule.created",
                  summary: `Saved ${scope === "board" ? "board-wide" : `${ruleLaneAgentId} lane`} standing rule from "${after.title}": ${rememberedRuleText}`,
                  itemId: after.id,
                  initiativeId: after.initiativeId,
                  laneAgentId: ruleLaneAgentId,
                  detail: {
                    ruleId: newRuleId,
                    scope,
                    laneAgentId: ruleLaneAgentId,
                    ruleText: rememberedRuleText,
                    sourceItemId: after.id,
                    createdBy: "owner",
                  },
                });
              }
              yield* event({
                kind: "item.answered",
                summary: `Owner answered "${after.title}": ${input.decision}${input.note ? ` (${input.note})` : ""}.`,
                itemId: after.id,
                initiativeId: after.initiativeId,
                laneAgentId: after.laneAgentId,
                detail: {
                  decision: input.decision,
                  kind,
                  note: input.note ?? null,
                  ...(rememberedRuleId !== null ? { ruleId: rememberedRuleId } : {}),
                },
              });
              // Suggest mode starts only what the owner said to do, and this is that.
              if (kind === "allow" && after.state === "queued" && isDraftItem(after))
                yield* event({
                  kind: "item.accepted",
                  summary: `Approved "${after.title}" on screen.`,
                  itemId: after.id,
                  initiativeId: after.initiativeId,
                  laneAgentId: after.laneAgentId,
                });
              break;
            }
            case "item.director_answer": {
              const item = yield* readItem(input.itemId);
              const decision = input.decision ?? "answer";
              const answer = input.answer.trim();
              const note = input.note?.trim() || null;
              if (answer.length === 0)
                return yield* failure("invalid_state", "Director answer cannot be empty.");
              const inTriage =
                item.state === "queued" &&
                (item.handlingReason === "director_triage" ||
                  item.handlingReason === "director_review");
              if (!inTriage && item.state !== "needs_owner")
                return yield* failure(
                  "invalid_state",
                  `${item.id} is ${item.state}${item.handlingReason ? ` (${item.handlingReason})` : ""}`,
                );
              const rules = yield* readStandingRules();
              const sourceKeys = yield* readSourceKeys([item.id]);
              const itemWithKey = { ...item, sourceKey: sourceKeys.get(item.id) ?? null };
              const unapprovedHardStop =
                item.questionKind === "allow" ||
                (item.hardStopApprovedAt === null &&
                  itemStopCheck(itemWithKey) !== null &&
                  currentSecondRead(itemWithKey, rules)?.verdict !== "clear");
              if (unapprovedHardStop)
                return yield* failure(
                  "invalid_state",
                  "Hard-stop approvals require Owner and cannot be answered by the Director.",
                );
              if (decision === "approve") {
                const requiresOwnerEvidence = item.acceptance.some(
                  (spec) => spec.kind === "owner_approval" || spec.kind === "screenshot",
                );
                if (requiresOwnerEvidence)
                  return yield* failure(
                    "invalid_state",
                    "Items requiring owner_approval or screenshot evidence must be approved by Owner.",
                  );
                const reviewable =
                  item.handlingReason === "director_review" ||
                  (item.state === "needs_owner" &&
                    (item.questionKind === "confirm_done" || item.sourceClearedAt != null));
                if (!reviewable)
                  return yield* failure(
                    "invalid_state",
                    "Director approve is only allowed on completion reviews (director_review or non-hard-stop confirm_done).",
                  );
              }
              const formattedAnswer =
                item.question !== null
                  ? `Worker asked: ${item.question}\nDirector answered: ${answer}${note ? `\nNote: ${note}` : ""}`
                  : `Director guidance: ${answer}${note ? `\nNote: ${note}` : ""}`;
              const { after } = yield* updateItem(
                input.itemId,
                ["queued", "needs_owner"],
                (current) =>
                  decision === "cancel"
                    ? {
                        ...cancel(current),
                        triageCount: 0,
                        directorRecommendation: null,
                        directorChecked: null,
                      }
                    : decision === "approve"
                      ? {
                          state: "done",
                          handlingReason: undefined,
                          question: null,
                          questionKind: null,
                          questionChoices: undefined,
                          lastError: null,
                          triageCount: 0,
                          directorRecommendation: null,
                          directorChecked: null,
                        }
                      : {
                          ...requeue(current),
                          // Never grant the owner's ownerApprovedAt or hardStopApprovedAt on a Director answer.
                          ownerApprovedAt: current.ownerApprovedAt,
                          hardStopApprovedAt: current.hardStopApprovedAt,
                          ownerAnswer: formattedAnswer,
                          askedQuestion: null,
                          questionTimesAsked: 0,
                          questionFirstAskedAt: null,
                        },
              );
              const verb =
                decision === "approve" ? "approved" : decision === "cancel" ? "closed" : "answered";
              yield* event({
                kind: "item.director_answered",
                summary: `Director ${verb} "${after.title}": ${answer}${note ? ` (${note})` : ""}`,
                itemId: after.id,
                initiativeId: after.initiativeId,
                laneAgentId: after.laneAgentId,
                detail: {
                  decision,
                  answer,
                  note,
                  question: item.question,
                },
              });
              break;
            }
            case "item.delegate_to_director": {
              const item = yield* readItem(input.itemId);
              if (item.state !== "needs_owner")
                return yield* failure("invalid_state", `${item.id} is ${item.state}`);
              const rules = yield* readStandingRules();
              const sourceKeys = yield* readSourceKeys([item.id]);
              const itemWithKey = { ...item, sourceKey: sourceKeys.get(item.id) ?? null };
              const unapprovedHardStop =
                item.questionKind === "allow" ||
                (item.hardStopApprovedAt === null &&
                  itemStopCheck(itemWithKey) !== null &&
                  currentSecondRead(itemWithKey, rules)?.verdict !== "clear");
              if (unapprovedHardStop)
                return yield* failure(
                  "invalid_state",
                  "Hard-stop approvals require Owner and cannot be delegated to the Director.",
                );
              const note = input.note?.trim() || null;
              const { after } = yield* updateItem(input.itemId, ["needs_owner"], (current) => ({
                state: "queued",
                handlingReason: "director_triage",
                plannerRequestedAt: null,
                holdReason: null,
                nextAttemptAt: null,
                leaseExpiresAt: null,
                triageCount: 0,
                directorRecommendation: null,
                directorChecked: null,
                lastError: note ? `Owner delegated this to you: ${note}` : current.lastError,
              }));
              yield* event({
                kind: "item.delegated",
                summary: `Delegated "${after.title}" to the Director${note ? `: ${note}` : ""}.`,
                itemId: after.id,
                initiativeId: after.initiativeId,
                laneAgentId: after.laneAgentId,
                detail: {
                  from: item.state,
                  question: item.question,
                  note,
                },
              });
              break;
            }
            case "lane.update": {
              yield* validAgent(input.agentId);
              yield* sql`INSERT INTO director_lanes (agent_id, updated_at) VALUES (${input.agentId}, ${at})
                ON CONFLICT (agent_id) DO NOTHING`;
              yield* sql`UPDATE director_lanes SET
                  max_concurrent = COALESCE(${input.maxConcurrent ?? null}, max_concurrent),
                  daily_cap_usd = ${input.dailyCapUsd === undefined ? sql`daily_cap_usd` : input.dailyCapUsd},
                  paused = ${input.paused === undefined ? sql`paused` : input.paused ? 1 : 0},
                  computer_id = ${input.computerId === undefined ? sql`computer_id` : input.computerId},
                  updated_at = ${at}
                WHERE agent_id = ${input.agentId}`;
              yield* event({
                kind: "lane.updated",
                summary:
                  input.paused === undefined
                    ? `Updated ${input.agentId}'s limits.`
                    : `${input.paused ? "Paused" : "Resumed"} ${input.agentId}.`,
                laneAgentId: input.agentId,
                detail: { ...input },
              });
              break;
            }
            case "board.update": {
              if (input.directorAgentId) yield* validAgent(input.directorAgentId);
              yield* sql`UPDATE director_board SET
                  director_agent_id = ${input.directorAgentId === undefined ? sql`director_agent_id` : input.directorAgentId},
                  global_concurrency = COALESCE(${input.globalConcurrency ?? null}, global_concurrency),
                  daily_budget_usd = ${input.dailyBudgetUsd === undefined ? sql`daily_budget_usd` : input.dailyBudgetUsd},
                  host_memory_admission_percent = COALESCE(${input.hostMemoryAdmissionPercent ?? null}, host_memory_admission_percent),
                  updated_at = ${at}
                WHERE id = 1`;
              yield* event({
                kind: "board.updated",
                summary:
                  input.directorAgentId === undefined
                    ? "Updated the Director's limits."
                    : input.directorAgentId === null
                      ? "No agent plans for the Director now."
                      : `${input.directorAgentId} now plans for the Director.`,
                detail: { ...input },
              });
              break;
            }
            case "external_inbox.answer": {
              const currentWaiting = yield* Ref.get(waitingOnYou);
              if (currentWaiting?.externalQuestions) {
                yield* Ref.set(waitingOnYou, {
                  ...currentWaiting,
                  externalQuestions: currentWaiting.externalQuestions.filter(
                    (q) => q.id !== input.questionId,
                  ),
                });
              }
              yield* event({
                kind: "external_inbox.answered",
                summary:
                  input.noReplyNeeded === true
                    ? "Marked Team Inbox's question as no reply needed."
                    : "Answered Team Inbox's question.",
                detail: {
                  questionId: input.questionId,
                  thisClientOnly: input.thisClientOnly === true,
                  ...(input.noReplyNeeded === true ? { noReplyNeeded: true } : {}),
                },
              });
              break;
            }
            case "rule.create": {
              const ruleText = input.ruleText.trim();
              if (!ruleText)
                return yield* failure("invalid_state", "Standing rule text cannot be empty.");
              const scope: DirectorStandingRuleScope =
                input.scope ?? (input.laneAgentId ? "lane" : "board");
              if (scope === "lane") {
                if (!input.laneAgentId)
                  return yield* failure(
                    "invalid_agent",
                    "Lane-scoped standing rules require laneAgentId.",
                  );
                yield* validAgent(input.laneAgentId);
              } else if (input.laneAgentId !== undefined && input.laneAgentId !== null) {
                return yield* failure(
                  "invalid_agent",
                  "Board-wide standing rules cannot set laneAgentId.",
                );
              }
              const laneAgentId = scope === "lane" ? (input.laneAgentId ?? null) : null;
              let sourceQuestion = input.sourceQuestion?.trim() || null;
              const sourceItemId = input.sourceItemId ?? null;
              if (sourceItemId !== null) {
                const sourceItem = yield* readItem(sourceItemId);
                if (sourceQuestion === null) sourceQuestion = sourceItem.question;
              }
              const createdBy: DirectorStandingRuleCreatedBy =
                actor === "owner" ? "owner" : "director";
              const id = (yield* randomId("rule")) as DirectorStandingRuleId;
              const category = input.category?.trim() || null;
              yield* sql`INSERT INTO director_standing_rules ${sql.insert({
                id,
                scope,
                lane_agent_id: laneAgentId,
                category,
                rule_text: ruleText,
                source_item_id: sourceItemId,
                source_question: sourceQuestion,
                created_by: createdBy,
                active: 1,
                created_at: at,
                updated_at: at,
              })}`;
              ruleId = id;
              yield* event({
                kind: "rule.created",
                summary: `Created ${scope === "board" ? "board-wide" : `${laneAgentId} lane`} standing rule: ${ruleText}`,
                itemId: sourceItemId,
                laneAgentId,
                detail: {
                  ruleId: id,
                  scope,
                  laneAgentId,
                  ruleText,
                  sourceItemId,
                  createdBy,
                },
              });
              break;
            }
            case "rule.update": {
              const current = yield* readStandingRule(input.ruleId);
              const nextRuleText =
                input.ruleText === undefined ? current.ruleText : input.ruleText.trim();
              if (!nextRuleText)
                return yield* failure("invalid_state", "Standing rule text cannot be empty.");
              const nextScope: DirectorStandingRuleScope = input.scope ?? current.scope;
              const nextLaneAgentId =
                input.laneAgentId === undefined
                  ? nextScope === "board"
                    ? null
                    : current.laneAgentId
                  : input.laneAgentId;
              if (nextScope === "lane") {
                if (!nextLaneAgentId)
                  return yield* failure(
                    "invalid_agent",
                    "Lane-scoped standing rules require laneAgentId.",
                  );
                yield* validAgent(nextLaneAgentId);
              } else if (nextLaneAgentId !== null) {
                return yield* failure(
                  "invalid_agent",
                  "Board-wide standing rules cannot set laneAgentId.",
                );
              }
              const nextCategory =
                input.category === undefined
                  ? current.category
                  : input.category === null
                    ? null
                    : input.category.trim() || null;
              const nextActive = input.active === undefined ? current.active : input.active;
              yield* sql`UPDATE director_standing_rules SET
                  scope = ${nextScope},
                  lane_agent_id = ${nextLaneAgentId},
                  category = ${nextCategory},
                  rule_text = ${nextRuleText},
                  active = ${nextActive ? 1 : 0},
                  updated_at = ${at}
                WHERE id = ${input.ruleId}`;
              ruleId = input.ruleId;
              yield* event({
                kind: "rule.updated",
                summary: `Updated standing rule ${input.ruleId}${nextActive ? "" : " (disabled)"}: ${nextRuleText}`,
                laneAgentId: nextLaneAgentId,
                detail: {
                  ruleId: input.ruleId,
                  scope: nextScope,
                  laneAgentId: nextLaneAgentId,
                  ruleText: nextRuleText,
                  active: nextActive,
                },
              });
              break;
            }
            case "rule.delete": {
              const current = yield* readStandingRule(input.ruleId);
              yield* sql`DELETE FROM director_standing_rules WHERE id = ${input.ruleId}`;
              ruleId = input.ruleId;
              yield* event({
                kind: "rule.deleted",
                summary: `Deleted standing rule ${input.ruleId}: ${current.ruleText}`,
                laneAgentId: current.laneAgentId,
                detail: {
                  ruleId: input.ruleId,
                  scope: current.scope,
                  laneAgentId: current.laneAgentId,
                },
              });
              break;
            }
            case "pause":
            case "resume": {
              const paused = input._tag === "pause";
              yield* sql`UPDATE director_board SET paused = ${paused ? 1 : 0}, updated_at = ${at} WHERE id = 1`;
              yield* event({
                kind: paused ? "board.paused" : "board.resumed",
                summary: paused
                  ? `Paused the Director${input._tag === "pause" && input.reason ? `: ${input.reason}` : ""}.`
                  : "Resumed the Director.",
              });
              break;
            }
          }
          return {
            initiativeId,
            itemId,
            ...(ruleId === undefined ? {} : { ruleId }),
            ...(message === undefined ? {} : { message }),
            ...(warning === undefined ? {} : { warning }),
          };
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        Effect.tap(() => notify),
        Effect.flatMap((ids) => Effect.map(board, (current) => ({ ...ids, board: current }))),
      );

  const eventsPage = (input: DirectorEventsPageInput) =>
    Effect.gen(function* () {
      const limit = input.limit ?? DEFAULT_EVENTS_PAGE;
      const rows = yield* sql<EventRow>`
        SELECT * FROM director_events WHERE 1 = 1
        ${input.beforeSequence === undefined ? sql`` : sql`AND sequence < ${input.beforeSequence}`}
        ${input.itemId === undefined ? sql`` : sql`AND item_id = ${input.itemId}`}
        ${input.initiativeId === undefined ? sql`` : sql`AND initiative_id = ${input.initiativeId}`}
        ${input.kindPrefix === undefined ? sql`` : sql`AND substr(kind, 1, ${input.kindPrefix.length}) = ${input.kindPrefix}`}
        ORDER BY sequence DESC LIMIT ${limit + 1}`;
      const events = rows.slice(0, limit).map(toEvent);
      return {
        events,
        nextBeforeSequence: rows.length > limit ? (events.at(-1)?.sequence ?? null) : null,
      } satisfies DirectorEventsPage;
    }).pipe(Effect.catchTag("SqlError", () => Effect.fail(storage())));

  const shadowSignatures = sql<{ detail_json: string | null }>`
    SELECT detail_json FROM director_events
    WHERE substr(kind, 1, 7) = 'shadow.' ORDER BY sequence DESC LIMIT ${SHADOW_MEMORY}`.pipe(
    Effect.map((rows) => {
      const latest = new Map<string, string>();
      for (const row of rows) {
        if (row.detail_json === null) continue;
        const decoded = decodeShadowDetail(row.detail_json);
        // Newest first: the first signature seen for a key is the current one.
        if (Option.isSome(decoded) && !latest.has(decoded.value.shadowKey))
          latest.set(decoded.value.shadowKey, decoded.value.shadowSignature);
      }
      return latest as ReadonlyMap<string, string>;
    }),
    Effect.catchTag("SqlError", () => Effect.fail(storage())),
  );

  const closeFromSource: DirectorStore["Service"]["closeFromSource"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const at = iso(yield* nowMs);
          const item = yield* readItem(input.itemId);
          if (item.state !== "queued" && item.state !== "needs_owner") return false;
          if (item.questionKind === "allow") return false;
          if (input.verifiedRevision !== undefined) {
            if (item.revision !== input.verifiedRevision || item.state !== "needs_owner")
              return false;
          } else if (
            item.attempts > 0 &&
            item.acceptance.some((spec) => spec.kind === "pr_merged")
          ) {
            // A PR disappearing from the stalled list is not evidence of a merge.
            return false;
          }
          // Owner answered and the work resumed: his answer is not undone by the scout.
          const resumed =
            item.ownerAnswer != null ||
            item.ownerApprovedAt !== null ||
            item.hardStopApprovedAt !== null;
          if (item.state === "queued" && resumed) return false;
          // Work that ran is done once its problem is gone; work that never ran (queued, or
          // stopped at a hard stop) was simply not needed.
          const state =
            (item.state === "needs_owner" || item.handlingReason) && item.attempts > 0
              ? "done"
              : "cancelled";
          const withdrawn = item.question;
          yield* writeItem(
            {
              ...item,
              state,
              handlingReason: undefined,
              lastError: state === "done" ? null : item.lastError,
              question: null,
              questionKind: null,
              leaseExpiresAt: null,
              holdReason: null,
              updatedAt: at,
              revision: item.revision + 1,
            },
            item.revision,
          );
          yield* insertEvent(
            {
              kind: "item.source_cleared",
              actor: "system",
              summary: `"${item.title}" ${state === "done" ? "is done" : "is no longer needed"}: ${input.reason}${withdrawn === null ? "" : " Its question to you was withdrawn."}`,
              itemId: item.id,
              initiativeId: item.initiativeId,
              laneAgentId: item.laneAgentId,
              detail: {
                from: item.state,
                to: state,
                ...(withdrawn === null ? {} : { withdrawnQuestion: withdrawn }),
              },
            },
            at,
          );
          return true;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
        Effect.tap((closed) => (closed ? notify : Effect.void)),
      );

  const changes = Stream.fromPubSub(changed);
  return DirectorStore.of({
    noteLiveRun: (id, runId, status) =>
      Effect.sync(() => {
        liveRuns.set(id, { runId, status });
      }),
    board,
    boardStream: Stream.concat(
      Stream.fromEffect(board),
      changes.pipe(Stream.mapEffect(() => board)),
    ),
    changes,
    command,
    chargeTurn,
    eventsPage,
    hasRestartRefund: (itemId) =>
      sql`SELECT 1 FROM director_events WHERE item_id = ${itemId} AND kind = 'item.requeue'
          AND actor = 'kernel' AND json_extract(detail_json, '$.reason') = 'restart_unstarted' LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
      ),
    appendEvent,
    kernelState,
    sourceKeys,
    applyActions,
    attachRun,
    shadowSignatures,
    inspectItem,
    escalate,
    workerEvidence: (itemId) =>
      readItem(itemId).pipe(
        Effect.map(({ state, acceptance, projectId, revision }) => ({
          state,
          acceptance,
          projectId,
          revision,
        })),
        Effect.catchTag("SqlError", () => Effect.fail(storage())),
      ),
    workerReport,
    closeFromSource,
    clearStaleStops,
    recordStopSecondRead,
    createDraft,
    setMode: (next) =>
      Ref.getAndSet(mode, next).pipe(
        Effect.flatMap((previous) => (previous === next ? Effect.void : notify)),
      ),
    // Scans run every few minutes; only a change is worth sending every client a new board.
    setWaitingOnYou: (next) =>
      Ref.getAndSet(waitingOnYou, next).pipe(
        Effect.flatMap((previous) =>
          previous !== null && sameWaiting(previous, next) ? Effect.void : notify,
        ),
      ),
    externalSiblingQuestionIds: (questionId) =>
      Ref.get(waitingOnYou).pipe(
        Effect.map((waiting) =>
          externalDismissSiblingIds(
            waiting?.externalQuestions?.find((question) => question.id === questionId),
          ),
        ),
      ),
  });
});

const sameWaiting = (a: DirectorWaitingOnYou, b: DirectorWaitingOnYou) =>
  JSON.stringify({ ...a, scannedAt: null }) === JSON.stringify({ ...b, scannedAt: null });

const actorOrigin = (actor: DirectorEventActor) =>
  actor === "owner"
    ? "owner"
    : actor === "voice"
      ? "voice"
      : actor === "worker"
        ? "worker"
        : "director";

const actionDetail = (
  action: DirectorAction,
  item: KernelItem | undefined,
): Record<string, unknown> | null => {
  switch (action.type) {
    case "dispatch":
      return { attempt: action.attempt, leaseExpiresAt: action.leaseExpiresAt };
    case "interrupt":
      return { runId: action.runId, reason: action.reason, ...action.watchdog };
    case "requeue":
      return {
        reason: action.reason,
        nextAttemptAt: action.nextAttemptAt,
        error: action.error,
        attempt: item?.attempts,
        runId: item?.runId,
        nextStep: action.providerLimit
          ? "Wait for provider capacity."
          : action.refundAttempt
            ? "Resume the unstarted attempt."
            : "Check the previous attempt before retrying.",
      };
    case "keep_waiting":
      return { note: action.note, detail: action.detail, leaseExpiresAt: action.leaseExpiresAt };
    case "escalate":
      return { question: action.question, kind: action.kind, error: action.error };
    case "park":
      return { reason: action.handoff.reason };
    case "hold":
    case "board_hold":
      return { reason: action.reason };
    case "planner":
      return action.handoff?.reason === "final_failure" && item
        ? {
            reason: action.reason,
            attempt: item.attempts,
            runId: item.runId,
            evidenceKinds: item.acceptance.map((spec) => spec.kind),
            nextStep:
              item.attempts >= 2
                ? DIAGNOSIS_STEP
                : "Inspect the failed attempt before revising the item.",
          }
        : { reason: action.reason };
    case "charge":
      return { usd: action.usd };
    case "complete":
      return { detail: action.detail };
    case "verify":
    case "renew":
      return null;
  }
};

export const layer = Layer.effect(DirectorStore, make);
