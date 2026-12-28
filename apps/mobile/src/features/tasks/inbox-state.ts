import { DEFAULT_INBOX_STATE, type InboxState, type InboxStateEntry } from "@t3tools/contracts";
import { applyInboxOps, inboxKeys, type InboxOp } from "@t3tools/shared/inboxState";

import {
  dropSentInboxOps,
  parseInboxPending,
  queueInboxPending,
  type InboxPending,
} from "../../lib/inboxPending";

export const MOBILE_TASKS_INBOX_STORAGE_KEY = "t3code.tasks.inbox-state.v1";

export interface InboxKeyValueStorage {
  readonly getItem: (key: string) => string | null | Promise<string | null>;
  readonly setItem: (key: string, value: string) => void | Promise<void>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_OPS: ReadonlyArray<InboxOp> = [];

function createMemoryStorage(): InboxKeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

let cachedDefaultStoragePromise: Promise<InboxKeyValueStorage> | null = null;

function isTestProcess(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.env === "object" &&
    process.env !== null &&
    Boolean(process.env.VITEST)
  );
}

function loadDefaultStorage(): Promise<InboxKeyValueStorage> {
  if (cachedDefaultStoragePromise !== null) return cachedDefaultStoragePromise;
  if (isTestProcess()) {
    const memory = createMemoryStorage();
    cachedDefaultStoragePromise = Promise.resolve(memory);
    return cachedDefaultStoragePromise;
  }
  cachedDefaultStoragePromise = (async () => {
    try {
      const mod = (await import("expo-sqlite/kv-store")) as {
        readonly default?: InboxKeyValueStorage;
        readonly Storage?: InboxKeyValueStorage;
      };
      const candidate = mod.default ?? mod.Storage;
      if (
        candidate &&
        typeof candidate.getItem === "function" &&
        typeof candidate.setItem === "function"
      ) {
        return candidate;
      }
    } catch {
      // Fall back to in-memory storage when native SQLite KV is unavailable.
    }
    return createMemoryStorage();
  })();
  return cachedDefaultStoragePromise;
}

function createLazyDefaultStorage(): InboxKeyValueStorage {
  return {
    getItem: async (key) => {
      const storage = await loadDefaultStorage();
      return await storage.getItem(key);
    },
    setItem: async (key, value) => {
      const storage = await loadDefaultStorage();
      await storage.setItem(key, value);
    },
  };
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function sameInboxState(a: InboxState | undefined, b: InboxState): boolean {
  if (!a) return false;
  if (a === b) return true;
  return (
    a.bellReadBefore === b.bellReadBefore &&
    sameEntries(a.notNow, b.notNow) &&
    sameEntries(a.suggestionsAside, b.suggestionsAside) &&
    sameEntries(a.voiceAsksDone, b.voiceAsksDone) &&
    sameEntries(a.bellRead, b.bellRead)
  );
}

function sameEntries(
  a: ReadonlyArray<InboxStateEntry>,
  b: ReadonlyArray<InboxStateEntry>,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      !left ||
      !right ||
      left.key !== right.key ||
      left.at !== right.at ||
      left.value !== right.value
    ) {
      return false;
    }
  }
  return true;
}

function decodeStoredPending(raw: string | null): InboxPending {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const candidate =
      "pending" in parsed ? (parsed as { readonly pending?: unknown }).pending : parsed;
    return parseInboxPending(candidate) ?? {};
  } catch {
    return {};
  }
}

function mergeHydratedPending(hydrated: InboxPending, inMemory: InboxPending): InboxPending {
  let merged = hydrated;
  for (const [environmentId, ops] of Object.entries(inMemory)) {
    for (const op of ops) {
      merged = queueInboxPending(merged, environmentId, op);
    }
  }
  return merged;
}

export type LocalInboxOpListener = (environmentId: string, op: InboxOp) => void;

export interface MobileInboxStateStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly onLocalOp: (listener: LocalInboxOpListener) => () => void;
  readonly getVersion: () => number;
  readonly whenHydrated: () => Promise<void>;
  readonly getPending: (environmentId: string) => ReadonlyArray<InboxOp>;
  readonly getInboxState: (environmentId: string, nowMs?: number) => InboxState;
  readonly getNotNowKeys: (environmentId: string, nowMs?: number) => ReadonlySet<string>;
  readonly putNotNow: (environmentId: string, key: string, at?: string) => InboxOp | null;
  readonly removeNotNow: (environmentId: string, key: string) => InboxOp | null;
  readonly setServerInboxState: (environmentId: string, state: InboxState) => void;
  readonly dropConfirmedOps: (environmentId: string, sent: ReadonlyArray<InboxOp>) => void;
  readonly reset: () => void;
}

