import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({}));

import { SESSION_FILTER_CHOICES } from "../lib/sessionFilter";
import * as MobilePreferences from "./mobile-preferences";
import { MobileDatabase, type StoredPreferencesJson } from "./mobile-database";
import { MobileSecureStorage } from "./mobile-secure-storage";

function preferenceStore(initial: Record<string, unknown>) {
  let stored: StoredPreferencesJson = { payload: JSON.stringify(initial), updatedAt: 1 };
  const database = MobileDatabase.of({
    loadCache: () => Effect.succeed(Option.none()),
    listCache: () => Effect.succeed([]),
    saveCache: () => Effect.void,
    removeCache: () => Effect.void,
    clearCacheKind: () => Effect.void,
    clearEnvironmentCache: () => Effect.void,
    clearAllCaches: Effect.void,
    inspectCaches: Effect.succeed([]),
    loadPreferencesJson: Effect.sync(() => Option.some(stored)),
    savePreferencesJson: (payload, updatedAt) =>
      Effect.sync(() => {
        stored = { payload, updatedAt };
      }),
  });
  return MobilePreferences.make().pipe(
    Effect.provideService(MobileDatabase, database),
    Effect.provideService(MobileSecureStorage, {
      getItem: () => Effect.succeed(null),
      setItem: () => Effect.void,
      removeItem: () => Effect.void,
    }),
  );
}

describe("persisted mobile session filter", () => {
  it.effect("round-trips every choice through a fresh store and retains other preferences", () =>
    Effect.gen(function* () {
      const make = preferenceStore({ threadListSettledShelfExpanded: true, baseFontSize: 17 });
      const first = yield* make;
      for (const { value } of SESSION_FILTER_CHOICES) {
        yield* first.savePatch({ sessionFilter: value });
        const reopened = yield* make;
        expect(yield* reopened.load).toEqual({
          sessionFilter: value,
          threadListSettledShelfExpanded: true,
          baseFontSize: 17,
        });
      }
    }),
  );

  it.effect("discards unknown stored filters without discarding other preferences", () =>
    Effect.gen(function* () {
      for (const sessionFilter of ["unknown", null, 42]) {
        const store = yield* preferenceStore({ sessionFilter, baseFontSize: 17 });
        expect(yield* store.load).toEqual({ baseFontSize: 17 });
      }
      const legacy = yield* preferenceStore({});
      expect(yield* legacy.load).toEqual({});
    }),
  );
});

describe("persisted quiet hours", () => {
  it.effect("keeps valid quiet hours and turning them off, and drops unreadable ones", () =>
    Effect.gen(function* () {
      const kept = yield* preferenceStore({ notifyQuietHours: { start: "22:00", end: "07:00" } });
      expect(yield* kept.load).toEqual({ notifyQuietHours: { start: "22:00", end: "07:00" } });
      const off = yield* preferenceStore({ notifyQuietHours: null });
      expect(yield* off.load).toEqual({ notifyQuietHours: null });
      for (const notifyQuietHours of [{ start: "25:00", end: "07:00" }, "22:00", 7]) {
        const store = yield* preferenceStore({ notifyQuietHours, baseFontSize: 17 });
        expect(yield* store.load).toEqual({ baseFontSize: 17 });
      }
    }),
  );
});

describe("muted threads", () => {
  const a = { environmentId: "env-1", threadId: "thread-a" };
  const b = { environmentId: "env-1", threadId: "thread-b" };

  it("toggles one thread and keeps the others", () => {
    const once = MobilePreferences.toggleMutedThread(undefined, a);
    expect(once).toEqual([a]);
    expect(MobilePreferences.toggleMutedThread([a, b], a)).toEqual([b]);
  });

  it("keeps only the newest when the cap is reached", () => {
    const full = Array.from({ length: MobilePreferences.MAX_MUTED_THREADS }, (_, index) => ({
      environmentId: "env-1",
      threadId: `thread-${index}`,
    }));
    const next = MobilePreferences.toggleMutedThread(full, a);
    expect(next).toHaveLength(MobilePreferences.MAX_MUTED_THREADS);
    expect(next.at(-1)).toEqual(a);
    expect(next[0]?.threadId).toBe("thread-1");
  });

  it.effect("stores well-formed entries and drops the rest", () =>
    Effect.gen(function* () {
      const store = yield* preferenceStore({
        mutedThreads: [a, { environmentId: 1, threadId: "x" }, "thread", null],
      });
      expect(yield* store.load).toEqual({ mutedThreads: [a] });
    }),
  );
});
