import type { DictationPolishInput, DictationPolishResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { Atom } from "effect/unstable/reactivity";
import type { HttpClient } from "effect/unstable/http";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand } from "./runtime.ts";
import { EnvironmentHttpConnectionNotReadyError } from "./pullRequests.ts";

export function createDictationPolishAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    polish: createEnvironmentCommand(runtime, {
      label: "voice:polish",
      execute: (input: { payload: DictationPolishInput; signal?: AbortSignal }) =>
        Effect.gen(function* () {
          if (input.signal?.aborted)
            return {
              text: input.payload.text,
              revision: input.payload.revision,
              status: "unavailable" as const,
              requiresAcceptance: false,
              reasons: [],
            };
          const supervisor = yield* EnvironmentSupervisor;
          const prepared = yield* SubscriptionRef.get(supervisor.prepared);
          if (Option.isNone(prepared))
            return yield* new EnvironmentHttpConnectionNotReadyError({
              message: "Connect to this machine first.",
            });
          const request = executeAuthenticatedEnvironmentHttpRequest({
            prepared: prepared.value,
            signer: yield* Effect.serviceOption(ManagedRelayDpopSigner),
            remoteAuthorization: yield* Effect.serviceOption(RemoteEnvironmentAuthorization),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/polish", base).href,
            timeoutMs: 5000,
            request: ({ client, headers }) => client.polish({ headers, payload: input.payload }),
          });
          if (!input.signal) return yield* request;
          const signal = input.signal;
          const cancelled = Effect.callback<DictationPolishResult>((resume) => {
            const abort = () =>
              resume(
                Effect.succeed({
                  text: input.payload.text,
                  revision: input.payload.revision,
                  status: "unavailable",
                  requiresAcceptance: false,
                  reasons: [],
                }),
              );
            if (signal.aborted) {
              abort();
              return;
            }
            signal.addEventListener("abort", abort, { once: true });
            return Effect.sync(() => signal.removeEventListener("abort", abort));
          });
          return yield* Effect.raceFirst(request, cancelled);
        }),
    }),
  };
}
