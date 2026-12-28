import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect } from "react";
import type { EnvironmentId, ServerConfig, SidebarProjectGroupingMode } from "@t3tools/contracts";
import type { SidebarProjectSortOrder, SidebarThreadOrder } from "@t3tools/contracts/settings";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "./preferences";
import {
  mobileProjectGroupingModePatch,
  mobileProjectGroupingSeedPatch,
  resolveEffectiveSharedProjectGroupingMode,
} from "./project-grouping.logic";
import { environmentSession } from "./session";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";
import {
  hasExplicitSidebarHideAutomation,
  hasExplicitSidebarProjectSortOrder,
  hasExplicitSidebarThreadOrder,
  pickConnectedSharedSidebarProjectGroupingConfig,
  pickSharedSidebarConfig,
  pickSharedSidebarProjectGroupingConfig,
  type ServerConfigPredicate,
} from "./shared-sidebar-config";
import { useAtomCommand } from "./use-atom-command";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  usageLimitSources: true,
  usageLimitsCommand: true,
});
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const threadListEnvironmentsAtom = createThreadListEnvironmentsAtom(
  environmentServerConfigsAtom,
);

function resolveServerConfigThreadOrder(config: ServerConfig): SidebarThreadOrder {
  if (config.settings.sidebarThreadOrder === "manual") return "manual";
  return config.settings.sidebarThreadSortRecent === true ? "recent" : "attention";
}

const connectedEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const configs = get(environmentServerConfigsAtom);
  const candidateIds = new Set<EnvironmentId>([...catalog.entries.keys(), ...configs.keys()]);
  const environmentIds: EnvironmentId[] = [];
  for (const environmentId of candidateIds) {
    const connection = get(environmentCatalog.stateAtom(environmentId));
    if (AsyncResult.isSuccess(connection) && connection.value.phase === "connected") {
      environmentIds.push(environmentId);
    }
  }
  return environmentIds;
});

const sharedSidebarPreferenceEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  return get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      configs.get(environmentId)?.environment.capabilities.sidebarThreadOrder === true,
  );
});

const sharedSidebarProjectGroupingEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  return get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      configs.get(environmentId)?.environment.capabilities.sidebarProjectGroupingMode === true,
  );
});

function makeSharedSidebarConfigAtom(hasExplicit: ServerConfigPredicate) {
  return Atom.make((get) =>
    pickSharedSidebarConfig(
      get(environmentServerConfigsAtom),
      get(connectedEnvironmentIdsAtom),
      hasExplicit,
    ),
  );
}

const sharedSidebarPreferenceConfigAtom = makeSharedSidebarConfigAtom(
  hasExplicitSidebarThreadOrder,
);
const sharedSidebarHideAutomationConfigAtom = makeSharedSidebarConfigAtom(
  hasExplicitSidebarHideAutomation,
);
const sharedSidebarProjectSortOrderConfigAtom = makeSharedSidebarConfigAtom(
  hasExplicitSidebarProjectSortOrder,
);
const sharedSidebarProjectGroupingModeConfigAtom = Atom.make((get) =>
  pickSharedSidebarProjectGroupingConfig(
    get(environmentServerConfigsAtom),
    get(connectedEnvironmentIdsAtom),
  ),
);
const connectedSharedSidebarProjectGroupingModeAtom = Atom.make(
  (get): SidebarProjectGroupingMode | undefined =>
    pickConnectedSharedSidebarProjectGroupingConfig(
      get(environmentServerConfigsAtom),
      get(connectedEnvironmentIdsAtom),
    )?.settings.sharedSidebarProjectGroupingMode,
);
const hasAnyCapableProjectGroupingConfigAtom = Atom.make((get) =>
  [...get(environmentServerConfigsAtom).values()].some(
    (config) => config.environment.capabilities.sidebarProjectGroupingMode === true,
  ),
);

const pendingSharedThreadOrderAtom = Atom.make<SidebarThreadOrder | undefined>(undefined).pipe(
  Atom.keepAlive,
  Atom.withLabel("pending-shared-sidebar-thread-order"),
);

export const pendingSharedProjectGroupingModeAtom = Atom.make<
  SidebarProjectGroupingMode | undefined
>(undefined).pipe(Atom.keepAlive, Atom.withLabel("pending-shared-project-grouping-mode"));

