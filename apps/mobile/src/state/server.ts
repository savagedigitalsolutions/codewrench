import { useAtomValue } from "@effect/atom-react";
import { useCallback } from "react";
import type { SidebarProjectSortOrder, SidebarThreadOrder } from "@t3tools/contracts/settings";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";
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

const sharedSidebarPreferenceEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  const environmentIds = [];
  for (const [environmentId, config] of configs) {
    if (config.environment.capabilities.sidebarThreadOrder !== true) continue;
    const connection = get(environmentCatalog.stateAtom(environmentId));
    if (AsyncResult.isSuccess(connection) && connection.value.phase === "connected") {
      environmentIds.push(environmentId);
    }
  }
  return environmentIds;
});

const sharedSidebarPreferenceConfigAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  const connectedIds = get(sharedSidebarPreferenceEnvironmentIdsAtom);
  const primaryId = connectedIds[0] ?? null;
  return primaryId === null
    ? [...configs.values()].find(
        (entry) => entry.environment.capabilities.sidebarThreadOrder === true,
      )
    : configs.get(primaryId);
});

export const sidebarThreadOrderAtom = Atom.make((get): SidebarThreadOrder => {
  const config = get(sharedSidebarPreferenceConfigAtom);
  if (config?.settings.sidebarThreadOrder === "manual") return "manual";
  return config?.settings.sidebarThreadSortRecent === true ? "recent" : "attention";
}).pipe(Atom.withLabel("sidebar-thread-order"));

export const sharedSidebarHideAutomationAtom = Atom.make((get): boolean | undefined => {
  const config = get(sharedSidebarPreferenceConfigAtom);
  return config?.settings.sidebarHideAutomation;
}).pipe(Atom.withLabel("shared-sidebar-hide-automation"));

export const sharedSidebarProjectSortOrderAtom = Atom.make(
  (get): SidebarProjectSortOrder | undefined => {
    const config = get(sharedSidebarPreferenceConfigAtom);
    return config?.settings.sharedSidebarProjectSortOrder;
  },
).pipe(Atom.withLabel("shared-sidebar-project-sort-order"));

export const SIDEBAR_THREAD_ORDER_CHOICES = [
  { value: "attention", title: "Needs Attention" },
  { value: "recent", title: "Last Updated" },
  { value: "manual", title: "Manual Order" },
] as const satisfies ReadonlyArray<{ value: SidebarThreadOrder; title: string }>;

export function useUpdateSidebarThreadOrder() {
  const environmentIds = useAtomValue(sharedSidebarPreferenceEnvironmentIdsAtom);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "thread sort update");
  const updateOrder = useCallback(
    (order: SidebarThreadOrder) => {
      for (const environmentId of environmentIds) {
        void updateSettings({
          environmentId,
          input: {
            patch: {
              sidebarThreadOrder: order === "recent" ? "attention" : order,
              sidebarThreadSortRecent: order === "recent",
            },
          },
        });
      }
    },
    [environmentIds, updateSettings],
  );
  return environmentIds.length === 0 ? undefined : updateOrder;
}

export function useUpdateSharedSidebarHideAutomation() {
  const environmentIds = useAtomValue(sharedSidebarPreferenceEnvironmentIdsAtom);
  const updateSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "hide automation preference update",
  );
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
  const updateSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "project sort order preference update",
  );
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
