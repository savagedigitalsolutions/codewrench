/**
 * Environment-scoped settings hooks.
 *
 * Abstracts the split between server-authoritative settings (persisted in
 * `settings.json` on the server, fetched via `server.getConfig`) and
 * client-only settings (persisted in localStorage).
 *
 * Live server settings always require an environment id. Primary-environment
 * access is intentionally named as such so environment-sensitive consumers
 * cannot silently read the wrong server's settings.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProviderInstanceMutation,
  type ServerConfig,
  ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  type ClientSettingsPatch,
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type EnvironmentIdentificationMode,
  type SidebarProjectGroupingMode,
  type SidebarProjectSortOrder,
  type SidebarTextSize,
  type SidebarThreadOrder,
  type AgentBriefSettings,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  filterSharedServerPatch,
  splitSharedServerPatch,
  supportsSharedSettingsSync,
} from "@t3tools/client-runtime/state/shared-settings";
import { ensureLocalApi } from "~/localApi";
import { useUiStateStore } from "~/uiStateStore";
import {
  getThemeDefinition,
  getThemePreviewSidebarArtwork,
  resolveThemeHalf,
  subscribeToThemePreview,
  themeAllowsSidebarArtwork,
} from "~/themePalette";
import * as Struct from "effect/Struct";
import { AsyncResult } from "effect/unstable/reactivity";
import { toastManager } from "~/components/ui/toast";
import { isHostedStaticApp } from "~/hostedPairing";
import { primaryServerSettingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { useTheme } from "./useTheme";

const CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE = "[CLIENT_SETTINGS]";

type UnifiedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

const clientSettingsListeners = new Set<() => void>();
const clientSettingsHydrationListeners = new Set<() => void>();
type ClientSettingsHydrationStatus = "pending" | "ready" | "failed" | "retrying";
let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
let clientSettingsHydrationStatus: ClientSettingsHydrationStatus = "pending";
let clientSettingsHydrationPromise: Promise<void> | null = null;
let clientSettingsHydrationGeneration = 0;
let clientSettingsPersistenceQueue: Promise<void> = Promise.resolve();
let deferredClientSettingsPatchCount = 0;
const seededSharedSidebarPreferences = new Set<string>();

function emitClientSettingsChange() {
  for (const listener of clientSettingsListeners) {
    listener();
  }
}

function emitClientSettingsHydrationChange() {
  for (const listener of clientSettingsHydrationListeners) {
    listener();
  }
}

function getClientSettingsSnapshot(): ClientSettings {
  return clientSettingsSnapshot;
}

function replaceClientSettingsSnapshot(settings: ClientSettings): void {
  clientSettingsSnapshot = settings;
  emitClientSettingsChange();
}

function setClientSettingsHydrationStatus(nextStatus: ClientSettingsHydrationStatus): void {
  if (clientSettingsHydrationStatus === nextStatus) {
    return;
  }
  clientSettingsHydrationStatus = nextStatus;
  emitClientSettingsHydrationChange();
}

function subscribeClientSettings(listener: () => void): () => void {
  clientSettingsListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsListeners.delete(listener);
  };
}

function getClientSettingsHydratedSnapshot(): boolean {
  return clientSettingsHydrationStatus === "ready";
}

function getClientSettingsHydrationStatusSnapshot(): ClientSettingsHydrationStatus {
  return clientSettingsHydrationStatus;
}

function subscribeClientSettingsHydration(listener: () => void): () => void {
  clientSettingsHydrationListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsHydrationListeners.delete(listener);
  };
}

async function hydrateClientSettings(): Promise<void> {
  if (clientSettingsHydrationStatus === "ready") {
    return;
  }
  if (clientSettingsHydrationPromise) {
    return clientSettingsHydrationPromise;
  }

  const hydrationGeneration = clientSettingsHydrationGeneration;
  setClientSettingsHydrationStatus(
    clientSettingsHydrationStatus === "failed" || clientSettingsHydrationStatus === "retrying"
      ? "retrying"
      : "pending",
  );
  const nextHydration = (async () => {
    try {
      const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
      if (hydrationGeneration !== clientSettingsHydrationGeneration) {
        return;
      }
      if (persistedSettings) {
        replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, ...persistedSettings });
      }
      setClientSettingsHydrationStatus("ready");
    } catch (error) {
      if (hydrationGeneration === clientSettingsHydrationGeneration) {
        setClientSettingsHydrationStatus("failed");
      }
      console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} hydrate failed`, {
        operation: "hydrate",
        ...safeErrorLogAttributes(error),
      });
      throw error;
    }
  })();

  const hydrationPromise = nextHydration.finally(() => {
    if (clientSettingsHydrationPromise === hydrationPromise) {
      clientSettingsHydrationPromise = null;
    }
  });
  clientSettingsHydrationPromise = hydrationPromise;

  return clientSettingsHydrationPromise;
}

const defaultClientSettingsPersistence = (settings: ClientSettings): Promise<void> =>
  ensureLocalApi().persistence.setClientSettings(settings);

function enqueueClientSettingsPersistence<A>(work: () => Promise<A>): Promise<A> {
  const result = clientSettingsPersistenceQueue.then(work);
  clientSettingsPersistenceQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function persistClientSettingsPatch(
  patch: ClientSettingsPatch,
  persist: (settings: ClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<void> {
  // Patches queued before hydration must publish before newer optimistic patches.
  const deferPatch =
    clientSettingsHydrationStatus !== "ready" || deferredClientSettingsPatchCount > 0;
  if (deferPatch) {
    deferredClientSettingsPatchCount += 1;
  } else {
    replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
  }
  return enqueueClientSettingsPersistence(async () => {
    if (deferPatch) {
      try {
        if (clientSettingsHydrationStatus !== "ready") {
          await hydrateClientSettings();
        }
        replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
      } finally {
        deferredClientSettingsPatchCount -= 1;
      }
    }
    await persist(getClientSettingsSnapshot());
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} persist failed`, {
      operation: "persist",
      ...safeErrorLogAttributes(error),
    });
  });
}

/**
 * Persists a client-settings update before publishing it to the in-memory
 * snapshot. If another settings write lands while persistence is pending, the
 * updater is reapplied to that newer snapshot and persisted again so neither
 * change is lost.
 */
