import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AccessServiceTokenCredential } from "./accessServiceToken.ts";
import type { ConnectionAttemptError } from "./model.ts";
import type { ConnectionCatalogDocument } from "../platform/storageDocument.ts";
import {
  putAccessServiceTokenInCatalog,
  removeAccessServiceTokenFromCatalog,
} from "../platform/storageDocument.ts";

export class AccessServiceTokenStore extends Context.Service<
  AccessServiceTokenStore,
  {
    readonly get: (
      connectionId: string,
    ) => Effect.Effect<Option.Option<AccessServiceTokenCredential>, ConnectionAttemptError>;
    readonly put: (
      connectionId: string,
      credential: AccessServiceTokenCredential,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    readonly remove: (connectionId: string) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/accessServiceTokenStore") {}

export const make = (service: AccessServiceTokenStore["Service"]) =>
  AccessServiceTokenStore.of(service);

export function makeFromCatalog(catalog: {
  readonly read: Effect.Effect<ConnectionCatalogDocument, ConnectionAttemptError>;
  readonly update: (
    transform: (document: ConnectionCatalogDocument) => ConnectionCatalogDocument,
  ) => Effect.Effect<void, ConnectionAttemptError>;
}): AccessServiceTokenStore["Service"] {
  return make({
    get: (connectionId) =>
      catalog.read.pipe(
        Effect.map((document) =>
          Option.fromUndefinedOr(
            document.accessServiceTokens.find((entry) => entry.connectionId === connectionId)
              ?.credential,
          ),
        ),
      ),
    put: (connectionId, credential) =>
      catalog.update((document) =>
        putAccessServiceTokenInCatalog(document, connectionId, credential),
      ),
    remove: (connectionId) =>
      catalog.update((document) => removeAccessServiceTokenFromCatalog(document, connectionId)),
  });
}
