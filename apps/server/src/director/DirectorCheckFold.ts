import type {
  DirectorInitiativeId,
  DirectorItem,
  DirectorItemId,
  DirectorItemState,
  DirectorJobKind,
  DirectorTargetNumber,
  ProjectId,
} from "@t3tools/contracts";

import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { itemStopCheck } from "./DirectorPolicy.ts";

export const MISSING_TARGET_NUMBER_WARNING =
  "No target number named. Pass targetNumber (bookings, cash, proposals, clients, delivery time, reliability) or add a 'Moves: <number>' line in the spec.";

const DAILY_SPLIT_TARGETS = {
  revenue: 30,
  engineering: 25,
  operations: 20,
  quality: 15,
  discovery: 10,
} as const;

export type DailySplitBucket = keyof typeof DAILY_SPLIT_TARGETS;

const DAILY_SPLIT_BUCKETS: ReadonlyArray<DailySplitBucket> = [
  "revenue",
  "engineering",
  "operations",
  "quality",
  "discovery",
];

export interface DuplicateOpenCheckCandidate {
  readonly id: DirectorItemId;
  readonly initiativeId: DirectorInitiativeId | null;
  readonly projectId: ProjectId | null;
  readonly laneAgentId: string | null;
  readonly state: DirectorItemState;
  readonly jobKind?: DirectorJobKind | null | undefined;
  readonly dependsOn: ReadonlyArray<DirectorItemId>;
}

export interface DuplicateOpenCheckDependency {
  readonly id: DirectorItemId;
  readonly title: string;
  readonly spec: string;
  readonly laneAgentId: string | null;
  readonly sourceKey?: string | null | undefined;
  readonly questionKind?: DirectorItem["questionKind"] | undefined;
  readonly hardStopApprovedAt?: string | null | undefined;
}

export interface TargetNumberResolution {
  readonly number: DirectorTargetNumber | null;
  readonly source: "field" | "spec" | null;
  readonly warning: string | null;
}

export interface LaneOrgInfo {
  readonly key: string;
  readonly department: string | null;
}

export interface DailySplitItem {
  readonly title: string;
  readonly spec: string;
  readonly laneAgentId: string | null;
  readonly jobKind?: DirectorJobKind | null | undefined;
}

export interface DailySplitSummary {
  readonly total: number;
  readonly counts: Readonly<Record<DailySplitBucket, number>>;
  readonly actualPct: Readonly<Record<DailySplitBucket, number>>;
  readonly targetPct: Readonly<Record<DailySplitBucket, number>>;
  readonly checks: number;
  readonly checkSharePct: number;
  readonly line: string;
}

const SIGN_IN_WORK_RE =
  /\b(?:sign[- ]?in|signin|log[- ]?in|login|oauth|oidc|sso|saml|auth(?:entication|orization)?|passkey|mfa|2fa|two[- ]?factor|keycloak|magic\s+link|session\s+(?:cookie|token|auth))\b/i;

const DATA_MIGRATION_WORK_RE =
  /\b(?:(?:data|database|db|schema|sql|sqlite|postgres|postgresql|table|column|record|row)[- ]migrations?|migrations?\s+(?:script|runner|step|job|0\d+)|migrate\s+(?:the\s+|all\s+|existing\s+|legacy\s+|prod(?:uction)?\s+)?(?:data|database|db|schema|tables?|rows?|records?|accounts?|users?|clients?)|backfill(?:s|ed|ing)?)\b/i;

const AUDIT_OR_CHECK_ITEM_RE =
  /\b(?:verify|re-?verify|review|confirm|validate|audit|check|measure|reconcile|sweep|health\s*check|parity)\b/i;

const KNOWN_TARGET_NUMBERS: ReadonlyMap<string, DirectorTargetNumber> = new Map([
  ["bookings", "bookings"],
  ["cash", "cash"],
  ["proposals", "proposals"],
  ["clients", "clients"],
  ["delivery time", "delivery time"],
  ["reliability", "reliability"],
]);

const MOVES_LINE_RE =
  /^[ \t]*Moves:[ \t]+(bookings|cash|proposals|clients|delivery[ \t]+time|reliability)[ \t]*$/i;