export const sidebarThreadOrderAtom = Atom.make((get): SidebarThreadOrder => {
  const pendingOrder = get(pendingSharedThreadOrderAtom);
  if (pendingOrder !== undefined) {
    return pendingOrder;
  }
  const config = get(sharedSidebarPreferenceConfigAtom);
  const preferencesResult = get(mobilePreferencesAtom);
  const persistedOrder = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.threadSortOrder
    : undefined;
  if (config && hasExplicitSidebarThreadOrder(config)) {
    return resolveServerConfigThreadOrder(config);
  }
  if (persistedOrder !== undefined) {
    return persistedOrder;
  }
  return config ? resolveServerConfigThreadOrder(config) : "attention";
}).pipe(Atom.withLabel("sidebar-thread-order"));

export const sharedSidebarHideAutomationAtom = Atom.make((get): boolean | undefined => {
  const config = get(sharedSidebarHideAutomationConfigAtom);
  return config?.settings.sidebarHideAutomation;
}).pipe(Atom.withLabel("shared-sidebar-hide-automation"));

export const sharedSidebarProjectSortOrderAtom = Atom.make(
  (get): SidebarProjectSortOrder | undefined => {
    const config = get(sharedSidebarProjectSortOrderConfigAtom);
    return config?.settings.sharedSidebarProjectSortOrder;
  },
).pipe(Atom.withLabel("shared-sidebar-project-sort-order"));

export const sharedSidebarProjectGroupingModeAtom = Atom.make(
  (get): SidebarProjectGroupingMode | undefined => {
    const pendingMode = get(pendingSharedProjectGroupingModeAtom);
    const connectedSharedMode = get(connectedSharedSidebarProjectGroupingModeAtom);
    const cachedSharedMode = get(sharedSidebarProjectGroupingModeConfigAtom)?.settings
      .sharedSidebarProjectGroupingMode;
    const connectedIds = get(connectedEnvironmentIdsAtom);
    const preferencesResult = get(mobilePreferencesAtom);
    return resolveEffectiveSharedProjectGroupingMode({
      pendingMode,
      connectedSharedMode,
      cachedSharedMode,
      hasConnectedServer: connectedIds.length > 0,
      preferences: AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : undefined,
    });
  },
).pipe(Atom.withLabel("shared-sidebar-project-grouping-mode"));

export const SIDEBAR_THREAD_ORDER_CHOICES = [
  { value: "attention", title: "Needs Attention" },
  { value: "recent", title: "Last Updated" },
  { value: "manual", title: "Manual Order" },
] as const satisfies ReadonlyArray<{ value: SidebarThreadOrder; title: string }>;

let latestThreadOrderWriteId = 0;
let latestProjectGroupingWriteId = 0;
let inFlightProjectGroupingFlushKey: string | null = null;
const seededMobileProjectGroupingEnvironmentIds = new Set<string>();

export function __resetMobileSharedSidebarSyncForTests(): void {
  latestThreadOrderWriteId = 0;
  latestProjectGroupingWriteId = 0;
  inFlightProjectGroupingFlushKey = null;
  seededMobileProjectGroupingEnvironmentIds.clear();
}

export function useUpdateSidebarThreadOrder() {
  const environmentIds = useAtomValue(sharedSidebarPreferenceEnvironmentIdsAtom);
  const sharedConfig = useAtomValue(sharedSidebarPreferenceConfigAtom);
  const pendingOrder = useAtomValue(pendingSharedThreadOrderAtom);
  const setPendingOrder = useAtomSet(pendingSharedThreadOrderAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "thread sort update");

  const persistedOrder = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.threadSortOrder
    : undefined;
  const serverExplicitOrder =
    environmentIds.length > 0 && sharedConfig && hasExplicitSidebarThreadOrder(sharedConfig)
      ? resolveServerConfigThreadOrder(sharedConfig)
      : undefined;

  useEffect(() => {
    if (
      pendingOrder === undefined &&
      AsyncResult.isSuccess(preferencesResult) &&
      serverExplicitOrder !== undefined &&
      persistedOrder !== serverExplicitOrder
    ) {
      updatePreferences({ threadSortOrder: serverExplicitOrder });
    }
  }, [pendingOrder, persistedOrder, preferencesResult, serverExplicitOrder, updatePreferences]);

  const updateOrder = useCallback(
    (order: SidebarThreadOrder) => {
      const writeId = ++latestThreadOrderWriteId;
      setPendingOrder(order);
      updatePreferences({ threadSortOrder: order });
      void Promise.allSettled(
        environmentIds.map((environmentId) =>
          updateSettings({
            environmentId,
            input: {
              patch: {
                sidebarThreadOrder: order === "recent" ? "attention" : order,
                sidebarThreadSortRecent: order === "recent",
              },
            },
          }),
        ),
      ).then(() => {
        if (writeId === latestThreadOrderWriteId) {
          setPendingOrder(undefined);
        }
      });
    },
    [environmentIds, setPendingOrder, updatePreferences, updateSettings],
  );
  return environmentIds.length === 0 ? undefined : updateOrder;
}