export async function persistClientSettingsUpdate(
  update: (current: ClientSettings) => ClientSettings,
  persist: (settings: ClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<ClientSettings> {
  return enqueueClientSettingsPersistence(async () => {
    if (clientSettingsHydrationStatus !== "ready") {
      await hydrateClientSettings();
    }
    for (;;) {
      const current = getClientSettingsSnapshot();
      const next = update(current);
      await persist(next);
      if (getClientSettingsSnapshot() === current) {
        replaceClientSettingsSnapshot(next);
        return next;
      }
    }
  });
}

// ── Key sets for routing patches ─────────────────────────────────────────

const SERVER_SETTINGS_KEYS = new Set<string>(Struct.keys(ServerSettings.fields));

function splitPatch(patch: UnifiedSettingsPatch): {
  serverPatch: ServerSettingsPatch;
  clientPatch: ClientSettingsPatch;
} {
  const serverPatch: Record<string, unknown> = {};
  const clientPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    } else {
      clientPatch[key] = value;
    }
  }
  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    clientPatch: clientPatch as ClientSettingsPatch,
  };
}

// ── Hooks ────────────────────────────────────────────────────────────────

/**
 * Non-hook accessor for the current merged client settings snapshot.
 * Used by non-React code paths (e.g. runtime services) that need the latest
 * settings without subscribing.
 */
export function getClientSettings(): ClientSettings {
  return getClientSettingsSnapshot();
}

/**
 * Resolves after settings load or storage confirms no saved settings exist.
 * Failed reads reject and remain retryable. They must not allow defaults to
 * overwrite saved preferences.
 *
 * The pre-hydration snapshot is just the schema defaults, so imperative paths
 * that open a preview must await this or they bake the built-in viewport, zoom
 * and appearance into a tab that never picks up the user's saved values.
 */
export function ensureClientSettingsHydrated(): Promise<void> {
  return hydrateClientSettings();
}

export function useClientSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydratedSnapshot,
    () => false,
  );
}

export function useClientSettingsHydrationStatus(): ClientSettingsHydrationStatus {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydrationStatusSnapshot,
    () => "pending",
  );
}

function useClientSettingsValue(): ClientSettings {
  return useSyncExternalStore(
    subscribeClientSettings,
    getClientSettingsSnapshot,
    () => DEFAULT_CLIENT_SETTINGS,
  );
}

export function mergeEnvironmentSettings(
  serverSettings: ServerSettings,
  clientSettings: ClientSettings,
): UnifiedSettings {
  // Decode drops retired client keys, but older untyped persistence adapters
  // can still return them. Server-owned values must always win.
  return { ...clientSettings, ...serverSettings };
}

function useMergedSettings<T>(
  serverSettings: ServerSettings,
  selector: ((settings: UnifiedSettings) => T) | undefined,
): T {
  const clientSettings = useClientSettingsValue();

  const merged = useMemo<UnifiedSettings>(
    () => mergeEnvironmentSettings(serverSettings, clientSettings),
    [clientSettings, serverSettings],
  );

  return useMemo(() => (selector ? selector(merged) : (merged as T)), [merged, selector]);
}

export function useClientSettings<T = ClientSettings>(
  selector?: (settings: ClientSettings) => T,
): T {
  const settings = useClientSettingsValue();
  return useMemo(() => (selector ? selector(settings) : (settings as T)), [selector, settings]);
}

export function resolveEnvironmentIdentificationMode(input: {
  mode: EnvironmentIdentificationMode;
  settingsHydrated: boolean;
  paletteThemeActive?: boolean;
  paletteThemeAllowsArtwork?: boolean;
}): EnvironmentIdentificationMode {
  // Avoid briefly rendering the default artwork before a persisted pill/none choice loads.
  if (!input.settingsHydrated) return "none";
  // Artwork palettes are maintained for built-ins only. Keep an explicit
  // "none", but use the theme-aware pill for user-controlled palettes.
  return input.paletteThemeActive && !input.paletteThemeAllowsArtwork && input.mode === "artwork"
    ? "pill"
    : input.mode;
}

export function useEnvironmentIdentificationMode(): EnvironmentIdentificationMode {
  const settingsHydrated = useClientSettingsHydrated();
  const mode = useClientSettingsValue().environmentIdentificationMode;
  const { resolvedTheme, theme, themeHalves } = useTheme();
  const previewSidebarArtwork = useSyncExternalStore(
    subscribeToThemePreview,
    getThemePreviewSidebarArtwork,
    () => null,
  );
  const activeTheme = resolveThemeHalf(theme, themeHalves, resolvedTheme);
  const activeThemeDefinition = getThemeDefinition(activeTheme);
  return resolveEnvironmentIdentificationMode({
    mode,
    settingsHydrated,
    paletteThemeActive: previewSidebarArtwork !== null || activeThemeDefinition !== null,
    paletteThemeAllowsArtwork: previewSidebarArtwork ?? themeAllowsSidebarArtwork(activeTheme),
  });
}

