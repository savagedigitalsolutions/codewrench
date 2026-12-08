import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import { renewAccountConnection } from "../connection/onboarding";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import {
  isRetryableRenewalFailure,
  selectAccountRenewals,
  settleAccountRenewals,
} from "./accountConnectionRenewal";
import { useAccountSession } from "./accountSessionContext";

const RETRY_DELAY_MS = 60_000;
const MAX_RETRIES = 3;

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
  const attempted = useRef(new Set<EnvironmentId>());
  const retries = useRef(new Map<EnvironmentId, number>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  // Bumped when a retry delay ends, so the renewals below run again.
  const [retryTick, setRetryTick] = useState(0);
  const signedInAs = account.isSignedIn ? (account.identity?.userId ?? "signed-in") : null;
  const lastSignedInAs = useRef(signedInAs);

  useEffect(() => {
    // A new sign-in is a new chance for every environment that was refused before.
    if (lastSignedInAs.current !== signedInAs) {
      lastSignedInAs.current = signedInAs;
      attempted.current.clear();
      retries.current.clear();
    }
    settleAccountRenewals(presentations, attempted.current);
    for (const environmentId of retries.current.keys()) {
      if (presentations.get(environmentId)?.connection.phase === "connected") {
        retries.current.delete(environmentId);
      }
    }
    if (signedInAs === null) return;
    for (const environmentId of selectAccountRenewals(presentations.values(), attempted.current)) {
      attempted.current.add(environmentId);
      void renew({ environmentId, getAccountToken: account.getToken }).then((result) => {
        if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
        const tries = retries.current.get(environmentId) ?? 0;
        if (tries >= MAX_RETRIES || !isRetryableRenewalFailure(squashAtomCommandFailure(result))) {
          return;
        }
        retries.current.set(environmentId, tries + 1);
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          attempted.current.delete(environmentId);
          setRetryTick((tick) => tick + 1);
        }, RETRY_DELAY_MS);
        timers.current.add(timer);
      });
    }
  }, [account.getToken, presentations, renew, retryTick, signedInAs]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  return null;
}
