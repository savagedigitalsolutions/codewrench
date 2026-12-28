import { checkInOnlyRefersToItems } from "@t3tools/shared/calmInbox";
import {
  directorHandling,
  handlingLine,
  itemsNeedingYou,
  plainAsk,
} from "@t3tools/shared/director2Board";
import type {
  DirectorDeferredFinding,
  DirectorEvidenceSpec,
  DirectorWaitingPullRequest,
  DirectorWaitingExternalQuestion,
  DirectorBoard,
  DirectorItem,
  DirectorItemId,
  Director2Settings,
  DirectorPriority,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeOS from "node:os";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { computeDailySplit, type DailySplitItem, type LaneOrgInfo } from "./DirectorCheckFold.ts";
import { HEARTBEAT_MS, iso } from "./DirectorDecide.ts";
import { readDirectorDigest } from "./DirectorDigest.ts";
import * as DirectorDispatch from "./DirectorDispatch.ts";
import * as DirectorSessions from "./DirectorSessions.ts";
import * as DirectorStore from "./DirectorStore.ts";
import { INTAKE_QUESTION_LIMIT } from "./DirectorUrgency.ts";
import * as Evidence from "./Evidence.ts";
import {
  DEFAULT_SCOUT_CAPS,
  isOpenItemState,
  laneFor,
  scoutFindingJobKind,
  scoutRouteAgent,
  reconcileScout,
  recordOpened,
  type ScoutHeld,
  type ScoutItemView,
  type ScoutLedgerRow,
  type ScoutPlan,
  type ScoutRouteAgent,
  type ScoutScan,
  type ScoutSource,
} from "./ScoutReconcile.ts";
import {
  GOAL_REPLAN_COOLDOWN_MS,
  REVENUE_SUPPLY_COOLDOWN_MS,
  agentStateFindings,
  failureSpikeFindings,
  goalInitiatives,
  goalPlannerAsk,
  departmentsWithWaitingRevenue,
  goalsForRevenueSupply,
  goalsNeedingSteps,
  hasReadyRevenueItem,
  healthProbeFinding,
  isPrivateScoutGoal,
  leadProbeFinding,
  providerFindings,
  pullRequestFindings,
  pullRequestsWaitingOnOwner,
  revenueSupplyAsk,
  scheduleFindings,
  stoppedThreadFindings,
  type ScoutGoalView,
  type ScoutThreadView,
} from "./ScoutSources.ts";
import { triageExternalQuestions } from "./ExternalInboxTriage.ts";
import * as ScoutWorld from "./ScoutWorld.ts";

/**
 * The Director scout: on the kernel's heartbeat it reads what each switched-on source watches,
 * and files confirmed problems and their required reviews (`reconcileScout`). The kernel
 * then runs that work within the board's limits, like any other item. With `scoutDryRun` on it
 * only writes what it would add or close to the timeline. Once a day it writes the digest.
 */
const BOARD_ITEM_REF_RE = /\bitem_[a-zA-Z0-9_-]+\b/g;

/**
 * Waiting items whose acceptance can be safely re-verified without running arbitrary shell
 * commands or bypassing the owner's explicit approval: every spec is a read-only check (`pr_merged`,
 * `file`, `url`) and either at least one spec is `pr_merged` (e.g. PR merged after escalation)
 * or the item is only waiting on `confirm_done`.
 */
const reconcilableWaitingAcceptance = (
  item: DirectorItem,
): ReadonlyArray<DirectorEvidenceSpec> | null => {
  if (
    item.state !== "needs_owner" ||
    item.questionKind === "allow" ||
    item.handlingReason ||
    item.acceptance.length === 0
  ) {
    return null;
  }
  const allReadOnly = item.acceptance.every(
    (spec) => spec.kind === "pr_merged" || spec.kind === "file" || spec.kind === "url",
  );
  if (!allReadOnly) return null;
  const hasPrMerged = item.acceptance.some((spec) => spec.kind === "pr_merged");
  if (!hasPrMerged && item.questionKind !== "confirm_done") return null;
  return item.acceptance;
};

export class DirectorScout extends Context.Service<
  DirectorScout,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** One scan of every source that is on; `force` ignores the sources' intervals. */
    readonly scan: (options?: { readonly force?: boolean }) => Effect.Effect<ScoutReport>;
  }
>()("t3/director/DirectorScout") {}

export interface ScoutReport {
  readonly mode: "off" | "dry_run" | "live";
  readonly scopes: ReadonlyArray<{
    readonly scope: string;
    readonly ok: boolean;
    readonly found: number;
    readonly error?: string;
  }>;
  /** Problems that got an item this scan (or would have, in the dry run). */
  readonly created: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly itemId: DirectorItemId | null;
  }>;
  readonly closed: ReadonlyArray<string>;
  readonly deferred: ReadonlyArray<string>;
  readonly held: ReadonlyArray<{ readonly key: string; readonly reason: ScoutHeld }>;
  readonly digest: boolean;
}

/** How often each part of a source is read. */
const INTERVAL_MS: Record<string, number> = {
  "threads:conversations": 10 * 60_000,
  "threads:pull-requests": 30 * 60_000,
  "threads:agent-state": 60 * 60_000,
  "health:failure-spike": 10 * 60_000,
  "health:schedules": 10 * 60_000,
  "health:providers": 10 * 60_000,
  "health:probes": 15 * 60_000,
  "leads:probes": 15 * 60_000,
  "goals:initiatives": 60 * 60_000,
  "externalInbox:questions": 60_000,
};

/** Cap on what one scout item may spend before it asks Owner to keep going. */
const ITEM_BUDGET_USD = 5;
const ITEM_MAX_ATTEMPTS = 2;
const digestZone = DateTime.zoneMakeNamedUnsafe("America/New_York");
/** Ledger rows for problems gone this long are dropped; the timeline keeps their story. */
const LEDGER_KEEP_MS = 30 * 24 * 60 * 60_000;
/** A queued item held unchanged this long no longer counts as its goal's open work. */
const HELD_ITEM_STALE_MS = 24 * 60 * 60_000;

const decodeGoalDetail = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ goalId: Schema.String, supplyFor: Schema.optional(Schema.String) }),
  ),
);

const dayStart = (now: number) => `${iso(now).slice(0, 10)}T00:00:00.000Z`;

const switches = (settings: Director2Settings): Record<ScoutSource, boolean> => ({
  threads: settings.scoutThreads,
  leads: settings.scoutLeads,
  health: settings.scoutHealth,
  goals: settings.scoutGoals,
});

interface LedgerDbRow {
  source_key: string;
  source: ScoutSource;
  scope: string;
  fingerprint: string;
  title: string;
  priority: DirectorPriority;
  item_id: string | null;
  review_item_id: string | null;
  item_fingerprint: string | null;
  initiative_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  seen_scans: number;
  missed_scans: number;
  cleared_at: string | null;
  opened_count: number;
  last_opened_at: string | null;
}