/**
 * Whether the legacy sidebar (Settings → General → Legacy features) replaces
 * the default one.
 *
 * Held at the default sidebar until client settings hydrate: the pre-hydration
 * snapshot is just the schema defaults, so resolving against it could mount one
 * sidebar and then swap it out once persisted settings land — remounting the
 * whole tree for everyone instead of only for legacy opt-ins.
 */
export function useLegacySidebarEnabled(): boolean {
  const settingsHydrated = useClientSettingsHydrated();
  const legacySidebarEnabled = useClientSettingsValue().legacySidebarEnabled;
  return settingsHydrated && legacySidebarEnabled;
}

/** Read current settings for one environment, merged with client-local preferences. */
export function useEnvironmentSettings<T = UnifiedSettings>(
  environmentId: EnvironmentId,
  selector?: (settings: UnifiedSettings) => T,
): T {
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return useMergedSettings(serverSettings ?? DEFAULT_SERVER_SETTINGS, selector);
}

/** Atomically mutate one provider instance against the server's latest settings snapshot. */
export function usePersistEnvironmentProviderInstanceMutation(environmentId: EnvironmentId) {
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
  });
  return useCallback(
    (providerInstanceMutation: ProviderInstanceMutation, patch: ServerSettingsPatch = {}) =>
      mutateProviderInstance({
        environmentId,
        input: { patch, providerInstanceMutation },
      }),
    [environmentId, mutateProviderInstance],
  );
}

/** Primary-only settings access for the settings UI and other explicitly global surfaces. */
export function usePrimarySettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  return useMergedSettings(useAtomValue(primaryServerSettingsAtom), selector);
}

export type SharedPreferenceCapabilityKey = keyof Pick<
  ServerConfig["environment"]["capabilities"],
  "sidebarTextSize" | "sidebarThreadOrder" | "sidebarProjectGroupingMode"
>;

export interface SharedPreferenceSourceCandidate {
  readonly environmentId: EnvironmentId;
  readonly connection: { readonly phase: string };
  readonly serverConfig: ServerConfig | null;
}

/**
 * Picks the environment a shared sidebar preference should read from:
 * - While any server is connected, connected servers that support `capability` and explicitly
 *   store a value outrank untouched servers so an untouched first/primary server never hides an
 *   explicit choice stored on another connected server.
 * - A disconnected primary server yields to connected capable servers instead of reading stale
 *   cached settings or hiding an active remote server's preference.
 * - When only older non-capable servers are connected, picks a connected server so `serverStoresIt`
 *   evaluates `false` and the device's local fallback applies instead of leaking a disconnected
 *   server's cached config.
 * - Before any server connects (cold start), cached capable configs stand in.
 */
export function pickSharedPreferenceSource<T extends SharedPreferenceSourceCandidate>(input: {
  readonly environments: readonly T[];
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly fallbackEnvironmentId: EnvironmentId | null;
  readonly capability: SharedPreferenceCapabilityKey;
  readonly hasExplicitValue: (settings: ServerSettings) => boolean;
}): T | null {
  const preferCandidate = (candidates: readonly T[]): T | null => {
    if (candidates.length === 0) return null;
    if (input.primaryEnvironmentId !== null) {
      const primary = candidates.find(
        (candidate) => candidate.environmentId === input.primaryEnvironmentId,
      );
      if (primary) return primary;
    }
    if (input.fallbackEnvironmentId !== null) {
      const fallback = candidates.find(
        (candidate) => candidate.environmentId === input.fallbackEnvironmentId,
      );
      if (fallback) return fallback;
    }
    return candidates[0] ?? null;
  };

  const isCapable = (candidate: T) =>
    candidate.serverConfig?.environment.capabilities[input.capability] === true;
  const isExplicit = (candidate: T) =>
    candidate.serverConfig !== null && input.hasExplicitValue(candidate.serverConfig.settings);

  const connected = input.environments.filter(
    (candidate) => candidate.connection.phase === "connected",
  );
  if (connected.length > 0) {
    const capableConnected = connected.filter(isCapable);
    if (capableConnected.length > 0) {
      const explicitCapableConnected = capableConnected.filter(isExplicit);
      return preferCandidate(
        explicitCapableConnected.length > 0 ? explicitCapableConnected : capableConnected,
      );
    }
    return preferCandidate(connected);
  }

  const capableCached = input.environments.filter(isCapable);
  if (capableCached.length > 0) {
    const explicitCapableCached = capableCached.filter(isExplicit);
    return preferCandidate(
      explicitCapableCached.length > 0 ? explicitCapableCached : capableCached,
    );
  }
  return preferCandidate(input.environments);
}

/**
 * Settings for a shared preference (see `SHARED_SERVER_SETTING_KEYS`). Reads the chosen source
 * environment's live settings atom so an explicit choice on a connected secondary server or
 * hosted remote environment is respected directly.
 */
function useSharedPreferenceSettings<T = UnifiedSettings>(
  sourceEnvironmentId: EnvironmentId | null,
  fallbackServerSettings: ServerSettings = DEFAULT_SERVER_SETTINGS,
  selector?: (settings: UnifiedSettings) => T,
): T {
  const serverSettings = useAtomValue(
    sourceEnvironmentId === null
      ? primaryServerSettingsAtom
      : serverEnvironment.settingsValueAtom(sourceEnvironmentId),
  );
  return useMergedSettings(
    sourceEnvironmentId === null
      ? fallbackServerSettings
      : (serverSettings ?? fallbackServerSettings),
    selector,
  );
}

/**
 * The sidebar text size is a shared server preference, but servers that predate it drop the key.
 * Every change is also saved on this device, and that copy is shown while the server holding the
 * user's value cannot store it. It also stands in where the server stores the setting but still
 * holds the default: a choice made against an older server survives that server's update, and
 * one saved only on this device is not hidden behind another server's default.
 */
