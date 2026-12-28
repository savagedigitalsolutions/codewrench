import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ACCOUNT_RENEWAL_MAX_RETRIES,
  createAccountRenewalCoordinator,
  isRetryableRenewalFailure,
  selectAccountRenewals,
  settleAccountRenewals,
} from "./accountConnectionRenewal";

const refused: EnvironmentConnectionPresentation = {
  phase: "error",
  error: "Session token expired.",
  traceId: null,
  credentialRejected: true,
};
const unreachable: EnvironmentConnectionPresentation = {
  phase: "offline",
  error: "Network error",
  traceId: null,
};
const connected: EnvironmentConnectionPresentation = {
  phase: "connected",
  error: null,
  traceId: null,
};

function bearer(
  id: string,
  connection: EnvironmentConnectionPresentation,
  options: { readonly openedWith?: "account"; readonly enabled?: boolean } = {},
): EnvironmentPresentation {
  const environmentId = EnvironmentId.make(id);
  return {
    entry: {
      target: new BearerConnectionTarget({ environmentId, label: id, connectionId: `c-${id}` }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: `c-${id}`,
          environmentId,
          label: id,
          httpBaseUrl: `https://${id}.example`,
          wsBaseUrl: `wss://${id}.example`,
          ...(options.openedWith ? { openedWith: options.openedWith } : {}),
        }),
      ),
      enabled: options.enabled ?? true,
    },
    connection,
    serverConfig: null,
  };
}

function relay(id: string, connection: EnvironmentConnectionPresentation): EnvironmentPresentation {
  return {
    entry: {
      target: new RelayConnectionTarget({ environmentId: EnvironmentId.make(id), label: id }),
      profile: Option.none(),
      enabled: true,
    },
    connection,
    serverConfig: null,
  };
}

const byId = (...presentations: EnvironmentPresentation[]) =>
  new Map(
    presentations.map((presentation) => [presentation.entry.target.environmentId, presentation]),
  );

describe("mobile account connection renewal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews only a refused, enabled environment opened through the account", () => {
    const due = selectAccountRenewals(
      [
        bearer("account-refused", refused, { openedWith: "account" }),
        bearer("account-unreachable", unreachable, { openedWith: "account" }),
        bearer("account-off", refused, { openedWith: "account", enabled: false }),
        bearer("paired-refused", refused),
        relay("relay-refused", refused),
      ],
      new Set(),
    );
    expect(due).toEqual([EnvironmentId.make("account-refused")]);
  });

  it("attempts once per refusal and resets once the environment reconnects", () => {
    const attempted = new Set([EnvironmentId.make("server")]);
    expect(
      selectAccountRenewals([bearer("server", refused, { openedWith: "account" })], attempted),
    ).toEqual([]);

    settleAccountRenewals(byId(bearer("server", refused, { openedWith: "account" })), attempted);
    expect(attempted.has(EnvironmentId.make("server"))).toBe(true);

    settleAccountRenewals(byId(bearer("server", connected, { openedWith: "account" })), attempted);
    expect(
      selectAccountRenewals([bearer("server", refused, { openedWith: "account" })], attempted),
    ).toEqual([EnvironmentId.make("server")]);
  });

  it("clears attempted markers for disabled or removed environments", () => {
    const attempted = new Set([EnvironmentId.make("off"), EnvironmentId.make("gone")]);
    settleAccountRenewals(
      byId(bearer("off", refused, { openedWith: "account", enabled: false })),
      attempted,
    );
    expect([...attempted]).toEqual([]);
  });

  it("retries transient network failures but stops on blocked rejections", () => {
    expect(
      isRetryableRenewalFailure(
        new ConnectionTransientError({ reason: "network", detail: "down" }),
      ),
    ).toBe(true);
    for (const reason of [
      "authentication",
      "configuration",
      "permission",
      "unsupported",
    ] as const) {
      expect(
        isRetryableRenewalFailure(new ConnectionBlockedError({ reason, detail: reason })),
      ).toBe(false);
    }
  });

  it("retries transient renewal failures up to maxRetries and stops afterward", async () => {
    vi.useFakeTimers();
    const coordinator = createAccountRenewalCoordinator({ retryDelayMs: 1_000, maxRetries: 2 });
    const presentations = byId(bearer("server", refused, { openedWith: "account" }));
    const renew = vi.fn(async (): Promise<AtomCommandResult<unknown, unknown>> =>
      AsyncResult.failure(
        Cause.fail(new ConnectionTransientError({ reason: "network", detail: "offline" })),
      ),
    );
    const getAccountToken = vi.fn(async () => "token");

    const reconcile = () => {
      coordinator.reconcile({
        signedInAs: "user-1",
        presentations,
        getAccountToken,
        renew,
        onRetryReady: reconcile,
      });
    };

    reconcile();
    expect(renew).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(renew).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(renew).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(ACCOUNT_RENEWAL_MAX_RETRIES).toBe(3);
  });

  it("cancels pending retry timers when an environment reconnects, disables, or is removed", async () => {
    vi.useFakeTimers();
    const coordinator = createAccountRenewalCoordinator({ retryDelayMs: 1_000, maxRetries: 3 });
    const renew = vi.fn(async (): Promise<AtomCommandResult<unknown, unknown>> =>
      AsyncResult.failure(
        Cause.fail(new ConnectionTransientError({ reason: "network", detail: "offline" })),
      ),
    );
    const onRetryReady = vi.fn();
    const getAccountToken = vi.fn(async () => "token");

    coordinator.reconcile({
      signedInAs: "user-1",
      presentations: byId(bearer("server", refused, { openedWith: "account" })),
      getAccountToken,
      renew,
      onRetryReady,
    });
    await Promise.resolve();
    expect(renew).toHaveBeenCalledTimes(1);

    // Environment settles to connected before the 1s timer elapses
    coordinator.reconcile({
      signedInAs: "user-1",
      presentations: byId(bearer("server", connected, { openedWith: "account" })),
      getAccountToken,
      renew,
      onRetryReady,
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(onRetryReady).not.toHaveBeenCalled();
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("cancels pending retry timers and ignores late failures when signedInAs changes", async () => {
    vi.useFakeTimers();
    const coordinator = createAccountRenewalCoordinator({ retryDelayMs: 1_000, maxRetries: 3 });
    let resolveInFlight: (result: AtomCommandResult<unknown, unknown>) => void = () => {};
    const renew = vi.fn(
      () =>
        new Promise<AtomCommandResult<unknown, unknown>>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const onRetryReady = vi.fn();
    const getAccountToken = vi.fn(async () => "token");
    const refusedMap = byId(bearer("server", refused, { openedWith: "account" }));

    coordinator.reconcile({
      signedInAs: "user-1",
      presentations: refusedMap,
      getAccountToken,
      renew,
      onRetryReady,
    });
    expect(renew).toHaveBeenCalledTimes(1);

    // Sign out while first attempt is still in-flight
    coordinator.reconcile({
      signedInAs: null,
      presentations: refusedMap,
      getAccountToken,
      renew,
      onRetryReady,
    });

    resolveInFlight(
      AsyncResult.failure(
        Cause.fail(new ConnectionTransientError({ reason: "network", detail: "offline" })),
      ),
    );
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onRetryReady).not.toHaveBeenCalled();

    // Signing back in starts a fresh renewal attempt immediately
    coordinator.reconcile({
      signedInAs: "user-2",
      presentations: refusedMap,
      getAccountToken,
      renew,
      onRetryReady,
    });
    expect(renew).toHaveBeenCalledTimes(2);
  });
});
