import type { EnvironmentId, AccountSyncResult } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { useAccountSession } from "./accountSessionContext";

export type AccountSettingsSyncStatus =
  | { readonly status: "pending" | "restoring" }
  | { readonly status: "restored"; readonly result: AccountSyncResult }
  | { readonly status: "unavailable"; readonly message: string };
const pending: AccountSettingsSyncStatus = { status: "pending" };
const signedOut: AccountSettingsSyncStatus = {
  status: "unavailable",
  message: "Sign in to restore account settings.",
};
const values = new Map<string, AccountSettingsSyncStatus>();
const listeners = new Set<() => void>();
const key = (userId: string, environmentId: EnvironmentId) =>
  JSON.stringify([userId, environmentId]);
export function setAccountSettingsSyncStatus(
  userId: string,
  environmentId: EnvironmentId,
  value: AccountSettingsSyncStatus,
) {
  values.set(key(userId, environmentId), value);
  for (const listener of listeners) listener();
}
export function clearAccountSettingsSyncStatus(userId: string, environmentId: EnvironmentId) {
  values.delete(key(userId, environmentId));
  for (const listener of listeners) listener();
}
export function useAccountSettingsSyncStatus(
  environmentId: EnvironmentId | null,
): AccountSettingsSyncStatus {
  const { isLoaded, isSignedIn, identity } = useAccountSession();
  const userId = isLoaded && isSignedIn ? identity?.userId : undefined;
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () =>
      !userId
        ? signedOut
        : !environmentId
          ? pending
          : (values.get(key(userId, environmentId)) ?? pending),
    () => pending,
  );
}