export function resolveSidebarTextSize(
  settings: Pick<UnifiedSettings, "sidebarTextSize" | "localSidebarTextSize">,
  serverStoresIt: boolean,
): SidebarTextSize {
  return serverStoresIt && settings.sidebarTextSize !== DEFAULT_SERVER_SETTINGS.sidebarTextSize
    ? settings.sidebarTextSize
    : settings.localSidebarTextSize;
}

const hasExplicitServerSidebarTextSize = (
  settings: Pick<ServerSettings, "sidebarTextSize">,
): boolean => settings.sidebarTextSize !== DEFAULT_SERVER_SETTINGS.sidebarTextSize;

const hasExplicitServerSidebarThreadOrder = (
  settings: Pick<ServerSettings, "sidebarThreadOrder" | "sidebarThreadSortRecent">,
): boolean =>
  settings.sidebarThreadOrder !== DEFAULT_SERVER_SETTINGS.sidebarThreadOrder ||
  settings.sidebarThreadSortRecent !== undefined;

const hasExplicitServerSidebarHideAutomation = (
  settings: Pick<ServerSettings, "sidebarHideAutomation">,
): boolean => settings.sidebarHideAutomation !== undefined;

const hasExplicitServerSidebarGroupByProject = (
  settings: Pick<ServerSettings, "sidebarGroupByProject">,
): boolean => settings.sidebarGroupByProject !== undefined;

const hasExplicitServerSidebarProjectSortOrder = (
  settings: Pick<ServerSettings, "sharedSidebarProjectSortOrder">,
): boolean => settings.sharedSidebarProjectSortOrder !== undefined;

const hasExplicitServerSidebarProjectGroupingMode = (
  settings: Pick<ServerSettings, "sharedSidebarProjectGroupingMode">,
): boolean => settings.sharedSidebarProjectGroupingMode !== undefined;

/** The sidebar text size from the same server `pickSharedPreferenceSource` selects. */
export function useSidebarTextSize(fallbackEnvironmentId: EnvironmentId | null): SidebarTextSize {
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const source = pickSharedPreferenceSource({
    environments,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    fallbackEnvironmentId,
    capability: "sidebarTextSize",
    hasExplicitValue: hasExplicitServerSidebarTextSize,
  });
  const settings = useSharedPreferenceSettings(
    source?.environmentId ?? null,
    source?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  return resolveSidebarTextSize(
    settings,
    source?.serverConfig?.environment.capabilities.sidebarTextSize === true,
  );
}

/**
 * One-way seeding of a shared sidebar preference onto a server that has never stored it.
 * A server is untouched only when the key is absent (or, for the thread order, still the schema
 * default with no recent flag), so an explicit choice made on that server is never overwritten.
 * A local value that equals the default is not seeded: it would mark the server as chosen and
 * hide a different value another client cached on this user's behalf.
 */
export function sidebarThreadOrderSeedPatch(
  serverSettings: Pick<ServerSettings, "sidebarThreadOrder" | "sidebarThreadSortRecent">,
  localOrder: SidebarThreadOrder,
): ServerSettingsPatch | null {
  if (
    serverSettings.sidebarThreadOrder !== DEFAULT_SERVER_SETTINGS.sidebarThreadOrder ||
    serverSettings.sidebarThreadSortRecent !== undefined ||
    localOrder === DEFAULT_SERVER_SETTINGS.sidebarThreadOrder
  ) {
    return null;
  }
  return {
    sidebarThreadOrder: localOrder === "recent" ? "attention" : localOrder,
    sidebarThreadSortRecent: localOrder === "recent",
  };
}

/** The Hide automation toggle defaults to on locally, so only a local "off" is worth seeding. */
export function sidebarHideAutomationSeedPatch(
  serverSettings: Pick<ServerSettings, "sidebarHideAutomation">,
  localHideAutomation: boolean,
): ServerSettingsPatch | null {
  if (serverSettings.sidebarHideAutomation !== undefined || localHideAutomation) return null;
  return { sidebarHideAutomation: false };
}

/** The Group by project toggle defaults to off locally, so only a local "on" is worth seeding. */
export function sidebarGroupByProjectSeedPatch(
  serverSettings: Pick<ServerSettings, "sidebarGroupByProject">,
  localGroupByProject: boolean,
): ServerSettingsPatch | null {
  if (serverSettings.sidebarGroupByProject !== undefined || !localGroupByProject) return null;
  return { sidebarGroupByProject: true };
}

export function sidebarProjectSortOrderSeedPatch(
  serverSettings: Pick<ServerSettings, "sharedSidebarProjectSortOrder">,
  localSortOrder: SidebarProjectSortOrder,
): ServerSettingsPatch | null {
  if (
    serverSettings.sharedSidebarProjectSortOrder !== undefined ||
    localSortOrder === DEFAULT_CLIENT_SETTINGS.sidebarProjectSortOrder
  ) {
    return null;
  }
  return { sharedSidebarProjectSortOrder: localSortOrder };
}

export function sidebarProjectGroupingModeSeedPatch(
  serverSettings: Pick<ServerSettings, "sharedSidebarProjectGroupingMode">,
  localGroupingMode: SidebarProjectGroupingMode,
): ServerSettingsPatch | null {
  if (
    serverSettings.sharedSidebarProjectGroupingMode !== undefined ||
    localGroupingMode === DEFAULT_CLIENT_SETTINGS.sidebarProjectGroupingMode
  ) {
    return null;
  }
  return { sharedSidebarProjectGroupingMode: localGroupingMode };
}

export function shouldAttemptSharedPreferenceSeed(input: {
  readonly preferenceKey: string;
  readonly environmentId: EnvironmentId | null;
  readonly settingsHydrated: boolean;
  readonly serverReady: boolean;
  readonly patch: ServerSettingsPatch | null;
  readonly seededKeys?: ReadonlySet<string>;
}): string | null {
  if (
    !input.settingsHydrated ||
    input.environmentId === null ||
    !input.serverReady ||
    input.patch === null
  ) {
    return null;
  }
  const seedKey = `${input.preferenceKey}:${input.environmentId}`;
  if ((input.seededKeys ?? seededSharedSidebarPreferences).has(seedKey)) {
    return null;
  }
  return seedKey;
}

/**
 * Writes `patch` to exactly one connected server, once per server and preference across the
 * entire app. Uses module-level deduplication so multiple mounted consumers do not fire
 * redundant RPCs, and releases the key on failure so transient connection errors retry.
 */
function useSeedUntouchedServer(
  preferenceKey: string,
  environmentId: EnvironmentId | null,
  serverReady: boolean,
  patch: ServerSettingsPatch | null,
) {
  const settingsHydrated = useClientSettingsHydrated();
  const persistServerSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "shared sidebar preference seed",
  );
  useEffect(() => {
    const seedKey = shouldAttemptSharedPreferenceSeed({
      preferenceKey,
      environmentId,
      settingsHydrated,
      serverReady,
      patch,
    });
    if (seedKey === null || environmentId === null || patch === null) return;
    seededSharedSidebarPreferences.add(seedKey);
    void Promise.resolve(persistServerSettings({ environmentId, input: { patch } })).then(
      (result) => {
        if (
          result &&
          typeof result === "object" &&
          "_tag" in result &&
          AsyncResult.isFailure(result)
        ) {
          seededSharedSidebarPreferences.delete(seedKey);
        }
      },
      () => {
        seededSharedSidebarPreferences.delete(seedKey);
      },
    );
  }, [environmentId, patch, persistServerSettings, preferenceKey, serverReady, settingsHydrated]);
}

