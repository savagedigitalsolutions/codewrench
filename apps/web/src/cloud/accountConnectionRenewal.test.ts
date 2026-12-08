import {
  BearerConnectionProfile,
  ConnectionBlockedError,
  ConnectionTransientError,
  BearerConnectionTarget,
  RelayConnectionTarget,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { isPairingExpired } from "../connection/pairingExpired";
import {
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

describe("renewing environments the account opened", () => {
  it("renews only a refused, switched-on environment the account opened", () => {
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

  it("tries once per refusal and again only after the environment connected", () => {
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
});

describe("after a renewal attempt", () => {
  it("allows another try for an environment switched off or forgotten since", () => {
    const attempted = new Set([EnvironmentId.make("off"), EnvironmentId.make("gone")]);
    settleAccountRenewals(
      byId(bearer("off", refused, { openedWith: "account", enabled: false })),
      attempted,
    );
    expect([...attempted]).toEqual([]);
  });

  it("retries a network hiccup but not a refusal or a changed machine", () => {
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
});

describe("pairing expired", () => {
  it("is a refused saved pairing, not an unreachable machine or another kind of connection", () => {
    expect(isPairingExpired(bearer("server", refused))).toBe(true);
    expect(isPairingExpired(bearer("server", unreachable))).toBe(false);
    expect(isPairingExpired(relay("relay", refused))).toBe(false);
  });
});