export function useUpdateSharedSidebarHideAutomation() {
  const environmentIds = useAtomValue(sharedSidebarPreferenceEnvironmentIdsAtom);
  const serverValue = useAtomValue(sharedSidebarHideAutomationAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);
  const updateSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "hide automation preference update",
  );
  const persistedValue = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.hideAutomation
    : undefined;

  // Cache a connected server's explicit value so a cold start shows the same toggle.
  useEffect(() => {
    if (
      environmentIds.length > 0 &&
      AsyncResult.isSuccess(preferencesResult) &&
      serverValue !== undefined &&
      persistedValue !== serverValue
    ) {
      updatePreferences({ hideAutomation: serverValue });
    }
  }, [environmentIds.length, persistedValue, preferencesResult, serverValue, updatePreferences]);

  const updateHideAutomation = useCallback(
    (hideAutomation: boolean) => {
      for (const environmentId of environmentIds) {
        void updateSettings({
          environmentId,
          input: {
            patch: {
              sidebarHideAutomation: hideAutomation,
            },
          },
        });
      }
    },
    [environmentIds, updateSettings],
  );
  return environmentIds.length === 0 ? undefined : updateHideAutomation;
}

export function useUpdateSharedSidebarProjectSortOrder() {
  const environmentIds = useAtomValue(sharedSidebarPreferenceEnvironmentIdsAtom);
  const serverValue = useAtomValue(sharedSidebarProjectSortOrderAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);
  const updateSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "project sort order preference update",
  );
  const persistedValue = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.projectSortOrder
    : undefined;

  // Desktop may store "manual", which Mobile cannot show; leave the device's own choice then.
  useEffect(() => {
    if (
      environmentIds.length > 0 &&
      AsyncResult.isSuccess(preferencesResult) &&
      (serverValue === "updated_at" || serverValue === "created_at") &&
      persistedValue !== serverValue
    ) {
      updatePreferences({ projectSortOrder: serverValue });
    }
  }, [environmentIds.length, persistedValue, preferencesResult, serverValue, updatePreferences]);

  const updateProjectSortOrder = useCallback(
    (projectSortOrder: SidebarProjectSortOrder) => {
      for (const environmentId of environmentIds) {
        void updateSettings({
          environmentId,
          input: {
            patch: {
              sharedSidebarProjectSortOrder: projectSortOrder,
            },
          },
        });
      }
    },
    [environmentIds, updateSettings],
  );
  return environmentIds.length === 0 ? undefined : updateProjectSortOrder;
}

