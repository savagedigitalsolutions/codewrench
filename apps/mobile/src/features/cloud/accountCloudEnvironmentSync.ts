import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";

/**
 * Selects account-linked CodeWrench Connect environments that should be
 * automatically registered on this device: discovered on the signed-in account,
 * not already registered locally, not explicitly dismissed by the user on this
 * device, and not already attempted during this session.
 */
export function selectMissingAccountCloudEnvironments(input: {
  readonly discovered: Iterable<RelayClientEnvironmentRecord>;
  readonly registeredIds: ReadonlySet<EnvironmentId>;
  readonly dismissedIds: ReadonlySet<string>;
  readonly attemptedIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<RelayClientEnvironmentRecord> {
  const missing: Array<RelayClientEnvironmentRecord> = [];
  for (const environment of input.discovered) {
    if (
      !input.registeredIds.has(environment.environmentId) &&
      !input.dismissedIds.has(environment.environmentId) &&
      !input.attemptedIds.has(environment.environmentId)
    ) {
      missing.push(environment);
    }
  }
  return missing;
}

/**
 * Coordinates automatic restoration/sync of account-linked CodeWrench Connect
 * environments into the local environment catalog whenever a user signs in or
 * launches the app signed in.
 */
export function createAccountCloudEnvironmentSyncCoordinator() {
  const attempted = new Set<EnvironmentId>();
  let lastSignedInAs: string | null = null;
  let sessionGeneration = 0;
  let disposed = false;

  return {
    reconcile(input: {
      readonly signedInAs: string | null;
      readonly dismissalsLoaded: boolean;
      readonly discovered: Iterable<RelayClientEnvironmentRecord>;
      readonly registeredIds: ReadonlySet<EnvironmentId>;
      readonly dismissedIds: ReadonlySet<string>;
      readonly register: (environment: RelayClientEnvironmentRecord) => Promise<unknown>;
    }): void {
      if (disposed) return;

      if (input.signedInAs !== lastSignedInAs) {
        lastSignedInAs = input.signedInAs;
        sessionGeneration += 1;
        attempted.clear();
      }

      if (input.signedInAs === null || !input.dismissalsLoaded) {
        return;
      }

      // Clear attempted markers for environments that are now registered or
      // dismissed so if they disappear later (e.g. re-linked), sync can act again.
      for (const id of attempted) {
        if (input.registeredIds.has(id) || input.dismissedIds.has(id)) {
          attempted.delete(id);
        }
      }

      const missing = selectMissingAccountCloudEnvironments({
        discovered: input.discovered,
        registeredIds: input.registeredIds,
        dismissedIds: input.dismissedIds,
        attemptedIds: attempted,
      });

      const generation = sessionGeneration;
      for (const environment of missing) {
        attempted.add(environment.environmentId);
        void input.register(environment).catch(() => {
          // Leave in `attempted` for this session to avoid infinite retry loops;
          // a sign-out/sign-in or relaunch will try again cleanly.
          if (disposed || generation !== sessionGeneration) return;
        });
      }
    },

    dispose(): void {
      disposed = true;
      sessionGeneration += 1;
      attempted.clear();
    },
  };
}
