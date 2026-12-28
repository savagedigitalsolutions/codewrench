/**
 * The Director scout's bookkeeping as a pure function: what it found this scan, against what it
 * found before, becomes the items to add, the items to close, and the ledger to keep.
 *
 * Rules it keeps (in plain words in docs/user/director.md, "The scout"):
 * - One problem, one item. A stable source key owns at most one open item.
 * - A problem counts after two sightings, and is gone after two scans without it, so a flaky
 *   source or a problem that fixes itself in minutes makes nothing.
 * - A source that could not be read says nothing: its problems are neither added nor closed.
 * - A problem that keeps coming back stops making items: after three in one run of it, or once
 *   Owner said not now (until it changes and three days pass). The digest reports it instead.
 * - New work is capped per scan, per day and in total, highest priority first.
 */
import type {
  DirectorEvidenceSpec,
  DirectorItemId,
  DirectorItemState,
  DirectorJobKind,
  DirectorPriority,
  ProjectId,
} from "@t3tools/contracts";

import { INTAKE_QUESTION_LIMIT, isUrgentWork } from "./DirectorUrgency.ts";
import { objectiveKey } from "./DirectorPolicy.ts";
import { iso } from "./DirectorDecide.ts";

export type ScoutSource = "threads" | "leads" | "health" | "goals";

/** One problem a source found. `key` is stable for the problem; `fingerprint` changes with it. */
export interface ScoutFinding {
  readonly key: string;
  readonly source: ScoutSource;
  /**
   * The part of a source that was read in one go. A scope that could not be read leaves its
   * problems as they were.
   */
  readonly scope: string;
  readonly fingerprint: string;
  readonly title: string;
  readonly spec: string;
  readonly acceptance: ReadonlyArray<DirectorEvidenceSpec>;
  readonly priority: DirectorPriority;
  readonly expectedMinutes: number;
  /** Optional explicit job kind; if omitted, `scoutFindingJobKind` derives it from the finding. */
  readonly jobKind?: DirectorJobKind;
  readonly review?: Pick<ScoutFinding, "title" | "spec" | "acceptance" | "expectedMinutes">;
  readonly projectId?: ProjectId | null;
  /** A project named by the source itself (an agent-state entry's project), for routing. */
  readonly project?: string;
}

/**
 * Resolves the job kind a Scout finding should be filed with so `ModelGuide` picks the run model
 * instead of falling back to an agent's local `helperModelSelection`.
 * - Explicit `finding.jobKind` wins when provided.
 * - Findings with a review step or from `"leads"` use `"copy"`.
 * - Goal findings from `"goals"` use `"planning"`.
 * - Operational/engineering findings from `"threads"`, `"health"`, or any other non-`"leads"`
 *   source default to `"build"`.
 */
export const scoutFindingJobKind = (finding: ScoutFinding): DirectorJobKind => {
  if (finding.jobKind) return finding.jobKind;
  if (finding.review || finding.source === "leads") return "copy";
  if (finding.source === "goals") return "planning";
  return "build";
};

/** The part of an agent that routing reads. */
export interface ScoutRouteAgent {
  readonly id: string;
  readonly archived: boolean;
  readonly routes: ReadonlyArray<string> | null;
}

/**
 * An agent as the router sees it. `archivedAt` is optional on a stored agent, and an agent saved
 * without it is live: only a set date archives it.
 */
export const scoutRouteAgent = (agent: {
  readonly profile: {
    readonly id: string;
    readonly org?: { readonly routes?: ReadonlyArray<string> | undefined } | undefined;
  };
  readonly archivedAt?: string | null | undefined;
}): ScoutRouteAgent => ({
  id: agent.profile.id,
  archived: agent.archivedAt != null,
  routes: agent.profile.org?.routes ?? null,
});

const routeSpecificity = (route: string, finding: ScoutFinding): number => {
  const value = route.trim();
  if (value.startsWith("project:")) {
    const project = value.slice("project:".length);
    if (project === "") return 0;
    return finding.projectId === project || finding.project === project ? 4 : 0;
  }
  if (value.startsWith("scope:")) {
    const scope = value.slice("scope:".length);
    if (scope.endsWith("*")) {
      const prefix = scope.slice(0, -1);
      return prefix !== "" && finding.scope.startsWith(prefix) ? 2 : 0;
    }
    return scope === finding.scope ? 3 : 0;
  }
  if (value.startsWith("source:")) return value.slice("source:".length) === finding.source ? 1 : 0;
  return 0;
};

