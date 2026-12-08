import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { VcsDriverKind, type VcsDriverKind as VcsDriverKindType } from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";

const CONFIG_CACHE_CAPACITY = 2_048;
const CONFIG_CACHE_TTL = Duration.seconds(30);

const ProjectVcsConfig = Schema.Struct({
  vcs: Schema.optional(
    Schema.Struct({
      kind: Schema.optional(VcsDriverKind),
    }),
  ),
  vcsKind: Schema.optional(VcsDriverKind),
});
const ProjectVcsConfigJson = fromLenientJson(ProjectVcsConfig);
const decodeProjectVcsConfigJson = Schema.decodeUnknownEffect(ProjectVcsConfigJson);

type ProjectVcsConfigFile = typeof ProjectVcsConfig.Type;

export interface VcsProjectConfigResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKindType | "auto";
}

export class VcsProjectConfigError extends Schema.TaggedError<VcsProjectConfigError>()(
  "VcsProjectConfigError",
  {
    operation: Schema.Literals(["inspect", "read", "decode"]),
    cwd: Schema.String,
    configPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} VCS project config at ${this.configPath}.`;
  }
}

export class VcsProjectConfig extends Context.Service<
  VcsProjectConfig,
  {
    readonly resolveKind: (
      input: VcsProjectConfigResolveInput,
    ) => Effect.Effect<VcsDriverKindType | "auto">;
  }
>()("t3/vcs/VcsProjectConfig") {}

function configuredKind(config: ProjectVcsConfigFile): VcsDriverKindType | "auto" {
  return config.vcs?.kind ?? config.vcsKind ?? "auto";
}

const logVcsProjectConfigError = (error: VcsProjectConfigError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      cwd: error.cwd,
      configPath: error.configPath,
      errorTag: error._tag,
    }),
  );

interface CachedKindResult {
  readonly kind: VcsDriverKindType | "auto";
  readonly hadError: boolean;
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const findConfigPath = Effect.fn("VcsProjectConfig.findConfigPath")(function* (cwd: string) {
    let current = cwd;
    let hadError = false;
    while (true) {
      const candidate = path.join(current, ".t3code", "vcs.json");
      const exists = yield* fileSystem.exists(candidate).pipe(
        Effect.mapError(
          (cause) =>
            new VcsProjectConfigError({
              operation: "inspect",
              cwd,
              configPath: candidate,
              cause,
            }),
        ),
        Effect.catchTags({
          VcsProjectConfigError: (error) => {
            hadError = true;
            return logVcsProjectConfigError(error).pipe(Effect.as(false));
          },
        }),
      );
      if (exists) {
        return { configPath: Option.some(candidate), hadError } as const;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return { configPath: Option.none<string>(), hadError } as const;
      }
      current = parent;
    }
  });

  const readConfiguredKind = Effect.fn("VcsProjectConfig.readConfiguredKind")(function* (
    cwd: string,
    configPath: string,
  ) {
    const raw = yield* fileSystem.readFileString(configPath).pipe(
      Effect.mapError(
        (cause) =>
          new VcsProjectConfigError({
            operation: "read",
            cwd,
            configPath,
            cause,
          }),
      ),
    );
    const parsed = yield* decodeProjectVcsConfigJson(raw).pipe(
      Effect.mapError(
        (cause) =>
          new VcsProjectConfigError({
            operation: "decode",
            cwd,
            configPath,
            cause,
          }),
      ),
    );
    return configuredKind(parsed);
  });

  const resolveUncachedKind = (cwd: string): Effect.Effect<CachedKindResult> =>
    findConfigPath(cwd).pipe(
      Effect.flatMap(({ configPath, hadError }) =>
        Option.match(configPath, {
          onNone: () => Effect.succeed<CachedKindResult>({ kind: "auto", hadError }),
          onSome: (foundPath) =>
            readConfiguredKind(cwd, foundPath).pipe(
              Effect.map((kind): CachedKindResult => ({ kind, hadError })),
            ),
        }),
      ),
      Effect.catchTags({
        VcsProjectConfigError: (error) =>
          logVcsProjectConfigError(error).pipe(
            Effect.as<CachedKindResult>({ kind: "auto", hadError: true }),
          ),
      }),
    );

  // Cache clean ancestor walks alongside VcsDriverRegistry's detection cache so
  // repeated detect() calls do not stat every parent directory up to `/` on
  // every invocation. Errored lookups bypass caching so retries and warnings
  // remain accurate.
  const kindCache = yield* Cache.makeWith<string, CachedKindResult>(resolveUncachedKind, {
    capacity: CONFIG_CACHE_CAPACITY,
    timeToLive: Exit.match({
      onSuccess: (resolved) => (resolved.hadError ? Duration.zero : CONFIG_CACHE_TTL),
      onFailure: () => Duration.zero,
    }),
  });

  const resolveKind: VcsProjectConfig["Service"]["resolveKind"] = Effect.fnUntraced(
    function* (input) {
      if (input.requestedKind !== undefined && input.requestedKind !== "auto") {
        return input.requestedKind;
      }

      const resolved = yield* Cache.get(kindCache, input.cwd);
      return resolved.kind;
    },
  );

  return VcsProjectConfig.of({
    resolveKind,
  });
});

export const layer = Layer.effect(VcsProjectConfig, make);
