import type { DirectorBoard } from "@t3tools/contracts";

import { itemsNeedingYou, plainAsk } from "./director2Board.ts";
import { shortHash } from "./inboxState.ts";

/**
 * The Director's questions as phone alerts: one per question or approval, sent once. The server
 * keeps the keys it has already seen and sends only what is new, so the logic is pure and the
 * same after a restart.
 */

export interface DirectorAsk {
  /** The item and its question: a different question on the same item is a new ask. */
  readonly key: string;
  readonly itemId: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly body: string;
  /** The item's conversation, which a tap on the alert opens; null when it has none. */
  readonly threadId: string | null;
}

const BODY_MAX_LENGTH = 180;

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > BODY_MAX_LENGTH ? `${flat.slice(0, BODY_MAX_LENGTH - 1)}…` : flat;
};

const EXTERNAL_KEY_PREFIX = "externalInbox:";

/** What the Director is asking right now, oldest first. */
export function directorAsks(
  board: Pick<DirectorBoard, "items"> & Partial<Pick<DirectorBoard, "waitingOnYou">>,
): ReadonlyArray<DirectorAsk> {
  const itemAsks: DirectorAsk[] = itemsNeedingYou(board).map((item) => {
    const question = item.question?.trim() ?? "";
    return {
      key: `${item.id}:${shortHash(question)}`,
      itemId: item.id,
      title: item.questionKind === "allow" ? "Director needs your OK" : "Director asks",
      subtitle: question ? oneLine(item.title) : null,
      body: oneLine(plainAsk(item)),
      threadId: item.threadId,
    };
  });
  const rachelAsks: DirectorAsk[] = [...(board.waitingOnYou?.externalQuestions ?? [])]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((q) => ({
      key: `externalInbox:${q.id}`,
      itemId: `externalInbox:${q.id}`,
      title: q.clientName ? `Team Inbox asks about ${oneLine(q.clientName)}` : "Team Inbox asks",
      subtitle: q.channel ? `${q.channel} · Waiting on you` : "Team Inbox · Waiting on you",
      body: oneLine(q.question),
      threadId: null,
    }));
  return [...itemAsks, ...rachelAsks];
}

/**
 * What to send and what to remember. `previous` is the keys seen last time, or null when nothing
 * was ever saved: the first look only takes note, so turning this on does not alert for every
 * question already open. After that an ask is sent once, when its key first appears. An answered
 * ask drops out of `seen`, so the same question asked again later is sent again.
 *
 * `externalKnown` is false while Team Inbox's questions have not been read yet, as after every restart:
 * their keys are then kept, or the next read would alert again for each question still open.
 */
export function diffDirectorAsks(
  previous: ReadonlyArray<string> | null,
  current: ReadonlyArray<DirectorAsk>,
  externalKnown = true,
): { readonly send: ReadonlyArray<DirectorAsk>; readonly seen: ReadonlyArray<string> } {
  const kept = externalKnown
    ? []
    : (previous ?? []).filter((key) => key.startsWith(EXTERNAL_KEY_PREFIX));
  const seen = [...new Set([...current.map((ask) => ask.key), ...kept])];
  if (previous === null) return { send: [], seen };
  const known = new Set(previous);
  const sent = new Set<string>();
  const send = current.filter((ask) => {
    if (known.has(ask.key) || sent.has(ask.key)) return false;
    sent.add(ask.key);
    return true;
  });
  return { send, seen };
}

/** The seen keys from the server's state file; null when it is missing or unreadable. */
export function parseDirectorAsksSeen(text: string | null): ReadonlyArray<string> | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    const seen = (parsed as { seen?: unknown } | null)?.seen;
    return Array.isArray(seen)
      ? seen.filter((key): key is string => typeof key === "string")
      : null;
  } catch {
    return null;
  }
}