export function createMobileInboxStateStore(options?: {
  readonly storage?: InboxKeyValueStorage;
  readonly storageKey?: string;
  readonly now?: () => number;
}): MobileInboxStateStore {
  const storage = options?.storage ?? createLazyDefaultStorage();
  const storageKey = options?.storageKey ?? MOBILE_TASKS_INBOX_STORAGE_KEY;
  const now = options?.now ?? Date.now;

  let serverByEnv: Record<string, InboxState> = {};
  let pendingByEnv: InboxPending = {};
  let version = 0;
  let isHydrated = false;
  let dirtyBeforeHydration = false;
  let hydrationCancelledByReset = false;
  let persistChain: Promise<void> = Promise.resolve();
  const notNowCache = new Map<string, ReadonlySet<string>>();
  const listeners = new Set<() => void>();
  const localOpListeners = new Set<LocalInboxOpListener>();

  const bumpAndNotify = () => {
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  const flushPersist = (snapshot: InboxPending): Promise<void> => {
    const encoded = JSON.stringify({ pending: snapshot });
    persistChain = persistChain
      .then(() => Promise.resolve(storage.setItem(storageKey, encoded)))
      .catch(() => undefined);
    return persistChain;
  };

  const persistPending = (snapshot: InboxPending) => {
    if (!isHydrated) {
      dirtyBeforeHydration = true;
      return;
    }
    void flushPersist(snapshot);
  };

  const finishHydration = (raw: string | null): Promise<void> | undefined => {
    let shouldNotify = false;
    if (!hydrationCancelledByReset) {
      const hydrated = decodeStoredPending(raw);
      if (Object.keys(hydrated).length > 0) {
        pendingByEnv = mergeHydratedPending(hydrated, pendingByEnv);
        notNowCache.clear();
        shouldNotify = true;
      }
    }
    isHydrated = true;
    const persistPromise = dirtyBeforeHydration ? flushPersist(pendingByEnv) : undefined;
    dirtyBeforeHydration = false;
    if (shouldNotify) {
      bumpAndNotify();
    }
    return persistPromise;
  };

  let hydrationPromise: Promise<void>;
  try {
    const initial = storage.getItem(storageKey);
    if (initial !== null && typeof initial === "object" && "then" in initial) {
      hydrationPromise = initial.then(
        (raw) => finishHydration(raw),
        () => finishHydration(null),
      );
    } else {
      const persistPromise = finishHydration(initial);
      hydrationPromise = persistPromise ?? Promise.resolve();
    }
  } catch {
    const persistPromise = finishHydration(null);
    hydrationPromise = persistPromise ?? Promise.resolve();
  }

  const enqueueOp = (environmentId: string, op: InboxOp): InboxOp | null => {
    const envId = environmentId.trim();
    if (!envId) return null;
    pendingByEnv = queueInboxPending(pendingByEnv, envId, op);
    notNowCache.delete(envId);
    persistPending(pendingByEnv);
    for (const listener of localOpListeners) {
      listener(envId, op);
    }
    bumpAndNotify();
    return op;
  };

  const getInboxState = (environmentId: string, nowMs = now()): InboxState => {
    const base = serverByEnv[environmentId] ?? DEFAULT_INBOX_STATE;
    const pending = pendingByEnv[environmentId] ?? EMPTY_OPS;
    return applyInboxOps(base, pending, nowMs);
  };

  const getNotNowKeys = (environmentId: string, nowMs?: number): ReadonlySet<string> => {
    const resolved = inboxKeys(getInboxState(environmentId, nowMs).notNow);
    const next = resolved.size === 0 ? EMPTY_SET : resolved;
    if (nowMs !== undefined) return next;
    const previous = notNowCache.get(environmentId);
    if (previous && sameStringSet(previous, next)) {
      return previous;
    }
    notNowCache.set(environmentId, next);
    return next;
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onLocalOp: (listener) => {
      localOpListeners.add(listener);
      return () => {
        localOpListeners.delete(listener);
      };
    },
    getVersion: () => version,
    whenHydrated: () => hydrationPromise,
    getPending: (environmentId) => pendingByEnv[environmentId] ?? EMPTY_OPS,
    getInboxState,
    getNotNowKeys,
    putNotNow: (environmentId, key, at) => {
      const trimmed = key.trim();
      if (!trimmed) return null;
      return enqueueOp(environmentId, {
        op: "put",
        list: "notNow",
        key: trimmed,
        at: at ?? new Date(now()).toISOString(),
      });
    },
    removeNotNow: (environmentId, key) => {
      const trimmed = key.trim();
      if (!trimmed) return null;
      return enqueueOp(environmentId, {
        op: "remove",
        list: "notNow",
        key: trimmed,
      });
    },
    setServerInboxState: (environmentId, state) => {
      const envId = environmentId.trim();
      if (!envId) return;
      if (sameInboxState(serverByEnv[envId], state)) return;
      serverByEnv = { ...serverByEnv, [envId]: state };
      notNowCache.delete(envId);
      bumpAndNotify();
    },
    dropConfirmedOps: (environmentId, sent) => {
      const envId = environmentId.trim();
      if (!envId || sent.length === 0) return;
      const next = dropSentInboxOps(pendingByEnv, envId, sent);
      if (next === pendingByEnv) return;
      pendingByEnv = next;
      notNowCache.delete(envId);
      persistPending(pendingByEnv);
      bumpAndNotify();
    },
    reset: () => {
      if (!isHydrated) {
        hydrationCancelledByReset = true;
      }
      serverByEnv = {};
      pendingByEnv = {};
      notNowCache.clear();
      persistPending(pendingByEnv);
      bumpAndNotify();
    },
  };
}

export const mobileInboxStateStore: MobileInboxStateStore = createMobileInboxStateStore();