/**
 * The lane a finding belongs in: the agent whose `org.routes` match it most specifically
 * (project, then exact scope, then scope prefix, then source; a tie goes to the lowest id), or
 * the Director when nothing matches. Archived agents and agents with no routes never match.
 */
export const laneFor = (
  finding: ScoutFinding,
  agents: ReadonlyArray<ScoutRouteAgent>,
  directorAgentId: string | null,
): string | null => {
  let best: { id: string; score: number } | null = null;
  for (const agent of agents) {
    if (agent.archived || agent.routes === null) continue;
    const score = Math.max(0, ...agent.routes.map((route) => routeSpecificity(route, finding)));
    if (score === 0) continue;
    if (best === null || score > best.score || (score === best.score && agent.id < best.id))
      best = { id: agent.id, score };
  }
  return best?.id ?? directorAgentId;
};

/** What one scope of a source returned: its findings, or that it could not be read. */
export type ScoutScan =
  | {
      readonly scope: string;
      readonly source: ScoutSource;
      readonly ok: true;
      readonly findings: ReadonlyArray<ScoutFinding>;
      /** Problems this read could not see either way; they stay as they were. */
      readonly unknownKeys?: ReadonlyArray<string>;
    }
  | {
      readonly scope: string;
      readonly source: ScoutSource;
      readonly ok: false;
      readonly error: string;
    };

export interface ScoutLedgerRow {
  readonly key: string;
  readonly source: ScoutSource;
  readonly scope: string;
  readonly fingerprint: string;
  readonly title: string;
  readonly priority: DirectorPriority;
  /** The latest item made for it. */
  readonly itemId: DirectorItemId | null;
  readonly reviewItemId: DirectorItemId | null;
  /** The fingerprint that item was made for. */
  readonly itemFingerprint: string | null;
  readonly initiativeId: string | null;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly seenScans: number;
  readonly missedScans: number;
  /** Set once the problem is gone; a sighting after that starts a new run of it. */
  readonly clearedAt: string | null;
  /** Items made in this run of the problem. */
  readonly openedCount: number;
  readonly lastOpenedAt: string | null;
}

export interface ScoutItemView {
  readonly id: DirectorItemId;
  readonly state: DirectorItemState;
  readonly updatedAt: string;
  readonly withdrawnBySource?: boolean;
}

export interface ScoutCaps {
  /** New items at most per source per scan. */
  readonly perScan: number;
  /** New items at most per source per day. */
  readonly perDay: number;
  /** Scout items at work (queued, running or verifying) at most, across sources. */
  readonly open: number;
}

export const DEFAULT_SCOUT_CAPS: ScoutCaps = { perScan: 2, perDay: 6, open: 4 };

const CONFIRM_SCANS = 2;
const CLEAR_AFTER_MISSED_SCANS = 2;
const MAX_OPENS_PER_RUN = 3;
/** A finished item whose problem is still there gets another try after this long. */
export const REOPEN_AFTER_DONE_MS = 6 * 60 * 60_000;
/** the owner's not now holds this long, and only gives way when the problem changed. */
export const REOPEN_AFTER_DISMISSED_MS = 3 * 24 * 60 * 60_000;

const OPEN: ReadonlySet<DirectorItemState> = new Set([
  "queued",
  "running",
  "verifying",
  "needs_owner",
]);
export const isOpenItemState = (state: DirectorItemState) => OPEN.has(state);

const PRIORITY_RANK: Record<DirectorPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export type ScoutHeld = "keeps_coming_back" | "not_now" | "waiting_cooldown";

