import { DEFAULT_INBOX_STATE } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  MOBILE_TASKS_INBOX_STORAGE_KEY,
  createMobileInboxStateStore,
  type InboxKeyValueStorage,
} from "./inbox-state";

function makeSyncStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const storage: InboxKeyValueStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
  return { map, storage };
}

describe("createMobileInboxStateStore", () => {
  const baseNow = Date.parse("2026-11-22T12:00:00.000Z");

  it("puts items off, brings them back, and preserves Set identity when unchanged", async () => {
    const { storage, map } = makeSyncStorage();
    const store = createMobileInboxStateStore({ storage, now: () => baseNow });

    expect(store.getNotNowKeys("home").size).toBe(0);
    store.putNotNow("home", "thread:1|r1");

    const firstRead = store.getNotNowKeys("home");
    const secondRead = store.getNotNowKeys("home");
    expect([...firstRead]).toEqual(["thread:1|r1"]);
    expect(secondRead).toBe(firstRead);
    expect(store.getNotNowKeys("laptop").size).toBe(0);

    // Persists pending ops under dedicated KV key.
    await Promise.resolve();
    expect(map.get(MOBILE_TASKS_INBOX_STORAGE_KEY)).toContain("thread:1|r1");

    store.removeNotNow("home", "thread:1|r1");
    expect(store.getNotNowKeys("home").size).toBe(0);
  });

  it("hydrates persisted pending ops across restarts and persists merged early local taps after async hydration finishes", async () => {
    let resolveLoad!: (value: string | null) => void;
    const savedMap = new Map<string, string>();
    const setItemSpy = vi.fn((key: string, value: string) => {
      savedMap.set(key, value);
    });
    const asyncStorage: InboxKeyValueStorage = {
      getItem: () =>
        new Promise<string | null>((resolve) => {
          resolveLoad = resolve;
        }),
      setItem: setItemSpy,
    };

    const store = createMobileInboxStateStore({ storage: asyncStorage, now: () => baseNow });

    // User taps Not Now on a fresh item before async storage finishes loading.
    store.putNotNow("home", "thread:early|r2");
    expect([...store.getNotNowKeys("home")]).toEqual(["thread:early|r2"]);
    // Must not overwrite storage before initial getItem resolves.
    await Promise.resolve();
    expect(setItemSpy).not.toHaveBeenCalled();

    // Async storage resolves with an offline pending op from the previous session.
    resolveLoad(
      JSON.stringify({
        pending: {
          home: [
            {
              op: "put",
              list: "notNow",
              key: "thread:hydrated|r1",
              at: "2026-11-22T11:55:00.000Z",
            },
          ],
        },
      }),
    );
    await store.whenHydrated();

    expect(store.getNotNowKeys("home")).toEqual(new Set(["thread:hydrated|r1", "thread:early|r2"]));
    expect(setItemSpy).toHaveBeenCalledOnce();

    // Restarting from the persisted storage value keeps both the hydrated and early ops.
    const persistedRaw = savedMap.get(MOBILE_TASKS_INBOX_STORAGE_KEY)!;
    const restarted = createMobileInboxStateStore({
      storage: makeSyncStorage({ [MOBILE_TASKS_INBOX_STORAGE_KEY]: persistedRaw }).storage,
      now: () => baseNow,
    });
    expect(restarted.getNotNowKeys("home")).toEqual(
      new Set(["thread:hydrated|r1", "thread:early|r2"]),
    );
  });

  it("does not resurrect pre-reset persisted pending ops when reset runs before async hydration completes", async () => {
    let resolveLoad!: (value: string | null) => void;
    const savedMap = new Map<string, string>();
    const asyncStorage: InboxKeyValueStorage = {
      getItem: () =>
        new Promise<string | null>((resolve) => {
          resolveLoad = resolve;
        }),
      setItem: (key, value) => {
        savedMap.set(key, value);
      },
    };

    const store = createMobileInboxStateStore({ storage: asyncStorage, now: () => baseNow });
    store.reset();
    store.putNotNow("home", "thread:after-reset|r3");

    resolveLoad(
      JSON.stringify({
        pending: {
          home: [
            {
              op: "put",
              list: "notNow",
              key: "thread:stale-before-reset|r1",
              at: "2026-11-22T11:55:00.000Z",
            },
          ],
        },
      }),
    );
    await store.whenHydrated();

    expect([...store.getNotNowKeys("home")]).toEqual(["thread:after-reset|r3"]);
    const persistedRaw = savedMap.get(MOBILE_TASKS_INBOX_STORAGE_KEY)!;
    expect(persistedRaw).toContain("thread:after-reset|r3");
    expect(persistedRaw).not.toContain("thread:stale-before-reset|r1");
  });

  it("merges server inboxState from Desktop with unsent local pending ops and drops confirmed ops", () => {
    const { storage } = makeSyncStorage();
    const onLocalOp = vi.fn();
    const store = createMobileInboxStateStore({ storage, now: () => baseNow });
    store.onLocalOp(onLocalOp);

    // Desktop puts "thread:desktop|r1" off.
    store.setServerInboxState("home", {
      ...DEFAULT_INBOX_STATE,
      notNow: [{ key: "thread:desktop|r1", at: "2026-11-22T11:50:00.000Z" }],
    });
    expect([...store.getNotNowKeys("home")]).toEqual(["thread:desktop|r1"]);

    // Mobile puts "thread:mobile|r2" off while offline.
    const putOp = store.putNotNow("home", "thread:mobile|r2");
    expect(putOp).not.toBeNull();
    expect(onLocalOp).toHaveBeenCalledExactlyOnceWith("home", putOp);
    expect(store.getNotNowKeys("home")).toEqual(new Set(["thread:desktop|r1", "thread:mobile|r2"]));

    // Server confirms the mobile op and broadcasts updated settings; confirmed op drops from pending.
    store.setServerInboxState("home", {
      ...DEFAULT_INBOX_STATE,
      notNow: [
        { key: "thread:desktop|r1", at: "2026-11-22T11:50:00.000Z" },
        { key: "thread:mobile|r2", at: putOp!.op === "put" ? putOp!.at : "" },
      ],
    });
    store.dropConfirmedOps("home", [putOp!]);
    expect(store.getPending("home")).toEqual([]);
    expect(store.getNotNowKeys("home")).toEqual(new Set(["thread:desktop|r1", "thread:mobile|r2"]));

    // Desktop later brings "thread:desktop|r1" back.
    store.setServerInboxState("home", {
      ...DEFAULT_INBOX_STATE,
      notNow: [{ key: "thread:mobile|r2", at: putOp!.op === "put" ? putOp!.at : "" }],
    });
    expect([...store.getNotNowKeys("home")]).toEqual(["thread:mobile|r2"]);
  });
});
