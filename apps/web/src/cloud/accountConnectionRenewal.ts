import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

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
