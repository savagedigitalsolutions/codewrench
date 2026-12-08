import { DEFAULT_INBOX_STATE, InboxState } from "@t3tools/contracts";
import {
  applyInboxOps,
  bellSignature,
  legacyInboxOps,
  parseInboxOps,
  queueInboxOp,
  type InboxListName,
  type InboxOp,
} from "@t3tools/shared/inboxState";
import { legacySuggestionsAside } from "@t3tools/shared/director2Board";
import * as Schema from "effect/Schema";
import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

/**
 * What was put away or read (Not now, suggestions put aside, voice asks done, the bell), kept on
 * the server so every device agrees. This device keeps the server's last answer and its own
 * changes not yet saved there, so it all still works with no connection; `InboxStateSync` sends
 * the changes when it can.
 */

interface InboxStateStore {
  /** Each environment's state as the server last gave it. */
  readonly server: Readonly<Record<string, InboxState>>;
  /** This device's changes not yet saved on the server, oldest first. */
  readonly pending: Readonly<Record<string, ReadonlyArray<InboxOp>>>;
  /** Whether what this device used to keep to itself was moved over. */
  readonly migrated: boolean;
  readonly queue: (environmentId: string, op: InboxOp) => void;
  readonly setServer: (environmentId: string, state: InboxState) => void;
  /** The server saved `state`, which had `sent` applied. */
  readonly saved: (environmentId: string, sent: ReadonlyArray<InboxOp>, state: InboxState) => void;
  readonly setMigrated: () => void;
}

const isInboxState = Schema.is(InboxState);
const NO_OPS: ReadonlyArray<InboxOp> = [];

export const useInboxStateStore = create<InboxStateStore>()(
  persist(
    (set) => ({
      server: {},
      pending: {},
      migrated: false,
      queue: (environmentId, op) =>
        set((state) => {
          const before = state.pending[environmentId] ?? NO_OPS;
          const after = queueInboxOp(before, op);
          return after === before
            ? state
            : { pending: { ...state.pending, [environmentId]: after } };
        }),
      setServer: (environmentId, next) =>
        set((state) =>
          JSON.stringify(state.server[environmentId]) === JSON.stringify(next)
            ? state
            : { server: { ...state.server, [environmentId]: next } },
        ),
      saved: (environmentId, sent, next) =>
        set((state) => ({
          server: { ...state.server, [environmentId]: next },
          pending: {
            ...state.pending,
            [environmentId]: (state.pending[environmentId] ?? NO_OPS).filter(
              (op) => !sent.includes(op),
            ),
          },
        })),
      setMigrated: () => set({ migrated: true }),
    }),
    {
      name: "t3:inbox-state",
      version: 1,
      storage: createJSONStorage(() => localStorage),
      partialize: ({ server, pending, migrated }) => ({ server, pending, migrated }),
      merge: (value, current) => {
        if (!value || typeof value !== "object") return current;
        const stored = value as { server?: unknown; pending?: unknown; migrated?: unknown };
        const entries = (record: unknown): ReadonlyArray<[string, unknown]> =>
          record && typeof record === "object" ? Object.entries(record) : [];
        return {
          ...current,
          server: Object.fromEntries(
            entries(stored.server).filter((entry): entry is [string, InboxState] =>
              isInboxState(entry[1]),
            ),
          ),
          pending: Object.fromEntries(
            entries(stored.pending).map(([environmentId, ops]) => [
              environmentId,
              parseInboxOps(ops),
            ]),
          ),
          migrated: stored.migrated === true,
        };
      },
    },
  ),
);

/** One environment's inbox state as this device sees it: the server's, with unsaved changes. */
export function resolveInboxState(
  store: Pick<InboxStateStore, "server" | "pending">,
  environmentId: string | null,
  nowMs: number,
): InboxState {
  if (environmentId === null) return DEFAULT_INBOX_STATE;
  return applyInboxOps(
    store.server[environmentId] ?? DEFAULT_INBOX_STATE,
    store.pending[environmentId] ?? NO_OPS,
    nowMs,
  );
}

export function useInboxState(environmentId: string | null): InboxState {
  const server = useInboxStateStore((state) =>
    environmentId === null ? undefined : state.server[environmentId],
  );
  const pending = useInboxStateStore((state) =>
    environmentId === null ? undefined : state.pending[environmentId],
  );
  return useMemo(
    () =>
      environmentId === null
        ? DEFAULT_INBOX_STATE
        : applyInboxOps(server ?? DEFAULT_INBOX_STATE, pending ?? NO_OPS, Date.now()),
    [environmentId, server, pending],
  );
}