export function resolveSidebarThreadOrder(
  settings: Pick<
    UnifiedSettings,
    "sidebarThreadOrder" | "sidebarThreadSortRecent" | "localSidebarThreadOrder"
  >,
  serverStoresIt: boolean,
): SidebarThreadOrder {
  if (!serverStoresIt) return settings.localSidebarThreadOrder;
  if (settings.sidebarThreadOrder === "manual") return "manual";
  if (settings.sidebarThreadSortRecent === true) return "recent";
  if (settings.sidebarThreadSortRecent === false) return "attention";
  return settings.sidebarThreadOrder !== DEFAULT_SERVER_SETTINGS.sidebarThreadOrder
    ? settings.sidebarThreadOrder
    : settings.localSidebarThreadOrder;
}

/**
 * The sidebar's sort mode and its setter. The setter always saves this device's copy and sends the
 * shared key only to servers that store it, so an older server neither breaks nor warns on every
 * drag.
 */
export function useSidebarThreadOrder(
  fallbackEnvironmentId: EnvironmentId | null,
): readonly [SidebarThreadOrder, (order: SidebarThreadOrder) => void] {
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const source = pickSharedPreferenceSource({
    environments,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    fallbackEnvironmentId,
    capability: "sidebarThreadOrder",
    hasExplicitValue: hasExplicitServerSidebarThreadOrder,
  });
  const settings = useSharedPreferenceSettings(
    source?.environmentId ?? null,
    source?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const serverStoresIt = source?.serverConfig?.environment.capabilities.sidebarThreadOrder === true;
  const value = resolveSidebarThreadOrder(settings, serverStoresIt);
  const anyConnectedServerStoresIt = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.sidebarThreadOrder === true,
  );
  const connectedSourceId = source?.connection.phase === "connected" ? source.environmentId : null;
  const updateShared = useUpdateSettingsTarget(connectedSourceId);
  const serverSettings = source?.serverConfig?.settings;
  const seedPatch = useMemo(
    () =>
      serverSettings
        ? sidebarThreadOrderSeedPatch(serverSettings, settings.localSidebarThreadOrder)
        : null,
    [serverSettings, settings.localSidebarThreadOrder],
  );
  useSeedUntouchedServer(
    "threadOrder",
    source?.environmentId ?? null,
    serverStoresIt && source?.connection.phase === "connected",
    seedPatch,
  );
  const setValue = useCallback(
    (order: SidebarThreadOrder) => {
      if (anyConnectedServerStoresIt) {
        updateShared({
          sidebarThreadOrder: order === "recent" ? "attention" : order,
          sidebarThreadSortRecent: order === "recent",
          localSidebarThreadOrder: order,
        });
      } else {
        void persistClientSettingsPatch({ localSidebarThreadOrder: order });
      }
    },
    [anyConnectedServerStoresIt, updateShared],
  );
  return [value, setValue] as const;
}

export function resolveSidebarHideAutomation(
  settings: Pick<ServerSettings, "sidebarHideAutomation">,
  localHideAutomation: boolean,
  serverStoresIt: boolean,
): boolean {
  return serverStoresIt && settings.sidebarHideAutomation !== undefined
    ? settings.sidebarHideAutomation
    : localHideAutomation;
}

/**
 * The sidebar's Hide automation toggle and its setter. Always persists locally in
 * `uiStateStore` and syncs to servers that store shared sidebar preferences so
 * Desktop and Mobile stay aligned without breaking older servers.
 */
