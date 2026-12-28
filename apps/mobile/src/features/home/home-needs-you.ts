import type { AgentTaskItem } from "@t3tools/contracts";

import type { Preferences } from "../../persistence/mobile-preferences";
import type { TaskRow } from "../tasks/tasks.logic";

/** How long a handled result stays pinned on Home's Needs you block before expiring. */
export const HANDLED_SHOWN_MS = 10 * 60_000;

export interface HandledNeedsYouEntry {
  readonly result: string;
  readonly at: number;
}

/** The first `limit` cards for Home, and how many more wait in Tasks. */
export function needsYouBlockRows(
  rows: ReadonlyArray<TaskRow>,
  limit: number,
): { readonly shown: ReadonlyArray<TaskRow>; readonly more: number } {
  return { shown: rows.slice(0, limit), more: Math.max(0, rows.length - limit) };
}

/** Whether Home's Needs you block is open. Defaults to expanded until explicitly collapsed. */
export function resolveHomeNeedsYouExpanded(
  preferences: Pick<Preferences, "homeNeedsYouExpanded"> | null | undefined,
): boolean {
  return preferences?.homeNeedsYouExpanded !== false;
}

/**
 * Show "See All" whenever additional items wait in Tasks OR whenever the block is collapsed,
 * so a collapsed header always gives a 1-tap jump to Tasks even for 1–3 items.
 */
export function shouldShowNeedsYouSeeAll(input: {
  readonly expanded: boolean;
  readonly more: number;
}): boolean {
  return input.more > 0 || !input.expanded;
}

type NeedsYouCategory =
  | "approval"
  | "question"
  | "sign-in"
  | "spend"
  | "secret"
  | "plan"
  | "check-in"
  | "failed"
  | "other";

function classifyNeedsYouItem(item: Pick<AgentTaskItem, "need" | "access">): NeedsYouCategory {
  if (item.access) {
    switch (item.access.kind) {
      case "sign-in":
        return "sign-in";
      case "spend":
        return "spend";
      case "secret":
        return "secret";
    }
  }
  switch (item.need) {
    case "approval":
      return "approval";
    case "input":
      return "question";
    case "plan":
      return "plan";
    case "check-in":
      return "check-in";
    case "failed":
      return "failed";
    case "uncertain":
    case null:
      return "other";
  }
}

const SUMMARY_CATEGORIES: ReadonlyArray<{
  readonly category: Exclude<NeedsYouCategory, "other">;
  readonly singular: string;
  readonly plural: string;
}> = [
  { category: "approval", singular: "approval", plural: "approvals" },
  { category: "question", singular: "question", plural: "questions" },
  { category: "sign-in", singular: "sign-in", plural: "sign-ins" },
  { category: "spend", singular: "spend", plural: "spends" },
  { category: "secret", singular: "secret", plural: "secrets" },
  { category: "plan", singular: "plan", plural: "plans" },
  { category: "check-in", singular: "check-in", plural: "check-ins" },
  { category: "failed", singular: "failed", plural: "failed" },
];

/**
 * Compact breakdown for Home's collapsed Needs you header (e.g. "2 approvals · 1 question"),
 * so the user can see what is waiting without expanding full cards.
 */
export function summarizeNeedsYouRows(
  rows: ReadonlyArray<{ readonly item: Pick<AgentTaskItem, "need" | "access"> }>,
): string {
  if (rows.length === 0) return "";
  const counts: Record<NeedsYouCategory, number> = {
    approval: 0,
    question: 0,
    "sign-in": 0,
    spend: 0,
    secret: 0,
    plan: 0,
    "check-in": 0,
    failed: 0,
    other: 0,
  };
  for (const row of rows) {
    counts[classifyNeedsYouItem(row.item)] += 1;
  }
  const parts: string[] = [];
  for (const entry of SUMMARY_CATEGORIES) {
    const count = counts[entry.category];
    if (count > 0) {
      parts.push(`${count} ${count === 1 ? entry.singular : entry.plural}`);
    }
  }
  if (counts.other > 0) {
    const label = parts.length === 0 ? (counts.other === 1 ? "item" : "items") : "other";
    parts.push(`${counts.other} ${label}`);
  }
  return parts.join(" \u00b7 ");
}

/** Drops handled entries older than `HANDLED_SHOWN_MS`; preserves map identity when none expired. */
export function pruneHandledNeedsYou(
  current: ReadonlyMap<string, HandledNeedsYouEntry>,
  nowMs: number,
): ReadonlyMap<string, HandledNeedsYouEntry> {
  if (current.size === 0) return current;
  let expired = false;
  for (const entry of current.values()) {
    if (nowMs - entry.at >= HANDLED_SHOWN_MS) {
      expired = true;
      break;
    }
  }
  if (!expired) return current;
  const next = new Map<string, HandledNeedsYouEntry>();
  for (const [key, entry] of current) {
    if (nowMs - entry.at < HANDLED_SHOWN_MS) {
      next.set(key, entry);
    }
  }
  return next;
}

/** Records a handled card result while pruning any expired entries so the map stays bounded. */
export function recordHandledNeedsYou(
  current: ReadonlyMap<string, HandledNeedsYouEntry>,
  key: string,
  result: string,
  nowMs: number,
): ReadonlyMap<string, HandledNeedsYouEntry> {
  const next = new Map<string, HandledNeedsYouEntry>();
  for (const [existingKey, entry] of current) {
    if (existingKey !== key && nowMs - entry.at < HANDLED_SHOWN_MS) {
      next.set(existingKey, entry);
    }
  }
  next.set(key, { result, at: nowMs });
  return next;
}

/** Returns a handled entry's result only while still within `HANDLED_SHOWN_MS`. */
export function activeHandledNeedsYouResult(
  current: ReadonlyMap<string, HandledNeedsYouEntry>,
  key: string,
  nowMs: number,
): string | null {
  const entry = current.get(key);
  if (!entry || nowMs - entry.at >= HANDLED_SHOWN_MS) return null;
  return entry.result;
}

/** The connected servers Home reads Needs you from: the chosen one, or every connected one. */
export function needsYouTargets<
  T extends {
    readonly environmentId: string;
    readonly label: string;
    readonly connectionState: string;
  },
>(environments: ReadonlyArray<T>, selectedEnvironmentId: string | null): ReadonlyArray<T> {
  return environments.filter(
    (environment) =>
      environment.connectionState === "connected" &&
      (selectedEnvironmentId === null || environment.environmentId === selectedEnvironmentId),
  );
}
