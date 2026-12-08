import { INBOX_STATE_LIST_LIMIT, type InboxState, type InboxStateEntry } from "@t3tools/contracts";

/**
 * What the owner put away or read, kept on the server so every device shows the same inbox
 * (`ServerSettings.inboxState`). A device records each change as a small op, shows the server's
 * state with its own unsent ops applied, and sends the result when it can; that is what keeps
 * "Not now" working offline. Pure functions, shared by web and the phone app.
 */

export type InboxListName = "notNow" | "suggestionsAside" | "voiceAsksDone" | "bellRead";

export type InboxOp =
  | {
      readonly op: "put";
      readonly list: InboxListName;
      readonly key: string;
      /** When the owner did it, ISO 8601. */
      readonly at: string;
      /** For bell entries: what was read, so a change shows the entry again. */
      readonly value?: string;
    }
  | { readonly op: "remove"; readonly list: InboxListName; readonly key: string }
  /** "Mark All Read": every bell entry at or before `at` is read. */
  | { readonly op: "readAll"; readonly at: string };

const LIST_NAMES: ReadonlyArray<InboxListName> = [
  "notNow",
  "suggestionsAside",
  "voiceAsksDone",
  "bellRead",
];
/** Put-away entries are forgotten after this long; what they hid is long gone by then. */
const INBOX_ENTRY_KEPT_MS = 30 * 24 * 60 * 60_000;
/** Unsent ops one device keeps; the oldest are dropped first. */
const PENDING_OPS_LIMIT = 600;
const KEY_MAX_LENGTH = 200;
const VALUE_MAX_LENGTH = 64;

/** A short, stable fingerprint of `text` (FNV-1a), for keys that must stay small. */
export function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const laterOf = (a: string | null, b: string): string =>
  a !== null && Date.parse(a) >= Date.parse(b) ? a : b;

/**
 * Drops what no longer matters: put-away entries older than 30 days, and all but the newest 300
 * of each list. Read bell entries are only capped, so an old read entry never shows as new.
 */
export function pruneInboxState(state: InboxState, nowMs: number): InboxState {
  const fresh = (entry: InboxStateEntry) => {
    const at = Date.parse(entry.at);
    return Number.isNaN(at) || nowMs - at <= INBOX_ENTRY_KEPT_MS;
  };
  const keep = (list: ReadonlyArray<InboxStateEntry>, aged: boolean) =>
    (aged ? list.filter(fresh) : list).slice(-INBOX_STATE_LIST_LIMIT);
  return {
    notNow: keep(state.notNow, true),
    suggestionsAside: keep(state.suggestionsAside, true),
    voiceAsksDone: keep(state.voiceAsksDone, true),
    bellRead: keep(state.bellRead, false),
    bellReadBefore: state.bellReadBefore,
  };
}

/** `state` after `ops`, oldest op first, then pruned. This is what a device shows and sends. */
export function applyInboxOps(
  state: InboxState,
  ops: ReadonlyArray<InboxOp>,
  nowMs: number,
): InboxState {
  const lists: Record<InboxListName, InboxStateEntry[]> = {
    notNow: [...state.notNow],
    suggestionsAside: [...state.suggestionsAside],
    voiceAsksDone: [...state.voiceAsksDone],
    bellRead: [...state.bellRead],
  };
  let bellReadBefore = state.bellReadBefore;
  for (const op of ops) {
    if (op.op === "readAll") {
      bellReadBefore = laterOf(bellReadBefore, op.at);
      // Everything listed when it was pressed is at or before that time.
      lists.bellRead = [];
      continue;
    }
    lists[op.list] = lists[op.list].filter((entry) => entry.key !== op.key);
    if (op.op === "put")
      lists[op.list].push({
        key: op.key,
        at: op.at,
        ...(op.value === undefined ? {} : { value: op.value }),
      });
  }
  return pruneInboxState({ ...lists, bellReadBefore }, nowMs);
}

/**
 * A device's unsent ops with one more: an older op on the same entry is replaced, so the list
 * stays small however often something is put away and brought back. An entry the server could
 * not store (a key or value that is too long) is left out.
 */
export function queueInboxOp(ops: ReadonlyArray<InboxOp>, op: InboxOp): ReadonlyArray<InboxOp> {
  if (op.op !== "readAll") {
    const key = op.key.trim();
    if (key.length === 0 || key.length > KEY_MAX_LENGTH || key !== op.key) return ops;
    if (op.op === "put" && (op.value?.length ?? 0) > VALUE_MAX_LENGTH) return ops;
  }
  const kept = ops.filter((queued) =>
    op.op === "readAll"
      ? queued.op !== "readAll" && queued.list !== "bellRead"
      : queued.op === "readAll" || queued.list !== op.list || queued.key !== op.key,
  );
  return [...kept, op].slice(-PENDING_OPS_LIMIT);
}

