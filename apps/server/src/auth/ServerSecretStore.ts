import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
export const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

export const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    /** File-backed stores expose their directory for cross-process credential leases. */
    readonly directory?: string;
    readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
    /**
     * Calls `listener` until the scope closes, right after this process has written or removed
     * the secret and before the writer goes on. A write that failed counts too. An edit by another
     * process is not noticed: `get` picks that one up within seconds.
     */
    readonly onChange?: (
      name: string,
      listener: () => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/auth/ServerSecretStore") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;

  yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true });
  yield* fileSystem.chmod(serverConfig.secretsDir, 0o700).pipe(
    Effect.mapError(
      (cause) =>
        new SecretStoreSecureError({
          resource: `secrets directory ${serverConfig.secretsDir}`,
          cause,
        }),
    ),
  );

  const resolveSecretPath = (name: string) => path.join(serverConfig.secretsDir, `${name}.bin`);

  // Short-TTL write-through cache avoids repeated disk reads on hot paths (such as relay
  // publication config checks) while still picking up external CLI edits within seconds.
  const SECRET_CACHE_TTL_MS = 10_000;
  interface CachedSecret {
    readonly value: Option.Option<Uint8Array>;
    readonly cachedAt: number;
  }
  const cache = new Map<string, CachedSecret>();
  const keyVersions = new Map<string, number>();
  const activeMutations = new Map<string, number>();
  const listeners = new Set<{ readonly name: string; readonly listener: () => void }>();

  const cloneOptionBytes = (value: Option.Option<Uint8Array>): Option.Option<Uint8Array> =>
    Option.map(value, (bytes) => Uint8Array.from(bytes));

  const invalidateKey = (name: string): number => {
    const nextVersion = (keyVersions.get(name) ?? 0) + 1;
    keyVersions.set(name, nextVersion);
    cache.delete(name);
    return nextVersion;
  };

  const storeIfCurrent = (
    name: string,
    expectedVersion: number,
    value: Option.Option<Uint8Array>,
  ) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        if ((keyVersions.get(name) ?? 0) === expectedVersion) {
          cache.set(name, { value: cloneOptionBytes(value), cachedAt: now });
        }
      }),
    );

  // Guard every filesystem mutation on entry and completion so an overlapping readFile that
  // started while a set/create/remove was in-flight cannot repopulate the cache with stale
  // pre-mutation bytes after the mutation commits.
  const withMutation = <A, E>(
    name: string,
    op: Effect.Effect<A, E>,
    cacheValue: Option.Option<Uint8Array>,
  ): Effect.Effect<A, E> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const startVersion = invalidateKey(name);
        activeMutations.set(name, (activeMutations.get(name) ?? 0) + 1);
        let completed = false;
        return restore(op).pipe(
          Effect.tap(() => {
            completed = true;
            const overlapped =
              (keyVersions.get(name) ?? 0) !== startVersion || (activeMutations.get(name) ?? 0) > 1;
            const finishVersion = invalidateKey(name);
            if (overlapped) {
              return Effect.void;
            }
            return storeIfCurrent(name, finishVersion, cacheValue);
          }),
          Effect.ensuring(
            Effect.sync(() => {
              const next = (activeMutations.get(name) ?? 1) - 1;
              if (next <= 0) {
                activeMutations.delete(name);
              } else {
                activeMutations.set(name, next);
              }
              if (!completed) {
                invalidateKey(name);
              }
              for (const each of listeners) if (each.name === name) each.listener();
            }),
          ),
        );
      }),
    );

  const readFromDisk = (
    name: string,
  ): Effect.Effect<Option.Option<Uint8Array>, SecretStoreReadError> =>
    Effect.suspend(() => {
      const readStartMutations = activeMutations.get(name) ?? 0;
      const expectedVersion = keyVersions.get(name) ?? 0;
      return fileSystem.readFile(resolveSecretPath(name)).pipe(
        Effect.map((bytes): Option.Option<Uint8Array> => Option.some(Uint8Array.from(bytes))),
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<Uint8Array>())
            : Effect.fail(
                new SecretStoreReadError({
                  resource: `secret ${name}`,
                  cause,
                }),
              ),
        ),
        Effect.tap((result) =>
          readStartMutations === 0 && (activeMutations.get(name) ?? 0) === 0
            ? storeIfCurrent(name, expectedVersion, result)
            : Effect.void,
        ),
      );
    }).pipe(Effect.withSpan("ServerSecretStore.get"));

  const get: ServerSecretStore["Service"]["get"] = (name) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const cached = cache.get(name);
        if (cached !== undefined && now - cached.cachedAt < SECRET_CACHE_TTL_MS) {
          return Effect.succeed(cloneOptionBytes(cached.value));
        }
        return readFromDisk(name);
      }),
    );

  const set: ServerSecretStore["Service"]["set"] = (name, value) => {
    const secretPath = resolveSecretPath(name);
    const valueCopy = Uint8Array.from(value);
    return withMutation(
      name,
      crypto.randomUUIDv4.pipe(
        Effect.mapError(
          (cause) =>
            new SecretStoreTemporaryPathError({
              resource: `secret ${name}`,
              cause,
            }),
        ),
        Effect.flatMap((uuid) => {
          const tempPath = `${secretPath}.${uuid}.tmp`;
          return Effect.gen(function* () {
            yield* fileSystem.writeFile(tempPath, valueCopy);
            yield* fileSystem.chmod(tempPath, 0o600);
            yield* fileSystem.rename(tempPath, secretPath);
            yield* fileSystem.chmod(secretPath, 0o600);
          }).pipe(
            Effect.catch((cause) =>
              fileSystem.remove(tempPath).pipe(
                Effect.ignore,
                Effect.flatMap(() =>
                  Effect.fail(
                    new SecretStorePersistError({
                      resource: `secret ${name}`,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      ),
      Option.some(valueCopy),
    ).pipe(Effect.withSpan("ServerSecretStore.set"));
  };

  const create: ServerSecretStore["Service"]["create"] = (name, value) => {
    const secretPath = resolveSecretPath(name);
    const valueCopy = Uint8Array.from(value);
    return withMutation(
      name,
      Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fileSystem.open(secretPath, {
            flag: "wx",
            mode: 0o600,
          });
          yield* file.writeAll(valueCopy);
          yield* file.sync;
          yield* fileSystem.chmod(secretPath, 0o600);
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new SecretStorePersistError({
              resource: `secret ${name}`,
              cause,
            }),
        ),
      ),
      Option.some(valueCopy),
    );
  };

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: `secret ${name}`,
                    cause,
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? readFromDisk(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: `secret ${name}`,
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  const remove: ServerSecretStore["Service"]["remove"] = (name) =>
    withMutation(
      name,
      fileSystem.remove(resolveSecretPath(name)).pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(
                new SecretStoreRemoveError({
                  resource: `secret ${name}`,
                  cause,
                }),
              ),
        ),
      ),
      Option.none(),
    ).pipe(Effect.withSpan("ServerSecretStore.remove"));

  const onChange: ServerSecretStore["Service"]["onChange"] = (name, listener) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const entry = { name, listener };
        listeners.add(entry);
        return entry;
      }),
      (entry) => Effect.sync(() => listeners.delete(entry)),
    ).pipe(Effect.asVoid);

  return ServerSecretStore.of({
    directory: serverConfig.secretsDir,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
    onChange,
  });
});

export const layer = Layer.effect(ServerSecretStore, make);
