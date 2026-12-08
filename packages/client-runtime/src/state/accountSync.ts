import type { AccountSyncIdentity, AccountSyncResult } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { PreparedConnection } from "../connection/model.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

class AccountSettingsRestoreError extends Data.TaggedError("AccountSettingsRestoreError")<{
  readonly message: string;
}> {}

/** Initial restore from an online account-owned environment. Interrupt on sign-out/account change.
 * The credential-bearing snapshot stays inside this effect, never in client state or persistence.
 */
export const restoreAccountSettings = (input: {
  readonly identity: AccountSyncIdentity;
  readonly isCurrent?: () => boolean;
  readonly source: PreparedConnection;
  readonly target: PreparedConnection;
}) =>
  Effect.gen(function* () {
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );
    const secure = (baseUrl: string) => {
      const url = new URL(baseUrl);
      return (
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      );
    };
    if (
      input.source.environmentId === input.target.environmentId ||
      !secure(input.source.httpBaseUrl) ||
      !secure(input.target.httpBaseUrl)
    ) {
      return yield* new AccountSettingsRestoreError({
        message: "Account sync requires distinct environments over HTTPS or loopback.",
      });
    }
    const total: { credentialRestored: boolean; skillsAdded: number; skippedSkills: number } = {
      credentialRestored: false,
      skillsAdded: 0,
      skippedSkills: 0,
    };
    let cursor = 0;
    for (;;) {
      if (input.isCurrent?.() === false) return yield* Effect.interrupt;
      const snapshot = yield* executeAuthenticatedEnvironmentHttpRequest({
        prepared: input.source,
        signer,
        remoteAuthorization,
        group: "connect",
        method: "POST",
        timeoutMs: 15_000,
        url: (base) => environmentEndpointUrl(base, "/api/connect/account-sync/export"),
        request: ({ client, headers }) =>
          client.accountSyncExport({ headers, payload: { ...input.identity, cursor } }),
      });
      if (
        snapshot.identity.cloudUserId !== input.identity.cloudUserId ||
        snapshot.identity.relayIssuer !== input.identity.relayIssuer
      ) {
        return yield* new AccountSettingsRestoreError({
          message: "Account sync identity did not match.",
        });
      }
      if (input.isCurrent?.() === false) return yield* Effect.interrupt;
      const result: AccountSyncResult = yield* executeAuthenticatedEnvironmentHttpRequest({
        prepared: input.target,
        signer,
        remoteAuthorization,
        group: "connect",
        method: "POST",
        timeoutMs: 15_000,
        url: (base) => environmentEndpointUrl(base, "/api/connect/account-sync/import"),
        request: ({ client, headers }) => client.accountSyncImport({ headers, payload: snapshot }),
      });
      total.credentialRestored ||= result.credentialRestored;
      total.skillsAdded += result.skillsAdded;
      total.skippedSkills += result.skippedSkills;
      if (snapshot.nextCursor === null) return total;
      if (snapshot.nextCursor <= cursor)
        return yield* new AccountSettingsRestoreError({ message: "Account sync did not advance." });
      cursor = snapshot.nextCursor;
    }
  }).pipe(
    // Transport/schema errors may retain raw response bodies. Do not let them reach UI logs.
    Effect.catch(() =>
      Effect.fail(
        new AccountSettingsRestoreError({
          message:
            "Could not restore account settings from this computer. It may be offline or need an update.",
        }),
      ),
    ),
  );