/** Hard-stop, sign-in and data-migration wording: this work may need more than one check. */
const isSensitiveText = (work: {
  readonly title: string;
  readonly spec: string;
  readonly sourceKey?: string | null | undefined;
}): boolean => {
  if (
    itemStopCheck({ title: work.title, spec: work.spec, sourceKey: work.sourceKey ?? null }) !==
    null
  ) {
    return true;
  }
  const text = `${work.title}\n${work.spec}`;
  return SIGN_IN_WORK_RE.test(text) || DATA_MIGRATION_WORK_RE.test(text);
};

const isSensitiveDependency = (dep: DuplicateOpenCheckDependency): boolean =>
  isClaudeOnlyLane(dep.laneAgentId) ||
  dep.questionKind === "allow" ||
  dep.hardStopApprovedAt != null ||
  isSensitiveText(dep);

/**
 * Narrow duplicate-check rule: when an agent creates a `review` item with exactly one
 * `dependsOn`, and a `queued` `review` item already exists for that exact same single dependency
 * in the same lane and project (and same initiative when both have one), return that existing item
 * unchanged instead of opening a second check.
 *
 * Only `queued` matches: a check that has started may have read the work before its latest fix, so
 * a new one is a real second look.
 *
 * Caller lane is derived from `filer` only; no filer means skip. Requests to another department's
 * lane, private lanes (Finance and Admin), and hard-stop, sign-in, or data-migration work (in the
 * dependency's text or the new check's own) always skip.
 */
export const findOpenDuplicateCheck = (args: {
  readonly callerLaneAgentId: string | null | undefined;
  readonly laneAgentId: string | null;
  readonly projectId: ProjectId | null;
  readonly initiativeId: DirectorInitiativeId | null;
  readonly jobKind: DirectorJobKind | null;
  readonly title: string;
  readonly spec: string;
  readonly dependsOn: ReadonlyArray<DirectorItemId>;
  readonly dependency: DuplicateOpenCheckDependency | null;
  readonly candidates: ReadonlyArray<DuplicateOpenCheckCandidate>;
}): DuplicateOpenCheckCandidate | null => {
  const caller = args.callerLaneAgentId?.trim() ?? "";
  if (caller.length === 0) return null;
  if (isClaudeOnlyLane(caller) || isClaudeOnlyLane(args.laneAgentId)) return null;
  if (args.laneAgentId !== caller) return null;
  if (args.jobKind !== "review") return null;
  if (args.dependsOn.length !== 1) return null;

  const singleDep = args.dependsOn[0]!;
  if (args.dependency === null || args.dependency.id !== singleDep) return null;
  if (isSensitiveDependency(args.dependency)) return null;
  if (isSensitiveText({ title: args.title, spec: args.spec })) return null;

  for (const candidate of args.candidates) {
    if (candidate.jobKind !== "review") continue;
    if (candidate.state !== "queued") continue;
    if (candidate.dependsOn.length !== 1 || candidate.dependsOn[0] !== singleDep) continue;
    if (candidate.laneAgentId !== args.laneAgentId) continue;
    if (isClaudeOnlyLane(candidate.laneAgentId)) continue;
    if ((candidate.projectId ?? null) !== (args.projectId ?? null)) continue;
    if (
      candidate.initiativeId !== null &&
      args.initiativeId !== null &&
      candidate.initiativeId !== args.initiativeId
    ) {
      continue;
    }
    return candidate;
  }

  return null;
};

export const duplicateOpenCheckMessage = (existingId: DirectorItemId): string =>
  `Nothing was created and this spec was not saved: a check of this work is already queued (${existingId}). ` +
  `To change what it checks, update ${existingId} instead of cancelling it.`;

export const resolveTargetNumber = (args: {
  readonly targetNumber?: DirectorTargetNumber | null | undefined;
  readonly spec: string;
}): TargetNumberResolution => {
  if (args.targetNumber) {
    return { number: args.targetNumber, source: "field", warning: null };
  }
  for (const line of args.spec.split(/\r?\n/)) {
    const match = MOVES_LINE_RE.exec(line);
    if (!match?.[1]) continue;
    const normalized = match[1].toLowerCase().replace(/[ \t]+/g, " ");
    const known = KNOWN_TARGET_NUMBERS.get(normalized);
    if (known) {
      return { number: known, source: "spec", warning: null };
    }
  }
  return { number: null, source: null, warning: MISSING_TARGET_NUMBER_WARNING };
};