const fromDb = (row: LedgerDbRow): ScoutLedgerRow => ({
  key: row.source_key,
  source: row.source,
  scope: row.scope,
  fingerprint: row.fingerprint,
  title: row.title,
  priority: row.priority,
  itemId: row.item_id as DirectorItemId | null,
  reviewItemId: row.review_item_id as DirectorItemId | null,
  itemFingerprint: row.item_fingerprint,
  initiativeId: row.initiative_id,
  firstSeenAt: row.first_seen_at,
  lastSeenAt: row.last_seen_at,
  seenScans: row.seen_scans,
  missedScans: row.missed_scans,
  clearedAt: row.cleared_at,
  openedCount: row.opened_count,
  lastOpenedAt: row.last_opened_at,
});

/** Open questions named in the digest's summary; the detail lists up to 20. */
const DIGEST_QUESTIONS_LISTED = 5;

/** The plain-words digest: what was done, what is in hand, and what needs Owner. */
const composeDigest = (input: {
  readonly day: string;
  readonly board: DirectorBoard;
  readonly now: number;
  readonly dryRun: boolean;
  readonly deferred: number;
  readonly keepsComingBack: ReadonlyArray<string>;
  readonly pullRequestsWaitingOnOwner: number | null;
  readonly goals: ReadonlyArray<ScoutGoalView>;
  /** Titles of threads whose question the server closed unanswered in the last day. */
  readonly sessionLines: ReadonlyArray<string>;
  readonly autoClosed?: ReadonlyArray<string>;
  /** Owners the account rebalance moved (or would move, in its dry run) in the last day. */
  readonly accountMoves?: ReadonlyArray<string>;
  /** Previous Eastern calendar day (YYYY-MM-DD) covered by the daily split. */
  readonly splitDay?: string;
  /** All non-private items that became done during the previous Eastern calendar day. */
  readonly doneItemsPrevDay?: ReadonlyArray<DailySplitItem>;
  /** Agent lane org metadata for daily split bucketing. */
  readonly laneOrgs?: ReadonlyMap<string, LaneOrgInfo>;
}) => {
  const autoClosed = input.autoClosed ?? [];
  const accountMoves = input.accountMoves ?? [];
  const since = input.now - 24 * 60 * 60_000;
  const titles = (items: ReadonlyArray<DirectorItem>) => items.map((item) => item.title);
  const done = input.board.items.filter(
    (item) => item.state === "done" && Date.parse(item.updatedAt) >= since,
  );
  const doing = input.board.items.filter(
    (item) => !item.handlingReason && ["queued", "running", "verifying"].includes(item.state),
  );
  const needsYou = itemsNeedingYou(input.board);
  const handling = directorHandling(input.board);
  const goals = input.goals
    .filter((goal) => goal.status !== "done")
    .map((goal) => ({
      title: goal.title,
      status: goal.status,
      lastProgress: goal.lastCheckIn?.summary ?? null,
    }));
  const openQuestions = needsYou.slice(0, DIGEST_QUESTIONS_LISTED).map((item) => item.title);
  const moreQuestions = needsYou.length - openQuestions.length;
  const parts = [
    `Done ${done.length}, doing ${doing.length}, needs you ${needsYou.length}.`,
    ...(needsYou.length > 0
      ? [
          `Open questions (${needsYou.length}): ${openQuestions.join("; ")}${moreQuestions > 0 ? `; and ${moreQuestions} more` : ""}.`,
        ]
      : []),
    ...(input.pullRequestsWaitingOnOwner
      ? [
          `${input.pullRequestsWaitingOnOwner} pull request${input.pullRequestsWaitingOnOwner === 1 ? "" : "s"} wait on your answer.`,
        ]
      : []),
    ...(input.deferred > 0
      ? [`${input.deferred} more found, waiting for room within today's limits.`]
      : []),
    ...(input.keepsComingBack.length > 0
      ? [`${input.keepsComingBack.length} keep coming back after three tries; they need a look.`]
      : []),
    ...(input.sessionLines.length ? [`Session sweep: ${input.sessionLines.join("; ")}.`] : []),
    ...(autoClosed.length > 0
      ? [
          `Closed ${autoClosed.length} unanswered question${autoClosed.length === 1 ? "" : "s"}: ${autoClosed.slice(0, DIGEST_QUESTIONS_LISTED).join("; ")}${autoClosed.length > DIGEST_QUESTIONS_LISTED ? `; and ${autoClosed.length - DIGEST_QUESTIONS_LISTED} more` : ""}.`,
        ]
      : []),
    ...(accountMoves.length > 0
      ? [
          `Account rebalance: ${accountMoves.slice(0, DIGEST_QUESTIONS_LISTED).join(" ")}${accountMoves.length > DIGEST_QUESTIONS_LISTED ? ` And ${accountMoves.length - DIGEST_QUESTIONS_LISTED} more.` : ""}`,
        ]
      : []),
    ...(goals.length > 0 ? [`${goals.length} goal${goals.length === 1 ? "" : "s"} in hand.`] : []),
    ...(input.dryRun ? ["The scout is in its dry run: it lists what it would add."] : []),
  ];
  const splitItems: ReadonlyArray<DailySplitItem> =
    input.doneItemsPrevDay ??
    done.map((item) => ({
      title: item.title,
      spec: item.spec,
      laneAgentId: item.laneAgentId,
      jobKind: item.jobKind,
    }));
  const dailySplit = computeDailySplit(splitItems, input.laneOrgs ?? new Map());
  return {
    summary: [
      parts.join(" "),
      ...(dailySplit.total > 0 ? [dailySplit.line] : []),
      ...handling.map((item) => `${item.title} — ${handlingLine(item)}`),
    ].join("\n"),
    detail: {
      day: input.day,
      dailySplit: {
        ...(input.splitDay === undefined ? {} : { day: input.splitDay }),
        total: dailySplit.total,
        actualPct: dailySplit.actualPct,
        targetPct: dailySplit.targetPct,
        checks: dailySplit.checks,
        checkSharePct: dailySplit.checkSharePct,
      },
      done: titles(done).slice(0, 20),
      doing: titles(doing).slice(0, 20),
      handling: handling.map((item) => ({
        itemId: item.id,
        title: item.title,
        line: handlingLine(item),
      })),
      needsYouCount: needsYou.length,
      needsYou: needsYou
        .slice(0, 20)
        .map((item) => ({ itemId: item.id, title: item.title, question: plainAsk(item) })),
      spentTodayUsd: input.board.spentTodayUsd,
      deferred: input.deferred,
      keepsComingBack: input.keepsComingBack.slice(0, 20),
      pullRequestsWaitingOnOwner: input.pullRequestsWaitingOnOwner,
      goals,
      sessionSweep: input.sessionLines,
      autoClosedCount: autoClosed.length,
      autoClosed: autoClosed.slice(0, 20),
      accountMoves: accountMoves.slice(0, 20),
      dryRun: input.dryRun,
    },
  };
};

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService;
  const store = yield* DirectorStore.DirectorStore;
  const settings = yield* ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const world = yield* ScoutWorld.ScoutWorld;
  const dispatch = yield* DirectorDispatch.DirectorDispatch;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const evidence = yield* Effect.serviceOption(Evidence.Evidence);
  const agentGoals = yield* Effect.serviceOption(AgentGoals.AgentGoals);
  // Reply drafts are recorded under the server's state folder, where their check runs.
  const config = yield* Effect.serviceOption(ServerConfig);
  const stateDir = Option.isSome(config) ? config.value.stateDir : NodeOS.tmpdir();
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const lastScan = new Map<string, number>();
  // The dry run's own memory: what it found and "made", so it reports each problem once.
  const scanLock = yield* Semaphore.make(1);
  const dryLedger = new Map<string, ScoutLedgerRow>();
  const dryItems = new Map<DirectorItemId, ScoutItemView>();
  let dryCount = 0;
  // Facts the digest repeats from the latest scans.
  let lastDeferred: ReadonlyArray<DirectorDeferredFinding> = [];
  let keepsComingBack: ReadonlyArray<string> = [];
  let waitingOnOwner: ReadonlyArray<DirectorWaitingPullRequest> | null = null;
  /** Null until a read succeeds: "not read yet" must not look like "none open". */
  let externalQuestions: ReadonlyArray<DirectorWaitingExternalQuestion> | null = null;
  let lastGoals: ReadonlyArray<ScoutGoalView> = [];
  let warnedNoAgent = false;

  const due = (group: string, now: number, force: boolean) =>
    force || now - (lastScan.get(group) ?? 0) >= (INTERVAL_MS[group] ?? HEARTBEAT_MS);

  const failed = (source: ScoutSource, scope: string, error: string): ScoutScan => ({
    source,
    scope,
    ok: false,
    error,
  });

  /** One read: its views, or the scan saying why the scope could not be read. */
  const attempt = <A>(effect: Effect.Effect<A, ScoutWorld.ScoutReadError>) =>
    effect.pipe(Effect.result);

  const ownership = (board: DirectorBoard) =>
    Effect.gen(function* () {
      return ScoutWorld.scoutPrivacy(
        yield* agents.list,
        yield* ScoutWorld.scheduleBindings(sql),
        board,
      );
    });

  /** Reads every due part of every switched-on source. */
  const read = (on: Record<ScoutSource, boolean>, now: number, force: boolean) =>
    Effect.gen(function* () {
      const scans: ScoutScan[] = [];
      const mark = (group: string) => lastScan.set(group, now);
      const needThreads =
        (on.threads &&
          (due("threads:conversations", now, force) || due("threads:pull-requests", now, force))) ||
        (on.health && due("health:failure-spike", now, force));
      const privacy = yield* Effect.cached(
        store.board.pipe(
          Effect.flatMap(ownership),
          Effect.mapError(
            () => new ScoutWorld.ScoutReadError({ reason: "Could not verify ownership." }),
          ),
        ),
      );
      const threads = needThreads
        ? yield* attempt(
            Effect.zipWith(world.threads, privacy, (views, access) =>
              views.filter(access.visibleThread),
            ),
          )
        : Result.succeed<ReadonlyArray<ScoutThreadView>>([]);
      const fromThreads = (
        source: ScoutSource,
        scope: string,
        scanWith: (views: ReadonlyArray<ScoutThreadView>) => ScoutScan,
      ) =>
        Result.isFailure(threads)
          ? failed(source, scope, threads.failure.reason)
          : scanWith(threads.success);

      if (on.threads) {
        if (due("threads:conversations", now, force)) {
          mark("threads:conversations");
          scans.push(
            fromThreads("threads", "threads:conversations", (views) =>
              stoppedThreadFindings(
                views.filter((t) => t.createdBy === "system"),
                now,
              ),
            ),
          );
        }
        if (due("threads:pull-requests", now, force)) {
          mark("threads:pull-requests");
          if (Result.isFailure(threads))
            scans.push(failed("threads", "threads:pull-requests", threads.failure.reason));
          else {
            const prs = yield* attempt(world.pullRequests(threads.success, now));
            if (Result.isFailure(prs))
              scans.push(failed("threads", "threads:pull-requests", prs.failure.reason));
            else {
              waitingOnOwner = pullRequestsWaitingOnOwner(prs.success.views).map((pr) => ({
                repo: pr.repository,
                number: pr.number,
                title: pr.title,
                url: pr.url,
              }));
              // A delayed site review is still checked by the kernel. Do not start
              // another worker to finish it while the hold is in force.
              const actionable = prs.success.views.filter(
                (pr) => !pr.labels.some((label) => label.toLowerCase() === "held:impact-hold"),
              );
              scans.push(pullRequestFindings(actionable, now, prs.success.unreadable));
            }
          }
        }
        if (due("threads:agent-state", now, force)) {
          mark("threads:agent-state");
          const entries = yield* attempt(world.agentState);
          // An entry its own conversation keeps updating is never a day stale, so staleness is
          // the test of being left behind.
          scans.push(
            Result.isFailure(entries)
              ? failed("threads", "threads:agent-state", entries.failure.reason)
              : agentStateFindings(entries.success.entries, entries.success.seat, now),
          );
        }
      }

      if (on.health) {
        if (due("health:failure-spike", now, force)) {
          mark("health:failure-spike");
          scans.push(
            fromThreads("health", "health:failure-spike", (views) =>
              failureSpikeFindings(views, now),
            ),
          );
        }
        if (due("health:schedules", now, force)) {
          mark("health:schedules");
          const tasks = yield* attempt(
            Effect.zipWith(world.schedules, privacy, (views, access) =>
              views.filter(access.visibleSchedule),
            ),
          );
          scans.push(
            Result.isFailure(tasks)
              ? failed("health", "health:schedules", tasks.failure.reason)
              : scheduleFindings(tasks.success),
          );
        }
        if (due("health:providers", now, force)) {
          mark("health:providers");
          const providers = yield* attempt(world.providers);
          scans.push(
            Result.isFailure(providers)
              ? failed("health", "health:providers", providers.failure.reason)
              : providerFindings(providers.success),
          );
        }
        if (due("health:probes", now, force)) {
          mark("health:probes");
          for (const probe of yield* world.probes("health"))
            scans.push(
              probe.result.ok
                ? {
                    source: "health",
                    scope: `health:probe:${probe.name}`,
                    ok: true,
                    findings: probe.result.lines.map((line) =>
                      healthProbeFinding(probe.name, line),
                    ),
                  }
                : failed("health", `health:probe:${probe.name}`, probe.result.error),
            );
        }
      }

      if (on.leads && due("leads:probes", now, force)) {
        mark("leads:probes");
        for (const probe of yield* world.probes("leads"))
          scans.push(
            probe.result.ok
              ? {
                  source: "leads",
                  scope: `leads:probe:${probe.name}`,
                  ok: true,
                  findings: probe.result.lines.map((line) =>
                    leadProbeFinding(probe.name, line, stateDir, now),
                  ),
                }
              : failed("leads", `leads:probe:${probe.name}`, probe.result.error),
          );
      }
      return scans;
    });

  const readLedger = sql<LedgerDbRow>`SELECT * FROM director_scout_findings`.pipe(
    Effect.map((rows) => rows.map(fromDb)),
  );

  const writeLedger = (row: ScoutLedgerRow, at: string) =>
    sql`INSERT INTO director_scout_findings ${sql.insert({
      source_key: row.key,
      source: row.source,
      scope: row.scope,
      fingerprint: row.fingerprint,
      title: row.title.slice(0, 200),
      priority: row.priority,
      item_id: row.itemId,
      review_item_id: row.reviewItemId,
      item_fingerprint: row.itemFingerprint,
      initiative_id: row.initiativeId,
      first_seen_at: row.firstSeenAt,
      last_seen_at: row.lastSeenAt,
      seen_scans: row.seenScans,
      missed_scans: row.missedScans,
      cleared_at: row.clearedAt,
      opened_count: row.openedCount,
      last_opened_at: row.lastOpenedAt,
      updated_at: at,
    })}
    ON CONFLICT (source_key) DO UPDATE SET
      source = excluded.source, scope = excluded.scope, fingerprint = excluded.fingerprint,
      title = excluded.title, priority = excluded.priority, item_id = excluded.item_id,
      review_item_id = excluded.review_item_id, item_fingerprint = excluded.item_fingerprint, initiative_id = excluded.initiative_id,
      first_seen_at = excluded.first_seen_at, last_seen_at = excluded.last_seen_at,
      seen_scans = excluded.seen_scans, missed_scans = excluded.missed_scans,
      cleared_at = excluded.cleared_at, opened_count = excluded.opened_count,
      last_opened_at = excluded.last_opened_at, updated_at = excluded.updated_at`;

  /**
   * Waiting items whose problem is already gone: the scout cleared its source, or an older
   * server marked the item and kept the question. Closed on every scan, so work that came to
   * wait on Owner after its source cleared, and the backlog from before this rule, both end.
   */
  const clearedWaitingItems = sql<{ id: string; source_key: string | null }>`
    SELECT i.id, f.source_key FROM director_items i
    LEFT JOIN director_scout_findings f ON f.item_id = i.id
    WHERE i.state IN ('queued', 'needs_owner')
      AND (i.source_cleared_at IS NOT NULL OR f.cleared_at IS NOT NULL)
    UNION ALL
    SELECT r.id, f.source_key FROM director_scout_findings f
    JOIN director_items w ON w.id = f.item_id AND w.state = 'cancelled'
    JOIN director_items r ON r.id = f.review_item_id AND r.state IN ('queued', 'needs_owner')
    WHERE f.cleared_at IS NOT NULL`;

  const itemViews = (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed(new Map<DirectorItemId, ScoutItemView>())
      : sql<{ id: string; state: DirectorItem["state"]; updated_at: string; withdrawn: number }>`
          SELECT id, state, updated_at, state = 'cancelled' AND EXISTS (
            SELECT 1 FROM director_events WHERE item_id = i.id AND kind = 'item.source_cleared'
              AND at = i.updated_at
          ) AS withdrawn FROM director_items i WHERE id IN ${sql.in(ids)}`.pipe(
          Effect.map(
            (rows) =>
              new Map(
                rows.map((row) => [
                  row.id as DirectorItemId,
                  {
                    id: row.id as DirectorItemId,
                    state: row.state,
                    updatedAt: row.updated_at,
                    withdrawnBySource: row.withdrawn === 1,
                  },
                ]),
              ),
          ),
        );

  const createdToday = (now: number) =>
    sql<{ source: ScoutSource; n: number }>`
      SELECT source, SUM(n) AS n FROM (
        SELECT source, COUNT(*) + COUNT(review_item_id) AS n FROM director_scout_findings
        WHERE last_opened_at >= ${dayStart(now)} GROUP BY source
        UNION ALL
        SELECT 'threads', json_array_length(detail_json, '$.sessionSweep') FROM director_events
        WHERE kind = 'digest.daily' AND at >= ${dayStart(now)}
      ) GROUP BY source`.pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.source, row.n]))),
    );

  /** Department routes (`org.routes`); an unreadable team routes everything to the Director. */
  const routeAgents = agents.list.pipe(
    Effect.map((team) => team.map(scoutRouteAgent)),
    Effect.orElseSucceed((): ReadonlyArray<ScoutRouteAgent> => []),
  );

  /** The dry run: the same decisions on its own memory, written to the timeline only. */
  const dryRunPlan = (scans: ReadonlyArray<ScoutScan>, now: number, board: DirectorBoard) =>
    Effect.gen(function* () {
      const team = yield* routeAgents;
      const privacy = yield* ownership(board);
      const plan = reconcileScout({
        scans,
        openObjectives: board.items
          .filter((item) => isOpenItemState(item.state))
          .map((item) => item.acceptance),
        openQuestions: board.items.filter((item) => item.state === "needs_owner").length,
        ledger: [...dryLedger.values()].filter((row) => !privacy.privateSource(row.key)),
        items: dryItems,
        createdToday: new Map(),
        caps: DEFAULT_SCOUT_CAPS,
        now,
      });
      for (const row of plan.ledger) dryLedger.set(row.key, row);
      for (const { finding, row } of plan.create) {
        const id = `dry_${++dryCount}` as DirectorItemId;
        dryItems.set(id, { id, state: "queued", updatedAt: iso(now) });
        const reviewId = finding.review ? (`dry_${++dryCount}` as DirectorItemId) : null;
        if (reviewId)
          dryItems.set(reviewId, { id: reviewId, state: "queued", updatedAt: iso(now) });
        dryLedger.set(row.key, recordOpened(row, id, now, reviewId));
        yield* store.appendEvent({
          kind: "scout.would_create",
          actor: "system",
          summary: `Would add: "${finding.title}".`,
          detail: {
            key: finding.key,
            source: finding.source,
            scope: finding.scope,
            fingerprint: finding.fingerprint,
            priority: finding.priority,
            lane: laneFor(finding, team, board.directorAgentId),
            spec: finding.spec,
            acceptance: finding.acceptance,
            ...(finding.review ? { review: finding.review } : {}),
          },
        });
      }
      for (const { itemId, key } of plan.close) {
        dryItems.set(itemId, { id: itemId, state: "cancelled", updatedAt: iso(now) });
        yield* store.appendEvent({
          kind: "scout.would_close",
          actor: "system",
          summary: `Would close: "${dryLedger.get(key)?.title ?? key}" (the problem is gone).`,
          detail: { key },
        });
      }
      // In the dry run nothing really closes; the stand-in item ends when its problem clears.
      for (const row of plan.ledger)
        if (row.clearedAt !== null && row.itemId !== null) {
          for (const id of [row.itemId, row.reviewItemId]) {
            const item = id && dryItems.get(id);
            if (item && isOpenItemState(item.state))
              dryItems.set(item.id, { ...item, state: "done", updatedAt: iso(now) });
          }
        }
      return plan;
    });

  const livePlan = (scans: ReadonlyArray<ScoutScan>, now: number, board: DirectorBoard) =>
    Effect.gen(function* () {
      const at = iso(now);
      const privacy = yield* ownership(board);
      // Losing visibility is not evidence that an earlier finding has cleared.
      const ledger = (yield* readLedger).filter((row) => !privacy.privateSource(row.key));
      const ids = ledger.flatMap((row) =>
        [row.itemId, row.reviewItemId].filter((id) => id !== null),
      );
      const plan = reconcileScout({
        scans,
        openObjectives: board.items
          .filter((item) => isOpenItemState(item.state))
          .map((item) => item.acceptance),
        openQuestions: board.items.filter((item) => item.state === "needs_owner").length,
        ledger,
        items: yield* itemViews(ids),
        createdToday: yield* createdToday(now),
        caps: DEFAULT_SCOUT_CAPS,
        now,
      });
      // Close first, so an item made below is never closed by the same scan.
      for (const { itemId, key } of plan.close)
        yield* store
          .closeFromSource({
            itemId,
            reason: `the scout no longer finds it (${key}).`,
          })
          .pipe(Effect.ignore);
      yield* sql.withTransaction(
        Effect.forEach(plan.ledger, (row) => writeLedger(row, at), { discard: true }),
      );
      for (const row of yield* clearedWaitingItems.pipe(Effect.orElseSucceed(() => []))) {
        if (
          privacy.privateItem(row.id) ||
          (row.source_key && privacy.privateSource(row.source_key))
        )
          continue;
        yield* store
          .closeFromSource({
            itemId: row.id as DirectorItemId,
            reason: `the scout no longer finds it (${row.source_key ?? "an earlier scan"}).`,
          })
          .pipe(Effect.ignore);
      }
      if (Option.isSome(evidence)) {
        for (const item of board.items) {
          if (privacy.privateItem(item.id) || privacy.privateThread(item.threadId)) continue;
          const acceptance = reconcilableWaitingAcceptance(item);
          if (acceptance === null) continue;
          const result = yield* evidence.value
            .check({ acceptance, projectId: item.projectId })
            .pipe(Effect.option);
          if (Option.isSome(result) && result.value.verdict === "pass") {
            yield* store
              .closeFromSource({
                itemId: item.id,
                verifiedRevision: item.revision,
                reason: result.value.detail || "its acceptance evidence now passes.",
              })
              .pipe(Effect.ignore);
          }
        }
      }
      if (Option.isSome(agentGoals)) {
        const latestBoard = yield* store.board.pipe(Effect.orElseSucceed(() => board));
        const doneIds = new Set<string>(
          latestBoard.items.filter((item) => item.state === "done").map((item) => item.id),
        );
        if (doneIds.size > 0) {
          const pending = yield* agentGoals.value
            .listCheckIns({ status: "pending", needsOwner: true, limit: 100 })
            .pipe(Effect.orElseSucceed(() => ({ checkIns: [] })));
          for (const checkIn of pending.checkIns) {
            if (
              isClaudeOnlyLane(checkIn.agentId) ||
              privacy.privateGoal(checkIn.goalId) ||
              privacy.privateThread(checkIn.threadId)
            )
              continue;
            const text = checkIn.needsFromOwner ?? "";
            const refs = [...new Set(text.match(BOARD_ITEM_REF_RE) ?? [])];
            if (refs.length === 0) continue;
            if (
              !refs.every((ref) =>
                [...doneIds].some((id) => id.toLowerCase().startsWith(ref.toLowerCase())),
              )
            )
              continue;
            if (!checkInOnlyRefersToItems(text, doneIds)) continue;
            yield* agentGoals.value
              .reviewCheckIn({
                id: checkIn.id,
                action: "dismiss",
                note: "Auto-dismissed: referenced board items are already done.",
              })
              .pipe(Effect.ignore);
          }
        }
      }
      const created: Array<{ key: string; title: string; itemId: DirectorItemId | null }> = [];
      const team = yield* routeAgents;
      const unrouted = plan.create.filter(
        ({ finding }) => laneFor(finding, team, board.directorAgentId) === null,
      );
      if (unrouted.length > 0) {
        if (!warnedNoAgent)
          yield* store.appendEvent({
            kind: "scout.no_agent",
            actor: "system",
            summary:
              "The scout found work but the Director has no agent to do it. Choose the Director agent on the board.",
          });
        warnedNoAgent = true;
      } else warnedNoAgent = false;
      for (const { finding, row } of plan.create) {
        const lane = laneFor(finding, team, board.directorAgentId);
        // Without a lane it stays unfiled; the ledger does not know it either, so it comes back.
        if (lane === null) continue;
        // Commit the writer, its required reviewer and the deduplication record together.
        const itemId = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const defaults = {
                _tag: "item.create" as const,
                laneAgentId: lane,
                priority: finding.priority,
                maxAttempts: ITEM_MAX_ATTEMPTS,
                budgetCapUsd: ITEM_BUDGET_USD,
                ...(finding.projectId ? { projectId: finding.projectId } : {}),
              };
              const result = yield* store.command(
                {
                  ...defaults,
                  jobKind: scoutFindingJobKind(finding),
                  title: finding.title,
                  spec: finding.spec,
                  acceptance: [...finding.acceptance],
                  expectedMinutes: finding.expectedMinutes,
                },
                "system",
                undefined,
                finding.key,
              );
              const id = result.itemId!;
              const review = finding.review;
              const reviewId = review
                ? (yield* store.command(
                    {
                      ...defaults,
                      title: review.title,
                      spec: review.spec,
                      acceptance: [...review.acceptance],
                      expectedMinutes: review.expectedMinutes,
                      jobKind: "review",
                      dependsOn: [id],
                    },
                    "system",
                    undefined,
                    finding.key,
                  )).itemId!
                : null;
              yield* writeLedger(recordOpened(row, id, now, reviewId), at);
              yield* store.appendEvent({
                kind: "scout.found",
                actor: "system",
                summary: `Found: "${finding.title}".`,
                itemId: id,
                detail: {
                  key: finding.key,
                  source: finding.source,
                  fingerprint: finding.fingerprint,
                  opened: row.openedCount + 1,
                },
              });
              return id;
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Director scout could not add an item", Cause.pretty(cause)).pipe(
                Effect.as(null),
              ),
            ),
          );
        if (itemId !== null) created.push({ key: finding.key, title: finding.title, itemId });
      }
      // Problems long gone leave the ledger; their story stays on the timeline.
      yield* sql`DELETE FROM director_scout_findings
        WHERE cleared_at IS NOT NULL AND cleared_at < ${iso(now - LEDGER_KEEP_MS)}`;
      return { plan, created };
    });

  /** What the kernel checks before it starts each queued item, beyond the item itself. */
  const startFacts = Effect.gen(function* () {
    const rows = yield* sql<{
      id: string;
      approved: number;
      outcome: string;
      dependency: string | null;
    }>`
      SELECT i.id, i.owner_approved_at IS NOT NULL AS approved,
        coalesce(a.status, 'active') AS outcome,
        CASE WHEN d.value IS NULL THEN NULL ELSE coalesce(o.state, 'missing') END AS dependency
      FROM director_items i
      LEFT JOIN director_initiatives a ON a.id = i.initiative_id
      LEFT JOIN json_each(i.depends_on_json) d
      LEFT JOIN director_items o ON o.id = d.value
      WHERE i.state = 'queued'`;
    const facts = new Map<
      string,
      { approved: boolean; outcome: string; dependencies: Array<string> }
    >();
    for (const row of rows) {
      const item = facts.get(row.id) ?? {
        approved: row.approved === 1,
        outcome: row.outcome,
        dependencies: [],
      };
      if (row.dependency !== null) item.dependencies.push(row.dependency);
      facts.set(row.id, item);
    }
    return facts;
  });

  /** Each goal is one outcome on the board, in step with the goal; quiet goals get next steps. */
  const syncGoals = (board: DirectorBoard, dryRun: boolean, now: number) =>
    Effect.gen(function* () {
      const source = yield* world.goals;
      const privacy = ScoutWorld.scoutPrivacy(yield* agents.list);
      const goals = source.filter(
        (goal) => !isPrivateScoutGoal(goal) && !privacy.privateGoal(goal.id),
      );
      lastGoals = goals;
      const byGoal = new Map(
        board.initiatives.flatMap((initiative) =>
          initiative.goalId === null ? [] : [[initiative.goalId, initiative] as const],
        ),
      );
      const wanted = goalInitiatives(goals);
      // A hidden goal is still present. Never retire its existing outcome as deleted.
      const wantedIds = new Set(source.map((goal) => goal.id));
      for (const goal of wanted) {
        const initiative = byGoal.get(goal.goalId);
        if (initiative === undefined) {
          if (goal.status !== "active") continue;
          if (dryRun) {
            yield* store.appendEvent({
              kind: "scout.would_create",
              actor: "system",
              summary: `Would add the outcome "${goal.title}" for its goal.`,
              detail: { key: `goal:${goal.goalId}`, source: "goals" },
            });
            continue;
          }
          yield* store.command(
            {
              _tag: "initiative.create",
              title: goal.title,
              detail: goal.detail,
              goalId: goal.goalId,
            },
            "system",
          );
          continue;
        }
        const status = goal.status === "done" ? "done" : goal.status;
        if (initiative.status !== status && initiative.status !== "cancelled" && !dryRun)
          yield* store.command(
            { _tag: "initiative.update", initiativeId: initiative.id, status },
            "system",
          );
      }
      // A deleted goal ends its outcome.
      for (const [goalId, initiative] of byGoal)
        if (
          !privacy.privateGoal(goalId) &&
          !wantedIds.has(goalId) &&
          initiative.status === "active" &&
          !dryRun
        )
          yield* store.command(
            { _tag: "initiative.update", initiativeId: initiative.id, status: "done" },
            "system",
          );

      if (!dryRun && (board.paused || board.hold !== null)) return;
      // Proactive next-step replenishment on a 4-hour rolling cooldown for active goals with no
      // queued/running/verifying work. Items parked in `needs_owner` do not starve replenishment,
      // and a freshly created outcome counts as recently planned while its initial breakdown runs.
      const replanSinceMs = now - GOAL_REPLAN_COOLDOWN_MS;
      const replanSince = iso(replanSinceMs);
      const asked = yield* sql<{ detail_json: string | null }>`
        SELECT detail_json FROM director_events
        WHERE kind = 'scout.goal_planned' AND at >= ${replanSince}`;
      const askedRecently = new Set<string>();
      for (const row of asked) {
        const detail = row.detail_json === null ? Option.none() : decodeGoalDetail(row.detail_json);
        if (Option.isSome(detail)) askedRecently.add(detail.value.goalId);
      }
      for (const [goalId, initiative] of byGoal)
        if (Date.parse(initiative.createdAt) >= replanSinceMs) askedRecently.add(goalId);
      // A goal's open work is work that can still move it. Queued items under a paused outcome,
      // and queued items held unchanged for over a day, no longer keep the goal from new steps
      // (2026-12-20); they stay on the board for the Director to close or restart.
      const activeItems = new Map<string, number>();
      for (const item of board.items) {
        if (
          (item.state !== "queued" && item.state !== "running" && item.state !== "verifying") ||
          item.initiativeId === null
        )
          continue;
        const initiative = board.initiatives.find((i) => i.id === item.initiativeId);
        if (!initiative?.goalId) continue;
        if (
          item.state === "queued" &&
          (initiative.status === "paused" ||
            ((item.holdReason !== null || item.questionsHold === true) &&
              now - Date.parse(item.updatedAt) > HELD_ITEM_STALE_MS))
        )
          continue;
        activeItems.set(initiative.goalId, (activeItems.get(initiative.goalId) ?? 0) + 1);
      }
      // A saturated server can still be waiting for a slot after the cooldown.
      // Reconcile stranded retired-lane or completion-superseded queued planner
      // runs first, then preserve the unheld-superseded guard across planner
      // moves. Compare request times so a slow earlier turn finishing late
      // cannot mask a fresh ask.
      if (
        !dryRun &&
        board.directorAgentId !== null &&
        Object.hasOwn(dispatch, "reconcileSupersededPlannerRuns") &&
        dispatch.reconcileSupersededPlannerRuns !== undefined
      ) {
        yield* dispatch
          .reconcileSupersededPlannerRuns({ directorAgentId: board.directorAgentId })
          .pipe(Effect.ignore);
      }
      const pendingPlans = yield* sql<{
        message_id: string;
        requested_at: string;
        replaceable: number;
      }>`
        SELECT json_extract(payload_json, '$.userMessageId') AS message_id, requested_at,
          (status = 'queued' AND json_extract(payload_json, '$.admissionHoldReason') IS NULL) AS replaceable
        FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND thread_id GLOB 'director-planner:*'
          AND json_extract(payload_json, '$.userMessageId') GLOB 'director-planner:scout-goal:*'`;
      const queued = new Map<string, string>();
      let oldest = iso(now);
      for (const plan of pendingPlans) {
        const goalId = DirectorDispatch.plannerScoutGoalId(plan.message_id);
        if (goalId === null || askedRecently.has(goalId)) continue;
        if (!plan.replaceable || !plan.requested_at) askedRecently.add(goalId);
        else if (!/:\d+$/.test(plan.message_id)) {
          // Legacy daily-bucket (YYYY-MM-DD) unheld queued runs are never fresh asks from
          // current 4-hour bucket replanning; if reconciliation could not cancel them, do not
          // let them newly deadlock replanning.
          continue;
        } else {
          if (plan.requested_at < oldest) oldest = plan.requested_at;
          if (plan.requested_at > (queued.get(goalId) ?? "")) queued.set(goalId, plan.requested_at);
        }
      }
      if (queued.size > 0) {
        const completed = yield* sql<{ message_id: string; requested_at: string }>`
          SELECT json_extract(payload_json, '$.userMessageId') AS message_id, requested_at
          FROM orchestration_v2_projection_runs
          WHERE status = 'completed' AND requested_at > ${oldest}
            AND completed_at BETWEEN requested_at AND ${iso(now)}
            AND thread_id GLOB 'director-planner:*'
            AND json_extract(payload_json, '$.userMessageId') GLOB 'director-planner:scout-goal:*'`;
        for (const plan of completed) {
          const goalId = DirectorDispatch.plannerScoutGoalId(plan.message_id);
          if (goalId === null) continue;
          const pending = queued.get(goalId);
          if (pending !== undefined && plan.requested_at > pending) queued.delete(goalId);
        }
        for (const goalId of queued.keys()) askedRecently.add(goalId);
      }
      // With no revenue item ready, each sales department is asked for its next one, at most once
      // a day. The filing limits stay as they are, so nothing is asked while they would refuse it.
      // A goal with no open work gets the ordinary ask for its next steps instead.
      const plannable = goals.filter((goal) => byGoal.get(goal.id)?.status === "active");
      const quiet = new Set(goalsNeedingSteps(plannable, activeItems, askedRecently, now));
      const supply = new Set<string>();
      if (
        board.items.filter((item) => item.state === "needs_owner").length <=
          INTAKE_QUESTION_LIMIT &&
        !hasReadyRevenueItem(board, goals, yield* startFacts, now)
      ) {
        const rows = yield* sql<{ detail_json: string | null }>`
          SELECT detail_json FROM director_events
          WHERE kind = ${dryRun ? "scout.would_plan" : "scout.goal_planned"}
            AND at > ${iso(now - REVENUE_SUPPLY_COOLDOWN_MS)}`;
        const departments = new Set([
          ...departmentsWithWaitingRevenue(board, goals),
          ...[...quiet].map((goal) => goal.agentId),
        ]);
        for (const row of rows) {
          const detail =
            row.detail_json === null ? Option.none() : decodeGoalDetail(row.detail_json);
          if (Option.isSome(detail) && detail.value.supplyFor !== undefined)
            departments.add(detail.value.supplyFor);
        }
        const pausedLanes = new Set(board.lanes.filter((l) => l.paused).map((l) => l.agentId));
        for (const goal of goalsForRevenueSupply(plannable, pausedLanes, {
          goals: askedRecently,
          departments,
        }))
          supply.add(goal.id);
      }
      const replanBucket = Math.floor(now / GOAL_REPLAN_COOLDOWN_MS);
      for (const goal of plannable.filter((g) => quiet.has(g) || supply.has(g.id))) {
        const forRevenue = supply.has(goal.id);
        const detail = { goalId: goal.id, ...(forRevenue ? { supplyFor: goal.agentId } : {}) };
        const what = forRevenue ? "next revenue item" : "next steps";
        const initiative = byGoal.get(goal.id);
        if (initiative === undefined || initiative.status !== "active") continue;
        if (dryRun) {
          yield* store.appendEvent({
            kind: "scout.would_plan",
            actor: "system",
            summary: `Would ask the Director for the ${what} on "${goal.title}".`,
            initiativeId: initiative.id,
            detail,
          });
          continue;
        }
        if (board.directorAgentId === null) continue;
        const text = forRevenue
          ? revenueSupplyAsk(goal, initiative.id)
          : goalPlannerAsk(goal, initiative.id);
        if (text === null) continue;
        const sent = yield* dispatch
          .askPlanner({
            directorAgentId: board.directorAgentId,
            key: `scout-goal:${goal.id}:${replanBucket}`,
            text,
          })
          .pipe(Effect.orElseSucceed(() => false));
        if (sent)
          yield* store.appendEvent({
            kind: "scout.goal_planned",
            actor: "system",
            summary: `Asked the Director for the ${what} on "${goal.title}".`,
            initiativeId: initiative.id,
            detail,
          });
      }
    });

  const maybeDigest = (dryRun: boolean, now: number, scanned: number) =>
    Effect.gen(function* () {
      const eastern = DateTime.makeZonedUnsafe(now, { timeZone: digestZone });
      if (DateTime.toParts(eastern).hour < 7) return false;
      const day = DateTime.formatIsoDate(eastern);
      const todayStartEastern = DateTime.startOf(eastern, "day");
      const prevDayStartEastern = DateTime.startOf(
        DateTime.subtract(todayStartEastern, { days: 1 }),
        "day",
      );
      const splitDay = DateTime.formatIsoDate(prevDayStartEastern);
      const splitWindowStartUtc = DateTime.formatIso(DateTime.toUtc(prevDayStartEastern));
      const splitWindowEndUtc = DateTime.formatIso(DateTime.toUtc(todayStartEastern));
      // Use the wake date even when a late scan finishes writing after midnight.
      const written = yield* sql`
        SELECT 1 FROM director_events WHERE kind = 'digest.daily'
        AND at >= ${DateTime.formatIso(DateTime.startOf(eastern, "day"))}
        AND COALESCE(json_extract(detail_json, '$.day'), ${day}) = ${day} LIMIT 1`;
      if (written.length > 0) return false;
      const board = yield* store.board;
      const privacy = yield* ownership(board);
      // Questions the settlement sweep closed unanswered (StaleRequests.ts) in the last day.
      const autoClosed = yield* sql<{
        id: string;
        root: string | null;
        parent: string | null;
        title: string | null;
      }>`
        SELECT t.thread_id AS id, json_extract(t.payload_json, '$.lineage.rootThreadId') AS root,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
          json_extract(t.payload_json, '$.title') AS title
        FROM orchestration_v2_projection_runtime_requests r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE r.resolved_at >= ${iso(now - 24 * 60 * 60_000)}
          AND json_extract(r.payload_json, '$.closedReason') LIKE 'Closed: No Answer%'
        ORDER BY r.resolved_at`.pipe(
        Effect.map((rows) =>
          rows
            .filter(
              (row) =>
                !privacy.privateThread(row.id) &&
                !privacy.privateThread(row.root) &&
                !privacy.privateThread(row.parent),
            )
            .map((row) => row.title ?? "Untitled thread"),
        ),
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      );
      // Owners the account rebalance moved between accounts (AccountRebalance.ts).
      const accountMoves = yield* sql<{ lane_agent_id: string | null; summary: string }>`
        SELECT lane_agent_id, summary FROM director_events
        WHERE kind IN ('rebalance.moved', 'rebalance.would_move')
          AND at >= ${iso(now - 24 * 60 * 60_000)}
        ORDER BY sequence`.pipe(
        Effect.map((rows) =>
          rows.filter((row) => !isClaudeOnlyLane(row.lane_agent_id)).map((row) => row.summary),
        ),
        Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      );
      const current = yield* settings.getSettings;
      const ledger = yield* readLedger;
      // Legacy findings may have been filed in a different department.
      const privateSources = new Set(
        ledger.flatMap((row) =>
          privacy.privateSource(row.key) ? [row.itemId, row.reviewItemId] : [],
        ),
      );
      const open = new Set(ledger.flatMap((row) => [row.itemId, row.reviewItemId]));
      const room =
        DEFAULT_SCOUT_CAPS.open -
        board.items.filter(
          (i) => open.has(i.id) && isOpenItemState(i.state) && i.state !== "needs_owner",
        ).length;
      const today = (yield* createdToday(now)).get("threads") ?? 0;
      const limit = Math.min(
        room,
        DEFAULT_SCOUT_CAPS.perDay - today,
        DEFAULT_SCOUT_CAPS.perScan - scanned,
      );
      // The sweep takes its own snapshot and may resume work before returning titles.
      // A local layer prevents reuse of the unfiltered service from the server.
      const sessionLines = current.director2.scoutThreads
        ? yield* DirectorSessions.DirectorSessions.pipe(
            Effect.flatMap((sessions) =>
              sessions.sweep(
                board,
                now,
                limit,
                dryRun ||
                  current.director2.scoutDryRun ||
                  current.director2.sessionSweep.mode === "dry_run" ||
                  !current.director2.enabled ||
                  current.director2.shadow ||
                  board.paused ||
                  board.hold !== null,
                current.staleRequestExpireAfterDays,
              ),
            ),
            Effect.provide(DirectorSessions.layer, { local: true }),
            Effect.provideService(ThreadManagementService, {
              ...threadManagement,
              getShellSnapshot: (options) =>
                threadManagement.getShellSnapshot(options).pipe(
                  Effect.map((snapshot) => ({
                    ...snapshot,
                    threads: snapshot.threads.filter(privacy.visibleThread),
                  })),
                ),
            }),
            Effect.catch(() => Effect.succeed(["Session sweep unavailable"])),
          )
        : [];
      const laneOrgs = new Map<string, LaneOrgInfo>(
        (yield* agents.list.pipe(Effect.orElseSucceed(() => []))).map((agent) => [
          agent.profile.id,
          {
            key: agent.profile.id,
            department: agent.profile.org?.department ?? null,
          },
        ]),
      );
      const doneItemsPrevDay = yield* sql<{
        id: DirectorItemId;
        title: string;
        spec: string;
        lane_agent_id: string | null;
        requested_by_agent_id: string | null;
        thread_id: ThreadId | null;
        job_kind: DirectorItem["jobKind"];
      }>`
        SELECT i.id, i.title, i.spec, i.lane_agent_id, i.requested_by_agent_id, i.thread_id, i.job_kind
        FROM director_items i
        JOIN director_events e ON e.item_id = i.id
        WHERE i.state = 'done'
          AND (
            e.kind = 'item.complete'
            OR (e.kind = 'item.source_cleared' AND json_extract(e.detail_json, '$.to') = 'done')
            OR (e.kind = 'item.director_answered' AND json_extract(e.detail_json, '$.decision') = 'approve')
            OR (
              e.kind = 'item.answered'
              AND json_extract(e.detail_json, '$.decision') = 'approve'
              AND (
                json_extract(e.detail_json, '$.kind') = 'confirm_done'
                OR (i.source_cleared_at IS NOT NULL AND e.at >= i.source_cleared_at)
              )
            )
          )
        GROUP BY i.id
        HAVING MIN(e.at) >= ${splitWindowStartUtc} AND MIN(e.at) < ${splitWindowEndUtc}`.pipe(
        Effect.map((rows) =>
          rows
            .filter(
              (row) =>
                !privateSources.has(row.id) &&
                !privacy.privateItem(row.id) &&
                !privacy.privateThread(row.thread_id) &&
                !isClaudeOnlyLane(row.lane_agent_id) &&
                !isClaudeOnlyLane(row.requested_by_agent_id),
            )
            .map((row): DailySplitItem => ({
              title: row.title,
              spec: row.spec,
              laneAgentId: row.lane_agent_id,
              jobKind: row.job_kind,
            })),
        ),
        Effect.orElseSucceed(() => [] as ReadonlyArray<DailySplitItem>),
      );
      const supplement = yield* Effect.promise(() => readDirectorDigest(day, now));
      const digest = composeDigest({
        splitDay,
        doneItemsPrevDay,
        laneOrgs,
        day,
        sessionLines,
        accountMoves,
        autoClosed,
        board: {
          ...board,
          items: board.items.filter(
            (item) =>
              !privateSources.has(item.id) &&
              !privacy.privateItem(item.id) &&
              !privacy.privateThread(item.threadId),
          ),
        },
        now,
        dryRun,
        deferred: lastDeferred.length,
        keepsComingBack: keepsComingBack.filter((key) => !privacy.privateSource(key)),
        pullRequestsWaitingOnOwner: waitingOnOwner === null ? null : waitingOnOwner.length,
        goals: lastGoals.filter((goal) => !privacy.privateGoal(goal.id)),
      });
      yield* store.appendEvent({
        kind: "digest.daily",
        actor: "system",
        summary: supplement === null ? digest.summary : `${digest.summary}\n${supplement}`,
        detail: digest.detail,
      });
      return true;
    });

  const scan: DirectorScout["Service"]["scan"] = (options) =>
    Effect.gen(function* () {
      const current = (yield* settings.getSettings).director2;
      const on = switches(current);
      const off: ScoutReport = {
        mode: "off",
        scopes: [],
        created: [],
        closed: [],
        deferred: [],
        held: [],
        digest: false,
      };
      const directorOn = current.enabled || current.shadow;
      if (!directorOn || !Object.values(on).some(Boolean)) return off;
      const dryRun = current.scoutDryRun;
      if (!dryRun && dryLedger.size > 0) {
        dryLedger.clear();
        dryItems.clear();
      }
      const now = yield* nowMs;
      const force = options?.force === true;
      const scans = yield* read(on, now, force);
      const board = yield* store.board;
      let plan: ScoutPlan | null = null;
      let created: ReadonlyArray<{ key: string; title: string; itemId: DirectorItemId | null }> =
        [];
      if (scans.length > 0) {
        if (dryRun) {
          plan = yield* dryRunPlan(scans, now, board);
          created = plan.create.map(({ finding }) => ({
            key: finding.key,
            title: finding.title,
            itemId: null,
          }));
        } else {
          const result = yield* livePlan(scans, now, board);
          plan = result.plan;
          created = result.created;
        }
        const found = new Map(
          scans.flatMap((s) => (s.ok ? s.findings : [])).map((f) => [f.key, f]),
        );
        lastDeferred = plan.deferred.flatMap((key) => {
          const finding = found.get(key);
          return finding === undefined
            ? []
            : [{ title: finding.title, source: finding.source, priority: finding.priority }];
        });
        keepsComingBack = plan.held
          .filter((held) => held.reason === "keeps_coming_back")
          .map((held) => held.key);
      }
      if (on.goals && due("goals:initiatives", now, force)) {
        lastScan.set("goals:initiatives", now);
        yield* syncGoals(board, dryRun, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Director scout could not sync goals", Cause.pretty(cause)),
          ),
        );
      }
      if (world.externalQuestions && due("externalInbox:questions", now, force)) {
        lastScan.set("externalInbox:questions", now);
        const externalInbox = yield* attempt(world.externalQuestions);
        if (Result.isSuccess(externalInbox)) {
          externalQuestions = triageExternalQuestions(externalInbox.success);
        } else {
          yield* Effect.logWarning(
            `Director scout could not read Team Inbox questions: ${externalInbox.failure.reason}`,
          );
        }
      }
      yield* store.setWaitingOnYou({
        pullRequests: waitingOnOwner,
        ...(externalQuestions === null ? {} : { externalQuestions }),
        deferred: lastDeferred,
        caps: DEFAULT_SCOUT_CAPS,
        scannedAt: iso(now),
      });
      const digest = yield* maybeDigest(
        dryRun,
        now,
        plan?.create.filter((entry) => entry.finding.source === "threads").length ?? 0,
      );
      return {
        mode: dryRun ? "dry_run" : "live",
        scopes: scans.map((scanned) =>
          scanned.ok
            ? { scope: scanned.scope, ok: true, found: scanned.findings.length }
            : { scope: scanned.scope, ok: false, found: 0, error: scanned.error },
        ),
        created,
        closed: plan?.close.map((close) => close.key) ?? [],
        deferred: plan?.deferred ?? [],
        held: plan?.held ?? [],
        digest,
      } satisfies ScoutReport;
    }).pipe(
      scanLock.withPermits(1),
      // A failed scan is logged and the next heartbeat tries again; the scout never stops.
      Effect.catchCause((cause) =>
        Effect.logWarning("Director scout scan failed", Cause.pretty(cause)).pipe(
          Effect.as({
            mode: "off",
            scopes: [],
            created: [],
            closed: [],
            deferred: [],
            held: [],
            digest: false,
          } satisfies ScoutReport),
        ),
      ),
    );

  const start = Effect.gen(function* () {
    yield* forkParked(
      scan().pipe(
        Effect.delay("1 minute"),
        Effect.andThen(scan().pipe(Effect.repeat(Schedule.spaced(HEARTBEAT_MS)))),
        Effect.asVoid,
      ),
    );
  });

  return DirectorScout.of({ start, scan });
});

export const layer = Layer.effect(DirectorScout, make);