export interface ScoutPlan {
  /** Every ledger row this scan changed or added, as it should be stored. */
  readonly ledger: ReadonlyArray<ScoutLedgerRow>;
  /** Problems that get a new item now, in priority order. */
  readonly create: ReadonlyArray<{ readonly finding: ScoutFinding; readonly row: ScoutLedgerRow }>;
  /** Items whose problem is gone and that have not started: close them. */
  readonly close: ReadonlyArray<{ readonly itemId: DirectorItemId; readonly key: string }>;
  /** Real problems left for later by a cap, highest priority first. */
  readonly deferred: ReadonlyArray<string>;
  /** Real problems that make no more items, and why. */
  readonly held: ReadonlyArray<{ readonly key: string; readonly reason: ScoutHeld }>;
}

export interface ScoutReconcileInput {
  readonly scans: ReadonlyArray<ScoutScan>;
  readonly ledger: ReadonlyArray<ScoutLedgerRow>;
  /** Items the ledger points at, open or finished; a missing one is long finished. */
  readonly items: ReadonlyMap<DirectorItemId, ScoutItemView>;
  /** Items the scout made today, per source. */
  readonly createdToday: ReadonlyMap<ScoutSource, number>;
  /** Includes work filed outside the scout, without charging it to the scout caps. */
  readonly openObjectives?: ReadonlyArray<ReadonlyArray<DirectorEvidenceSpec>>;
  readonly openQuestions?: number;
  readonly caps: ScoutCaps;
  readonly now: number;
}

type Eligibility = { readonly ok: true } | { readonly ok: false; readonly held: ScoutHeld | null };

/** Whether a problem seen again may get a new item now. */
const eligible = (
  row: ScoutLedgerRow,
  items: ReadonlyMap<DirectorItemId, ScoutItemView>,
  now: number,
): Eligibility => {
  if (row.seenScans < CONFIRM_SCANS) return { ok: false, held: null };
  const review = row.reviewItemId === null ? undefined : items.get(row.reviewItemId);
  if (review && isOpenItemState(review.state)) return { ok: false, held: null };
  if (row.itemId === null) return { ok: true };
  const item = items.get(row.itemId);
  if (item !== undefined && isOpenItemState(item.state)) return { ok: false, held: null };
  // A clear resets the per-run cap, never a live item or a dismissal. A source
  // withdrawal (unstarted work) is not Owner saying "not now".
  if (row.openedCount === 0 && (!item || item.state === "done" || item.withdrawnBySource))
    return { ok: true };
  if (row.openedCount >= MAX_OPENS_PER_RUN) return { ok: false, held: "keeps_coming_back" };
  const finishedAt = Date.parse(item?.updatedAt ?? row.lastOpenedAt ?? row.firstSeenAt);
  const dismissed = item !== undefined && (item.state === "cancelled" || item.state === "failed");
  if (dismissed) {
    if (row.fingerprint === row.itemFingerprint) return { ok: false, held: "not_now" };
    return now - finishedAt >= REOPEN_AFTER_DISMISSED_MS
      ? { ok: true }
      : { ok: false, held: "not_now" };
  }
  if (row.fingerprint === row.itemFingerprint) return { ok: false, held: null };
  return now - finishedAt >= REOPEN_AFTER_DONE_MS
    ? { ok: true }
    : { ok: false, held: "waiting_cooldown" };
};

