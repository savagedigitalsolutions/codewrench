import { ConnectionOnboarding, ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { Atom } from "effect/unstable/reactivity";

import {
  AccountTokenRefreshError,
  type AccountTokenOptions,
} from "../features/cloud/accountSessionController";
import { connectionAtomRuntime } from "./runtime";

type MobilePairingInput = {
  readonly pairingUrl: string;
  readonly accessServiceToken?:
    | { readonly clientId: string; readonly clientSecret: string }
    | undefined;
};

function toTransientTokenError(cause: unknown): ConnectionTransientError | null {
  if (cause instanceof ConnectionTransientError) {
    return cause;
  }
  if (
    cause instanceof AccountTokenRefreshError ||
    Predicate.isTagged(cause, "AccountTokenRefreshError")
  ) {
    const detail =
      cause instanceof Error && cause.message.trim().length > 0
        ? cause.message
        : "Could not refresh your account session.";
    return new ConnectionTransientError({
      reason: "network",
      detail,
    });
  }
  return null;
}

function withAccountTokenTransientErrors<A, E, R>(
  readToken: (options?: AccountTokenOptions) => Promise<string | null>,
  run: (
    getAccountToken: (options?: AccountTokenOptions) => Promise<string | null>,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ConnectionTransientError, R> {
  return Effect.suspend(() => {
    let transientFailure: ConnectionTransientError | null = null;
    const getAccountToken = async (options?: AccountTokenOptions): Promise<string | null> => {
      transientFailure = null;
      try {
        return await readToken(options);
      } catch (cause) {
        const transientError = toTransientTokenError(cause);
        if (transientError !== null) {
          transientFailure = transientError;
        }
        throw cause;
      }
    };
    return run(getAccountToken).pipe(
      Effect.mapError((error) =>
        transientFailure !== null &&
        Predicate.isTagged(error, "ConnectionBlockedError") &&
        (error as { readonly reason?: unknown }).reason === "authentication"
          ? transientFailure
          : error,
      ),
    );
  });
}

export function createMobileOnboardingCommands<R, ER>(
  runtime: Atom.AtomRuntime<R | ConnectionOnboarding.ConnectionOnboarding, ER>,
) {
  const onboardingScheduler = createAtomCommandScheduler();

  const connectPairingUrl = createRuntimeCommand(runtime, {
    label: "mobile:connection:connect-pairing-url",
    scheduler: onboardingScheduler,
    concurrency: {
      mode: "singleFlight",
      key: (input: string | MobilePairingInput) =>
        `connect-pairing-url:${typeof input === "string" ? input : input.pairingUrl}`,
    },
    execute: (input: string | MobilePairingInput) => {
      const pairingUrl = typeof input === "string" ? input : input.pairingUrl;
      const accessServiceToken = typeof input === "string" ? undefined : input.accessServiceToken;
      return ConnectionOnboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) =>
          onboarding.registerPairing({
            pairingUrl,
            ...(accessServiceToken === undefined ? {} : { accessServiceToken }),
          }),
        ),
      );
    },
  });

  const updateBearerConnection = createRuntimeCommand(runtime, {
    label: "mobile:connection:update-bearer",
    scheduler: onboardingScheduler,
    concurrency: {
      mode: "serial",
      key: (input: { readonly environmentId: EnvironmentId }) =>
        `update-bearer:${input.environmentId}`,
    },
    execute: (input: {
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly httpBaseUrl: string;
    }) =>
      ConnectionOnboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
      ),
  });

  const getAccessServiceToken = createRuntimeCommand(runtime, {
    label: "mobile:connection:get-access-service-token",
    scheduler: onboardingScheduler,
    concurrency: {
      mode: "latest",
      key: (environmentId: EnvironmentId) => `get-access-service-token:${environmentId}`,
    },
    execute: (environmentId: EnvironmentId) =>
      ConnectionOnboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) => onboarding.getAccessServiceToken(environmentId)),
      ),
  });

  const updateAccessServiceToken = createRuntimeCommand(runtime, {
    label: "mobile:connection:update-access-service-token",
    scheduler: onboardingScheduler,
    concurrency: {
      mode: "serial",
      key: (input: { readonly environmentId: EnvironmentId }) =>
        `update-access-service-token:${input.environmentId}`,
    },
    execute: (input: {
      readonly environmentId: EnvironmentId;
      readonly clientId?: string;
      readonly clientSecret?: string;
      readonly clear?: boolean;
    }) =>
      ConnectionOnboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) => onboarding.updateAccessServiceToken(input)),
      ),
  });

  /** Replaces a saved environment's credential with a new pairing code or link; keeps its Access token. */
  const pairAgainConnection = createRuntimeCommand(runtime, {
    label: "mobile:connection:pair-again",
    scheduler: onboardingScheduler,
    concurrency: {
      mode: "singleFlight",
      key: (input: { readonly environmentId: EnvironmentId }) =>
        `pair-again:${input.environmentId}`,
    },
    execute: (input: { readonly environmentId: EnvironmentId; readonly pairingCode: string }) =>
      ConnectionOnboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) => onboarding.pairAgain(input)),
      ),
  });

  /**
   * Replaces the refused credential of a saved environment the account opened with a new one from the
   * signed-in account. `AccountConnectionRenewal` runs it, so an expired session renews automatically.
   */
  const renewAccountConnection = createRuntimeCommand(runtime, {
    label: "mobile:connection:renew-account",
    scheduler: onboardingScheduler,
    concurrency: {
      mode: "singleFlight",
      key: (input: { readonly environmentId: EnvironmentId }) =>
        `renew-account:${input.environmentId}`,
    },
    execute: (input: {
      readonly environmentId: EnvironmentId;
      readonly getAccountToken: (options?: AccountTokenOptions) => Promise<string | null>;
    }) =>
      ConnectionOnboarding.ConnectionOnboarding.pipe(
        Effect.flatMap((onboarding) =>
          withAccountTokenTransientErrors(input.getAccountToken, (getAccountToken) =>
            onboarding.renewAccount({
              environmentId: input.environmentId,
              getAccountToken,
            }),
          ),
        ),
      ),
  });

  return {
    connectPairingUrl,
    updateBearerConnection,
    getAccessServiceToken,
    updateAccessServiceToken,
    pairAgainConnection,
    renewAccountConnection,
  };
}

const mobileOnboardingCommands = createMobileOnboardingCommands(connectionAtomRuntime);

export const connectPairingUrl = mobileOnboardingCommands.connectPairingUrl;
export const updateBearerConnection = mobileOnboardingCommands.updateBearerConnection;
export const getAccessServiceToken = mobileOnboardingCommands.getAccessServiceToken;
export const updateAccessServiceToken = mobileOnboardingCommands.updateAccessServiceToken;
export const pairAgainConnection = mobileOnboardingCommands.pairAgainConnection;
export const renewAccountConnection = mobileOnboardingCommands.renewAccountConnection;
