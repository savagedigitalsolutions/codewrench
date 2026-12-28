import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import type { AccountTokenOptions } from "./accountSessionController";

export const ACCOUNT_RENEWAL_RETRY_DELAY_MS = 60_000;
export const ACCOUNT_RENEWAL_MAX_RETRIES = 3;

/** A saved environment the signed-in account opened, which the account can renew. */
function isAccountOpenedConnection(presentation: EnvironmentPresentation): boolean {
  const profile = Option.getOrNull(presentation.entry.profile);
  return (
    presentation.entry.target._tag === "BearerConnectionTarget" &&
    profile !== null &&
    profile._tag === "BearerConnectionProfile" &&
    profile.openedWith === "account"
  );
}

/**
 * The environments to renew now: switched on, opened by the account, their saved credential
 * refused (expired or ended on the machine), and not already tried since they last connected. One
 * try per refusal keeps a machine that keeps refusing from looping; it then shows Pair Again.
 */
export function selectAccountRenewals(
  presentations: Iterable<EnvironmentPresentation>,
  attempted: ReadonlySet<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  const due: EnvironmentId[] = [];
  for (const presentation of presentations) {
    const environmentId = presentation.entry.target.environmentId;
    if (
      presentation.entry.enabled &&
      presentation.connection.credentialRejected === true &&
      isAccountOpenedConnection(presentation) &&
      !attempted.has(environmentId)
    ) {
      due.push(environmentId);
    }
  }
  return due;
}

/**
 * Environments that connected again may be renewed again the next time they are refused, and so
 * may ones switched off or forgotten since, should they come back.
 */
export function settleAccountRenewals(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
  attempted: Set<EnvironmentId>,
): void {
  for (const environmentId of attempted) {
    const presentation = presentations.get(environmentId);
    if (
      presentation === undefined ||
      !presentation.entry.enabled ||
      presentation.connection.phase === "connected"
    ) {
      attempted.delete(environmentId);
    }
  }
}

/**
 * Whether a failed renewal is worth trying again later. A block (not run out yet, signed out, not
 * the owner, a pairing-code connection, a changed machine) will not fix itself; a network or
 * server hiccup can.
 */
export function isRetryableRenewalFailure(error: unknown): boolean {
  return !Predicate.isTagged(error, "ConnectionBlockedError");
}

export function createAccountRenewalCoordinator(options?: {
  readonly retryDelayMs?: number;
  readonly maxRetries?: number;
}) {
  const retryDelayMs = options?.retryDelayMs ?? ACCOUNT_RENEWAL_RETRY_DELAY_MS;
  const maxRetries = options?.maxRetries ?? ACCOUNT_RENEWAL_MAX_RETRIES;
  const attempted = new Set<EnvironmentId>();
  const retries = new Map<EnvironmentId, number>();
  const timers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();
  let lastSignedInAs: string | null = null;
  let sessionGeneration = 0;
  let disposed = false;

  const cancelTimer = (environmentId: EnvironmentId) => {
    const timer = timers.get(environmentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(environmentId);
    }
  };

  const clearAllTimers = () => {
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
  };

  const isSettled = (
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
    environmentId: EnvironmentId,
  ) => {
    const presentation = presentations.get(environmentId);
    return (
      presentation === undefined ||
      !presentation.entry.enabled ||
      presentation.connection.phase === "connected"
    );
  };

  return {
    reconcile(input: {
      readonly signedInAs: string | null;
      readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
      readonly getAccountToken: (options?: AccountTokenOptions) => Promise<string | null>;
      readonly renew: (input: {
        readonly environmentId: EnvironmentId;
        readonly getAccountToken: (options?: AccountTokenOptions) => Promise<string | null>;
      }) => Promise<AtomCommandResult<unknown, unknown>>;
      readonly onRetryReady: () => void;
    }): void {
      disposed = false;
      if (lastSignedInAs !== input.signedInAs) {
        lastSignedInAs = input.signedInAs;
        sessionGeneration += 1;
        attempted.clear();
        retries.clear();
        clearAllTimers();
      }
      settleAccountRenewals(input.presentations, attempted);
      for (const environmentId of [...retries.keys()]) {
        if (isSettled(input.presentations, environmentId)) {
          retries.delete(environmentId);
          cancelTimer(environmentId);
        }
      }
      for (const environmentId of [...timers.keys()]) {
        if (isSettled(input.presentations, environmentId)) {
          cancelTimer(environmentId);
        }
      }
      if (input.signedInAs === null) return;
      const startedGeneration = sessionGeneration;
      for (const environmentId of selectAccountRenewals(input.presentations.values(), attempted)) {
        attempted.add(environmentId);
        void input
          .renew({ environmentId, getAccountToken: input.getAccountToken })
          .then((result) => {
            if (disposed || sessionGeneration !== startedGeneration) return;
            if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
            const tries = retries.get(environmentId) ?? 0;
            if (
              tries >= maxRetries ||
              !isRetryableRenewalFailure(squashAtomCommandFailure(result))
            ) {
              return;
            }
            retries.set(environmentId, tries + 1);
            cancelTimer(environmentId);
            const timer = setTimeout(() => {
              timers.delete(environmentId);
              if (disposed || sessionGeneration !== startedGeneration) return;
              attempted.delete(environmentId);
              input.onRetryReady();
            }, retryDelayMs);
            timers.set(environmentId, timer);
          });
      }
    },
    dispose(): void {
      disposed = true;
      clearAllTimers();
    },
  };
}
