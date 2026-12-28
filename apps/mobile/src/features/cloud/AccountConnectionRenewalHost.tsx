import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";

import { renewAccountConnection } from "../../connection/onboarding";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { createAccountRenewalCoordinator } from "./accountConnectionRenewal";
import { useAccountSession } from "./AccountSessionProvider";

/**
 * Renews the session of a saved environment the account opened once that session has run out, by
 * exchanging the signed-in account's token again. Without this the environment stays refused until
 * someone pairs it again by hand. A session ended on the machine before it ran out is not renewed.
 * Renders nothing.
 */
export function AccountConnectionRenewal() {
  const account = useAccountSession();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const renew = useAtomCommand(renewAccountConnection, { reportFailure: false });
  const coordinatorRef = useRef<ReturnType<typeof createAccountRenewalCoordinator> | null>(null);
  if (coordinatorRef.current === null) {
    coordinatorRef.current = createAccountRenewalCoordinator();
  }
  const coordinator = coordinatorRef.current;
  const [retryTick, setRetryTick] = useState(0);
  const signedInAs = account.isSignedIn ? (account.identity?.userId ?? "signed-in") : null;

  useEffect(() => {
    coordinator.reconcile({
      signedInAs,
      presentations,
      getAccountToken: account.getToken,
      renew,
      onRetryReady: () => setRetryTick((tick) => tick + 1),
    });
  }, [account.getToken, coordinator, presentations, renew, retryTick, signedInAs]);

  useEffect(
    () => () => {
      coordinator.dispose();
    },
    [coordinator],
  );

  return null;
}
