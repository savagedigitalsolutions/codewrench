import * as NodeCrypto from "node:crypto";

import {
  AGENT_APPROVALS_MAX_PENDING_PER_AGENT,
  AGENT_SECRET_ALLOW_ONCE_TTL_MS,
  AGENT_SECRET_ALLOW_TASK_TTL_MS,
  AGENT_SECRET_ASK_FILE_TTL_MS,
  AGENT_SECRET_PURPOSE_MAX,
  AGENT_SECRET_USE_DENY_COOLDOWN_MS,
  AGENT_SECRET_USE_REQUEST_TTL_MS,
  AgentAccountsSnapshot,
  AgentSecretUseApproval,
  agentSecretUseAnsweredMessage,
  containsCardNumber,
  secretNameProblem,
  secretValueDataProblem,
  type AgentAccountsGrantInput,
  type AgentAccountsSetPolicyInput,
  type AgentSecretGrantee,
  type AgentSecretUseDecision,
  type AgentSecretUseOutcome,
  type AgentSecretUseVia,
  AGENT_SECRET_DECLINE_COOLDOWN_MS,
  AGENT_SECRET_LABEL_MAX,
  AGENT_SECRET_MAX_PENDING_PER_AGENT,
  AGENT_SECRET_MAX_PER_AGENT,
  AGENT_SECRET_ORIGIN_MAX_LENGTH,
  AGENT_SECRET_ORIGINS_MAX,
  AGENT_SECRET_REASON_MAX,
  AGENT_SECRET_REQUEST_TTL_MS,
  AGENT_SECRET_VALUE_MAX_BYTES,
  AGENT_SECRET_VALUE_MIN_LENGTH,
  AgentSecretError,
  AgentSecretRequest,
  AgentSecretSummary,
  CommandId,
  MessageId,
  ThreadId,
  agentSecretDeclinedMessage,
  agentSecretProvidedMessage,
  normalizeAgentSecretOrigin,
  type AgentSecretDeleteInput,
  type AgentSecretDeleteResult,
  type AgentSecretList,
  type AgentSecretListInput,
  type AgentSecretMcpRequestResult,
  type AgentSecretRequestList,
  type AgentSecretSetInput,
  LEGACY_THREAD_SECRET_OWNER_PREFIX,
  THREAD_SECRET_OWNER_PREFIX,
  threadOfSecretOwner,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { carryReplyToLastAsker } from "./AgentReplies.ts";
import { queueThreadNotice } from "./agentThreadNotice.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";
import {
  type InlineThreadContext,
  loadThreadContextMapBestEffort,
  pickThreadContext,
} from "./threadContextEnrichment.ts";

/** Where `secret_file` puts values: one 0700 directory per agent below the server's state directory. */
/**
 * A sign-in card the owner has not answered for this long is taken away, so a thread that gave
 * up does not leave a card behind. Asking again while it waits renews the window.
 */
export const SIGN_IN_WINDOW_MS = 24 * 60 * 60 * 1000;

export const AGENT_SECRET_FILES_DIRECTORY = "agent-secret-files";

export { threadOfSecretOwner };

interface AgentSecretRequestInput {
  readonly agentId: string;
  readonly threadId: ThreadId;
  readonly name: string;
  readonly label: string;
  readonly reason: string;
  readonly kind: AgentSecretSetInput["kind"];
  /** A site the agent suggests; untrusted, cleaned here, and only ever shown to the owner. */
  readonly suggestedOrigin?: string | undefined;
  /** Ask even though a secret with this name already exists. */
  readonly replace: boolean;
}

interface UseInput {
  /** The calling agent (or session owner). */
  readonly agentId: string;
  readonly name: string;
  /** The calling conversation: needed for project grants, "ask each time" and the use log. */
  readonly threadId?: ThreadId | undefined;
  /** The agent's own words for what the use is for. Untrusted; cleaned before it is shown. */
  readonly purpose?: string | undefined;
}

export interface UsableSecret {
  readonly summary: AgentSecretSummary;
  readonly policy: "always" | "ask";
  /** Another agent's secret shared with this one. */
  readonly shared: boolean;
}

/**
 * Secrets an agent asked its owner for. The rules live here; the RPC handlers and the agent's MCP
 * tools both call these methods.
 *
 * A value is only ever a `Redacted<string>` in these signatures. It is written to the server secret
 * store, and it reaches a file (`useFile`) or the browser (`useForTyping`) only on request. By
 * default it is kept out of the database, logs, spans, queued messages and error text. An agent
 * that can run commands on this machine runs as the server's user and could still read the store.
 */
export class AgentSecrets extends Context.Service<
  AgentSecrets,
  {
    /** Metadata only. Without `agentId`, every agent's. */
    readonly list: (
      input: AgentSecretListInput,
    ) => Effect.Effect<AgentSecretList, AgentSecretError>;
    /** The owner adds a secret or replaces its value. */
    readonly set: (
      input: Omit<AgentSecretSetInput, "value"> & { readonly value: Redacted.Redacted<string> },
    ) => Effect.Effect<AgentSecretSummary, AgentSecretError>;
    /** Removes the value, its file and then its metadata. */
    readonly remove: (
      input: AgentSecretDeleteInput,
    ) => Effect.Effect<AgentSecretDeleteResult, AgentSecretError>;
    /** The agent's own thread asks the owner for a secret; the agent is not blocked. */
    readonly createRequest: (
      input: AgentSecretRequestInput,
    ) => Effect.Effect<AgentSecretMcpRequestResult, AgentSecretError>;
    /** The requests still waiting for the owner. Old ones read as expired and are left out. */
    readonly listRequests: Effect.Effect<AgentSecretRequestList, AgentSecretError>;
    /** Emits the waiting requests on subscribe and again after every change. */
    readonly subscribeRequests: Stream.Stream<AgentSecretRequestList, AgentSecretError>;
    /**
     * Claims the request, stores the value and tells the requesting thread (without it). The
     * request reads provided once the value is stored; a failure to tell the thread is only logged.
     */
    readonly provide: (input: {
      readonly requestId: string;
      readonly value: Redacted.Redacted<string>;
      readonly allowedOrigins?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<AgentSecretRequest, AgentSecretError>;
    readonly decline: (input: {
      readonly requestId: string;
    }) => Effect.Effect<AgentSecretRequest, AgentSecretError>;
    /**
     * The saved agent that owns a thread, or a private credential scope for an ordinary
     * conversation. The owner is derived from the authenticated thread, never tool arguments.
     */
    readonly agentForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly agentId: string; readonly archived: boolean }, AgentSecretError>;
    /**
     * Writes the value to a file only the server's user can read and returns its path. The agent
     * must hold a grant (its own secret, or one shared with it or its project); for an "ask each
     * time" secret the file is written only after the owner allowed this use, and removed again
     * after a few minutes.
     */
    readonly useFile: (input: UseInput) => Effect.Effect<string, AgentSecretError>;
    /** The secrets an agent may use: its own (unless revoked) and those shared with it. Names only. */
    readonly listUsable: (input: {
      readonly agentId: string;
      readonly threadId?: ThreadId | undefined;
    }) => Effect.Effect<ReadonlyArray<UsableSecret>, AgentSecretError>;
    /**
     * The sites a key may be typed on, after the grant check but without asking or logging, so a
     * page on the wrong site is refused before an "Allow once" is spent.
     */
    readonly typingOrigins: (
      input: UseInput,
    ) => Effect.Effect<ReadonlyArray<string>, AgentSecretError>;
    /** An owner sign-in card is open for this conversation: its browser tools are paused. */
    readonly signInPending: (threadId: ThreadId) => Effect.Effect<boolean, AgentSecretError>;
    /** Every stored secret with who may use it and its recent use. Names only. */
    readonly accounts: Effect.Effect<AgentAccountsSnapshot, AgentSecretError>;
    readonly setPolicy: (
      input: AgentAccountsSetPolicyInput,
    ) => Effect.Effect<void, AgentSecretError>;
    readonly grant: (input: AgentAccountsGrantInput) => Effect.Effect<void, AgentSecretError>;
    /** Takes effect at once: the next use is refused and files already written are removed. */
    readonly revoke: (input: AgentAccountsGrantInput) => Effect.Effect<void, AgentSecretError>;
    /** Asks the owner for a new value through the ordinary secret prompt. */
    readonly rotate: (input: {
      readonly secretId: string;
    }) => Effect.Effect<AgentSecretRequest, AgentSecretError>;
    /** "Ask each time" uses waiting for the owner. */
    readonly listUseRequests: Effect.Effect<
      ReadonlyArray<AgentSecretUseApproval>,
      AgentSecretError
    >;
    /** Emits after every change to the use requests. */
    readonly useRequestChanges: Stream.Stream<void>;
    readonly answerUse: (input: {
      readonly id: string;
      readonly decision: AgentSecretUseDecision;
    }) => Effect.Effect<{ readonly status: string }, AgentSecretError>;
    /**
     * Every value the thread's agent holds, so browser results can be masked. Empty for a thread
     * that belongs to no agent or an agent with no secrets, without reading any file. It fails when
     * the values cannot be read, and the caller must then withhold what it was about to return.
     */
    readonly valuesForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<Redacted.Redacted<string>>, AgentSecretError>;
    /** The value and the sites it may be typed on, for the one caller handing it to the browser. */
    readonly useForTyping: (
      input: UseInput,
    ) => Effect.Effect<
      { readonly value: Redacted.Redacted<string>; readonly allowedOrigins: ReadonlyArray<string> },
      AgentSecretError
    >;
  }
>()("t3/agents/AgentSecrets") {}

const failure = (reason: AgentSecretError["reason"]) => new AgentSecretError({ reason });
const storage = () => failure("storage");
const decodeSummary = Schema.decodeUnknownEffect(AgentSecretSummary);
const decodeRequest = Schema.decodeUnknownEffect(AgentSecretRequest);
const nowMillis = Effect.map(DateTime.now, DateTime.toEpochMillis);
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

interface SecretRow {
  readonly id: string;
  readonly agent_id: string;
  readonly name: string;
  readonly label: string;
  readonly kind: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_used_at: string | null;
  readonly allowed_origins: string;
  readonly use_policy: string;
  readonly owner_revoked_at: string | null;
}

interface UseRequestRow {
  readonly id: string;
  readonly secret_id: string;
  readonly agent_id: string;
  readonly thread_id: string;
  readonly purpose: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
  readonly consumed_at: string | null;
}

interface UseRow {
  readonly id: string;
  readonly secret_id: string;
  readonly secret_name: string;
  readonly agent_id: string;
  readonly thread_id: string | null;
  readonly outcome: string;
  readonly via: string;
  readonly purpose: string | null;
  readonly created_at: string;
}

interface RequestRow {
  readonly id: string;
  readonly agent_id: string;
  readonly thread_id: string;
  readonly name: string;
  readonly label: string;
  readonly reason: string;
  readonly kind: string;
  readonly suggested_origin: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

const encodeOrigins = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeOrigins = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const parseOrigins = (stored: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeOrigins(stored), () => []);

/** What the owner's own words never contain: control characters and the ones that reorder text. */
// oxlint-disable-next-line no-control-regex
const HIDDEN_CHARACTERS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Text the agent wrote, made safe to show: one line, no control or bidi characters, bounded. */
const cleanAgentText = (text: string, max: number): string =>
  text
    .replace(/[\t\r\n]+/g, " ")
    .replace(HIDDEN_CHARACTERS, "")
    .trim()
    .slice(0, max)
    .trim();

const toSummary = (row: SecretRow) =>
  decodeSummary({
    id: row.id,
    agentId: row.agent_id,
    name: row.name,
    label: row.label,
    kind: row.kind,
    allowedOrigins: parseOrigins(row.allowed_origins),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
  }).pipe(Effect.mapError(storage));

/** A request nobody answered within the time to live reads as expired. */
const effectiveStatus = (row: RequestRow, now: number) =>
  row.status === "pending" && Date.parse(row.created_at) + AGENT_SECRET_REQUEST_TTL_MS <= now
    ? "expired"
    : row.status;

const toRequest = (
  row: RequestRow,
  now: number,
  replaces: boolean,
  context?: InlineThreadContext,
) =>
  decodeRequest({
    id: row.id,
    agentId: row.agent_id,
    threadId: row.thread_id,
    ...pickThreadContext(context),
    name: row.name,
    label: row.label,
    reason: row.reason,
    kind: row.kind,
    suggestedOrigin: row.suggested_origin,
    replaces,
    status: effectiveStatus(row, now),
    createdAt: row.created_at,
    expiresAt: iso(Date.parse(row.created_at) + AGENT_SECRET_REQUEST_TTL_MS),
    resolvedAt: row.resolved_at,
  }).pipe(Effect.mapError(storage));

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** One short, fixed-length directory name per agent, so no id can climb out of the directory. */
const agentDirectoryName = (agentId: string) =>
  NodeCrypto.createHash("sha256").update(agentId).digest("hex").slice(0, 32);

/** The name a value has in the server secret store: hashed agent id plus the validated secret name. */
const storeName = (agentId: string, name: string) =>
  `agent-secret-${agentDirectoryName(agentId)}-${name}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // Sliding(1) coalesces the dirty signal: every notification re-lists anyway.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  // Secret files are written one at a time, so cleaning up stale temporary files cannot remove
  // the temporary file of a write in progress.
  const fileWrites = yield* Semaphore.make(1);
  // "Ask each time" uses and their answers; the approval cards listen to this.
  const useChanges = yield* PubSub.sliding<void>(1);
  const notifyUseChanged = PubSub.publish(useChanges, undefined).pipe(Effect.asVoid);
  // Timers that remove "ask each time" files; closed with the service.
  const background = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(background, Exit.void));

  const randomId = (prefix: string) =>
    crypto.randomUUIDv4.pipe(
      Effect.map((uuid) => `${prefix}:${uuid}`),
      Effect.mapError(storage),
    );

  // Ordinary conversations have their own credential scope; no saved agent profile is needed.
  // Both release lines built it, with different owner spellings ("secret-thread:" on the live
  // server, "thread-secret:" on desktop 97/98). Either names the conversation, never a saved agent.
  const readSessionOwner = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(storage),
      Effect.flatMap((shell) =>
        shell === null || shell.deletedAt != null
          ? Effect.fail(failure("not_an_agent_thread"))
          : Effect.succeed({ archivedAt: shell.archivedAt }),
      ),
    );
  const readAgent = (agentId: string) => {
    const sessionThread = threadOfSecretOwner(agentId);
    return sessionThread !== null
      ? readSessionOwner(ThreadId.make(sessionThread))
      : agents
          .read(agentId)
          .pipe(
            Effect.mapError((error) =>
              error.reason === "not_found" ? failure("agent_not_found") : storage(),
            ),
          );
  };

  /**
   * Whitespace is preserved exactly; the non-padding portion must be long enough to mask and
   * short enough to store. Sizes are measured here and a refusal never quotes the value.
   */
  const checkValue = (value: Redacted.Redacted<string>) => {
    const trimmed = Redacted.value(value).trim();
    if (trimmed.length === 0) return Effect.fail(failure("value_empty"));
    // Card numbers, security codes and ID numbers are refused before anything is stored.
    if (secretValueDataProblem(trimmed) !== null) return Effect.fail(failure("card_data"));
    if (trimmed.length < AGENT_SECRET_VALUE_MIN_LENGTH)
      return Effect.fail(failure("value_too_short"));
    const bytes = textEncoder.encode(Redacted.value(value));
    if (bytes.length > AGENT_SECRET_VALUE_MAX_BYTES) return Effect.fail(failure("value_too_large"));
    return Effect.succeed(bytes);
  };
  const checkName = (name: string) =>
    secretNameProblem(name) === null ? Effect.void : Effect.fail(failure("card_data"));

  /** Normalised, de-duplicated origins; any entry that is not an allowed origin refuses the lot. */
  const normalizeOrigins = (raw: ReadonlyArray<string> | undefined) => {
    if (raw === undefined) return Effect.succeed(undefined);
    const normalized: Array<string> = [];
    for (const entry of raw) {
      const origin = normalizeAgentSecretOrigin(entry);
      if (origin === null) return Effect.fail(failure("invalid_origin"));
      if (!normalized.includes(origin)) normalized.push(origin);
    }
    if (normalized.length > AGENT_SECRET_ORIGINS_MAX) return Effect.fail(failure("invalid_origin"));
    return Effect.succeed(normalized);
  };

  const selectSecret = (agentId: string, name: string) =>
    sql<SecretRow>`
      SELECT * FROM workbench_agent_secrets WHERE agent_id = ${agentId} AND name = ${name}
    `.pipe(Effect.mapError(storage));

  const secretCount = (agentId: string) =>
    sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM workbench_agent_secrets WHERE agent_id = ${agentId}
    `.pipe(
      Effect.map((rows) => rows[0]?.n ?? 0),
      Effect.mapError(storage),
    );

  const selectRequest = (id: string) =>
    sql<RequestRow>`SELECT * FROM workbench_agent_secret_requests WHERE id = ${id}`.pipe(
      Effect.mapError(storage),
    );

  const agentFilesDirectory = (agentId: string) =>
    path.join(config.stateDir, AGENT_SECRET_FILES_DIRECTORY, agentDirectoryName(agentId));

  const fileFailure = () => failure("file_failed");

  /** The directories are 0700, so a file inside is unreachable to other users even while it is written. */
  const ensureFilesDirectory = (agentId: string) =>
    Effect.gen(function* () {
      const root = path.join(config.stateDir, AGENT_SECRET_FILES_DIRECTORY);
      const directory = agentFilesDirectory(agentId);
      yield* fileSystem.makeDirectory(root, { recursive: true, mode: 0o700 });
      yield* fileSystem.chmod(root, 0o700);
      yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
      yield* fileSystem.chmod(directory, 0o700);
      return directory;
    }).pipe(Effect.mapError(fileFailure));

  /**
   * Writes through a temporary file in the same private directory, so a reader never sees half a
   * value, and first removes temporary files an earlier crashed write left behind.
   */
  const writeFileUnlocked = (agentId: string, name: string, bytes: Uint8Array) =>
    Effect.gen(function* () {
      const directory = yield* ensureFilesDirectory(agentId);
      const entries = yield* fileSystem.readDirectory(directory);
      yield* Effect.forEach(
        entries.filter((entry) => entry.endsWith(".tmp")),
        (entry) => fileSystem.remove(path.join(directory, entry), { force: true }),
        { discard: true },
      );
      const target = path.join(directory, name);
      const current = yield* fileSystem.readFile(target).pipe(Effect.orElseSucceed(() => null));
      const unchanged =
        current !== null &&
        current.length === bytes.length &&
        current.every((byte, index) => byte === bytes[index]);
      if (!unchanged) {
        const uuid = yield* crypto.randomUUIDv4;
        const temporary = `${target}.${uuid}.tmp`;
        yield* Effect.gen(function* () {
          yield* fileSystem.writeFile(temporary, bytes, { mode: 0o600 });
          yield* fileSystem.chmod(temporary, 0o600);
          yield* fileSystem.rename(temporary, target);
        }).pipe(Effect.tapError(() => fileSystem.remove(temporary).pipe(Effect.ignore)));
      }
      yield* fileSystem.chmod(target, 0o600);
      return target;
    }).pipe(Effect.mapError(fileFailure));

  /**
   * Every write and removal of a secret file holds this one lock. A use checks its grant and writes
   * its file inside the lock, and a revoke removes files inside it, so a revoke cannot land between
   * a use's check and its write and leave a copy behind.
   */
  const withFiles = fileWrites.withPermits(1);

  const removeFileUnlocked = (agentId: string, name: string) =>
    fileSystem
      .remove(path.join(agentFilesDirectory(agentId), name), { force: true })
      .pipe(Effect.mapError(fileFailure));

  const removeSecretFile = (agentId: string, name: string) =>
    withFiles(removeFileUnlocked(agentId, name));

  /**
   * When a value changes, a file the saving agent already holds follows it, but only while that
   * agent may still use it without asking. Otherwise the file goes, and the next secret_file checks.
   */
  const refreshSecretFile = (row: SecretRow, bytes: Uint8Array) =>
    withFiles(
      Effect.gen(function* () {
        const exists = yield* fileSystem
          .exists(path.join(agentFilesDirectory(row.agent_id), row.name))
          .pipe(Effect.orElseSucceed(() => false));
        if (!exists) return;
        if (row.use_policy === "always" && row.owner_revoked_at === null)
          yield* writeFileUnlocked(row.agent_id, row.name, bytes);
        else yield* removeFileUnlocked(row.agent_id, row.name);
      }),
    );

  // ---------------------------------------------------------------------------------------------
  // Access: grants, "ask each time" and the use log
  // ---------------------------------------------------------------------------------------------

  const selectSecretById = (secretId: string) =>
    sql<SecretRow>`SELECT * FROM workbench_agent_secrets WHERE id = ${secretId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(storage),
    );

  const threadProject = (threadId: ThreadId | undefined) =>
    threadId === undefined
      ? Effect.succeed(null)
      : threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => (shell === null ? null : (shell.projectId as string))),
          Effect.orElseSucceed(() => null),
        );

  /** Secrets shared with this agent or with the calling conversation's project, best match first. */
  const sharedWith = (agentId: string, projectId: string | null, name?: string) =>
    sql<SecretRow & { readonly grantee_kind: string }>`
      SELECT s.*, g.grantee_kind FROM workbench_agent_secrets s
      JOIN workbench_agent_secret_grants g ON g.secret_id = s.id
      WHERE s.agent_id <> ${agentId}
        AND (${name ?? null} IS NULL OR s.name = ${name ?? null})
        AND ((g.grantee_kind = 'agent' AND g.grantee_id = ${agentId})
          OR (g.grantee_kind = 'project' AND ${projectId} IS NOT NULL AND g.grantee_id = ${projectId}))
      ORDER BY s.name, CASE g.grantee_kind WHEN 'agent' THEN 0 ELSE 1 END, g.created_at, s.id
    `.pipe(Effect.mapError(storage));

  type Resolution =
    | { readonly kind: "usable"; readonly row: SecretRow; readonly shared: boolean }
    | { readonly kind: "blocked"; readonly row: SecretRow }
    | { readonly kind: "none" };

  /**
   * Which secret a name means for this agent: its own unless the owner revoked that, then one shared
   * with it, then one shared with its project. A secret it used before and may no longer use reads
   * as blocked, so the refusal can say so and be logged; anything else reads as not there.
   */
  const resolve = (agentId: string, name: string, threadId: ThreadId | undefined) =>
    Effect.gen(function* () {
      const own = (yield* selectSecret(agentId, name))[0];
      if (own !== undefined) {
        return own.owner_revoked_at === null
          ? ({ kind: "usable", row: own, shared: false } as Resolution)
          : ({ kind: "blocked", row: own } as Resolution);
      }
      const shared = (yield* sharedWith(agentId, yield* threadProject(threadId), name))[0];
      if (shared !== undefined) return { kind: "usable", row: shared, shared: true } as Resolution;
      const before = yield* sql<SecretRow>`
        SELECT s.* FROM workbench_agent_secrets s
        WHERE s.name = ${name} AND EXISTS (
          SELECT 1 FROM workbench_agent_secret_uses u
          WHERE u.secret_id = s.id AND u.agent_id = ${agentId} AND u.outcome = 'used'
        )
        LIMIT 1
      `.pipe(Effect.mapError(storage));
      return before[0] === undefined
        ? ({ kind: "none" } as Resolution)
        : ({ kind: "blocked", row: before[0] } as Resolution);
    });

  const cleanPurpose = (purpose: string | undefined | null) =>
    purpose == null ? null : cleanAgentText(purpose, AGENT_SECRET_PURPOSE_MAX) || null;

  /**
   * Text an agent wrote that will be stored and shown (a purpose, a label, a reason): card numbers
   * are refused, and any value the agent holds is masked. When the values cannot be read the text
   * is dropped rather than stored unchecked.
   */
  const maskAgentText = (threadId: ThreadId | undefined, text: string) =>
    threadId === undefined
      ? Effect.succeed(text)
      : valuesForThread(threadId).pipe(
          Effect.map((values) =>
            values
              .map((value) => Redacted.value(value))
              .filter((value) => value.trim().length >= AGENT_SECRET_VALUE_MIN_LENGTH)
              .flatMap((value) => [...new Set([value, value.trim()])])
              .toSorted((a, b) => b.length - a.length)
              .reduce((current, value) => current.split(value).join("[secret]"), text),
          ),
          Effect.orElseSucceed(() => null),
        );
  const prepareAgentText = (threadId: ThreadId | undefined, text: string | null) =>
    Effect.gen(function* () {
      if (text === null) return null;
      if (containsCardNumber(text)) return yield* failure("card_data");
      return yield* maskAgentText(threadId, text);
    });

  interface UseLogEntry {
    readonly row: SecretRow;
    readonly agentId: string;
    readonly threadId: string | null | undefined;
    readonly outcome: AgentSecretUseOutcome;
    readonly via: AgentSecretUseVia;
    readonly purpose: string | null;
  }

  /**
   * One line in the use log, names and ids only. A handed-over value must be logged (the log is
   * how a revoke finds the files to remove), so a use whose line cannot be written fails.
   */
  const insertUse = (input: UseLogEntry) =>
    Effect.gen(function* () {
      const id = yield* randomId("secretuse");
      yield* sql`
        INSERT INTO workbench_agent_secret_uses
          (id, secret_id, secret_name, agent_id, thread_id, outcome, via, purpose, created_at)
        VALUES (${id}, ${input.row.id}, ${input.row.name}, ${input.agentId}, ${input.threadId ?? null},
          ${input.outcome}, ${input.via}, ${input.purpose}, ${iso(yield* nowMillis)})
      `.pipe(Effect.mapError(storage));
    });

  /** The same line for everything else; failing to record it is never the agent's problem. */
  const logUse = (input: UseLogEntry) =>
    insertUse(input).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("could not record a secret use", { secretId: input.row.id }),
      ),
    );

  /**
   * Removes the files this secret was written to: in the directory of every agent that used it
   * through a file, and in its own agent's when `includeOwner`. Removing a file an agent still may
   * use only costs it another `secret_file` call, which checks again.
   */
  const removeFilesForSecret = (row: SecretRow, includeOwner: boolean) =>
    withFiles(
      Effect.gen(function* () {
        const users = yield* sql<{ readonly agent_id: string }>`
        SELECT DISTINCT agent_id FROM workbench_agent_secret_uses
        WHERE secret_id = ${row.id} AND via = 'file' AND outcome = 'used'
      `.pipe(Effect.mapError(storage));
        const agentIds = new Set(users.map((user) => user.agent_id));
        if (includeOwner) agentIds.add(row.agent_id);
        else agentIds.delete(row.agent_id);
        yield* Effect.forEach(agentIds, (agentId) => removeFileUnlocked(agentId, row.name), {
          discard: true,
        });
      }),
    );

  /** The pending use request a call waits on, or a fresh one; returns its id. */
  const requestUse = (
    row: SecretRow,
    agentId: string,
    threadId: ThreadId,
    purpose: string | undefined,
  ) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const cutoff = iso(now - AGENT_SECRET_USE_REQUEST_TTL_MS);
      const cleaned = cleanPurpose(purpose);
      // A denial holds for the agent everywhere, not only in the conversation that asked, so a
      // new conversation or secret_request cannot raise the card again straight away.
      const denied = yield* sql<{ readonly id: string }>`
        SELECT id FROM workbench_agent_secret_use_requests
        WHERE secret_id = ${row.id} AND agent_id = ${agentId} AND status = 'denied'
          AND resolved_at > ${iso(now - AGENT_SECRET_USE_DENY_COOLDOWN_MS)}
        ORDER BY resolved_at DESC LIMIT 1
      `.pipe(Effect.mapError(storage));
      if (denied[0] !== undefined)
        return yield* new AgentSecretError({ reason: "approval_denied", requestId: denied[0].id });
      const id = yield* randomId("secretusereq");
      // One statement: the unique index allows one pending request per secret, agent and
      // conversation, and the count keeps the agent under its cap, so parallel calls cannot pass.
      const inserted = yield* sql<{ readonly id: string }>`
        INSERT INTO workbench_agent_secret_use_requests
          (id, secret_id, agent_id, thread_id, purpose, status, created_at, resolved_at, consumed_at)
        SELECT ${id}, ${row.id}, ${agentId}, ${threadId}, ${cleaned}, 'pending', ${iso(now)}, NULL, NULL
        WHERE (
          SELECT COUNT(*) FROM workbench_agent_secret_use_requests
          WHERE agent_id = ${agentId} AND status = 'pending' AND created_at > ${cutoff}
        ) < ${AGENT_APPROVALS_MAX_PENDING_PER_AGENT}
        ON CONFLICT DO NOTHING
        RETURNING id
      `.pipe(Effect.mapError(storage));
      if (inserted[0] !== undefined) {
        yield* logUse({
          row,
          agentId,
          threadId,
          outcome: "requested",
          via: "request",
          purpose: cleaned,
        });
        yield* notifyUseChanged;
        return inserted[0].id;
      }
      const same = yield* sql<{ readonly id: string }>`
        SELECT id FROM workbench_agent_secret_use_requests
        WHERE secret_id = ${row.id} AND agent_id = ${agentId} AND thread_id = ${threadId}
          AND status = 'pending'
      `.pipe(Effect.mapError(storage));
      if (same[0] !== undefined) return same[0].id;
      return yield* failure("request_limit");
    });

  /**
   * The owner's OK for one "ask each time" use, or a refusal. Order: an "allow for this task" still
   * in force; an unused "allow once" (claimed by a single update, so two calls cannot share it); a
   * request still waiting; a request that ran out (reported once, then the next call asks again); a
   * recent denial; otherwise a new request.
   */
  const approveUse = (
    row: SecretRow,
    agentId: string,
    threadId: ThreadId,
    purpose: string | undefined,
  ) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const forTask = yield* sql<{ readonly id: string }>`
        SELECT id FROM workbench_agent_secret_use_requests
        WHERE secret_id = ${row.id} AND agent_id = ${agentId} AND thread_id = ${threadId}
          AND status = 'allowed_task' AND resolved_at > ${iso(now - AGENT_SECRET_ALLOW_TASK_TTL_MS)}
        LIMIT 1
      `.pipe(Effect.mapError(storage));
      if (forTask[0] !== undefined) return;
      const once = yield* sql<{ readonly id: string }>`
        UPDATE workbench_agent_secret_use_requests
        SET status = 'used', consumed_at = ${iso(now)}
        WHERE id = (
          SELECT id FROM workbench_agent_secret_use_requests
          WHERE secret_id = ${row.id} AND agent_id = ${agentId} AND thread_id = ${threadId}
            AND status = 'allowed_once' AND resolved_at > ${iso(now - AGENT_SECRET_ALLOW_ONCE_TTL_MS)}
          ORDER BY resolved_at LIMIT 1
        ) AND status = 'allowed_once'
        RETURNING id
      `.pipe(Effect.mapError(storage));
      if (once[0] !== undefined) {
        yield* notifyUseChanged;
        return;
      }
      const latest = (yield* sql<UseRequestRow>`
        SELECT * FROM workbench_agent_secret_use_requests
        WHERE secret_id = ${row.id} AND agent_id = ${agentId} AND thread_id = ${threadId}
          AND status IN ('pending', 'denied')
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `.pipe(Effect.mapError(storage)))[0];
      if (latest?.status === "pending") {
        if (Date.parse(latest.created_at) + AGENT_SECRET_USE_REQUEST_TTL_MS > now) {
          return yield* new AgentSecretError({ reason: "approval_pending", requestId: latest.id });
        }
        const expired = yield* sql<{ readonly id: string }>`
          UPDATE workbench_agent_secret_use_requests SET status = 'expired', resolved_at = ${iso(now)}
          WHERE id = ${latest.id} AND status = 'pending' RETURNING id
        `.pipe(Effect.mapError(storage));
        if (expired[0] !== undefined) {
          yield* logUse({
            row,
            agentId,
            threadId,
            outcome: "expired",
            via: "request",
            purpose: latest.purpose,
          });
          yield* notifyUseChanged;
        }
        return yield* new AgentSecretError({ reason: "approval_expired", requestId: latest.id });
      }
      if (
        latest?.status === "denied" &&
        latest.resolved_at !== null &&
        Date.parse(latest.resolved_at) + AGENT_SECRET_USE_DENY_COOLDOWN_MS > now
      ) {
        return yield* new AgentSecretError({ reason: "approval_denied", requestId: latest.id });
      }
      const requestId = yield* requestUse(row, agentId, threadId, purpose);
      return yield* new AgentSecretError({ reason: "approval_pending", requestId });
    });

  /**
   * The one gate every use goes through: the agent must exist and not be archived, must hold a
   * grant, and for an "ask each time" secret must have the owner's OK for this use. Only then is
   * the value read from the store. Every outcome is logged.
   */
  const authorizeUse = (input: UseInput, via: "file" | "typing") =>
    Effect.gen(function* () {
      const agent = yield* readAgent(input.agentId);
      if (agent.archivedAt) return yield* failure("agent_archived");
      const resolved = yield* resolve(input.agentId, input.name, input.threadId);
      const purpose = yield* prepareAgentText(input.threadId, cleanPurpose(input.purpose));
      if (resolved.kind === "none") return yield* failure("secret_not_found");
      if (resolved.kind === "blocked") {
        yield* logUse({
          row: resolved.row,
          agentId: input.agentId,
          threadId: input.threadId,
          outcome: "blocked",
          via,
          purpose,
        });
        return yield* failure("not_granted");
      }
      const row = resolved.row;
      if (row.use_policy === "ask") {
        // Approvals belong to a conversation; a call without one cannot be approved.
        if (input.threadId === undefined) return yield* failure("thread_unavailable");
        yield* approveUse(row, input.agentId, input.threadId, purpose ?? undefined);
      }
      const bytes = yield* store
        .get(storeName(row.agent_id, row.name))
        .pipe(Effect.mapError(storage));
      if (Option.isNone(bytes)) return yield* failure("secret_not_found");
      yield* sql`
        UPDATE workbench_agent_secrets SET last_used_at = ${iso(yield* nowMillis)} WHERE id = ${row.id}
      `.pipe(Effect.mapError(storage));
      yield* insertUse({
        row,
        agentId: input.agentId,
        threadId: input.threadId,
        outcome: "used",
        via,
        purpose,
      });
      return { row, bytes: bytes.value };
    });

  /**
   * Stores the value and upserts the metadata row. Shared by the owner's direct add and by
   * answering a request. A new name counts against the per-agent cap. With `keepStored`, an
   * existing secret keeps its label, kind and sites whatever this call carries.
   */
  const storeSecret = Effect.fn("AgentSecrets.storeSecret")(function* (input: {
    readonly agentId: string;
    readonly name: string;
    readonly label: string;
    readonly kind: string;
    readonly value: Redacted.Redacted<string>;
    /** Normalised. Undefined keeps the stored sites, or means any site for a new secret. */
    readonly allowedOrigins: ReadonlyArray<string> | undefined;
    readonly keepStored: boolean;
  }) {
    const bytes = yield* checkValue(input.value);
    const existing = (yield* selectSecret(input.agentId, input.name))[0];
    if (
      existing === undefined &&
      (yield* secretCount(input.agentId)) >= AGENT_SECRET_MAX_PER_AGENT
    ) {
      return yield* failure("secret_limit");
    }
    const keep = input.keepStored && existing !== undefined;
    const label = keep ? existing.label : input.label;
    const kind = keep ? existing.kind : input.kind;
    const origins = keep
      ? parseOrigins(existing.allowed_origins)
      : (input.allowedOrigins ??
        (existing === undefined ? [] : parseOrigins(existing.allowed_origins)));
    yield* store.set(storeName(input.agentId, input.name), bytes).pipe(Effect.mapError(storage));
    const id = yield* randomId("secret");
    const timestamp = iso(yield* nowMillis);
    const rows = yield* sql<SecretRow>`
      INSERT INTO workbench_agent_secrets
        (id, agent_id, name, label, kind, allowed_origins, created_at, updated_at, last_used_at)
      VALUES (${id}, ${input.agentId}, ${input.name}, ${label}, ${kind}, ${encodeOrigins(origins)},
        ${timestamp}, ${timestamp}, NULL)
      ON CONFLICT (agent_id, name) DO UPDATE SET
        label = excluded.label,
        kind = excluded.kind,
        allowed_origins = excluded.allowed_origins,
        updated_at = excluded.updated_at
      RETURNING *
    `.pipe(Effect.mapError(storage));
    if (rows[0] === undefined) return yield* storage();
    yield* refreshSecretFile(rows[0], bytes);
    if (existing !== undefined) {
      // Agents it is shared with fetch the new value through secret_file, which checks again, and
      // an allowance given for the old value does not carry over to the new one.
      yield* removeFilesForSecret(rows[0], false);
      yield* expirePending(rows[0].id);
    }
    return yield* toSummary(rows[0]);
  });

  const list: AgentSecrets["Service"]["list"] = Effect.fn("AgentSecrets.list")(function* (input) {
    const owner = input.threadId ? yield* agentForThread(input.threadId) : null;
    const agentId = owner?.agentId ?? input.agentId;
    const rows =
      agentId === undefined
        ? yield* sql<SecretRow>`SELECT * FROM workbench_agent_secrets ORDER BY agent_id, name`.pipe(
            Effect.mapError(storage),
          )
        : yield* sql<SecretRow>`SELECT * FROM workbench_agent_secrets WHERE agent_id = ${agentId} ORDER BY name`.pipe(
            Effect.mapError(storage),
          );
    return {
      secrets: yield* Effect.forEach(rows, toSummary),
      ...(owner ? { ownerId: owner.agentId, ownerArchived: owner.archived } : {}),
    };
  });

  /** The value and its file go before the metadata row, so a failure cannot leave plaintext behind. */
  const remove: AgentSecrets["Service"]["remove"] = Effect.fn("AgentSecrets.remove")(
    function* (input) {
      const existing = yield* selectSecret(input.agentId, input.name);
      if (existing[0] === undefined) return yield* failure("secret_not_found");
      yield* store.remove(storeName(input.agentId, input.name)).pipe(Effect.mapError(storage));
      yield* removeSecretFile(input.agentId, input.name);
      // Files handed to agents it was shared with go too, before the record of who used it.
      yield* removeFilesForSecret(existing[0], false);
      yield* sql`
        DELETE FROM workbench_agent_secret_grants WHERE secret_id = ${existing[0].id}
      `.pipe(Effect.mapError(storage));
      yield* expirePending(existing[0].id);
      yield* sql`
        DELETE FROM workbench_agent_secrets WHERE agent_id = ${input.agentId} AND name = ${input.name}
      `.pipe(Effect.mapError(storage));
      return { name: input.name };
    },
  );

  /** Marks any pending secret request past its 24h TTL as expired in SQLite. */
  const expireStaleRequests = (now: number) =>
    sql`
      UPDATE workbench_agent_secret_requests
      SET status = 'expired', resolved_at = ${iso(now)}
      WHERE status = 'pending' AND created_at <= ${iso(now - AGENT_SECRET_REQUEST_TTL_MS)}
    `.pipe(Effect.mapError(storage), Effect.asVoid);

  const createRequest: AgentSecrets["Service"]["createRequest"] = Effect.fn(
    "AgentSecrets.createRequest",
  )(function* (input) {
    // An agent cannot even ask for card or ID data: the owner never sees such a prompt.
    yield* checkName(input.name);
    const agent = yield* readAgent(input.agentId);
    if (agent.archivedAt) return yield* failure("agent_archived");
    const existing = yield* selectSecret(input.agentId, input.name);
    // Nothing the agent wrote may carry card data, and a value it holds is masked.
    if ([input.label, input.reason, input.suggestedOrigin ?? ""].some(containsCardNumber))
      return yield* failure("card_data");
    const maskedReason =
      (yield* maskAgentText(
        input.threadId,
        cleanAgentText(input.reason, AGENT_SECRET_REASON_MAX),
      )) || "No reason was given.";
    const maskedLabel = yield* maskAgentText(
      input.threadId,
      cleanAgentText(input.label, AGENT_SECRET_LABEL_MAX),
    );
    if (input.replace) {
      // A key the owner shared with this agent is the owner's to rotate. Replacing it here would
      // make a new key of the agent's own that hides the shared one, without its "ask" setting.
      const resolved = yield* resolve(input.agentId, input.name, input.threadId);
      if (resolved.kind === "usable" && resolved.shared) return yield* failure("shared_secret");
    } else {
      // Its own secret, or one shared with it, is already there. For an "ask each time" secret,
      // asking for it is asking to use it, so the owner gets a card.
      const resolved = yield* resolve(input.agentId, input.name, input.threadId);
      if (resolved.kind === "usable") {
        if (resolved.row.use_policy !== "ask")
          return { status: "available" as const, name: input.name };
        const pending = yield* requestUse(
          resolved.row,
          input.agentId,
          input.threadId,
          maskedReason,
        );
        return { status: "approval_needed" as const, name: input.name, requestId: pending };
      }
      // The owner revoked its own access: asking again would only overwrite what the owner chose.
      if (resolved.kind === "blocked") return yield* failure("not_granted");
    }
    if (
      existing[0] === undefined &&
      (yield* secretCount(input.agentId)) >= AGENT_SECRET_MAX_PER_AGENT
    ) {
      return yield* failure("secret_limit");
    }
    const now = yield* nowMillis;
    const cutoff = iso(now - AGENT_SECRET_REQUEST_TTL_MS);
    // Requests nobody answered for a day no longer hold pending slots.
    yield* expireStaleRequests(now);
    const declined = yield* sql<{ readonly id: string }>`
      SELECT id FROM workbench_agent_secret_requests
      WHERE agent_id = ${input.agentId} AND name = ${input.name} AND status = 'declined'
        AND resolved_at > ${iso(now - AGENT_SECRET_DECLINE_COOLDOWN_MS)}
      LIMIT 1
    `.pipe(Effect.mapError(storage));
    if (declined[0] !== undefined) return yield* failure("request_declined_recently");

    // Everything the agent wrote is cleaned and bounded before it is stored or shown.
    const label = maskedLabel || cleanAgentText(input.name, AGENT_SECRET_LABEL_MAX);
    const reason = maskedReason;
    const suggestedOrigin =
      input.suggestedOrigin === undefined
        ? null
        : normalizeAgentSecretOrigin(
            cleanAgentText(input.suggestedOrigin, AGENT_SECRET_ORIGIN_MAX_LENGTH),
          );
    const id = yield* randomId("secretreq");
    // One statement decides everything: the unique index on (agent, name) while pending refuses a
    // second request for the same name, and the count in the WHERE keeps the agent under its cap,
    // so parallel calls cannot get past either limit.
    const inserted = yield* sql<{ readonly id: string }>`
      INSERT INTO workbench_agent_secret_requests
        (id, agent_id, thread_id, name, label, reason, kind, suggested_origin, status, created_at, resolved_at)
      SELECT ${id}, ${input.agentId}, ${input.threadId}, ${input.name}, ${label},
        ${reason}, ${input.kind}, ${suggestedOrigin}, 'pending', ${iso(now)}, NULL
      WHERE (
        SELECT COUNT(*) FROM workbench_agent_secret_requests
        WHERE agent_id = ${input.agentId} AND status = 'pending' AND created_at > ${cutoff}
      ) < ${AGENT_SECRET_MAX_PENDING_PER_AGENT}
      ON CONFLICT DO NOTHING
      RETURNING id
    `.pipe(Effect.mapError(storage));
    if (inserted[0] !== undefined) {
      yield* notifyChanged;
      return { status: "requested" as const, name: input.name, requestId: id };
    }
    // Refused: either this name already has a waiting request, which is the same request, or the cap.
    const same = yield* sql<{ readonly id: string }>`
      SELECT id FROM workbench_agent_secret_requests
      WHERE agent_id = ${input.agentId} AND name = ${input.name} AND status = 'pending'
    `.pipe(Effect.mapError(storage));
    if (same[0] !== undefined) {
      return { status: "requested" as const, name: input.name, requestId: same[0].id };
    }
    return yield* failure("request_limit");
  });

  /** Whether each (agent, name) of these rows already holds a saved secret. */
  const replacesFor = (rows: ReadonlyArray<RequestRow>) =>
    rows.length === 0
      ? Effect.succeed(new Set<string>())
      : sql<{ readonly agent_id: string; readonly name: string }>`
          SELECT agent_id, name FROM workbench_agent_secrets
        `.pipe(
          Effect.map((held) => new Set(held.map((row) => `${row.agent_id}\u0000${row.name}`))),
          Effect.mapError(storage),
        );
  const replaceKey = (row: RequestRow) => `${row.agent_id}\u0000${row.name}`;

  const listRequests: AgentSecrets["Service"]["listRequests"] = Effect.gen(function* () {
    const now = yield* nowMillis;
    yield* expireStaleRequests(now);
    const rows = yield* sql<RequestRow>`
      SELECT * FROM workbench_agent_secret_requests
      WHERE status = 'pending' AND created_at > ${iso(now - AGENT_SECRET_REQUEST_TTL_MS)}
      ORDER BY created_at, rowid
    `.pipe(Effect.mapError(storage));
    const held = yield* replacesFor(rows);
    const threadContexts = yield* loadThreadContextMapBestEffort(
      sql,
      rows.map((row) => row.thread_id),
    );
    return {
      requests: yield* Effect.forEach(rows, (row) =>
        toRequest(row, now, held.has(replaceKey(row)), threadContexts.get(row.thread_id)),
      ),
    };
  }).pipe(Effect.withSpan("AgentSecrets.listRequests"));

  const subscribeRequests: AgentSecrets["Service"]["subscribeRequests"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before the snapshot so a change landing between the two is buffered.
      const subscription = yield* PubSub.subscribe(changes);
      return Stream.concat(
        Stream.fromEffect(listRequests),
        Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => listRequests)),
      );
    }),
  );

  /**
   * Tells the requesting thread what the owner decided. A thread that is gone cannot be told;
   * the answer is still recorded, and the agent finds a provided secret through `secret_list`.
   */
  const tellThread = Effect.fn("AgentSecrets.tellThread")(function* (
    row: RequestRow,
    kind: "provided" | "declined",
  ) {
    const threadId = ThreadId.make(row.thread_id);
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.archivedAt !== null) return;
    const messageId = MessageId.make(`agent-secret-${kind}-message:${row.id}`);
    yield* threads
      .sendToThread({
        projectId: shell.projectId,
        // Deterministic ids: answering the same request twice queues the message once.
        commandId: CommandId.make(`agent-secret-${kind}:${row.id}`),
        threadId,
        messageId,
        text:
          kind === "provided"
            ? agentSecretProvidedMessage(row.name)
            : agentSecretDeclinedMessage(row.name),
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(() => failure("thread_unavailable")));
    // The agent that handed this one its work hears what it does next, so its own conversation
    // carries on without a person typing "continue". Failing to record that is not fatal.
    yield* Effect.gen(function* () {
      const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user"],
      });
      // What the agent was working on: the newest message that is not one of these notices.
      const work = messages
        .filter((message) => !message.id.startsWith("agent-secret-"))
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        )
        .at(-1);
      if (work === undefined) return;
      yield* carryReplyToLastAsker(sql, {
        recipientThreadId: threadId,
        sourceMessageId: messageId,
        workMessageId: work.id,
      });
    }).pipe(Effect.ignore);
  });

  /** The answer is already recorded, so a thread that cannot be told is a warning and not an error. */
  const tellThreadQuietly = (row: RequestRow, kind: "provided" | "declined") =>
    tellThread(row, kind).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("could not tell the agent how the owner answered a secret request", {
              requestId: row.id,
              answer: kind,
            }),
      ),
    );

  const openRequest = (requestId: string) =>
    Effect.gen(function* () {
      const rows = yield* selectRequest(requestId);
      const row = rows[0];
      if (row === undefined) return yield* failure("request_not_found");
      const status = effectiveStatus(row, yield* nowMillis);
      if (status === "expired") return yield* failure("request_expired");
      if (status !== "pending") return yield* failure("request_resolved");
      return row;
    });

  /**
   * Moves a pending request to its answer. Only one caller can win this update, which is what
   * keeps a provide and a decline racing each other from both going through.
   */
  const claim = (row: RequestRow, status: "provided" | "declined", replaces: boolean) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const updated = yield* sql<RequestRow>`
        UPDATE workbench_agent_secret_requests
        SET status = ${status}, resolved_at = ${iso(now)}
        WHERE id = ${row.id} AND status = 'pending'
        RETURNING *
      `.pipe(Effect.mapError(storage));
      if (updated[0] === undefined) return yield* failure("request_resolved");
      yield* notifyChanged;
      return yield* toRequest(updated[0], now, replaces);
    });

  /** Undoes a claim whose value could not be stored, so the request is waiting again. */
  const unclaim = (row: RequestRow) =>
    sql`
      UPDATE workbench_agent_secret_requests
      SET status = 'pending', resolved_at = NULL
      WHERE id = ${row.id} AND status = 'provided'
    `.pipe(Effect.andThen(notifyChanged), Effect.ignore);

  const provide: AgentSecrets["Service"]["provide"] = Effect.fn("AgentSecrets.provide")(
    function* (input) {
      const row = yield* openRequest(input.requestId);
      yield* readAgent(row.agent_id);
      // Everything that can be refused is checked before the request is claimed.
      yield* checkValue(input.value);
      const origins = yield* normalizeOrigins(input.allowedOrigins);
      const existing = (yield* selectSecret(row.agent_id, row.name))[0];
      if (
        existing === undefined &&
        (yield* secretCount(row.agent_id)) >= AGENT_SECRET_MAX_PER_AGENT
      ) {
        return yield* failure("secret_limit");
      }
      const replaces = existing !== undefined;
      // Claimed first, so the request and the stored value cannot disagree: if the value then
      // cannot be stored, the claim is undone and the request waits again.
      const answered = yield* claim(row, "provided", replaces);
      yield* storeSecret({
        agentId: row.agent_id,
        name: row.name,
        label: row.label,
        kind: row.kind,
        value: input.value,
        allowedOrigins: origins,
        // Replacing through an agent's request keeps what the owner saved earlier.
        keepStored: true,
      }).pipe(Effect.tapError(() => unclaim(row)));
      yield* tellThreadQuietly(row, "provided");
      return answered;
    },
  );

  const decline: AgentSecrets["Service"]["decline"] = Effect.fn("AgentSecrets.decline")(
    function* (input) {
      const row = yield* openRequest(input.requestId);
      const replaces = (yield* selectSecret(row.agent_id, row.name))[0] !== undefined;
      const answered = yield* claim(row, "declined", replaces);
      yield* tellThreadQuietly(row, "declined");
      return answered;
    },
  );

  const set: AgentSecrets["Service"]["set"] = Effect.fn("AgentSecrets.set")(function* (input) {
    yield* checkName(input.name);
    yield* readAgent(input.agentId);
    const origins = yield* normalizeOrigins(input.allowedOrigins);
    const summary = yield* storeSecret({
      agentId: input.agentId,
      name: input.name,
      label: input.label,
      kind: input.kind,
      value: input.value,
      allowedOrigins: origins,
      keepStored: false,
    });
    // An owner who adds the secret by hand answers any request the agent has open for it.
    const now = yield* nowMillis;
    const waiting = yield* sql<RequestRow>`
      SELECT * FROM workbench_agent_secret_requests
      WHERE agent_id = ${input.agentId} AND name = ${input.name} AND status = 'pending'
        AND created_at > ${iso(now - AGENT_SECRET_REQUEST_TTL_MS)}
    `.pipe(Effect.mapError(storage));
    yield* Effect.forEach(
      waiting,
      (row) =>
        claim(row, "provided", true).pipe(
          Effect.andThen(tellThreadQuietly(row, "provided")),
          // The secret is stored; failing to close a stale request must not fail the owner's add.
          Effect.ignore,
        ),
      { discard: true },
    );
    return summary;
  });

  const agentForThread: AgentSecrets["Service"]["agentForThread"] = Effect.fn(
    "AgentSecrets.agentForThread",
  )(function* (threadId) {
    const own = yield* agents.threadAgent(threadId).pipe(Effect.mapError(storage));
    if (own !== null) {
      // Saved profiles must never impersonate a conversation's credential scope, in either spelling.
      if (threadOfSecretOwner(own.agentId) !== null) return yield* failure("not_an_agent_thread");
      return own;
    }
    const session = yield* readSessionOwner(threadId);
    // A conversation whose secrets or requests were saved by desktop 97/98 keeps that owner id, so
    // they stay reachable; every other conversation uses the live server's spelling.
    const legacyOwner = `${LEGACY_THREAD_SECRET_OWNER_PREFIX}${threadId}`;
    const [legacy] = yield* sql<{ readonly n: number }>`
      SELECT (SELECT COUNT(*) FROM workbench_agent_secrets WHERE agent_id = ${legacyOwner})
        + (SELECT COUNT(*) FROM workbench_agent_secret_requests WHERE agent_id = ${legacyOwner}) AS n
    `.pipe(Effect.mapError(storage));
    return {
      agentId: (legacy?.n ?? 0) > 0 ? legacyOwner : `${THREAD_SECRET_OWNER_PREFIX}${threadId}`,
      archived: session.archivedAt !== null,
    };
  });

  /** The bytes of a usable secret: the agent must not be archived and must hold the secret. */
  const useFile: AgentSecrets["Service"]["useFile"] = Effect.fn("AgentSecrets.useFile")(
    function* (input) {
      const { usable, target } = yield* withFiles(
        Effect.gen(function* () {
          const usable = yield* authorizeUse(input, "file");
          const target = yield* writeFileUnlocked(input.agentId, input.name, usable.bytes);
          return { usable, target };
        }),
      );
      // An "ask each time" file does not outlive the use it was allowed for.
      if (usable.row.use_policy === "ask") {
        yield* Effect.sleep(Duration.millis(AGENT_SECRET_ASK_FILE_TTL_MS)).pipe(
          Effect.andThen(removeSecretFile(input.agentId, input.name)),
          Effect.ignore,
          Effect.forkIn(background),
        );
      }
      return target;
    },
  );

  const useForTyping: AgentSecrets["Service"]["useForTyping"] = Effect.fn(
    "AgentSecrets.useForTyping",
  )(function* (input) {
    const usable = yield* authorizeUse(input, "typing");
    return {
      value: Redacted.make(textDecoder.decode(usable.bytes)),
      allowedOrigins: parseOrigins(usable.row.allowed_origins),
    };
  });

  const valuesForThread: AgentSecrets["Service"]["valuesForThread"] = Effect.fn(
    "AgentSecrets.valuesForThread",
  )(function* (threadId) {
    const owner = yield* agentForThread(threadId).pipe(
      Effect.catchTag("AgentSecretError", (error) =>
        error.reason === "not_an_agent_thread" ? Effect.succeed(null) : Effect.fail(error),
      ),
    );
    if (owner === null) return [];
    // Metadata first: an agent with no secrets costs two small queries and no file reads. Its own
    // secrets (even revoked ones) and every secret shared with it are masked.
    const own = yield* sql<{ readonly agent_id: string; readonly name: string }>`
      SELECT agent_id, name FROM workbench_agent_secrets WHERE agent_id = ${owner.agentId}
    `.pipe(Effect.mapError(storage));
    const shared = yield* sharedWith(owner.agentId, yield* threadProject(threadId));
    // Keys it used before and may no longer use stay masked: it may have typed one into a page.
    const used = yield* sql<{ readonly agent_id: string; readonly name: string }>`
      SELECT DISTINCT s.agent_id, s.name FROM workbench_agent_secrets s
      JOIN workbench_agent_secret_uses u ON u.secret_id = s.id
      WHERE u.agent_id = ${owner.agentId} AND u.outcome = 'used'
    `.pipe(Effect.mapError(storage));
    const seen = new Set<string>();
    const rows = [...own, ...shared, ...used].filter((row) => {
      const key = `${row.agent_id}\u0000${row.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (rows.length === 0) return [];
    const found = yield* Effect.forEach(rows, (row) =>
      store.get(storeName(row.agent_id, row.name)).pipe(Effect.mapError(storage)),
    );
    return found.flatMap((bytes) =>
      Option.isSome(bytes) ? [Redacted.make(textDecoder.decode(bytes.value))] : [],
    );
  });

  const listUsable: AgentSecrets["Service"]["listUsable"] = Effect.fn("AgentSecrets.listUsable")(
    function* (input) {
      const own = yield* sql<SecretRow>`
        SELECT * FROM workbench_agent_secrets WHERE agent_id = ${input.agentId} ORDER BY name
      `.pipe(Effect.mapError(storage));
      const shadowed = new Set(own.map((row) => row.name));
      const shared = (yield* sharedWith(
        input.agentId,
        yield* threadProject(input.threadId),
      )).filter((row) => {
        if (shadowed.has(row.name)) return false;
        shadowed.add(row.name);
        return true;
      });
      const usable = [
        ...own
          .filter((row) => row.owner_revoked_at === null)
          .map((row) => ({ row, shared: false })),
        ...shared.map((row) => ({ row, shared: true })),
      ];
      return yield* Effect.forEach(usable, ({ row, shared: isShared }) =>
        toSummary(row).pipe(
          Effect.map((summary): UsableSecret => ({
            summary,
            policy: row.use_policy === "ask" ? "ask" : "always",
            shared: isShared,
          })),
        ),
      );
    },
  );

  // ---------------------------------------------------------------------------------------------
  // The Accounts page
  // ---------------------------------------------------------------------------------------------

  const agentLabel = (agentId: string) => {
    const sessionThread = threadOfSecretOwner(agentId);
    return sessionThread !== null
      ? threads.getThreadShell(ThreadId.make(sessionThread)).pipe(
          Effect.map((shell) => (shell?.title ? `Session: ${shell.title}` : "A session")),
          Effect.orElseSucceed(() => "A session"),
        )
      : agents.read(agentId).pipe(
          Effect.map((agent) => agent.profile.name || "Unnamed agent"),
          Effect.orElseSucceed(() => "Removed agent"),
        );
  };

  /** Labels for many ids at once, each looked up once. */
  const labelsFor = (agentIds: Iterable<string>) =>
    Effect.forEach(
      [...new Set(agentIds)],
      (agentId) => agentLabel(agentId).pipe(Effect.map((label) => [agentId, label] as const)),
      { concurrency: 8 },
    ).pipe(Effect.map((entries) => new Map(entries)));

  const loadProjects = sql<{ readonly project_id: string; readonly title: string }>`
    SELECT project_id, title FROM projection_projects WHERE deleted_at IS NULL ORDER BY title
  `.pipe(Effect.orElseSucceed(() => []));

  const decodeSnapshot = Schema.decodeUnknownEffect(AgentAccountsSnapshot);

  const accounts: AgentSecrets["Service"]["accounts"] = Effect.gen(function* () {
    const rows = yield* sql<SecretRow>`
      SELECT * FROM workbench_agent_secrets ORDER BY name, agent_id
    `.pipe(Effect.mapError(storage));
    const grants = yield* sql<{
      readonly secret_id: string;
      readonly grantee_kind: string;
      readonly grantee_id: string;
      readonly created_at: string;
    }>`SELECT secret_id, grantee_kind, grantee_id, created_at FROM workbench_agent_secret_grants
       ORDER BY created_at`.pipe(Effect.mapError(storage));
    const recent = yield* sql<UseRow>`
      SELECT id, secret_id, secret_name, agent_id, thread_id, outcome, via, purpose, created_at FROM (
        SELECT u.*, ROW_NUMBER() OVER (
          PARTITION BY secret_id ORDER BY created_at DESC, rowid DESC
        ) AS n FROM workbench_agent_secret_uses u
      ) WHERE n <= 10
    `.pipe(Effect.mapError(storage));
    const lastUsed = yield* sql<UseRow>`
      SELECT id, secret_id, secret_name, agent_id, thread_id, outcome, via, purpose, created_at FROM (
        SELECT u.*, ROW_NUMBER() OVER (
          PARTITION BY secret_id ORDER BY created_at DESC, rowid DESC
        ) AS n FROM workbench_agent_secret_uses u WHERE outcome = 'used'
      ) WHERE n = 1
    `.pipe(Effect.mapError(storage));
    const workspaceAgents = yield* agents.list.pipe(Effect.orElseSucceed(() => []));
    const projects = yield* loadProjects;
    const projectTitles = new Map(projects.map((project) => [project.project_id, project.title]));
    const labels = yield* labelsFor([
      ...rows.map((row) => row.agent_id),
      ...grants.flatMap((grant) => (grant.grantee_kind === "agent" ? [grant.grantee_id] : [])),
      ...recent.map((use) => use.agent_id),
      ...lastUsed.map((use) => use.agent_id),
    ]);
    const toUse = (use: UseRow) => ({
      id: use.id,
      secretId: use.secret_id,
      secretName: use.secret_name,
      agentId: use.agent_id,
      agentLabel: labels.get(use.agent_id) ?? "Unknown agent",
      threadId: use.thread_id,
      outcome: use.outcome,
      via: use.via,
      purpose: use.purpose,
      createdAt: use.created_at,
    });
    return yield* decodeSnapshot({
      secrets: rows.map((row) => ({
        id: row.id,
        name: row.name,
        label: row.label,
        kind: row.kind,
        ownerAgentId: row.agent_id,
        ownerLabel: labels.get(row.agent_id) ?? "Unknown agent",
        policy: row.use_policy === "ask" ? "ask" : "always",
        grants: [
          ...(row.owner_revoked_at === null
            ? [
                {
                  kind: "owner",
                  id: row.agent_id,
                  label: labels.get(row.agent_id) ?? "Unknown agent",
                  createdAt: null,
                },
              ]
            : []),
          ...grants
            .filter((grant) => grant.secret_id === row.id)
            .map((grant) => ({
              kind: grant.grantee_kind,
              id: grant.grantee_id,
              label:
                grant.grantee_kind === "project"
                  ? (projectTitles.get(grant.grantee_id) ?? "Removed project")
                  : (labels.get(grant.grantee_id) ?? "Unknown agent"),
              createdAt: grant.created_at,
            })),
        ],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastUse: (() => {
          const use = lastUsed.find((candidate) => candidate.secret_id === row.id);
          return use === undefined ? null : toUse(use);
        })(),
        recentUses: recent
          .filter((use) => use.secret_id === row.id)
          .toSorted((left, right) => right.created_at.localeCompare(left.created_at))
          .map(toUse),
      })),
      agents: workspaceAgents
        .filter((agent) => !agent.archivedAt)
        .map((agent) => ({ id: agent.profile.id, label: agent.profile.name || "Unnamed agent" })),
      projects: projects.map((project) => ({ id: project.project_id, label: project.title })),
    }).pipe(Effect.mapError(storage));
  }).pipe(Effect.withSpan("AgentSecrets.accounts"));

  const requireSecret = (secretId: string) =>
    selectSecretById(secretId).pipe(
      Effect.flatMap((row) =>
        row === null ? Effect.fail(failure("secret_not_found")) : Effect.succeed(row),
      ),
    );

  /** Pending use requests for a secret stop waiting, for example after a revoke. */
  const expirePending = (secretId: string, agentId?: string) =>
    Effect.gen(function* () {
      const now = iso(yield* nowMillis);
      yield* (
        agentId === undefined
          ? sql`UPDATE workbench_agent_secret_use_requests SET status = 'expired', resolved_at = ${now}
              WHERE secret_id = ${secretId} AND status IN ('pending', 'allowed_once', 'allowed_task')`
          : sql`UPDATE workbench_agent_secret_use_requests SET status = 'expired', resolved_at = ${now}
              WHERE secret_id = ${secretId} AND agent_id = ${agentId}
                AND status IN ('pending', 'allowed_once', 'allowed_task')`
      ).pipe(Effect.mapError(storage));
      yield* notifyUseChanged;
    });

  const setPolicy: AgentSecrets["Service"]["setPolicy"] = Effect.fn("AgentSecrets.setPolicy")(
    function* (input) {
      const row = yield* requireSecret(input.secretId);
      if (row.use_policy === input.policy) return;
      yield* sql`UPDATE workbench_agent_secrets SET use_policy = ${input.policy} WHERE id = ${row.id}`.pipe(
        Effect.mapError(storage),
      );
      // From now on every use asks: files already handed out go, so none is used without an OK.
      if (input.policy === "ask") yield* removeFilesForSecret(row, true);
      else yield* expirePending(row.id);
    },
  );

  const projectExists = (projectId: string) =>
    sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
    `.pipe(
      Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
      Effect.orElseSucceed(() => false),
    );

  const grant: AgentSecrets["Service"]["grant"] = Effect.fn("AgentSecrets.grant")(
    function* (input) {
      const row = yield* requireSecret(input.secretId);
      const grantee: AgentSecretGrantee = input.grantee;
      if (grantee.kind === "owner") {
        if (grantee.id !== row.agent_id) return yield* failure("grant_invalid");
        yield* sql`UPDATE workbench_agent_secrets SET owner_revoked_at = NULL WHERE id = ${row.id}`.pipe(
          Effect.mapError(storage),
        );
        return;
      }
      if (grantee.kind === "agent") {
        if (grantee.id === row.agent_id) return yield* failure("grant_invalid");
        const known = yield* Effect.gen(function* () {
          yield* readAgent(grantee.id);
          return true;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!known) return yield* failure("grant_invalid");
      } else if (!(yield* projectExists(grantee.id))) {
        return yield* failure("grant_invalid");
      }
      const id = yield* randomId("secretgrant");
      yield* sql`
      INSERT INTO workbench_agent_secret_grants (id, secret_id, grantee_kind, grantee_id, created_at)
      VALUES (${id}, ${row.id}, ${grantee.kind}, ${grantee.id}, ${iso(yield* nowMillis)})
      ON CONFLICT (secret_id, grantee_kind, grantee_id) DO NOTHING
    `.pipe(Effect.mapError(storage));
    },
  );

  const revoke: AgentSecrets["Service"]["revoke"] = Effect.fn("AgentSecrets.revoke")(
    function* (input) {
      const row = yield* requireSecret(input.secretId);
      const grantee: AgentSecretGrantee = input.grantee;
      if (grantee.kind === "owner") {
        if (grantee.id !== row.agent_id) return yield* failure("grant_invalid");
        yield* sql`
          UPDATE workbench_agent_secrets SET owner_revoked_at = ${iso(yield* nowMillis)}
          WHERE id = ${row.id} AND owner_revoked_at IS NULL
        `.pipe(Effect.mapError(storage));
        yield* removeSecretFile(row.agent_id, row.name);
        yield* expirePending(row.id, row.agent_id);
        return;
      }
      yield* sql`
        DELETE FROM workbench_agent_secret_grants
        WHERE secret_id = ${row.id} AND grantee_kind = ${grantee.kind} AND grantee_id = ${grantee.id}
      `.pipe(Effect.mapError(storage));
      if (grantee.kind === "agent") {
        // A same-named secret of its own lives in the same place; that file is its own.
        if ((yield* selectSecret(grantee.id, row.name))[0] === undefined)
          yield* removeSecretFile(grantee.id, row.name);
        yield* expirePending(row.id, grantee.id);
      } else {
        yield* removeFilesForSecret(row, false);
        yield* expirePending(row.id);
      }
    },
  );

  const rotate: AgentSecrets["Service"]["rotate"] = Effect.fn("AgentSecrets.rotate")(
    function* (input) {
      const row = yield* requireSecret(input.secretId);
      const sessionThread = threadOfSecretOwner(row.agent_id);
      const threadId =
        sessionThread !== null
          ? ThreadId.make(sessionThread)
          : yield* agents.read(row.agent_id).pipe(
              Effect.mapError(() => failure("agent_not_found")),
              Effect.flatMap((agent) =>
                agent.primaryThreadId === null
                  ? Effect.fail(failure("thread_unavailable"))
                  : Effect.succeed(ThreadId.make(agent.primaryThreadId)),
              ),
            );
      const now = yield* nowMillis;
      const cutoff = iso(now - AGENT_SECRET_REQUEST_TTL_MS);
      yield* sql`
        UPDATE workbench_agent_secret_requests SET status = 'expired', resolved_at = ${iso(now)}
        WHERE agent_id = ${row.agent_id} AND name = ${row.name} AND status = 'pending'
          AND created_at <= ${cutoff}
      `.pipe(Effect.mapError(storage));
      const id = yield* randomId("secretreq");
      yield* sql`
        INSERT INTO workbench_agent_secret_requests
          (id, agent_id, thread_id, name, label, reason, kind, suggested_origin, status, created_at, resolved_at)
        VALUES (${id}, ${row.agent_id}, ${threadId}, ${row.name}, ${row.label},
          ${"You asked to rotate this key. Enter the new value; it replaces the old one."},
          ${row.kind}, NULL, 'pending', ${iso(now)}, NULL)
        ON CONFLICT DO NOTHING
      `.pipe(Effect.mapError(storage));
      // Either the row just written or the request already waiting for this name.
      const waiting = (yield* sql<RequestRow>`
        SELECT * FROM workbench_agent_secret_requests
        WHERE agent_id = ${row.agent_id} AND name = ${row.name} AND status = 'pending'
      `.pipe(Effect.mapError(storage)))[0];
      if (waiting === undefined) return yield* storage();
      yield* notifyChanged;
      return yield* toRequest(waiting, now, true);
    },
  );

  // ---------------------------------------------------------------------------------------------
  // Answering "ask each time" uses
  // ---------------------------------------------------------------------------------------------

  const decodeUseApproval = Schema.decodeUnknownEffect(AgentSecretUseApproval);

  const listUseRequests: AgentSecrets["Service"]["listUseRequests"] = Effect.gen(function* () {
    const now = yield* nowMillis;
    const rows = yield* sql<UseRequestRow & { readonly secret_name: string }>`
      SELECT r.*, s.name AS secret_name FROM workbench_agent_secret_use_requests r
      JOIN workbench_agent_secrets s ON s.id = r.secret_id
      WHERE r.status = 'pending' AND r.created_at > ${iso(now - AGENT_SECRET_USE_REQUEST_TTL_MS)}
      ORDER BY r.created_at, r.rowid
    `.pipe(Effect.mapError(storage));
    const labels = yield* labelsFor(rows.map((row) => row.agent_id));
    const threadContexts = yield* loadThreadContextMapBestEffort(
      sql,
      rows.map((row) => row.thread_id),
    );
    return yield* Effect.forEach(rows, (row) =>
      decodeUseApproval({
        _tag: "secret_use",
        id: row.id,
        agentId: row.agent_id,
        agentLabel: labels.get(row.agent_id) ?? "Unknown agent",
        threadId: row.thread_id,
        ...pickThreadContext(threadContexts.get(row.thread_id)),
        secretId: row.secret_id,
        secretName: row.secret_name,
        purpose: row.purpose,
        createdAt: row.created_at,
        expiresAt: iso(Date.parse(row.created_at) + AGENT_SECRET_USE_REQUEST_TTL_MS),
      }).pipe(Effect.mapError(storage)),
    );
  }).pipe(Effect.withSpan("AgentSecrets.listUseRequests"));

  const answerUse: AgentSecrets["Service"]["answerUse"] = Effect.fn("AgentSecrets.answerUse")(
    function* (input) {
      const request = (yield* sql<UseRequestRow>`
        SELECT * FROM workbench_agent_secret_use_requests WHERE id = ${input.id}
      `.pipe(Effect.mapError(storage)))[0];
      if (request === undefined) return yield* failure("request_not_found");
      const row = yield* selectSecretById(request.secret_id);
      const now = yield* nowMillis;
      if (
        request.status === "pending" &&
        Date.parse(request.created_at) + AGENT_SECRET_USE_REQUEST_TTL_MS <= now
      ) {
        return yield* failure("request_expired");
      }
      if (request.status === "expired") return yield* failure("request_expired");
      if (request.status !== "pending") return yield* failure("request_resolved");
      if (row === null) return yield* failure("secret_not_found");
      const status =
        input.decision === "deny"
          ? "denied"
          : input.decision === "allow_once"
            ? "allowed_once"
            : "allowed_task";
      // Only one answer can win this update, so Allow and Deny racing cannot both go through.
      const updated = yield* sql<{ readonly id: string }>`
        UPDATE workbench_agent_secret_use_requests SET status = ${status}, resolved_at = ${iso(now)}
        WHERE id = ${request.id} AND status = 'pending' RETURNING id
      `.pipe(Effect.mapError(storage));
      if (updated[0] === undefined) return yield* failure("request_resolved");
      yield* logUse({
        row,
        agentId: request.agent_id,
        threadId: request.thread_id,
        outcome: status,
        via: "owner",
        purpose: request.purpose,
      });
      yield* notifyUseChanged;
      yield* queueThreadNotice(threads, {
        threadId: ThreadId.make(request.thread_id),
        key: `agent-secret-use-${status}:${request.id}`,
        text: agentSecretUseAnsweredMessage(row.name, input.decision),
      });
      return { status };
    },
  );

  const typingOrigins: AgentSecrets["Service"]["typingOrigins"] = Effect.fn(
    "AgentSecrets.typingOrigins",
  )(function* (input) {
    const agent = yield* readAgent(input.agentId);
    if (agent.archivedAt) return yield* failure("agent_archived");
    const resolved = yield* resolve(input.agentId, input.name, input.threadId);
    if (resolved.kind === "none") return yield* failure("secret_not_found");
    if (resolved.kind === "blocked") return yield* failure("not_granted");
    return parseOrigins(resolved.row.allowed_origins);
  });

  const signInPending: AgentSecrets["Service"]["signInPending"] = (threadId) =>
    Effect.map(DateTime.now, DateTime.toEpochMillis).pipe(
      Effect.flatMap(
        (now) => sql<{ readonly id: string }>`
      SELECT id FROM workbench_sign_in_requests WHERE thread_id = ${threadId} AND status = 'pending'
        AND created_at > ${DateTime.formatIso(DateTime.makeUnsafe(now - SIGN_IN_WINDOW_MS))}
      LIMIT 1
    `,
      ),
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storage),
    );

  // A file written for an "ask each time" secret before a restart has no timer left; remove them all.
  yield* sql<SecretRow>`SELECT * FROM workbench_agent_secrets WHERE use_policy = 'ask'`.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) => removeFilesForSecret(row, true), { discard: true }),
    ),
    Effect.ignore,
  );

  return AgentSecrets.of({
    list,
    set,
    remove,
    createRequest,
    listRequests,
    subscribeRequests,
    provide,
    decline,
    agentForThread,
    useFile,
    useForTyping,
    valuesForThread,
    listUsable,
    typingOrigins,
    signInPending,
    accounts,
    setPolicy,
    grant,
    revoke,
    rotate,
    listUseRequests,
    useRequestChanges: Stream.fromPubSub(useChanges),
    answerUse,
  });
});

export const layer = Layer.effect(AgentSecrets, make);
