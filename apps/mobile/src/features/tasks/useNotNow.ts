import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useSyncExternalStore } from "react";

import { mobileInboxStateStore, type MobileInboxStateStore } from "./inbox-state";

const EMPTY_SET: ReadonlySet<string> = new Set();

export function useEnvironmentNotNow(
  environmentId: EnvironmentId | null,
  store: MobileInboxStateStore = mobileInboxStateStore,
) {
  const getSnapshot = useCallback(
    () => (environmentId ? store.getNotNowKeys(environmentId) : EMPTY_SET),
    [environmentId, store],
  );
  const keys = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);

  const putOff = useCallback(
    (key: string) => {
      if (!environmentId) return;
      store.putNotNow(environmentId, key);
    },
    [environmentId, store],
  );

  const bringBack = useCallback(
    (key: string) => {
      if (!environmentId) return;
      store.removeNotNow(environmentId, key);
    },
    [environmentId, store],
  );

  return { keys, putOff, bringBack };
}

export function useEnvironmentsNotNow(
  environmentIds: ReadonlyArray<EnvironmentId>,
  store: MobileInboxStateStore = mobileInboxStateStore,
) {
  useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);

  const notNowByEnvironment = new Map<EnvironmentId, ReadonlySet<string>>();
  for (const environmentId of environmentIds) {
    notNowByEnvironment.set(environmentId, store.getNotNowKeys(environmentId));
  }

  const putOff = useCallback(
    (environmentId: EnvironmentId, key: string) => {
      store.putNotNow(environmentId, key);
    },
    [store],
  );

  const bringBack = useCallback(
    (environmentId: EnvironmentId, key: string) => {
      store.removeNotNow(environmentId, key);
    },
    [store],
  );

  return { notNowByEnvironment, putOff, bringBack };
}