export function useSidebarHideAutomation(
  fallbackEnvironmentId?: EnvironmentId | null,
): readonly [boolean, (hide: boolean) => void] {
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const effectiveFallbackId =
    fallbackEnvironmentId !== undefined
      ? fallbackEnvironmentId
      : (environments.find((environment) => environment.connection.phase === "connected")
          ?.environmentId ?? null);
  const source = pickSharedPreferenceSource({
    environments,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    fallbackEnvironmentId: effectiveFallbackId,
    capability: "sidebarThreadOrder",
    hasExplicitValue: hasExplicitServerSidebarHideAutomation,
  });
  const settings = useSharedPreferenceSettings(
    source?.environmentId ?? null,
    source?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const localHideAutomation = useUiStateStore((store) => store.sidebarHideAutomation);
  const setLocalHideAutomation = useUiStateStore((store) => store.setSidebarHideAutomation);
  const serverStoresIt = source?.serverConfig?.environment.capabilities.sidebarThreadOrder === true;
  const value = resolveSidebarHideAutomation(settings, localHideAutomation, serverStoresIt);
  const anyConnectedServerStoresIt = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.sidebarThreadOrder === true,
  );
  const connectedSourceId = source?.connection.phase === "connected" ? source.environmentId : null;
  const updateShared = useUpdateSettingsTarget(connectedSourceId);
  const serverSettings = source?.serverConfig?.settings;
  const seedPatch = useMemo(
    () =>
      serverSettings ? sidebarHideAutomationSeedPatch(serverSettings, localHideAutomation) : null,
    [serverSettings, localHideAutomation],
  );
  useSeedUntouchedServer(
    "hideAutomation",
    source?.environmentId ?? null,
    serverStoresIt && source?.connection.phase === "connected",
    seedPatch,
  );
  const setValue = useCallback(
    (hide: boolean) => {
      setLocalHideAutomation(hide);
      if (anyConnectedServerStoresIt) {
        updateShared({ sidebarHideAutomation: hide });
      }
    },
    [anyConnectedServerStoresIt, setLocalHideAutomation, updateShared],
  );
  return [value, setValue] as const;
}

export function resolveSidebarGroupByProject(
  settings: Pick<ServerSettings, "sidebarGroupByProject">,
  localGroupByProject: boolean,
  serverStoresIt: boolean,
): boolean {
  return serverStoresIt && settings.sidebarGroupByProject !== undefined
    ? settings.sidebarGroupByProject
    : localGroupByProject;
}

/**
 * The sidebar's Group by project toggle and its setter. Persists locally in
 * `uiStateStore` and syncs across signed-in clients through server settings.
 */
export function useSidebarGroupByProject(
  fallbackEnvironmentId?: EnvironmentId | null,
): readonly [boolean, (grouped: boolean) => void] {
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const effectiveFallbackId =
    fallbackEnvironmentId !== undefined
      ? fallbackEnvironmentId
      : (environments.find((environment) => environment.connection.phase === "connected")
          ?.environmentId ?? null);
  const source = pickSharedPreferenceSource({
    environments,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    fallbackEnvironmentId: effectiveFallbackId,
    capability: "sidebarThreadOrder",
    hasExplicitValue: hasExplicitServerSidebarGroupByProject,
  });
  const settings = useSharedPreferenceSettings(
    source?.environmentId ?? null,
    source?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const localGroupByProject = useUiStateStore((store) => store.sidebarGroupByProject);
  const setLocalGroupByProject = useUiStateStore((store) => store.setSidebarGroupByProject);
  const serverStoresIt = source?.serverConfig?.environment.capabilities.sidebarThreadOrder === true;
  const value = resolveSidebarGroupByProject(settings, localGroupByProject, serverStoresIt);
  const anyConnectedServerStoresIt = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.sidebarThreadOrder === true,
  );
  const connectedSourceId = source?.connection.phase === "connected" ? source.environmentId : null;
  const updateShared = useUpdateSettingsTarget(connectedSourceId);
  const serverSettings = source?.serverConfig?.settings;
  const seedPatch = useMemo(
    () =>
      serverSettings ? sidebarGroupByProjectSeedPatch(serverSettings, localGroupByProject) : null,
    [serverSettings, localGroupByProject],
  );
  useSeedUntouchedServer(
    "groupByProject",
    source?.environmentId ?? null,
    serverStoresIt && source?.connection.phase === "connected",
    seedPatch,
  );
  const setValue = useCallback(
    (grouped: boolean) => {
      setLocalGroupByProject(grouped);
      if (anyConnectedServerStoresIt) {
        updateShared({ sidebarGroupByProject: grouped });
      }
    },
    [anyConnectedServerStoresIt, setLocalGroupByProject, updateShared],
  );
  return [value, setValue] as const;
}

export function resolveSidebarProjectSortOrder(
  settings: Pick<UnifiedSettings, "sharedSidebarProjectSortOrder" | "sidebarProjectSortOrder">,
  serverStoresIt: boolean,
): SidebarProjectSortOrder {
  return serverStoresIt && settings.sharedSidebarProjectSortOrder !== undefined
    ? settings.sharedSidebarProjectSortOrder
    : settings.sidebarProjectSortOrder;
}

/**
 * The sidebar's project sort order and its setter. Reads the synced server value
 * when supported and set, falling back to this device's local `sidebarProjectSortOrder`.
 */
