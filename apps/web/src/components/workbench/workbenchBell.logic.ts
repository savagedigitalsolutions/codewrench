import type { AgentApproval, InboxState } from "@t3tools/contracts";
import type { DirectorNeed } from "@t3tools/shared/director2Board";
import { isBellEntryRead } from "@t3tools/shared/inboxState";

/**
 * The bell's entries that are not threads: what the Director's board needs from the owner and
 * what an agent is waiting for an OK on. Pure, so the count and the wording are tested.
 */
export interface BellRow {
  /** Stays the same while the entry stands, so "read" sticks to it. */
  readonly key: string;
  readonly kind: "director" | "approval";
  /** What it is, in plain words: "Director asks". */
  readonly label: string;
  readonly text: string;
  readonly at: string;
  /** Changes when the entry has news, so it shows as unread again. */
  readonly signature: string;
  readonly tone: "info" | "warning" | "danger";
  readonly unread: boolean;
}

const DIRECTOR_TONES = {
  question: "info",
  external_question: "warning",
  suggestion: "info",
  voice: "info",
  pull_request: "warning",
  stopped: "danger",
} as const satisfies Record<DirectorNeed["kind"], BellRow["tone"]>;

function approvalText(approval: AgentApproval): { label: string; text: string } {
  switch (approval._tag) {
    case "spend":
      return {
        label: `${approval.agentLabel} asks to spend`,
        text: `${approval.amount} ${approval.currency} to ${approval.payee}`,
      };
    case "secret_use":
      return {
        label: `${approval.agentLabel} asks to use a saved login`,
        text: approval.secretName,
      };
    case "sign_in":
      return { label: `${approval.agentLabel} needs you to sign in`, text: approval.host };
  }
}

/** The Director's needs and the agents' approvals as bell entries, newest first. */
export function bellRows(
  needs: ReadonlyArray<DirectorNeed>,
  approvals: ReadonlyArray<AgentApproval>,
  inbox: Pick<InboxState, "bellRead" | "bellReadBefore">,
): ReadonlyArray<BellRow> {
  const rows = [
    ...needs.map((need) => ({
      key: `director:${need.key}`,
      kind: "director" as const,
      label: need.label,
      text: need.text,
      at: need.at,
      signature: need.signature,
      tone: DIRECTOR_TONES[need.kind],
    })),
    ...approvals.map((approval) => ({
      key: `approval:${approval._tag}:${approval.id}`,
      kind: "approval" as const,
      ...approvalText(approval),
      at: approval.createdAt,
      signature: approval.id,
      tone: "warning" as const,
    })),
  ];
  return rows
    .map((row) => ({
      ...row,
      // These have no dependable time of their own, so only reading the entry itself counts.
      unread: !isBellEntryRead(inbox, { key: row.key, signature: row.signature, at: null }),
    }))
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
}

/**
 * Where a thread entry opens: beside the Director's board when the thread is the Director's or an
 * agent's and the board is on for its environment, otherwise in Threads as before.
 */
export function bellThreadOpensBeside(input: {
  readonly directorOn: boolean;
  readonly sameEnvironment: boolean;
  readonly agentThread: boolean;
}): boolean {
  return input.directorOn && input.sameEnvironment && input.agentThread;
}

/**
 * The time "Mark All Read" covers up to: now, or the newest entry when a server clock runs ahead
 * of this device's, so nothing listed stays unread.
 */
export function bellReadAllTime(noticeTimes: ReadonlyArray<string>, nowMs: number): string {
  const latest = noticeTimes.reduce((max, at) => Math.max(max, Date.parse(at) || 0), nowMs);
  return new Date(latest).toISOString();
}

/**
 * What the bell shows for a number of unread entries, threads and the Director's alike: the badge
 * (none at zero, 99 at most) and the words a screen reader hears.
 */
export function bellBadge(unread: number): {
  readonly badge: number | null;
  readonly label: string;
} {
  return {
    badge: unread > 0 ? Math.min(unread, 99) : null,
    label: `Notifications${unread > 0 ? `, ${unread} Unread` : ""}`,
  };
}
