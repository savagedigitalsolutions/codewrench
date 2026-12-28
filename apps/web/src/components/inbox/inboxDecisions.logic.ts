import { threadLastUpdateTime } from "@t3tools/client-runtime/state/thread-attention";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { AgentTaskItem, EnvironmentId } from "@t3tools/contracts";
import { directorNotNowKey, evidenceChips } from "@t3tools/shared/director2Board";

import { titleCaseLabel, type CalmInbox } from "../workbench/agents/calmInbox.logic";
import { decisionCopy, itemDecisionCopy } from "../workbench/agents/decisionCopy";
import { inboxThreadKey, type InboxGroups } from "./workspaceInbox.logic";

export type InboxDecision = CalmInbox["decisions"][number];

export interface InboxDecisions {
  readonly decide: ReadonlyArray<InboxDecision>;
  readonly issues: ReadonlyArray<InboxDecision>;
  readonly later: ReadonlyArray<{ readonly title: string; readonly notNowKey: string }>;
  /** What the sidebar's Needs You list would repeat: folded check-ins and access requests. */
  readonly coveredRequestIds: ReadonlySet<string>;
}

export const NO_INBOX_DECISIONS: InboxDecisions = {
  decide: [],
  issues: [],
  later: [],
  coveredRequestIds: new Set(),
};

/**
 * Today's decisions in the Inbox's groups. Check-ins stay in the sidebar's Needs You list
 * and agents' questions in their own conversations are listed as sessions, so `task` decisions are
 * left out. An access
 * request is left out where the Inbox already lists the session that asks.
 */
export function groupInboxDecisions(
  inbox: CalmInbox,
  sessions: InboxGroups,
  environmentId: EnvironmentId,
): InboxDecisions {
  const listed = new Set(
    [...sessions.decide, ...sessions.later].map((thread) =>
      inboxThreadKey(thread.environmentId, thread.id),
    ),
  );
  const isListed = (entry: { readonly kind: string; readonly approval?: { threadId: string } }) =>
    entry.approval !== undefined &&
    listed.has(inboxThreadKey(environmentId, entry.approval.threadId));
  const shown = inbox.decisions.filter((entry) => entry.kind !== "task" && !isListed(entry));
  const laterOther = inbox.laterOther.filter(
    ({ source, closed }) => !closed && source.kind !== "task" && !isListed(source),
  );
  return {
    decide: shown.filter((entry) => entry.kind !== "stopped"),
    issues: shown.filter((entry) => entry.kind === "stopped"),
    later: [
      ...inbox.later.map((item) => ({
        title: itemDecisionCopy(item, "question").title,
        notNowKey: directorNotNowKey(item.id),
      })),
      ...laterOther.map(({ source, notNowKey }) => ({
        title: titleCaseLabel(decisionCopy(source).title),
        notNowKey,
      })),
    ],
    coveredRequestIds: new Set([
      ...shown.flatMap((entry) =>
        entry.kind === "approval"
          ? [entry.approval.id]
          : "item" in entry
            ? (entry.checkIns ?? []).flatMap(({ checkInId }) => (checkInId ? [checkInId] : []))
            : [],
      ),
      // Under Put Off here, and put off under another key there.
      ...laterOther.flatMap(({ source }) =>
        source.kind === "approval" ? [source.approval.id] : [],
      ),
    ]),
  };
}

/**
 * Whether the Inbox already shows what this Needs You item asks. A check-in that stands for
 * earlier asks too stays listed until every one of them is on a decision.
 */
export function isCoveredByDecision(
  item: Pick<AgentTaskItem, "access" | "checkInId" | "earlierAsks" | "earlierAsksTotal">,
  covered: ReadonlySet<string>,
): boolean {
  if (item.access) return covered.has(item.access.requestId);
  if (item.checkInId === undefined || !covered.has(item.checkInId)) return false;
  const earlier = item.earlierAsks ?? [];
  return (
    (item.earlierAsksTotal ?? earlier.length) === earlier.length &&
    earlier.every(({ checkInId }) => covered.has(checkInId))
  );
}

export type InboxEntry =
  | { readonly thread: EnvironmentThreadShell; readonly decision?: undefined }
  | { readonly thread?: undefined; readonly decision: InboxDecision };

/** Sessions and decisions in one list: urgent first, then newest, then whatever has no time. */
export function mergeInboxEntries(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  decisions: ReadonlyArray<InboxDecision>,
): ReadonlyArray<InboxEntry> {
  const rows = [
    ...threads.map((thread) => ({
      entry: { thread } satisfies InboxEntry,
      urgent: false,
      at: threadLastUpdateTime(thread),
    })),
    ...decisions.map((decision) => ({
      entry: { decision } satisfies InboxEntry,
      urgent: decision.urgent,
      at: Date.parse(decision.at) || 0,
    })),
  ];
  return rows
    .sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at)
    .map(({ entry }) => entry);
}

const ACCESS_NEED = {
  secret_use: "Needs a secret allowed",
  spend: "Needs a spend approved",
  sign_in: "Needs you to sign in",
} as const;
const ITEM_ACTION = { question: "Answer", suggestion: "Review", stopped: "Recover" } as const;
const ITEM_NEED = {
  question: "Needs your answer",
  suggestion: "Suggested by the Director",
  stopped: "Stopped before it finished",
} as const;

/** What one decision's row says. */
export function inboxDecisionRow(
  decision: InboxDecision,
  agentNames: ReadonlyMap<string, string>,
): {
  readonly title: string;
  readonly need: string;
  readonly ask: string;
  readonly agent: string;
  /** What has to be true before the work counts as done, or which repository it is in. */
  readonly evidence: string | null;
  /** What the row's button says opening it is for. */
  readonly action: string;
} {
  if ("item" in decision) {
    const { item, kind } = decision;
    const { title, ask } = itemDecisionCopy(item, kind, agentNames);
    const checks = [...new Set(evidenceChips(item).map(({ label }) => label))];
    const agentId = item.laneAgentId ?? item.requestedByAgentId;
    return {
      title,
      ask,
      need: ITEM_NEED[kind],
      action: ITEM_ACTION[kind],
      agent: (agentId && agentNames.get(agentId)) || "Director",
      evidence: checks.length > 0 ? `Done when: ${checks.join(", ")}` : null,
    };
  }
  const copy = decisionCopy(decision);
  const row = { title: titleCaseLabel(copy.title), ask: copy.ask, evidence: null };
  switch (decision.kind) {
    case "approval":
      return {
        ...row,
        need: ACCESS_NEED[decision.approval._tag],
        action: decision.approval._tag === "sign_in" ? "Sign In" : "Review",
        agent: agentNames.get(decision.approval.agentId) ?? decision.approval.agentLabel,
      };
    case "externalInbox":
      return {
        ...row,
        need: "Team Inbox needs your answer",
        action: "Answer",
        agent: "Team Inbox",
      };
    case "pr":
      return {
        ...row,
        need: "Ready for your review",
        action: "Review",
        agent: "Platform Engineering",
        evidence: `${decision.pr.repo} #${decision.pr.number}`,
      };
    case "voice":
      return { ...row, need: "Finish on screen", action: "Finish", agent: "Director" };
    case "task":
      return {
        ...row,
        need: "Needs your answer",
        action: "Answer",
        agent: decision.task.ownerLabel ?? "Agent",
      };
  }
}
