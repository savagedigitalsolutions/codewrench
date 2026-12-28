import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAccountCloudEnvironmentSyncCoordinator,
  selectMissingAccountCloudEnvironments,
} from "./accountCloudEnvironmentSync";

function env(id: string, label = `Machine ${id}`): RelayClientEnvironmentRecord {
  return {
    environmentId: id as EnvironmentId,
    label,
  } as RelayClientEnvironmentRecord;
}

describe("accountCloudEnvironmentSync", () => {
  it("selects account-linked environments not yet registered or dismissed", () => {
    const missing = selectMissingAccountCloudEnvironments({
      discovered: [env("env-1"), env("env-2"), env("env-3"), env("env-4")],
      registeredIds: new Set(["env-1" as EnvironmentId]),
      dismissedIds: new Set(["env-2"]),
      attemptedIds: new Set(["env-3" as EnvironmentId]),
    });

    expect(missing.map((entry) => entry.environmentId)).toEqual(["env-4"]);
  });

  it("automatically registers all account environments on sign-in and after sign-out/re-login", () => {
    const register = vi.fn(async () => ({ _tag: "Success" as const, value: undefined }));
    const coordinator = createAccountCloudEnvironmentSyncCoordinator();

    // First sign-in: restores env-1 and env-2 automatically.
    coordinator.reconcile({
      signedInAs: "user-1",
      dismissalsLoaded: true,
      discovered: [env("env-1"), env("env-2")],
      registeredIds: new Set(),
      dismissedIds: new Set(),
      register,
    });
    expect(register).toHaveBeenCalledTimes(2);

    // Repeated reconcile before catalog updates does not double-register.
    coordinator.reconcile({
      signedInAs: "user-1",
      dismissalsLoaded: true,
      discovered: [env("env-1"), env("env-2")],
      registeredIds: new Set(),
      dismissedIds: new Set(),
      register,
    });
    expect(register).toHaveBeenCalledTimes(2);

    // User logs out, then logs back in: environments are restored automatically again.
    coordinator.reconcile({
      signedInAs: null,
      dismissalsLoaded: false,
      discovered: [],
      registeredIds: new Set(),
      dismissedIds: new Set(),
      register,
    });
    coordinator.reconcile({
      signedInAs: "user-1",
      dismissalsLoaded: true,
      discovered: [env("env-1"), env("env-2")],
      registeredIds: new Set(),
      dismissedIds: new Set(),
      register,
    });
    expect(register).toHaveBeenCalledTimes(4);
  });

  it("waits until per-account dismissals have loaded before auto-registering", () => {
    const register = vi.fn(async () => ({ _tag: "Success" as const, value: undefined }));
    const coordinator = createAccountCloudEnvironmentSyncCoordinator();

    coordinator.reconcile({
      signedInAs: "user-1",
      dismissalsLoaded: false,
      discovered: [env("env-1"), env("env-2")],
      registeredIds: new Set(),
      dismissedIds: new Set(),
      register,
    });
    expect(register).not.toHaveBeenCalled();

    coordinator.reconcile({
      signedInAs: "user-1",
      dismissalsLoaded: true,
      discovered: [env("env-1"), env("env-2")],
      registeredIds: new Set(),
      dismissedIds: new Set(["env-2"]),
      register,
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ environmentId: "env-1" }));
  });
});