export function useUpdateSharedSidebarProjectGroupingMode() {
  const connectedIds = useAtomValue(connectedEnvironmentIdsAtom);
  const environmentIds = useAtomValue(sharedSidebarProjectGroupingEnvironmentIdsAtom);
  const connectedServerValue = useAtomValue(connectedSharedSidebarProjectGroupingModeAtom);
  const hasAnyCapableConfig = useAtomValue(hasAnyCapableProjectGroupingConfigAtom);
  const pendingMode = useAtomValue(pendingSharedProjectGroupingModeAtom);
  const setPendingMode = useAtomSet(pendingSharedProjectGroupingModeAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);
  const updateSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "project grouping preference update",
  );
  const persistedMode = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.projectGroupingMode
    : undefined;
  const persistedEnabled = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.projectGroupingEnabled
    : undefined;

  // Cache a connected server's explicit value so a cold start shows the same mode.
  useEffect(() => {
    if (
      environmentIds.length > 0 &&
      pendingMode === undefined &&
      AsyncResult.isSuccess(preferencesResult) &&
      connectedServerValue !== undefined &&
      (persistedMode !== connectedServerValue ||
        persistedEnabled !== (connectedServerValue !== "separate"))
    ) {
      updatePreferences(mobileProjectGroupingModePatch(connectedServerValue));
    }
  }, [
    connectedServerValue,
    environmentIds.length,
    pendingMode,
    persistedEnabled,
    persistedMode,
    preferencesResult,
    updatePreferences,
  ]);

  // Flush an offline or previously failed grouping choice once a capable server connects.
  useEffect(() => {
    if (pendingMode === undefined || environmentIds.length === 0) return;
    if (connectedServerValue === pendingMode) {
      setPendingMode(undefined);
      return;
    }
    const flushKey = `${pendingMode}:${environmentIds.join(",")}`;
    if (inFlightProjectGroupingFlushKey === flushKey) return;
    inFlightProjectGroupingFlushKey = flushKey;
    const writeId = ++latestProjectGroupingWriteId;
    void Promise.allSettled(
      environmentIds.map((environmentId) =>
        updateSettings({
          environmentId,
          input: {
            patch: {
              sharedSidebarProjectGroupingMode: pendingMode,
            },
          },
        }),
      ),
    ).then((results) => {
      if (inFlightProjectGroupingFlushKey === flushKey) {
        inFlightProjectGroupingFlushKey = null;
      }
      if (writeId !== latestProjectGroupingWriteId) return;
      const anySucceeded = results.some(
        (entry) => entry.status === "fulfilled" && AsyncResult.isSuccess(entry.value),
      );
      if (anySucceeded) {
        setPendingMode(undefined);
      }
    });
  }, [connectedServerValue, environmentIds, pendingMode, setPendingMode, updateSettings]);

  // Seed a non-default local grouping choice onto untouched capable servers once per environment.
  useEffect(() => {
    if (!AsyncResult.isSuccess(preferencesResult)) return;
    const patch = mobileProjectGroupingSeedPatch({
      pendingMode,
      connectedSharedMode: connectedServerValue,
      hasConnectedCapableServer: environmentIds.length > 0,
      preferences: preferencesResult.value,
    });
    if (!patch) return;
    for (const environmentId of environmentIds) {
      if (seededMobileProjectGroupingEnvironmentIds.has(environmentId)) continue;
      seededMobileProjectGroupingEnvironmentIds.add(environmentId);
      void updateSettings({
        environmentId,
        input: { patch },
      }).then(
        (result) => {
          if (AsyncResult.isFailure(result)) {
            seededMobileProjectGroupingEnvironmentIds.delete(environmentId);
          }
        },
        () => {
          seededMobileProjectGroupingEnvironmentIds.delete(environmentId);
        },
      );
    }
  }, [connectedServerValue, environmentIds, pendingMode, preferencesResult, updateSettings]);

  return useCallback(
    (projectGroupingMode: SidebarProjectGroupingMode) => {
      const writeId = ++latestProjectGroupingWriteId;
      if (environmentIds.length > 0) {
        const flushKey = `${projectGroupingMode}:${environmentIds.join(",")}`;
        inFlightProjectGroupingFlushKey = flushKey;
        setPendingMode(projectGroupingMode);
        void Promise.allSettled(
          environmentIds.map((environmentId) =>
            updateSettings({
              environmentId,
              input: {
                patch: {
                  sharedSidebarProjectGroupingMode: projectGroupingMode,
                },
              },
            }),
          ),
        ).then((results) => {
          if (inFlightProjectGroupingFlushKey === flushKey) {
            inFlightProjectGroupingFlushKey = null;
          }
          if (writeId !== latestProjectGroupingWriteId) return;
          const anySucceeded = results.some(
            (entry) => entry.status === "fulfilled" && AsyncResult.isSuccess(entry.value),
          );
          if (anySucceeded) {
            setPendingMode(undefined);
          }
        });
        return;
      }
      if (connectedIds.length === 0 && hasAnyCapableConfig) {
        setPendingMode(projectGroupingMode);
      } else {
        setPendingMode(undefined);
      }
    },
    [connectedIds.length, environmentIds, hasAnyCapableConfig, setPendingMode, updateSettings],
  );
}
