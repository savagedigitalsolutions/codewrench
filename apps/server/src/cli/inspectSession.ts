/**
 * The connection behind the inspection commands (`codewrench status`, `agents list`, ...): finds
 * the running server, reads it over HTTP with a short-lived session, and revokes that
 * session afterwards. Never starts a server, clears its runtime file or migrates its database.
 */
import {
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
  EnvironmentHttpCommonError,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ThreadChangesUnavailableError,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { GlobalFlag } from "effect/unstable/cli";
import { FetchHttpClient, HttpClientError } from "effect/unstable/http";
import * as HttpApiClient from "effect/unstable/httpapi/HttpApiClient";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import { discoverPairTarget, makePairServerConfig, resolveDirectPairingBaseUrl } from "./pair.ts";

const REQUEST_TIMEOUT = Duration.seconds(30);
// Outlives the longest command, so a session whose revocation was cut off still ends by itself.
const SESSION_TTL = Duration.minutes(5);

class InspectPermissionError extends Schema.TaggedError<InspectPermissionError>()(
  "InspectPermissionError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The running CodeWrench server refused this request: permission to read its work is missing.";
  }
}

class InspectSessionError extends Schema.TaggedError<InspectSessionError>()("InspectSessionError", {
  stateDir: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not open a read-only session with the running CodeWrench server. Run this as the user that owns ${this.stateDir}.`;
  }
}

class InspectVersionError extends Schema.TaggedError<InspectVersionError>()(
  "InspectVersionError",
  {},
) {
  override get message(): string {
    return "This command and the running CodeWrench server are different versions. Update and restart the server, or use the command that came with it.";
  }
}

class InspectOtherServerError extends Schema.TaggedError<InspectOtherServerError>()(
  "InspectOtherServerError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `The server that answered does not use ${this.stateDir}. Start CodeWrench again, or pass its folder with --base-dir.`;
  }
}

class InspectThreadGoneError extends Schema.TaggedError<InspectThreadGoneError>()(
  "InspectThreadGoneError",
  {},
) {
  override get message(): string {
    return "The running CodeWrench server no longer has that thread.";
  }
}

class InspectRequestError extends Schema.TaggedError<InspectRequestError>()("InspectRequestError", {
  traceId: Schema.optionalKey(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.traceId === undefined
      ? "The running CodeWrench server gave no readable answer to this request."
      : `The running CodeWrench server could not answer this request (trace ${this.traceId}).`;
  }
}

const isCommonError = Schema.is(EnvironmentHttpCommonError);
const isChangesUnavailable = Schema.is(ThreadChangesUnavailableError);

const fromRequestFailure = (cause: unknown) => {
  if (isChangesUnavailable(cause)) return cause;
  if (isCommonError(cause)) {
    switch (cause._tag) {
      case "EnvironmentAuthInvalidError":
      case "EnvironmentScopeRequiredError":
      case "EnvironmentOperationForbiddenError":
        return new InspectPermissionError({ cause });
      case "EnvironmentResourceNotFoundError":
        return new InspectThreadGoneError();
      default:
        return new InspectRequestError({ traceId: cause.traceId, cause });
    }
  }
  if (HttpClientError.isHttpClientError(cause)) {
    const status = cause.response?.status;
    if (status === 401 || status === 403) return new InspectPermissionError({ cause });
    // A development server from before these routes answers with an undeclared 404.
    if (status === 404) return new InspectVersionError();
  }
  // An installed one answers with the web app's page, which does not decode.
  if (Schema.isSchemaError(cause)) return new InspectVersionError();
  return new InspectRequestError({ cause });
};

/**
 * Opening the auth layer migrates the database it opens. The server migrates its own on start, so
 * one that is behind this build belongs to an older server and must be left as it is.
 */
const assertDatabaseIsCurrent = Effect.fn("inspect.assertDatabaseIsCurrent")(function* (
  config: ServerConfig.ServerConfig["Service"],
) {
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly latest: number | null }>`
        SELECT MAX(migration_id) AS latest FROM effect_sql_migrations`;
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath, readonly: true })),
    Effect.mapError((cause) => new InspectSessionError({ stateDir: config.stateDir, cause })),
  );
  const required = migrationManifest.at(-1)?.[0] ?? 0;
  if ((rows[0]?.latest ?? 0) < required) return yield* new InspectVersionError();
});

/** A leftover runtime file can name a port that another server took; it must not get this token. */
const assertSameServer = Effect.fn("inspect.assertSameServer")(function* (
  config: ServerConfig.ServerConfig["Service"],
  environmentId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const own = yield* fs
    .readFileString(config.environmentIdPath)
    .pipe(
      Effect.mapError((cause) => new InspectSessionError({ stateDir: config.stateDir, cause })),
    );
  if (own.trim() !== environmentId) {
    return yield* new InspectOtherServerError({ stateDir: config.stateDir });
  }
});

const makeConnection = Effect.fn("inspect.makeConnection")(function* (input: {
  readonly origin: string;
  readonly webBaseUrl: string;
  readonly environmentId: string;
  readonly label: string;
  readonly token: string;
}) {
  const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: input.origin });
  const headers = { authorization: `Bearer ${input.token}` };
  return {
    server: {
      label: input.label,
      environmentId: input.environmentId,
      origin: input.origin,
    },
    webBaseUrl: input.webBaseUrl,
    headers,
    orchestrationHeaders: {
      ...headers,
      [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
    } as const,
    client,
    /** Runs one request with the command's time limit and turns its failure into a plain message. */
    request: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.timeout(REQUEST_TIMEOUT), Effect.mapError(fromRequestFailure)),
  };
});

export type InspectConnection = Effect.Success<ReturnType<typeof makeConnection>>;

/** Runs `use` against the running server with a session that can only read. */
export const withInspectConnection = Effect.fn("inspect.withConnection")(
  function* <A, E, R>(
    baseDir: Option.Option<string>,
    use: (connection: InspectConnection) => Effect.Effect<A, E, R>,
    scopes: ReadonlyArray<AuthEnvironmentScope> = [AuthOrchestrationReadScope],
  ) {
    // Quiet unless asked: logs share the terminal with output that scripts parse.
    const logLevel = Option.getOrElse(yield* GlobalFlag.LogLevel, () => "Error" as const);
    const target = yield* discoverPairTarget(Option.getOrUndefined(baseDir));
    const config = yield* makePairServerConfig({ target, logLevel });
    yield* assertSameServer(config, target.descriptor.environmentId);
    yield* assertDatabaseIsCurrent(config);

    const sessionFailed = (cause: unknown) =>
      new InspectSessionError({ stateDir: config.stateDir, cause });
    const authLayer = EnvironmentAuth.runtimeLayer.pipe(
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, logLevel)),
    );
    const auth = yield* Layer.build(authLayer).pipe(
      Effect.mapError(sessionFailed),
      Effect.catchDefect((defect) => Effect.fail(sessionFailed(defect))),
    );

    return yield* Effect.gen(function* () {
      const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* Effect.acquireUseRelease(
        environmentAuth
          .issueSession({
            scopes,
            label: "codewrench cli (read only)",
            ttl: SESSION_TTL,
          })
          .pipe(Effect.mapError(sessionFailed)),
        (issued) =>
          makeConnection({
            origin: target.state.origin,
            webBaseUrl: resolveDirectPairingBaseUrl(target.state),
            environmentId: target.descriptor.environmentId,
            label: target.descriptor.label,
            token: issued.token,
          }).pipe(Effect.flatMap(use)),
        (issued) =>
          environmentAuth.revokeSession(issued.sessionId).pipe(Effect.ignore({ log: true })),
      );
    }).pipe(Effect.provide(auth));
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
);

/**
 * Text from agents, files and git with everything that could steer the terminal or reorder a line
 * removed. Tabs and line breaks stay.
 */
export const plainLines = (text: string) =>
  text.replace(
    // oxlint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g,
    "",
  );

/** Ends a command with the error's message on stderr and a failing exit code, without a trace. */
export const reportFailure = <A, E extends Error, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        yield* Console.error(plainLines(error.message));
        yield* Effect.logDebug(error);
        Object.assign(error, { [Runtime.errorReported]: false });
      }),
    ),
  );
