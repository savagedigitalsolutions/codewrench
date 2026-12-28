import {
  AccessServiceTokenRegistry,
  wrapFetchWithAccessServiceTokens,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import { fetch } from "expo/fetch";

// React Native's own fetch hands over a response only once it is complete.
const streamingFetch = fetch as unknown as typeof globalThis.fetch;

/** Runs a request so that its response can be read while it is still arriving. */
export const streamingRequest = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.serviceOption(AccessServiceTokenRegistry).pipe(
    Effect.flatMap((registry) =>
      request.pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          Option.isSome(registry)
            ? wrapFetchWithAccessServiceTokens(streamingFetch, registry.value)
            : streamingFetch,
        ),
      ),
    ),
  );
