import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Headers from "effect/unstable/http/Headers";

export const ACCESS_SERVICE_TOKEN_REDACTED_HEADER_NAMES = [
  "cf-access-client-secret",
  "CF-Access-Client-Secret",
] as const;

export const httpHeaderRedactionLayer = Layer.effect(
  Headers.CurrentRedactedNames,
  Effect.map(Headers.CurrentRedactedNames, (names) => [
    ...names,
    "dpop",
    // Identifies a person by their voice.
    "x-voiceprint",
    ...ACCESS_SERVICE_TOKEN_REDACTED_HEADER_NAMES,
  ]),
);