export function useSidebarProjectSortOrder(
  fallbackEnvironmentId?: EnvironmentId | null,
): readonly [SidebarProjectSortOrder, (sortOrder: SidebarProjectSortOrder) => void] {
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const effectiveFallbackId =
    fallbackEnvironmentId !== undefined
      ? fallbackEnvironmentId
      : (environments.find((environment) => environment.connection.phase === "connected")
          ?.environmentId ?? null);
  const source = pickSharedPreferenceSource({
    environments,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    fallbackEnvironmentId: effectiveFallbackId,
    capability: "sidebarThreadOrder",
    hasExplicitValue: hasExplicitServerSidebarProjectSortOrder,
  });
  const settings = useSharedPreferenceSettings(
    source?.environmentId ?? null,
    source?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const serverStoresIt = source?.serverConfig?.environment.capabilities.sidebarThreadOrder === true;
  const value = resolveSidebarProjectSortOrder(settings, serverStoresIt);
  const anyConnectedServerStoresIt = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.sidebarThreadOrder === true,
  );
  const connectedSourceId = source?.connection.phase === "connected" ? source.environmentId : null;
  const updateShared = useUpdateSettingsTarget(connectedSourceId);
  const serverSettings = source?.serverConfig?.settings;
  const seedPatch = useMemo(
    () =>
      serverSettings
        ? sidebarProjectSortOrderSeedPatch(serverSettings, settings.sidebarProjectSortOrder)
        : null,
    [serverSettings, settings.sidebarProjectSortOrder],
  );
  useSeedUntouchedServer(
    "projectSortOrder",
    source?.environmentId ?? null,
    serverStoresIt && source?.connection.phase === "connected",
    seedPatch,
  );
  const setValue = useCallback(
    (sortOrder: SidebarProjectSortOrder) => {
      if (anyConnectedServerStoresIt) {
        updateShared({
          sharedSidebarProjectSortOrder: sortOrder,
          sidebarProjectSortOrder: sortOrder,
        });
      } else {
        void persistClientSettingsPatch({ sidebarProjectSortOrder: sortOrder });
      }
    },
    [anyConnectedServerStoresIt, updateShared],
  );
  return [value, setValue] as const;
}

export function resolveSidebarProjectGroupingMode(
  settings: {
    readonly sharedSidebarProjectGroupingMode?: SidebarProjectGroupingMode | undefined;
    readonly sidebarProjectGroupingMode: SidebarProjectGroupingMode;
  },
  serverStoresIt: boolean,
): SidebarProjectGroupingMode {
  return serverStoresIt && settings.sharedSidebarProjectGroupingMode !== undefined
    ? settings.sharedSidebarProjectGroupingMode
    : settings.sidebarProjectGroupingMode;
}

/**
 * The sidebar's global project grouping mode and its setter. Reads the synced
 * server value when supported and set, falling back to this device's local
 * `sidebarProjectGroupingMode`.
 */
function useSidebarProjectGroupingMode(
  fallbackEnvironmentId?: EnvironmentId | null,
): readonly [SidebarProjectGroupingMode, (groupingMode: SidebarProjectGroupingMode) => void] {
  const primaryEnvironment = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const effectiveFallbackId =
    fallbackEnvironmentId !== undefined
      ? fallbackEnvironmentId
      : (environments.find((environment) => environment.connection.phase === "connected")
          ?.environmentId ?? null);
  const source = pickSharedPreferenceSource({
    environments,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    fallbackEnvironmentId: effectiveFallbackId,
    capability: "sidebarProjectGroupingMode",
    hasExplicitValue: hasExplicitServerSidebarProjectGroupingMode,
  });
  const settings = useSharedPreferenceSettings(
    source?.environmentId ?? null,
    source?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const serverStoresIt =
    source?.serverConfig?.environment.capabilities.sidebarProjectGroupingMode === true;
  const value = resolveSidebarProjectGroupingMode(settings, serverStoresIt);
  const anyConnectedServerStoresIt = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.sidebarProjectGroupingMode === true,
  );
  const connectedSourceId = source?.connection.phase === "connected" ? source.environmentId : null;
  const updateShared = useUpdateSettingsTarget(connectedSourceId);
  const serverSettings = source?.serverConfig?.settings;
  const seedPatch = useMemo(
    () =>
      serverSettings
        ? sidebarProjectGroupingModeSeedPatch(serverSettings, settings.sidebarProjectGroupingMode)
        : null,
    [serverSettings, settings.sidebarProjectGroupingMode],
  );
  useSeedUntouchedServer(
    "projectGroupingMode",
    source?.environmentId ?? null,
    serverStoresIt && source?.connection.phase === "connected",
    seedPatch,
  );
  const setValue = useCallback(
    (groupingMode: SidebarProjectGroupingMode) => {
      if (anyConnectedServerStoresIt) {
        updateShared({
          sharedSidebarProjectGroupingMode: groupingMode,
          sidebarProjectGroupingMode: groupingMode,
        });
      } else {
        void persistClientSettingsPatch({ sidebarProjectGroupingMode: groupingMode });
      }
    },
    [anyConnectedServerStoresIt, updateShared],
  );
  return [value, setValue] as const;
}

/**
 * Effective project grouping settings for the sidebar and logical-project consumers:
 * combines the synced global `sidebarProjectGroupingMode` with device-local per-project
 * `sidebarProjectGroupingOverrides`.
 */
export function useProjectGroupingSettings(
  fallbackEnvironmentId?: EnvironmentId | null,
): ProjectGroupingSettings {
  const [sidebarProjectGroupingMode] = useSidebarProjectGroupingMode(fallbackEnvironmentId);
  const sidebarProjectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  return useMemo(
    () => ({
      sidebarProjectGroupingMode,
      sidebarProjectGroupingOverrides,
    }),
    [sidebarProjectGroupingMode, sidebarProjectGroupingOverrides],
  );
}

/**
 * The Agents tab's Updates settings for one server. Unlike the sidebar text size, a server that
 * stores `agentBrief` always shows its own value, since that value decides whether it sends a
 * brief. This device's copy stands in only for a server that predates the setting.
 */
export function resolveAgentBrief(
  settings: Pick<UnifiedSettings, "agentBrief" | "localAgentBrief">,
  serverStoresIt: boolean,
): AgentBriefSettings {
  return serverStoresIt ? settings.agentBrief : settings.localAgentBrief;
}

