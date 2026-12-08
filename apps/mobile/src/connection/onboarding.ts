import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:connect-pairing-url",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: string | MobilePairingInput) =>
      typeof input === "string" ? input : input.pairingUrl,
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

type MobilePairingInput = {
  readonly pairingUrl: string;
  readonly accessServiceToken?:
    | { readonly clientId: string; readonly clientSecret: string }
    | undefined;
};

export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:update-bearer",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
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

export const getAccessServiceToken = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:get-access-service-token",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "latest",
    key: (environmentId: EnvironmentId) => environmentId,
  },
  execute: (environmentId: EnvironmentId) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.getAccessServiceToken(environmentId)),
    ),
});

export const updateAccessServiceToken = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:update-access-service-token",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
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