export const reconcileScout = (input: ScoutReconcileInput): ScoutPlan => {
  const at = iso(input.now);
  const byKey = new Map(input.ledger.map((row) => [row.key, row]));
  const ledger = new Map<string, ScoutLedgerRow>();
  const candidates: Array<{ finding: ScoutFinding; row: ScoutLedgerRow }> = [];
  const close: Array<{ itemId: DirectorItemId; key: string }> = [];
  const held: Array<{ key: string; reason: ScoutHeld }> = [];

  for (const scan of input.scans) {
    if (!scan.ok) continue;
    const seen = new Set<string>();
    for (const finding of scan.findings) {
      // A source listing the same problem twice still means one problem.
      if (seen.has(finding.key)) continue;
      seen.add(finding.key);
      const previous = ledger.get(finding.key) ?? byKey.get(finding.key);
      const row: ScoutLedgerRow =
        previous === undefined || previous.clearedAt !== null
          ? {
              key: finding.key,
              source: finding.source,
              scope: finding.scope,
              fingerprint: finding.fingerprint,
              title: finding.title,
              priority: finding.priority,
              itemId: previous?.itemId ?? null,
              reviewItemId: previous?.reviewItemId ?? null,
              itemFingerprint: previous?.itemFingerprint ?? null,
              initiativeId: previous?.initiativeId ?? null,
              firstSeenAt: at,
              lastSeenAt: at,
              seenScans: 1,
              missedScans: 0,
              clearedAt: null,
              openedCount: 0,
              lastOpenedAt: previous?.lastOpenedAt ?? null,
            }
          : {
              ...previous,
              scope: finding.scope,
              fingerprint: finding.fingerprint,
              title: finding.title,
              priority: finding.priority,
              lastSeenAt: at,
              seenScans: previous.seenScans + 1,
              missedScans: 0,
            };
      ledger.set(finding.key, row);
      const verdict = eligible(row, input.items, input.now);
      if (verdict.ok) candidates.push({ finding, row });
      else if (verdict.held !== null) held.push({ key: row.key, reason: verdict.held });
    }
    const unknown = new Set(scan.unknownKeys ?? []);
    for (const row of input.ledger) {
      if (row.scope !== scan.scope || seen.has(row.key) || row.clearedAt !== null) continue;
      if (unknown.has(row.key)) continue;
      const missedScans = row.missedScans + 1;
      const cleared = missedScans >= CLEAR_AFTER_MISSED_SCANS;
      ledger.set(row.key, { ...row, missedScans, clearedAt: cleared ? at : null });
      if (!cleared || row.itemId === null) continue;
      const item = input.items.get(row.itemId);
      // Running work finishes and passes its evidence; only work not started yet is closed.
      if (item !== undefined && (item.state === "queued" || item.state === "needs_owner"))
        close.push({ itemId: item.id, key: row.key });
    }
  }

  // A question waiting on Owner uses no slot; counting those would let unanswered questions
  // stop the scout finding anything else.
  const openNow = [...input.items.values()].filter(
    (item) => isOpenItemState(item.state) && item.state !== "needs_owner",
  ).length;
  let openLeft = Math.max(0, input.caps.open - openNow);
  const perSource = new Map<ScoutSource, number>();
  const create: Array<{ finding: ScoutFinding; row: ScoutLedgerRow }> = [];
  const deferred: string[] = [];
  const ordered = candidates.toSorted(
    (a, b) =>
      PRIORITY_RANK[a.finding.priority] - PRIORITY_RANK[b.finding.priority] ||
      a.row.firstSeenAt.localeCompare(b.row.firstSeenAt) ||
      a.finding.key.localeCompare(b.finding.key),
  );
  const occupied = new Set(input.openObjectives?.map(objectiveKey));
  for (const candidate of ordered) {
    const key = objectiveKey(candidate.finding.acceptance);
    if (key && occupied.has(key)) continue;
    const source = candidate.finding.source;
    const thisScan = perSource.get(source) ?? 0;
    const today = (input.createdToday.get(source) ?? 0) + thisScan;
    const slots = candidate.finding.review ? 2 : 1;
    if (
      ((input.openQuestions ?? 0) > INTAKE_QUESTION_LIMIT &&
        !isUrgentWork({
          priority: candidate.finding.priority,
          sourceKey: candidate.finding.key,
        })) ||
      openLeft < slots ||
      thisScan + slots > input.caps.perScan ||
      today + slots > input.caps.perDay
    ) {
      deferred.push(candidate.finding.key);
      continue;
    }
    perSource.set(source, thisScan + slots);
    openLeft -= slots;
    if (key) occupied.add(key);
    create.push(candidate);
  }
  return { ledger: [...ledger.values()], create, close, deferred, held };
};

/** The ledger row once its new item exists. */
export const recordOpened = (
  row: ScoutLedgerRow,
  itemId: DirectorItemId,
  now: number,
  reviewItemId: DirectorItemId | null = null,
): ScoutLedgerRow => ({
  ...row,
  itemId,
  reviewItemId,
  itemFingerprint: row.fingerprint,
  openedCount: row.openedCount + 1,
  lastOpenedAt: iso(now),
});
