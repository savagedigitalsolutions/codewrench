import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, InboxState } from "@t3tools/contracts";
import type { InboxOp } from "@t3tools/shared/inboxState";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useContext, useEffect, useRef, useSyncExternalStore } from "react";

import { queueInboxPending } from "../../lib/inboxPending";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useDirectorDeviceState } from "../director/useDirector";
import { mobileInboxStateStore, type MobileInboxStateStore } from "./inbox-state";

function opSignature(op: InboxOp): string {
  if (op.op === "readAll") {
    return `readAll||${op.at}`;
  }
  return `${op.op}|${op.list}|${op.key}|${op.op === "put" ? op.at : ""}`;
}

interface FailedRollbackGuard {
  readonly storeVersion: number;
  readonly serverInboxState: InboxState;
  readonly preferencesPendingKey: string;
}

/**
 * Headless per-environment sync bridge between the Tasks `notNow` store (`mobileInboxStateStore`),
 * the server's `inboxState` stream (`useDirectorDeviceState`), and `mobilePreferencesAtom`'s
 * `inboxPending` outbox (which `useDirectorDeviceState` flushes to `server.updateSettings`).
 */
export function EnvironmentInboxSync(props: {
  readonly environmentId: EnvironmentId;
  readonly store?: MobileInboxStateStore;
}) {
  const store = props.store ?? mobileInboxStateStore;
  const storeVersion = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  const device = useDirectorDeviceState(props.environmentId);
  const registry = useContext(RegistryContext);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom, { mode: "promiseExit" });

  const lastEnvIdRef = useRef<EnvironmentId>(props.environmentId);
  const forwardedRef = useRef<Set<string>>(new Set());
  const seenInPreferencesRef = useRef<Set<string>>(new Set());
  const inFlightRef = useRef<Map<string, number>>(new Map());
  const failedRollbackGuardRef = useRef<Map<string, FailedRollbackGuard>>(new Map());

  if (lastEnvIdRef.current !== props.environmentId) {
    lastEnvIdRef.current = props.environmentId;
    forwardedRef.current.clear();
    seenInPreferencesRef.current.clear();
    inFlightRef.current.clear();
    failedRollbackGuardRef.current.clear();
  }

  const basePreferencesPendingKey = (() => {
    if (!AsyncResult.isSuccess(preferencesResult)) return "";
    const entries = preferencesResult.value.inboxPending?.[props.environmentId] ?? [];
    return entries
      .map(opSignature)
      .filter((signature) => !inFlightRef.current.has(signature))
      .join("\n");
  })();

  const latestSyncContextRef = useRef<{
    environmentId: EnvironmentId;
    serverInboxState: InboxState;
    basePreferencesPendingKey: string;
  }>({
    environmentId: props.environmentId,
    serverInboxState: device.inboxState,
    basePreferencesPendingKey,
  });
  latestSyncContextRef.current = {
    environmentId: props.environmentId,
    serverInboxState: device.inboxState,
    basePreferencesPendingKey,
  };

  const forwardOps = useCallback(
    (targetEnvironmentId: EnvironmentId, ops: ReadonlyArray<InboxOp>) => {
      if (ops.length === 0) return;
      const signatures = ops.map(opSignature);
      for (const signature of signatures) {
        failedRollbackGuardRef.current.delete(signature);
        inFlightRef.current.set(signature, (inFlightRef.current.get(signature) ?? 0) + 1);
      }

      const decrementInFlight = (signature: string) => {
        const remaining = (inFlightRef.current.get(signature) ?? 1) - 1;
        if (remaining <= 0) {
          inFlightRef.current.delete(signature);
        } else {
          inFlightRef.current.set(signature, remaining);
        }
      };

      const maybeExitPromise = savePreferences({
        transform: (current) => {
          let nextPending = current.inboxPending ?? {};
          for (const op of ops) {
            nextPending = queueInboxPending(nextPending, targetEnvironmentId, op);
          }
          return { inboxPending: nextPending };
        },
      });

      if (!maybeExitPromise || typeof maybeExitPromise.then !== "function") {
        for (const signature of signatures) {
          decrementInFlight(signature);
          forwardedRef.current.add(signature);
        }
        return;
      }

      void maybeExitPromise.then((exit) => {
        if (latestSyncContextRef.current.environmentId !== targetEnvironmentId) {
          return;
        }
        // `Atom.fn(..., { concurrent: true })` joins concurrent fibers via `Fiber.joinAll`
        // (whose success value is `void`) and records any fiber failure on the command atom
        // itself while rolling back `optimisticPatchAtom`. Verify both `Exit.isSuccess` and
        // that the update atom did not enter a failure state.
        const latestUpdateResult = registry.get(updateMobilePreferencesAtom);
        const latestPrefsResult = registry.get(mobilePreferencesAtom);
        const latestPersistedSignatures = AsyncResult.isSuccess(latestPrefsResult)
          ? new Set(
              (latestPrefsResult.value.inboxPending?.[targetEnvironmentId] ?? []).map(opSignature),
            )
          : null;
        const succeeded =
          Exit.isSuccess(exit) &&
          !AsyncResult.isFailure(latestUpdateResult) &&
          (latestPersistedSignatures === null ||
            signatures.every((signature) => latestPersistedSignatures.has(signature)));
        if (succeeded) {
          for (const signature of signatures) {
            decrementInFlight(signature);
            forwardedRef.current.add(signature);
            seenInPreferencesRef.current.add(signature);
          }
          return;
        }
        const guard: FailedRollbackGuard = {
          storeVersion: store.getVersion(),
          serverInboxState: latestSyncContextRef.current.serverInboxState,
          preferencesPendingKey: latestSyncContextRef.current.basePreferencesPendingKey,
        };
        for (const signature of signatures) {
          decrementInFlight(signature);
          if (!inFlightRef.current.has(signature)) {
            forwardedRef.current.delete(signature);
            failedRollbackGuardRef.current.set(signature, guard);
          }
        }
      });
    },
    [registry, savePreferences, store],
  );

  // Forward newly enqueued local ops immediately to mobilePreferencesAtom's inboxPending outbox.
  useEffect(() => {
    return store.onLocalOp((environmentId, op) => {
      if (environmentId !== props.environmentId) return;
      forwardOps(props.environmentId, [op]);
    });
  }, [forwardOps, props.environmentId, store]);

  // Keep server inboxState synced into the store and reconcile local pending ops with outbox.
  useEffect(() => {
    store.setServerInboxState(props.environmentId, device.inboxState);

    if (!AsyncResult.isSuccess(preferencesResult)) return;
    const preferencesPending = preferencesResult.value.inboxPending?.[props.environmentId] ?? [];
    const preferencesSignatures = new Set(preferencesPending.map(opSignature));
    const confirmedPreferencesPendingKey = preferencesPending
      .map(opSignature)
      .filter((signature) => !inFlightRef.current.has(signature))
      .join("\n");

    for (const signature of preferencesSignatures) {
      if (!inFlightRef.current.has(signature)) {
        seenInPreferencesRef.current.add(signature);
        forwardedRef.current.add(signature);
      }
    }

    const localPending = store.getPending(props.environmentId);
    const localSignatures = new Set(localPending.map(opSignature));
    for (const signature of [...forwardedRef.current]) {
      if (!localSignatures.has(signature) && !inFlightRef.current.has(signature)) {
        forwardedRef.current.delete(signature);
      }
    }
    for (const signature of [...seenInPreferencesRef.current]) {
      if (
        !localSignatures.has(signature) &&
        !preferencesSignatures.has(signature) &&
        !inFlightRef.current.has(signature)
      ) {
        seenInPreferencesRef.current.delete(signature);
      }
    }

    if (localPending.length === 0) return;

    const toForward: InboxOp[] = [];
    const confirmed: InboxOp[] = [];

    for (const op of localPending) {
      const signature = opSignature(op);
      if (inFlightRef.current.has(signature)) {
        continue;
      }
      if (preferencesSignatures.has(signature)) {
        continue;
      }
      if (seenInPreferencesRef.current.has(signature)) {
        confirmed.push(op);
        continue;
      }
      if (!forwardedRef.current.has(signature)) {
        const guard = failedRollbackGuardRef.current.get(signature);
        if (guard) {
          failedRollbackGuardRef.current.delete(signature);
          if (
            guard.storeVersion === storeVersion &&
            guard.serverInboxState === device.inboxState &&
            guard.preferencesPendingKey === confirmedPreferencesPendingKey
          ) {
            continue;
          }
        }
        toForward.push(op);
      }
    }

    if (confirmed.length > 0) {
      for (const op of confirmed) {
        const signature = opSignature(op);
        seenInPreferencesRef.current.delete(signature);
        forwardedRef.current.delete(signature);
      }
      store.dropConfirmedOps(props.environmentId, confirmed);
    }

    if (toForward.length > 0) {
      forwardOps(props.environmentId, toForward);
    }
  }, [device.inboxState, forwardOps, preferencesResult, props.environmentId, store, storeVersion]);

  return null;
}