/** Every environment's inbox state, for lists that span environments (the bell). */
export function useInboxStates(): (environmentId: string) => InboxState {
  const server = useInboxStateStore((state) => state.server);
  const pending = useInboxStateStore((state) => state.pending);
  return useMemo(() => {
    const resolved = new Map<string, InboxState>();
    const nowMs = Date.now();
    return (environmentId: string) => {
      const known = resolved.get(environmentId);
      if (known) return known;
      const state = resolveInboxState({ server, pending }, environmentId, nowMs);
      resolved.set(environmentId, state);
      return state;
    };
  }, [server, pending]);
}

export function inboxPut(
  environmentId: string,
  list: InboxListName,
  key: string,
  value?: string,
): void {
  useInboxStateStore.getState().queue(environmentId, {
    op: "put",
    list,
    key,
    at: new Date().toISOString(),
    ...(value === undefined ? {} : { value }),
  });
}

export function inboxRemove(environmentId: string, list: InboxListName, key: string): void {
  useInboxStateStore.getState().queue(environmentId, { op: "remove", list, key });
}

/** Marks one bell entry read as it is now; it shows again when its `signature` changes. */
export function markBellRead(environmentId: string, key: string, signature: string): void {
  inboxPut(environmentId, "bellRead", key, bellSignature(signature));
}

/** "Mark All Read" for one environment: everything in the bell up to `at` is read. */
export function inboxReadAll(environmentId: string, at: string): void {
  useInboxStateStore.getState().queue(environmentId, { op: "readAll", at });
}

const LEGACY_SUGGESTIONS_KEY = "wb-director2-suggestions-aside";
const LEGACY_VOICE_ASKS_KEY = "wb-director2-voice-asks-done";
const LEGACY_TASK_ACTIONS_KEY = "t3:agents:task-actions";
const LEGACY_PROFILES_KEY = "workbench:profiles:v1";
/** Keys that held nothing else, removed once their contents are moved. */
export const LEGACY_INBOX_KEYS = [
  LEGACY_SUGGESTIONS_KEY,
  LEGACY_VOICE_ASKS_KEY,
  LEGACY_TASK_ACTIONS_KEY,
] as const;

const parseJson = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const persistedState = (stored: unknown): Record<string, unknown> => {
  const state = (stored as { state?: unknown } | null)?.state;
  return state && typeof state === "object" ? (state as Record<string, unknown>) : {};
};

/**
 * What this device kept to itself before the inbox moved to the server, as changes to send: the
 * bell's read entries go to the environment each thread is on, the rest to every environment in
 * `environmentIds` (the old lists did not say which one they were for).
 */
export function legacyInboxOpsByEnvironment(
  read: (key: string) => string | null,
  environmentIds: ReadonlyArray<string>,
  at: string,
): Readonly<Record<string, ReadonlyArray<InboxOp>>> {
  const notNow = persistedState(parseJson(read(LEGACY_TASK_ACTIONS_KEY))).notNow;
  const voiceAsks = parseJson(read(LEGACY_VOICE_ASKS_KEY));
  const shared = {
    notNow: Array.isArray(notNow)
      ? notNow.filter((key): key is string => typeof key === "string")
      : [],
    suggestionsAside: legacySuggestionsAside(parseJson(read(LEGACY_SUGGESTIONS_KEY))),
    voiceAsksDone: Array.isArray(voiceAsks)
      ? voiceAsks.filter((sequence): sequence is number => typeof sequence === "number")
      : [],
  };
  const bellRead = new Map<string, Array<{ key: string; signature: string }>>();
  const dismissed = persistedState(parseJson(read(LEGACY_PROFILES_KEY))).dismissedAttention;
  for (const [session, signature] of Object.entries(
    dismissed && typeof dismissed === "object" ? dismissed : {},
  )) {
    const parts = parseJson(session);
    if (!Array.isArray(parts) || typeof signature !== "string") continue;
    const [environmentId, threadId] = parts as ReadonlyArray<unknown>;
    if (typeof environmentId !== "string" || typeof threadId !== "string") continue;
    bellRead.set(environmentId, [
      ...(bellRead.get(environmentId) ?? []),
      { key: threadId, signature },
    ]);
  }
  const result: Record<string, ReadonlyArray<InboxOp>> = {};
  for (const environmentId of new Set([...environmentIds, ...bellRead.keys()])) {
    const ops = legacyInboxOps(
      {
        ...(environmentIds.includes(environmentId) ? shared : {}),
        bellRead: bellRead.get(environmentId) ?? [],
      },
      at,
    );
    if (ops.length > 0) result[environmentId] = ops;
  }
  return result;
}