export function useAgentBriefSettings(environmentId: EnvironmentId | null): {
  readonly value: AgentBriefSettings;
  /** False for a server that predates the setting: it cannot send briefs or alerts. */
  readonly serverStoresIt: boolean;
  /** The server's config has loaded, so `serverStoresIt` is an answer, not a guess. */
  readonly serverKnown: boolean;
} {
  const { environments } = useEnvironments();
  const server = useAtomValue(
    environmentId === null
      ? primaryServerSettingsAtom
      : serverEnvironment.settingsValueAtom(environmentId),
  );
  const settings = useMergedSettings<UnifiedSettings>(server ?? DEFAULT_SERVER_SETTINGS, undefined);
  const serverConfig = environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.serverConfig;
  const serverStoresIt = serverConfig?.environment.capabilities.agentBrief === true;
  return {
    value: resolveAgentBrief(settings, serverStoresIt),
    serverStoresIt,
    serverKnown: serverConfig != null,
  };
}

export const PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE =
  "This setting is saved on a server, and the hosted app is not anchored to one. Change it from the desktop app or from the server's own address.";

/**
 * Whether primary-scoped server settings have a server to live on. The
 * hosted app connects to every environment as a remote, so it has no primary:
 * `usePrimarySettings` reads schema defaults there and writes have nowhere
 * to go. Desktop and server-served web always have one.
 */
export function usePrimarySettingsAvailable(): boolean {
  const primaryEnvironment = usePrimaryEnvironment();
  return primaryEnvironment !== null || !isHostedStaticApp();
}

/**
 * Returns an updater that routes each key to the correct backing store.
 *
 * Server keys are optimistically patched in atom-backed server state, then
 * persisted via RPC. Shared server keys (see `SHARED_SERVER_SETTING_KEYS`)
 * are written to every eligible sync target, not only the selected target, so
 * a user preference does not silently drift between machines. Client keys go
 * through client persistence.
 */
function useUpdateSettingsTarget(environmentId: EnvironmentId | null) {
  const persistServerSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "server settings update",
  );
  const { environments } = useEnvironments();
  const updateSettings = useCallback(
    (patch: UnifiedSettingsPatch) => {
      const { serverPatch, clientPatch } = splitPatch(patch);

      if (Object.keys(serverPatch).length > 0) {
        const { sharedPatch, localPatch } = splitSharedServerPatch(serverPatch);
        // Dropping the write silently leaves the control looking saved.
        const warnUnsaved = (description = PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE) =>
          toastManager.add({
            type: "warning",
            title: "Setting not saved",
            description,
          });
        if (Object.keys(localPatch).length > 0) {
          if (environmentId) {
            void persistServerSettings({
              environmentId,
              input: { patch: localPatch },
            });
          } else {
            warnUnsaved();
          }
        }
        if (Object.keys(sharedPatch).length > 0) {
          const sourceSettings = environments.find(
            (target) => target.environmentId === environmentId,
          )?.serverConfig?.settings;
          const targets = new Set(
            environments.filter(supportsSharedSettingsSync).map((target) => target.environmentId),
          );
          if (environmentId) {
            targets.add(environmentId);
          }
          let wroteToTarget = false;
          for (const targetId of targets) {
            const target = environments.find((candidate) => candidate.environmentId === targetId);
            const targetPatch = filterSharedServerPatch(
              sharedPatch,
              target?.serverConfig?.environment.capabilities,
              target?.serverConfig?.settings,
              sourceSettings,
              targetId === environmentId,
            );
            if (Object.keys(targetPatch).length === 0) continue;
            wroteToTarget = true;
            void persistServerSettings({
              environmentId: targetId,
              input: { patch: targetPatch },
            });
          }
          if (!wroteToTarget) {
            warnUnsaved(
              targets.size > 0 ? "Update older servers to save this setting." : undefined,
            );
          }
        }
      }
      if (Object.keys(clientPatch).length > 0) {
        void persistClientSettingsPatch(clientPatch);
      }
    },
    [environmentId, environments, persistServerSettings],
  );

  return updateSettings;
}

export function useUpdateEnvironmentSettings(environmentId: EnvironmentId) {
  return useUpdateSettingsTarget(environmentId);
}

export function useUpdatePrimarySettings() {
  return useUpdateSettingsTarget(usePrimaryEnvironment()?.environmentId ?? null);
}

export function useUpdateClientSettings() {
  return useCallback((patch: ClientSettingsPatch) => {
    return persistClientSettingsPatch(patch);
  }, []);
}

export function __resetClientSettingsPersistenceForTests(): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
  clientSettingsHydrationStatus = "pending";
  clientSettingsHydrationPromise = null;
  clientSettingsPersistenceQueue = Promise.resolve();
  deferredClientSettingsPatchCount = 0;
  clientSettingsListeners.clear();
  clientSettingsHydrationListeners.clear();
  seededSharedSidebarPreferences.clear();
}

export function __setClientSettingsForTests(settings: ClientSettings): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = settings;
  clientSettingsHydrationStatus = "ready";
  clientSettingsHydrationPromise = null;
  seededSharedSidebarPreferences.clear();
}

/** Days a waiting question sits in Needs You before it moves to the Older fold. */
export function useStaleRequestOlderAfterDays(environmentId: EnvironmentId | null): number {
  const server = useAtomValue(
    environmentId === null
      ? primaryServerSettingsAtom
      : serverEnvironment.settingsValueAtom(environmentId),
  );
  return (server ?? DEFAULT_SERVER_SETTINGS).staleRequestOlderAfterDays;
}