const isListName = (value: unknown): value is InboxListName =>
  LIST_NAMES.some((name) => name === value);

/** Unsent ops from whatever a device saved; anything malformed is dropped. */
export function parseInboxOps(stored: unknown): ReadonlyArray<InboxOp> {
  if (!Array.isArray(stored)) return [];
  let ops: ReadonlyArray<InboxOp> = [];
  for (const entry of stored as ReadonlyArray<unknown>) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as {
      op?: unknown;
      list?: unknown;
      key?: unknown;
      at?: unknown;
      value?: unknown;
    };
    if (raw.op === "readAll" && typeof raw.at === "string") {
      ops = queueInboxOp(ops, { op: "readAll", at: raw.at });
    } else if (raw.op === "remove" && isListName(raw.list) && typeof raw.key === "string") {
      ops = queueInboxOp(ops, { op: "remove", list: raw.list, key: raw.key });
    } else if (
      raw.op === "put" &&
      isListName(raw.list) &&
      typeof raw.key === "string" &&
      typeof raw.at === "string"
    ) {
      ops = queueInboxOp(ops, {
        op: "put",
        list: raw.list,
        key: raw.key,
        at: raw.at,
        ...(typeof raw.value === "string" ? { value: raw.value } : {}),
      });
    }
  }
  return ops;
}

/** The keys in one list, for "is this put away?" checks. */
export function inboxKeys(list: ReadonlyArray<InboxStateEntry>): ReadonlySet<string> {
  return new Set(list.map((entry) => entry.key));
}

/** What a bell entry is remembered by: short, and different once the entry has news. */
export function bellSignature(signature: string): string {
  return shortHash(signature);
}

/** Shared by the web and mobile bells; ordinary run signatures retain their legacy format. */
export function threadBellIdentity(input: {
  readonly runId: string | null | undefined;
  readonly status: string;
  readonly runAt: string;
  readonly request?: { readonly id: string; readonly at: string } | null;
}) {
  const legacySignature = `${input.runId ?? ""}:${input.status}:${input.runAt}`;
  const request = input.status === "approval" || input.status === "input" ? input.request : null;
  return request
    ? { signature: `${legacySignature}:${request.id}`, legacySignature, at: request.at }
    : { signature: legacySignature, at: input.runAt };
}

/**
 * Whether a bell entry was read: either it was read as it is now (`signature`), or it is from
 * before the last "Mark All Read". An entry with no time of its own (`at` null) is only ever
 * read by itself.
 */
export function isBellEntryRead(
  state: Pick<InboxState, "bellRead" | "bellReadBefore">,
  entry: {
    readonly key: string;
    readonly signature: string;
    readonly at: string | null;
    readonly legacySignature?: string;
  },
): boolean {
  if (
    entry.at !== null &&
    state.bellReadBefore !== null &&
    Date.parse(entry.at) <= Date.parse(state.bellReadBefore)
  )
    return true;
  const value = bellSignature(entry.signature);
  return state.bellRead.some(
    (read) =>
      read.key === entry.key &&
      (read.value === value ||
        // Old clients stored only the run identity. It covers requests that already existed
        // when read, but must not swallow a later request in the same run.
        (entry.legacySignature !== undefined &&
          entry.at !== null &&
          read.value === bellSignature(entry.legacySignature) &&
          Date.parse(entry.at) <= Date.parse(read.at))),
  );
}

/**
 * One-time move of what a device used to keep to itself: each old key becomes a "put" op, oldest
 * first. `at` is when the move happens, since the old lists kept no times.
 */
export function legacyInboxOps(
  input: {
    readonly notNow?: ReadonlyArray<string>;
    readonly suggestionsAside?: ReadonlyArray<string>;
    readonly voiceAsksDone?: ReadonlyArray<number>;
    readonly bellRead?: ReadonlyArray<{ readonly key: string; readonly signature: string }>;
  },
  at: string,
): ReadonlyArray<InboxOp> {
  let ops: ReadonlyArray<InboxOp> = [];
  const put = (list: InboxListName, key: string, value?: string) => {
    ops = queueInboxOp(ops, {
      op: "put",
      list,
      key,
      at,
      ...(value === undefined ? {} : { value }),
    });
  };
  for (const key of input.notNow ?? []) put("notNow", key);
  for (const key of input.suggestionsAside ?? []) put("suggestionsAside", key);
  for (const sequence of input.voiceAsksDone ?? []) put("voiceAsksDone", String(sequence));
  for (const read of input.bellRead ?? []) put("bellRead", read.key, bellSignature(read.signature));
  return ops;
}
