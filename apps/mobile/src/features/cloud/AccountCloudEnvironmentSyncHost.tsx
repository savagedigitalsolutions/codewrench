import { useAtomValue } from "@effect/atom-react";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { createAccountCloudEnvironmentSyncCoordinator } from "./accountCloudEnvironmentSync";
import { useAccountSession } from "./AccountSessionProvider";
import { getDismissedCloudEnvironments } from "./cloudEnvironmentDismissals";

/**
 * Permanently ties CodeWrench Connect environments to the signed-in account on
 * this device: whenever the user is signed in (including right after signing
 * back in after a logout or on a new device), any environments linked to their
 * account on the relay are automatically registered in the local catalog unless
 * the user explicitly removed them on this device. Renders nothing.
 */
export function AccountCloudEnvironmentSync() {
  const account = useAccountSession();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const registerEnvironment = useAtomCommand(environmentCatalog.register, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });

  const signedInAs = account.isSignedIn ? (account.identity?.userId ?? null) : null;
  const [dismissedState, setDismissedState] = useState<{
    readonly accountId: string | null;
    readonly ids: ReadonlySet<string>;
  }>({ accountId: null, ids: new Set() });

  const coordinatorRef = useRef<ReturnType<
    typeof createAccountCloudEnvironmentSyncCoordinator
  > | null>(null);
  if (coordinatorRef.current === null) {
    coordinatorRef.current = createAccountCloudEnvironmentSyncCoordinator();
  }
  const coordinator = coordinatorRef.current;

  useEffect(() => {
    let cancelled = false;
    if (signedInAs === null) {
      setDismissedState({ accountId: null, ids: new Set() });
      return;
    }
    void getDismissedCloudEnvironments(signedInAs)
      .then((ids) => {
        if (!cancelled) {
          setDismissedState({ accountId: signedInAs, ids });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDismissedState({ accountId: signedInAs, ids: new Set() });
        }
      });
    // Ensure discovery runs right after sign-in so account-linked environments
    // restore immediately even if the user never opens Settings -> Environments.
    void refreshRelayEnvironments();
    return () => {
      cancelled = true;
    };
  }, [refreshRelayEnvironments, signedInAs]);

  const registeredIds = useMemo(() => {
    const ids = new Set<EnvironmentId>();
    for (const [id, presentation] of presentations.entries()) {
      if (presentation.entry.target._tag === "RelayConnectionTarget") {
        ids.add(id);
      }
    }
    return ids;
  }, [presentations]);

  const discoveredEnvironments = useMemo(
    () => [...discovery.environments.values()].map((entry) => entry.environment),
    [discovery.environments],
  );

  const registerRelayEnvironment = useCallback(
    (environment: RelayClientEnvironmentRecord) =>
      registerEnvironment(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({
            environmentId: environment.environmentId,
            label: environment.label,
          }),
        }),
      ),
    [registerEnvironment],
  );

  useEffect(() => {
    coordinator.reconcile({
      signedInAs,
      dismissalsLoaded: signedInAs !== null && dismissedState.accountId === signedInAs,
      discovered: discoveredEnvironments,
      registeredIds,
      dismissedIds: dismissedState.ids,
      register: registerRelayEnvironment,
    });
  }, [
    coordinator,
    discoveredEnvironments,
    dismissedState.accountId,
    dismissedState.ids,
    registerRelayEnvironment,
    registeredIds,
    signedInAs,
  ]);

  useEffect(
    () => () => {
      coordinator.dispose();
    },
    [coordinator],
  );

  return null;
}
