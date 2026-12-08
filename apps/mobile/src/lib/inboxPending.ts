import { DEFAULT_INBOX_STATE, type InboxState } from "@t3tools/contracts";
import { legacySuggestionsAside } from "@t3tools/shared/director2Board";
import {
  applyInboxOps,
  legacyInboxOps,
  parseInboxOps,
  queueInboxOp,
  type InboxOp,
} from "@t3tools/shared/inboxState";

/**
 * The phone's side of the shared inbox state (`ServerSettings.inboxState`): what was put away
 * here and not yet saved on each server. The phone shows the server's state with these applied,
 * so Not now and Done work with no connection and are sent when there is one.
 */
export type InboxPending = Readonly<Record<string, ReadonlyArray<InboxOp>>>;

const NO_OPS: ReadonlyArray<InboxOp> = [];

/** Unsent changes from whatever the phone saved; anything malformed is dropped. */
export function parseInboxPending(stored: unknown): InboxPending {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const pending: Record<string, ReadonlyArray<InboxOp>> = {};
  for (const [environmentId, ops] of Object.entries(stored)) {
    const parsed = parseInboxOps(ops);
    if (parsed.length > 0) pending[environmentId] = parsed;
  }
  return pending;
}

export function queueInboxPending(
  pending: InboxPending,
  environmentId: string,
  op: InboxOp,
): InboxPending {
  return { ...pending, [environmentId]: queueInboxOp(pending[environmentId] ?? NO_OPS, op) };
}

/** `pending` once the server has saved `sent`; a change made meanwhile stays. */
export function dropSentInboxOps(
  pending: InboxPending,
  environmentId: string,
  sent: ReadonlyArray<InboxOp>,
): InboxPending {
  const done = new Set(sent.map((op) => JSON.stringify(op)));
  const left = (pending[environmentId] ?? NO_OPS).filter((op) => !done.has(JSON.stringify(op)));
  const { [environmentId]: _sent, ...others } = pending;
  return left.length > 0 ? { ...others, [environmentId]: left } : others;
}

/** What the phone last saved on a server, and what the server showed when it did. */
export interface InboxSaved {
  readonly basis: InboxState;
  readonly state: InboxState;
}

/**
 * One server's inbox state as the phone shows it. `server` is null while the server is unknown
 * or too old to keep it. Right after a save the server's copy on the phone is still the old one,
 * so the saved state stands in until the server sends something newer.
 */
export function resolvePhoneInbox(input: {
  readonly server: InboxState | null;
  readonly saved: InboxSaved | undefined;
  readonly pending: ReadonlyArray<InboxOp> | undefined;
  readonly nowMs: number;
}): { readonly base: InboxState; readonly state: InboxState } {
  const server = input.server ?? DEFAULT_INBOX_STATE;
  const base =
    input.saved && JSON.stringify(input.saved.basis) === JSON.stringify(server)
      ? input.saved.state
      : server;
  return { base, state: applyInboxOps(base, input.pending ?? NO_OPS, input.nowMs) };
}

/**
 * One-time move of the lists this phone used to keep to itself: they become unsent changes for
 * every server in `environmentIds` (the old lists did not say which server they were for) and
 * the old lists are emptied. Null when there is nothing to move.
 */
export function migrateDirectorDeviceLists(
  current: {
    readonly directorSuggestionsAside?: ReadonlyArray<string>;
    readonly directorVoiceAsksDone?: ReadonlyArray<number>;
    readonly inboxPending?: InboxPending;
  },
  environmentIds: ReadonlyArray<string>,
  at: string,
): {
  readonly directorSuggestionsAside: ReadonlyArray<string>;
  readonly directorVoiceAsksDone: ReadonlyArray<number>;
  readonly inboxPending: InboxPending;
} | null {
  const aside = current.directorSuggestionsAside ?? [];
  const voiceDone = current.directorVoiceAsksDone ?? [];
  if ((aside.length === 0 && voiceDone.length === 0) || environmentIds.length === 0) return null;
  const moved = legacyInboxOps(
    { suggestionsAside: legacySuggestionsAside(aside), voiceAsksDone: voiceDone },
    at,
  );
  const inboxPending: Record<string, ReadonlyArray<InboxOp>> = { ...current.inboxPending };
  for (const environmentId of environmentIds) {
    // Oldest first, under anything already changed since: a newer change on the same entry wins.
    const newer = inboxPending[environmentId] ?? NO_OPS;
    inboxPending[environmentId] = [...moved, ...newer].reduce(queueInboxOp, NO_OPS);
  }
  return { directorSuggestionsAside: [], directorVoiceAsksDone: [], inboxPending };
}
