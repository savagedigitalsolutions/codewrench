import { normalizeThreadAttentionFilter } from "@t3tools/client-runtime/state/thread-attention";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useMemo,
  useState,
  type PropsWithChildren,
  type Dispatch,
  type SetStateAction,
} from "react";

import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import {
  sharedSidebarHideAutomationAtom,
  sharedSidebarProjectSortOrderAtom,
  useUpdateSharedSidebarHideAutomation,
  useUpdateSharedSidebarProjectSortOrder,
} from "../../state/server";
import type { SessionFilter } from "../../lib/sessionFilter";
import type { Preferences } from "../../persistence/mobile-preferences";

import {
  defaultHomeProjectSortOrder,
  resolveHomeHideAutomation,
  resolveHomeProjectSortOrder,
} from "./home-list-preferences";
import type { HomeProjectSortOrder } from "./homeThreadList";

export {
  defaultHomeProjectSortOrder,
  resolveHomeHideAutomation,
  resolveHomeProjectSortOrder,
} from "./home-list-preferences";

export interface HomeListOptions {
  readonly projectSortOrder: HomeProjectSortOrder;
}

export interface ResolvedHomeListOptions extends HomeListOptions {
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly sessionFilter: SessionFilter;
  readonly hideAutomation: boolean;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

function defaultHomeListOptions(): HomeListOptions {
  return {
    projectSortOrder: defaultHomeProjectSortOrder(),
  };
}

interface HomeListOptionsContextValue {
  readonly options: HomeListOptions;
  readonly setOptions: Dispatch<SetStateAction<HomeListOptions>>;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

const HomeListOptionsContext = createContext<HomeListOptionsContextValue | null>(null);

/** Keeps list preferences stable while the app moves between compact and split shells. */
export function HomeListOptionsProvider({
  children,
  projectGroupingMode,
}: PropsWithChildren<{
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}>) {
  const [options, setOptions] = useState<HomeListOptions>(defaultHomeListOptions);
  const value = useMemo(
    () => ({ options, setOptions, projectGroupingMode }),
    [options, projectGroupingMode],
  );
  return createElement(HomeListOptionsContext, { value }, children);
}

export function useHomeListOptions(availableEnvironmentIds: ReadonlySet<EnvironmentId>) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const sharedHideAutomation = useAtomValue(sharedSidebarHideAutomationAtom);
  const sharedProjectSortOrder = useAtomValue(sharedSidebarProjectSortOrderAtom);
  const updateSharedHideAutomation = useUpdateSharedSidebarHideAutomation();
  const updateSharedProjectSortOrder = useUpdateSharedSidebarProjectSortOrder();
  const stored: Preferences = AsyncResult.isSuccess(preferences) ? preferences.value : {};
  const sessionFilter = normalizeThreadAttentionFilter(stored.sessionFilter);
  const setSessionFilter = useCallback(
    (value: SessionFilter) => {
      savePreferences({ sessionFilter: value });
    },
    [savePreferences],
  );
  const shared = useContext(HomeListOptionsContext);
  const [localOptions, setLocalOptions] = useState<HomeListOptions>(defaultHomeListOptions);
  const options = shared?.options ?? localOptions;
  const setOptions = shared?.setOptions ?? setLocalOptions;
  // The environment and project choice are remembered on the device. One that is no longer
  // paired (or not loaded yet) reads as "all" without forgetting the saved choice.
  const storedEnvironmentId = (stored.homeEnvironmentId ?? null) as EnvironmentId | null;
  const selectedEnvironmentId =
    storedEnvironmentId !== null && availableEnvironmentIds.has(storedEnvironmentId)
      ? storedEnvironmentId
      : null;
  const resolvedOptions: ResolvedHomeListOptions = {
    ...options,
    projectSortOrder: resolveHomeProjectSortOrder(
      sharedProjectSortOrder,
      stored.projectSortOrder ?? options.projectSortOrder,
    ),
    selectedEnvironmentId,
    sessionFilter,
    hideAutomation: resolveHomeHideAutomation(sharedHideAutomation, stored.hideAutomation),
    projectGroupingMode: shared?.projectGroupingMode ?? "repository",
  };

  const setHideAutomation = useCallback(
    (value: boolean) => {
      savePreferences({ hideAutomation: value });
      updateSharedHideAutomation?.(value);
    },
    [savePreferences, updateSharedHideAutomation],
  );
  const setSelectedEnvironmentId = useCallback(
    (value: EnvironmentId | null) => {
      savePreferences({ homeEnvironmentId: value });
    },
    [savePreferences],
  );
  const setSelectedProjectKey = useCallback(
    (value: string | null) => {
      savePreferences({ homeProjectKey: value });
    },
    [savePreferences],
  );
  const setProjectSortOrder = useCallback(
    (value: HomeProjectSortOrder) => {
      setOptions((current) => ({ ...current, projectSortOrder: value }));
      savePreferences({ projectSortOrder: value });
      updateSharedProjectSortOrder?.(value);
    },
    [savePreferences, setOptions, updateSharedProjectSortOrder],
  );
  return {
    options: resolvedOptions,
    /** The saved project scope; callers show it only while that project is listed. */
    storedProjectKey: stored.homeProjectKey ?? null,
    setSessionFilter,
    setHideAutomation,
    setSelectedEnvironmentId,
    setSelectedProjectKey,
    setProjectSortOrder,
  } as const;
}
