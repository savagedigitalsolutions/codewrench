import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import { AuthAccessWriteScope, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const environmentSession = createEnvironmentSessionAtoms(connectionAtomRuntime);

const EMPTY_PREPARED_CONNECTION_ATOM = Atom.make(Option.none()).pipe(
  Atom.withLabel("mobile-prepared-connection:empty"),
);

export function usePreparedConnection(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null
      ? EMPTY_PREPARED_CONNECTION_ATOM
      : environmentSession.preparedConnectionValueAtom(environmentId),
  );
}

/**
 * Whether this device's session on the environment is the owner's. Servers that predate the
 * `owner` flag fall back to the administrative scope. The server enforces owner-only actions
 * either way; this only decides what the app offers.
 */
export function useIsEnvironmentOwner(environmentId: EnvironmentId): boolean {
  const session = Option.getOrNull(
    AsyncResult.value(useAtomValue(environmentSession.sessionStateAtom(environmentId))),
  );
  if (session?.authenticated !== true) return false;
  return session.owner ?? session.scopes?.includes(AuthAccessWriteScope) ?? false;
}