const bucketForItem = (
  item: DailySplitItem,
  laneOrgs: ReadonlyMap<string, LaneOrgInfo>,
): DailySplitBucket => {
  const org = item.laneAgentId ? laneOrgs.get(item.laneAgentId) : undefined;
  const dept = (org?.department ?? "").toLowerCase();
  const key = (org?.key ?? item.laneAgentId ?? "").toLowerCase();

  if (dept === "system auditing" || key.includes("system-auditor") || item.jobKind === "review")
    return "quality";
  if (
    dept === "sales" ||
    dept === "marketing" ||
    key.includes("sales") ||
    key.includes("marketing")
  )
    return "revenue";
  if (dept === "engineering" || dept === "platform engineering" || key.includes("engineering"))
    return "engineering";
  if (dept === "research and improvement" || key.includes("research-improvement"))
    return "discovery";
  if (
    dept === "delivery and client care" ||
    dept === "client services" ||
    dept === "office" ||
    dept === "personal" ||
    key.includes("delivery") ||
    key.includes("client-services") ||
    key === "director" ||
    key.includes("career-apply")
  )
    return "operations";
  if (item.jobKind === "build") return "engineering";
  if (item.jobKind === "research" || item.jobKind === "sweep") return "discovery";
  return "operations";
};

const isCountedCheckItem = (item: DailySplitItem): boolean =>
  item.jobKind === "review" || AUDIT_OR_CHECK_ITEM_RE.test(item.title);

const pct = (count: number, total: number): number =>
  total === 0 ? 0 : Math.round((count / total) * 100);

/** Largest-remainder (Hamilton) allocation so non-empty bucket shares always sum to 100. */
const allocatePercentages = (
  counts: Readonly<Record<DailySplitBucket, number>>,
  total: number,
): Record<DailySplitBucket, number> => {
  const result: Record<DailySplitBucket, number> = {
    revenue: 0,
    engineering: 0,
    operations: 0,
    quality: 0,
    discovery: 0,
  };
  if (total <= 0) return result;

  const entries = DAILY_SPLIT_BUCKETS.map((bucket, index) => {
    const exact = (counts[bucket] / total) * 100;
    const floor = Math.floor(exact);
    return { bucket, index, count: counts[bucket], floor, remainder: exact - floor };
  });

  let assigned = 0;
  for (const entry of entries) {
    result[entry.bucket] = entry.floor;
    assigned += entry.floor;
  }

  let remaining = 100 - assigned;
  const byRemainder = [...entries].sort(
    (a, b) => b.remainder - a.remainder || b.count - a.count || a.index - b.index,
  );
  for (const entry of byRemainder) {
    if (remaining <= 0) break;
    result[entry.bucket] += 1;
    remaining -= 1;
  }

  return result;
};

export const computeDailySplit = (
  doneItems: ReadonlyArray<DailySplitItem>,
  laneOrgs: ReadonlyMap<string, LaneOrgInfo>,
): DailySplitSummary => {
  const counts: Record<DailySplitBucket, number> = {
    revenue: 0,
    engineering: 0,
    operations: 0,
    quality: 0,
    discovery: 0,
  };
  let total = 0;
  let checks = 0;
  for (const item of doneItems) {
    if (isClaudeOnlyLane(item.laneAgentId)) continue;
    total += 1;
    counts[bucketForItem(item, laneOrgs)] += 1;
    if (isCountedCheckItem(item)) checks += 1;
  }
  const actualPct = allocatePercentages(counts, total);
  const checkSharePct = pct(checks, total);
  const line =
    `Daily split (${total} done): ` +
    `revenue ${actualPct.revenue}%/${DAILY_SPLIT_TARGETS.revenue}%, ` +
    `engineering ${actualPct.engineering}%/${DAILY_SPLIT_TARGETS.engineering}%, ` +
    `operations ${actualPct.operations}%/${DAILY_SPLIT_TARGETS.operations}%, ` +
    `quality ${actualPct.quality}%/${DAILY_SPLIT_TARGETS.quality}%, ` +
    `discovery ${actualPct.discovery}%/${DAILY_SPLIT_TARGETS.discovery}%; ` +
    `checks ${checkSharePct}% (unused shares stay unfilled).`;

  return {
    total,
    counts,
    actualPct,
    targetPct: DAILY_SPLIT_TARGETS,
    checks,
    checkSharePct,
    line,
  };
};
