import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { syncRings } from "../voice/directorRing";
import { AccountSessionProvider, useAccountSession } from "./AccountSessionProvider";
import { removeCloudEnvironments } from "./cloud-drafts";

const world = vi.hoisted(() => ({
  tokens: null as string | null,
  log: [] as string[],
  removed: 0,
}));

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("expo-linking", () => ({ createURL: (to: string) => to }));
vi.mock("expo-web-browser", () => ({}));
vi.mock("expo-constants", () => ({
  default: { expoConfig: { ios: { bundleIdentifier: "app" }, extra: {} } },
}));
vi.mock("./accountPkce", () => ({}));
vi.mock("../../persistence/chunked-secure-store", () => ({
  getChunkedSecureItem: async () => world.tokens,
  setChunkedSecureItem: async () => {},
  deleteChunkedSecureItem: async () => {
    world.tokens = null;
    world.log.push("signed out");
  },
}));
vi.mock("../../persistence/imperative", () => ({
  loadOrCreateDirectorPhoneKey: async () => "phone-key",
}));
vi.mock("../../state/use-composer-drafts", () => ({ archiveCloudComposerDrafts: async () => {} }));
vi.mock("../agent-awareness/registrationPayload", () => ({
  resolveApsEnvironment: () => "production",
}));
vi.mock("../director/director.logic", () => ({ hasDirector: () => true }));
vi.mock("../voice/directorStream", () => ({
  directorSpeechBridge: () => ({ ringStatus: async () => ({ token: "cc", outcomes: [] }) }),
}));
// The account's servers take requests only while the account is signed in.
vi.mock("../voice/voiceCommands", async () => {
  const Cause = await import("effect/Cause");
  const Reactivity = await import("effect/unstable/reactivity");
  return {
    voiceCommands: {
      directorRing: {
        label: "ring",
        run: async (
          _registry: unknown,
          command: { environmentId: string; input: { action: string } },
        ) => {
          const taken = world.tokens !== null;
          world.log.push(
            `${command.input.action} ${command.environmentId} ${taken ? "taken" : "refused"}`,
          );
          return taken
            ? Reactivity.AsyncResult.success({ result: "ok" })
            : Reactivity.AsyncResult.failure(Cause.fail("signed out"));
        },
      },
    },
  };
});
vi.mock("../../connection/runtime", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  return { connectionAtomRuntime: Atom.runtime(Layer.unwrap(Effect.sync(() => registryLayer))) };
});

const target = (environmentId: string, _tag: string) =>
  [environmentId, { target: { _tag, environmentId } }] as const;
const registryLayer = Layer.effect(
  EnvironmentRegistry.EnvironmentRegistry,
  Effect.gen(function* () {
    const entries = yield* SubscriptionRef.make(
      new Map([target("cloud", "RelayConnectionTarget"), target("own", "BearerConnectionTarget")]),
    );
    return {
      entries,
      removeRelayEnvironments: () => Effect.sync(() => void world.removed++),
    } as never;
  }),
);

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      world.log.push("session ended");
      return new Response();
    }),
  );
  world.tokens = JSON.stringify({
    accessToken: "access",
    refreshToken: "refresh",
    expiresAtEpochMs: Date.now() + 3_600_000,
  });
});

it("signing out takes the address back while the account's servers still listen", async () => {
  const seen = vi.fn<(session: ReturnType<typeof useAccountSession>) => void>();
  function Probe() {
    seen(useAccountSession());
    return null;
  }
  const session = () => seen.mock.lastCall?.[0];
  await act(async () => {
    create(
      <AccountSessionProvider config={{ issuer: "https://login.test", clientId: "app" }}>
        <Probe />
      </AccountSessionProvider>,
    );
  });
  expect(session()?.isSignedIn).toBe(true);
  await syncRings(["cloud", "own"]);

  await act(async () => session()?.signOut());
  expect(session()?.isSignedIn).toBe(false);
  expect(world.log).toEqual([
    "register cloud taken",
    "register own taken",
    "unregister cloud taken",
    "signed out",
    "session ended",
  ]);

  // What CloudAuthProvider does once it sees that nobody is signed in.
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, "account");
  expect(AsyncResult.isSuccess(removal)).toBe(true);
  expect(world.removed).toBe(1);
  expect(world.log.at(-1)).toBe("unregister cloud refused");
});
