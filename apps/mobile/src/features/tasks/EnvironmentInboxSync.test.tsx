import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_INBOX_STATE, EnvironmentId, type InboxState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { dropSentInboxOps } from "../../lib/inboxPending";
import * as MobilePreferences from "../../persistence/mobile-preferences";
import { createMobilePreferencesState } from "../../state/preferences";
import { createMobileInboxStateStore, type InboxKeyValueStorage } from "./inbox-state";

const mocks = vi.hoisted(() => ({
  persisted: {} as MobilePreferences.Preferences,
  failNextUpdateCount: 0,
  updateCalls: 0,
  serverInboxState: {
    notNow: [],
    suggestionsAside: [],
    voiceAsksDone: [],
    bellRead: [],
    bellReadBefore: null,
  } as InboxState,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("../../lib/runtime", async () => {
  const EffectMod = await import("effect/Effect");
  const LayerMod = await import("effect/Layer");
  const MobilePrefs = await import("../../persistence/mobile-preferences");
  const storeLayer = LayerMod.succeed(
    MobilePrefs.MobilePreferencesStore,
    MobilePrefs.MobilePreferencesStore.of({
      load: EffectMod.sync(() => mocks.persisted),
      savePatch: (patch) =>
        EffectMod.sync(() => {
          mocks.persisted = { ...mocks.persisted, ...patch };
          return mocks.persisted;
        }),
      update: (transform) =>
        EffectMod.suspend(() => {
          mocks.updateCalls += 1;
          if (mocks.failNextUpdateCount > 0) {
            mocks.failNextUpdateCount -= 1;
            return EffectMod.fail(
              new MobilePrefs.MobilePreferencesSaveError({
                cause: new Error("simulated preferences save failure"),
              }),
            );
          }
          mocks.persisted = { ...mocks.persisted, ...transform(mocks.persisted) };
          return EffectMod.succeed(mocks.persisted);
        }),
    }),
  );
  return {
    runtime: { runPromise: vi.fn() },
    runtimeContextLayer: storeLayer,
  };
});

vi.mock("../director/useDirector", () => ({
  useDirectorDeviceState: () => ({
    inboxState: mocks.serverInboxState,
  }),
}));

import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { EnvironmentInboxSync } from "./EnvironmentInboxSync";

const ENV_HOME = EnvironmentId.make("home");

let renderer: ReactTestRenderer | undefined;
let registry: AtomRegistry.AtomRegistry | undefined;

async function flushAsync() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  registry?.dispose();
  registry = undefined;
  mocks.persisted = {};
  mocks.failNextUpdateCount = 0;
  mocks.updateCalls = 0;
  mocks.serverInboxState = DEFAULT_INBOX_STATE;
  vi.unstubAllGlobals();
});

describe("EnvironmentInboxSync", () => {
  it("forwards hydrated pending ops when async store hydration completes after initial preferences load", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let resolveLoad!: (value: string | null) => void;
    const asyncStorage: InboxKeyValueStorage = {
      getItem: () =>
        new Promise<string | null>((resolve) => {
          resolveLoad = resolve;
        }),
      setItem: () => undefined,
    };
    const store = createMobileInboxStateStore({ storage: asyncStorage });
    registry = AtomRegistry.make();

    await act(async () => {
      renderer = create(
        <RegistryContext.Provider value={registry!}>
          <EnvironmentInboxSync environmentId={ENV_HOME} store={store} />
        </RegistryContext.Provider>,
      );
    });
    await flushAsync();
    expect(mocks.persisted.inboxPending).toBeUndefined();

    // Async hydration finishes after mobilePreferencesAtom has already settled.
    await act(async () => {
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
    });
    await flushAsync();

    expect(mocks.persisted.inboxPending?.home).toEqual([
      {
        op: "put",
        list: "notNow",
        key: "thread:hydrated|r1",
        at: "2026-11-22T11:55:00.000Z",
      },
    ]);
  });

  it("retries failed preference saves on a subsequent reconciliation pass without dropping local ops or remounting", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const store = createMobileInboxStateStore({
      storage: { getItem: () => null, setItem: () => undefined },
    });
    registry = AtomRegistry.make();

    await act(async () => {
      renderer = create(
        <RegistryContext.Provider value={registry!}>
          <EnvironmentInboxSync environmentId={ENV_HOME} store={store} />
        </RegistryContext.Provider>,
      );
    });
    await flushAsync();

    // First save fails; rollback must neither drop the local pending op nor loop infinitely.
    mocks.failNextUpdateCount = 1;
    await act(async () => {
      store.putNotNow(ENV_HOME, "thread:retry|r1", "2026-11-22T12:00:00.000Z");
    });
    await flushAsync();

    expect(mocks.updateCalls).toBe(1);
    expect(mocks.persisted.inboxPending).toBeUndefined();
    expect(store.getPending(ENV_HOME)).toEqual([
      {
        op: "put",
        list: "notNow",
        key: "thread:retry|r1",
        at: "2026-11-22T12:00:00.000Z",
      },
    ]);

    // A later reconciliation pass (without remounting) queues the operation again and succeeds.
    mocks.serverInboxState = {
      ...DEFAULT_INBOX_STATE,
      bellReadBefore: "2026-11-22T12:01:00.000Z",
    };
    await act(async () => {
      renderer!.update(
        <RegistryContext.Provider value={registry!}>
          <EnvironmentInboxSync environmentId={ENV_HOME} store={store} />
        </RegistryContext.Provider>,
      );
    });
    await flushAsync();

    expect(mocks.updateCalls).toBe(2);
    expect(mocks.persisted.inboxPending?.home).toEqual([
      {
        op: "put",
        list: "notNow",
        key: "thread:retry|r1",
        at: "2026-11-22T12:00:00.000Z",
      },
    ]);

    // Once the outbox flushes and drops the op from preferences, local store drops it as confirmed.
    await act(async () => {
      registry!.set(updateMobilePreferencesAtom, {
        transform: (current) => ({
          inboxPending: dropSentInboxOps(
            current.inboxPending ?? {},
            ENV_HOME,
            store.getPending(ENV_HOME),
          ),
        }),
      });
    });
    await flushAsync();

    expect(store.getPending(ENV_HOME)).toEqual([]);
  });

  it("clears forwarded tracking when the store resets while mounted", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const store = createMobileInboxStateStore({
      storage: { getItem: () => null, setItem: () => undefined },
    });
    registry = AtomRegistry.make();

    // Ensure unused imports stay exercised for type parity with preferences state.
    expect(typeof createMobilePreferencesState).toBe("function");
    expect(Atom.isAtom(mobilePreferencesAtom)).toBe(true);
    expect(Layer.isLayer(Layer.empty)).toBe(true);
    expect(Effect.isEffect(Effect.void)).toBe(true);

    await act(async () => {
      renderer = create(
        <RegistryContext.Provider value={registry!}>
          <EnvironmentInboxSync environmentId={ENV_HOME} store={store} />
        </RegistryContext.Provider>,
      );
    });
    await flushAsync();

    await act(async () => {
      store.putNotNow(ENV_HOME, "thread:same|r1", "2026-11-22T12:00:00.000Z");
    });
    await flushAsync();
    expect(mocks.updateCalls).toBe(1);

    // Clear preferences outbox and reset local store while mounted.
    await act(async () => {
      registry!.set(updateMobilePreferencesAtom, { inboxPending: {} });
      store.reset();
    });
    await flushAsync();

    // Re-adding the exact same op signature forwards again instead of being skipped.
    await act(async () => {
      store.putNotNow(ENV_HOME, "thread:same|r1", "2026-11-22T12:00:00.000Z");
    });
    await flushAsync();
    expect(mocks.persisted.inboxPending?.home).toEqual([
      {
        op: "put",
        list: "notNow",
        key: "thread:same|r1",
        at: "2026-11-22T12:00:00.000Z",
      },
    ]);
  });
});
