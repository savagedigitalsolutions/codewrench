import {
  ConnectionBlockedError,
  ConnectionOnboarding,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./runtime", () => ({
  connectionAtomRuntime: Atom.runtime(
    Layer.succeed(
      ConnectionOnboarding.ConnectionOnboarding,
      {} as ConnectionOnboarding.ConnectionOnboarding["Service"],
    ),
  ),
}));

import {
  AccountTokenRefreshError,
  type AccountTokenOptions,
} from "../features/cloud/accountSessionController";
import { isRetryableRenewalFailure } from "../features/cloud/accountConnectionRenewal";
import { createMobileOnboardingCommands } from "./onboarding";

function makeMockOnboarding(
  overrides: Partial<ConnectionOnboarding.ConnectionOnboarding["Service"]>,
): ConnectionOnboarding.ConnectionOnboarding["Service"] {
  return {
    registerPairing: () => Effect.die("unused"),
    probeAccountSignIn: () => Effect.die("unused"),
    registerAccount: () => Effect.die("unused"),
    signOutAccountConnections: () => Effect.die("unused"),
    registerSsh: () => Effect.die("unused"),
    updateBearer: () => Effect.die("unused"),
    getAccessServiceToken: () => Effect.die("unused"),
    updateAccessServiceToken: () => Effect.die("unused"),
    pairAgain: () => Effect.die("unused"),
    renewAccount: () => Effect.die("unused"),
    ...overrides,
  };
}

describe("mobile onboarding commands", () => {
  it("maps transient AccountTokenRefreshError during renewal to retryable ConnectionTransientError", async () => {
    const envId = EnvironmentId.make("env-1");
    const onboarding = makeMockOnboarding({
      renewAccount: ({ getAccountToken }) =>
        Effect.gen(function* () {
          // Simulate client-runtime renewAccount reading token, failing if null or rejected
          const initial = yield* Effect.tryPromise({
            try: () => getAccountToken(),
            catch: (cause) =>
              cause instanceof ConnectionTransientError
                ? cause
                : new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "Sign in to renew this connection.",
                  }),
          });
          if (initial === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              detail: "Sign in to renew this connection.",
            });
          }
          // Environment refuses stale cached token, triggering forceRefresh
          const refreshed = yield* Effect.tryPromise({
            try: () => getAccountToken({ forceRefresh: true }),
            catch: () =>
              new ConnectionBlockedError({
                reason: "authentication",
                detail: "Sign in to renew this connection.",
              }),
          });
          if (refreshed === null) {
            return yield* new ConnectionBlockedError({
              reason: "authentication",
              detail: "Sign in to renew this connection.",
            });
          }
          return envId;
        }),
    });

    const runtime = Atom.runtime(
      Layer.succeed(ConnectionOnboarding.ConnectionOnboarding, onboarding),
    );
    const commands = createMobileOnboardingCommands(runtime);
    const registry = AtomRegistry.make();

    const transientResult = await runAtomCommand(
      registry,
      commands.renewAccountConnection,
      {
        environmentId: envId,
        getAccountToken: async (options?: AccountTokenOptions) => {
          if (options?.forceRefresh) {
            throw new AccountTokenRefreshError("Offline during forced refresh");
          }
          return "stale-cached-token";
        },
      },
      { reportFailure: false },
    );
    expect(transientResult._tag).toBe("Failure");
    if (transientResult._tag === "Failure") {
      const error = squashAtomCommandFailure(transientResult);
      expect(error).toBeInstanceOf(ConnectionTransientError);
      expect(isRetryableRenewalFailure(error)).toBe(true);
    }

    const signedOutResult = await runAtomCommand(
      registry,
      commands.renewAccountConnection,
      {
        environmentId: envId,
        getAccountToken: async () => null,
      },
      { reportFailure: false },
    );
    expect(signedOutResult._tag).toBe("Failure");
    if (signedOutResult._tag === "Failure") {
      const error = squashAtomCommandFailure(signedOutResult);
      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(isRetryableRenewalFailure(error)).toBe(false);
    }
  });

  it("namespaces scheduler concurrency keys so distinct commands for the same environmentId do not collide", async () => {
    const envId = EnvironmentId.make("env-shared");
    let resolvePairAgain: () => void = () => {};
    let resolveRenew: () => void = () => {};
    let pairAgainCalls = 0;
    let renewCalls = 0;

    const onboarding = makeMockOnboarding({
      pairAgain: () =>
        Effect.promise(async () => {
          pairAgainCalls += 1;
          await new Promise<void>((resolve) => {
            resolvePairAgain = resolve;
          });
          return envId;
        }),
      renewAccount: () =>
        Effect.promise(async () => {
          renewCalls += 1;
          await new Promise<void>((resolve) => {
            resolveRenew = resolve;
          });
          return envId;
        }),
    });

    const runtime = Atom.runtime(
      Layer.succeed(ConnectionOnboarding.ConnectionOnboarding, onboarding),
    );
    const commands = createMobileOnboardingCommands(runtime);
    const registry = AtomRegistry.make();

    const pairPromise = runAtomCommand(
      registry,
      commands.pairAgainConnection,
      {
        environmentId: envId,
        pairingCode: "CODE-123",
      },
      { reportFailure: false },
    );
    const renewFirstPromise = runAtomCommand(
      registry,
      commands.renewAccountConnection,
      {
        environmentId: envId,
        getAccountToken: async () => "token",
      },
      { reportFailure: false },
    );
    const renewDuplicatePromise = runAtomCommand(
      registry,
      commands.renewAccountConnection,
      {
        environmentId: envId,
        getAccountToken: async () => "token",
      },
      { reportFailure: false },
    );

    await vi.waitFor(() => {
      expect(pairAgainCalls).toBe(1);
      expect(renewCalls).toBe(1);
    });

    resolvePairAgain();
    resolveRenew();

    const [pairResult, renewFirst, renewDuplicate] = await Promise.all([
      pairPromise,
      renewFirstPromise,
      renewDuplicatePromise,
    ]);
    expect(pairResult._tag).toBe("Success");
    expect(renewFirst._tag).toBe("Success");
    expect(renewDuplicate._tag).toBe("Success");
    expect(pairAgainCalls).toBe(1);
    expect(renewCalls).toBe(1);
  });
});
