import * as NodeCrypto from "node:crypto";
import {
  AGENT_TOOL_GROUPS,
  AgentWorkspaceError,
  AgentArchive,
  CommandId,
  ThreadId,
  type AgentToolGroup,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  WorkspaceAgent,
  AgentImportInput,
  AgentImportReceipt,
  type AgentSaveInput,
  type AgentContinuationInput,
  type AgentContinuation,
  isDirectorPlannerThread,
  isDirectorWorkerThread,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { grokBotAvatar } from "@t3tools/shared/agentAvatar";
import { prepareAgentContinuation } from "./continuation.ts";

/** Worker threads an agent keeps listed; the contract refuses a save past 1,000 ids. */
export const MAX_LISTED_WORKER_THREADS = 200;

/**
 * The agent's thread list with `threadId` added. Only the newest worker threads stay listed;
 * the primary thread and every non-worker thread are always kept. Threads are not deleted.
 */
const partitionWorkerThread = (
  threadIds: ReadonlyArray<string>,
  primaryThreadId: string | null,
  threadId: string,
): {
  readonly threadIds: ReadonlyArray<string>;
  readonly evictedThreadIds: ReadonlyArray<string>;
} => {
  const next = [...threadIds, threadId];
  const workers = next.filter((id) => id !== primaryThreadId && isDirectorWorkerThread(id));
  const evictedThreadIds = workers.slice(
    0,
    Math.max(0, workers.length - MAX_LISTED_WORKER_THREADS),
  );
  if (evictedThreadIds.length === 0) return { threadIds: next, evictedThreadIds: [] };
  const drop = new Set(evictedThreadIds);
  return { threadIds: next.filter((id) => !drop.has(id)), evictedThreadIds };
};

export const withWorkerThread = (
  threadIds: ReadonlyArray<string>,
  primaryThreadId: string | null,
  threadId: string,
): ReadonlyArray<string> => partitionWorkerThread(threadIds, primaryThreadId, threadId).threadIds;

const isCompletedEvictedWorker = (shell: OrchestrationV2ThreadShell): boolean =>
  shell.archivedAt === null &&
  shell.deletedAt === null &&
  shell.pinnedAt == null &&
  shell.activeRunId === null &&
  shell.activityRunStatus == null &&
  shell.pendingRuntimeRequest == null &&
  shell.pendingAccessRequest == null &&
  !shell.pendingBackgroundTasks?.length &&
  (shell.status === "completed" || shell.settledOverride === "settled");

/**
 * Best-effort archival of completed `director-worker:*` threads evicted past
 * `MAX_LISTED_WORKER_THREADS`, so evicted workers do not linger unarchived in
 * active thread snapshots. Never fails the caller on archival errors.
 */
export const archiveEvictedWorkers = <E1, E2>(
  threads: {
    readonly getThreadShell: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadShell | null, E1>;
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E2>;
  },
  evictedThreadIds: ReadonlyArray<string>,
): Effect.Effect<void> => {
  const workerIds = evictedThreadIds.filter(isDirectorWorkerThread);
  if (workerIds.length === 0) return Effect.void;
  return Effect.forEach(
    workerIds,
    (rawId) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(rawId);
        const shell = yield* threads.getThreadShell(threadId);
        if (shell === null || !isCompletedEvictedWorker(shell)) return;
        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`worker-evict-archive:${rawId}`),
          threadId,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void,
        ),
      ),
    { concurrency: 4, discard: true },
  );
};

type ImportInput = typeof AgentImportInput.Type;
type SaveInput = typeof AgentSaveInput.Type;
type Receipt = typeof AgentImportReceipt.Type;
export class AgentWorkspace extends Context.Service<
  AgentWorkspace,
  {
    readonly enrichMessage: (input: {
      commandId: string;
      threadId: string;
      text: string;
      scheduled: boolean;
      acceptedReplay?: boolean;
    }) => Effect.Effect<string, AgentWorkspaceError>;
    readonly list: Effect.Effect<readonly WorkspaceAgent[], AgentWorkspaceError>;
    /** Emits after every saved change to an agent: a save, an import or a new worker thread. */
    readonly changes: Stream.Stream<void>;
    /**
     * The tool groups switched off for the agent that owns `threadId` (its primary thread, else
     * one of its threads); empty when the thread belongs to no agent. Asked on every tool call
     * of the built-in MCP server, so it reads only the setting and never decodes whole agents.
     */
    readonly blockedToolGroups: (
      threadId: string,
    ) => Effect.Effect<ReadonlyArray<AgentToolGroup>, AgentWorkspaceError>;
    /**
     * Which agent owns `threadId` (its primary thread, else one of its threads): just its id and
     * whether it is archived, or null when the thread belongs to no agent. Same JSON lookup as
     * `blockedToolGroups`, so asking on every browser tool call never decodes whole agents.
     */
    readonly threadAgent: (
      threadId: string,
    ) => Effect.Effect<
      { readonly agentId: string; readonly archived: boolean } | null,
      AgentWorkspaceError
    >;
    readonly attachWorker: (
      agentId: string,
      threadId: string,
    ) => Effect.Effect<ReadonlyArray<string>, AgentWorkspaceError>;
    readonly read: (id: string) => Effect.Effect<WorkspaceAgent, AgentWorkspaceError>;
    /**
     * The client write path (`agents.save`). Goals are server-local state: this never changes
     * them. A stored agent keeps its goals whatever the input carries, and a new one starts with none.
     */
    readonly save: (input: SaveInput) => Effect.Effect<WorkspaceAgent, AgentWorkspaceError>;
    /** The same optimistic write as `save`, but the agent's goals are taken from the input. */
    readonly saveGoals: (input: SaveInput) => Effect.Effect<WorkspaceAgent, AgentWorkspaceError>;
    readonly importAgents: (input: ImportInput) => Effect.Effect<Receipt, AgentWorkspaceError>;
    readonly prepare: (
      input: typeof AgentContinuationInput.Type,
    ) => Effect.Effect<AgentContinuation, AgentWorkspaceError>;
  }
>()("t3/agents/AgentWorkspace") {}
const failure = (reason: AgentWorkspaceError["reason"]) => new AgentWorkspaceError({ reason });
const decodeAgent = Schema.decodeUnknownEffect(WorkspaceAgent);
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceAgent));
interface AgentRow {
  readonly revision: number;
  readonly document: string;
}
// Recovery can leave an older document in a newer row. Use the same revision as
// the conditional UPDATE, so the next write advances both copies together.
const decodeRow = (row: AgentRow) =>
  decode(row.document).pipe(
    Effect.mapError(() => failure("storage")),
    Effect.map((agent) => ({ ...agent, revision: row.revision })),
  );
const encodeAgent = Schema.encodeSync(Schema.fromJsonString(WorkspaceAgent));
const encodeArchive = Schema.encodeSync(Schema.fromJsonString(Schema.NullOr(AgentArchive)));
const encodeReceipt = Schema.encodeSync(Schema.fromJsonString(AgentImportReceipt));
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentImportReceipt));
const encodeImport = Schema.encodeSync(Schema.fromJsonString(AgentImportInput));
const isToolGroup = (value: unknown): value is AgentToolGroup =>
  AGENT_TOOL_GROUPS.some((group) => group === value);
const timestamp = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Assets are immutable and content-addressed. Keep old assets for recoverable resets.
  // Hydration preserves the existing web/mobile image contract while documents store references.
  const hydrateAvatar = Effect.fn("AgentWorkspace.hydrateAvatar")(function* (
    agent: WorkspaceAgent,
  ) {
    const avatar = agent.profile.avatar;
    if (!avatar) {
      // Imports made before avatars were carried over kept Grok Bot's shape and color
      // only in the archive, so those agents fell back to initials.
      const fromSource = agent.archive ? grokBotAvatar(agent.archive.sourceSettings) : null;
      return fromSource ? { ...agent, profile: { ...agent.profile, avatar: fromSource } } : agent;
    }
    if (!avatar.imageRef || avatar.image) return agent;
    const rows = yield* sql<{
      data: string;
    }>`SELECT data FROM workbench_agent_assets WHERE id=${avatar.imageRef}`.pipe(
      Effect.mapError(() => failure("storage")),
    );
    if (!rows[0]) return yield* failure("storage");
    return { ...agent, profile: { ...agent.profile, avatar: { ...avatar, image: rows[0].data } } };
  });
  const persistAvatar = Effect.fn("AgentWorkspace.persistAvatar")(function* (
    agent: WorkspaceAgent,
  ) {
    const avatar = agent.profile.avatar;
    if (!avatar) return agent;
    if (avatar.image) {
      const imageRef = NodeCrypto.createHash("sha256").update(avatar.image).digest("hex");
      yield* sql`INSERT INTO workbench_agent_assets (id,data) VALUES (${imageRef},${avatar.image}) ON CONFLICT(id) DO NOTHING`;
      return {
        ...agent,
        profile: { ...agent.profile, avatar: { ...avatar, imageRef, image: null } },
      };
    }
    if (avatar.imageRef) {
      const found = yield* sql<{
        id: string;
      }>`SELECT id FROM workbench_agent_assets WHERE id=${avatar.imageRef}`;
      if (!found.length) return yield* failure("invalid_import");
    }
    return agent;
  });
  interface ThreadAgentIndexEntry {
    readonly agentId: string | null;
    readonly archived: boolean;
    readonly blockedToolGroups: ReadonlyArray<AgentToolGroup>;
    readonly isPrimary: boolean;
  }
  interface AgentListCache {
    readonly all: ReadonlyArray<WorkspaceAgent>;
    readonly byId: ReadonlyMap<string, WorkspaceAgent>;
  }

  let cacheGeneration = 0;
  let listCache: AgentListCache | null = null;
  let threadIndexCache: ReadonlyMap<string, ThreadAgentIndexEntry> | null = null;

  const invalidateCache = () => {
    listCache = null;
    threadIndexCache = null;
    cacheGeneration += 1;
  };

  const readFromDb = Effect.fn("AgentWorkspace.read")(function* (id: string) {
    const rows =
      yield* sql<AgentRow>`SELECT revision, document FROM workbench_agents WHERE id=${id}`.pipe(
        Effect.mapError(() => failure("storage")),
      );
    if (!rows[0]) return yield* failure("not_found");
    return yield* decodeRow(rows[0]).pipe(Effect.flatMap(hydrateAvatar));
  });

  const listFromDb = Effect.gen(function* () {
    const rows =
      yield* sql<AgentRow>`SELECT revision, document FROM workbench_agents ORDER BY rowid`.pipe(
        Effect.mapError(() => failure("storage")),
      );
    return yield* Effect.forEach(rows, (row) => decodeRow(row).pipe(Effect.flatMap(hydrateAvatar)));
  });

  const read = (id: string) =>
    Effect.suspend(() => {
      if (listCache !== null) {
        const cached = listCache.byId.get(id);
        return cached === undefined ? Effect.fail(failure("not_found")) : Effect.succeed(cached);
      }
      return readFromDb(id);
    });

  const list = Effect.suspend(() => {
    if (listCache !== null) {
      return Effect.succeed(listCache.all);
    }
    const expectedGeneration = cacheGeneration;
    return listFromDb.pipe(
      Effect.map((agents) => {
        if (cacheGeneration === expectedGeneration) {
          listCache = {
            all: agents,
            byId: new Map(agents.map((agent) => [agent.profile.id, agent] as const)),
          };
        }
        return agents;
      }),
    );
  });

  const loadThreadIndex = Effect.suspend(() => {
    if (threadIndexCache !== null) {
      return Effect.succeed(threadIndexCache);
    }
    const expectedGeneration = cacheGeneration;
    return sql<{
      document: string;
    }>`SELECT document FROM workbench_agents ORDER BY rowid`.pipe(
      Effect.mapError(() => failure("storage")),
      Effect.map((rows) => {
        const index = new Map<string, ThreadAgentIndexEntry>();
        for (const row of rows) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(row.document);
          } catch {
            // Skip malformed JSON documents, matching `WHERE json_valid(document)`.
            continue;
          }
          if (typeof parsed !== "object" || parsed === null) continue;
          const doc = parsed as Record<string, unknown>;
          const profile =
            typeof doc.profile === "object" && doc.profile !== null
              ? (doc.profile as Record<string, unknown>)
              : null;
          const agentId = typeof profile?.id === "string" ? profile.id : null;
          const archived = typeof doc.archivedAt === "string" && doc.archivedAt !== "";
          const blockedToolGroups = Array.isArray(profile?.blockedToolGroups)
            ? profile.blockedToolGroups.filter(isToolGroup)
            : [];
          const primaryThreadId =
            typeof doc.primaryThreadId === "string" && doc.primaryThreadId !== ""
              ? doc.primaryThreadId
              : null;
          if (primaryThreadId !== null) {
            const existing = index.get(primaryThreadId);
            if (!existing?.isPrimary) {
              index.set(primaryThreadId, {
                agentId,
                archived,
                blockedToolGroups,
                isPrimary: true,
              });
            }
          }
          if (Array.isArray(doc.threadIds)) {
            for (const tid of doc.threadIds) {
              if (typeof tid === "string" && tid !== "" && !index.has(tid)) {
                index.set(tid, {
                  agentId,
                  archived,
                  blockedToolGroups,
                  isPrimary: false,
                });
              }
            }
          }
        }
        if (cacheGeneration === expectedGeneration) {
          threadIndexCache = index;
        }
        return index;
      }),
    );
  });

  const blockedToolGroups = Effect.fn("AgentWorkspace.blockedToolGroups")(function* (
    threadId: string,
  ) {
    const index = yield* loadThreadIndex;
    return index.get(threadId)?.blockedToolGroups ?? [];
  });

  const threadAgent = Effect.fn("AgentWorkspace.threadAgent")(function* (threadId: string) {
    const index = yield* loadThreadIndex;
    const found = index.get(threadId);
    if (found === undefined || found.agentId === null) return null;
    return { agentId: found.agentId, archived: found.archived };
  });
  const write = Effect.fn("AgentWorkspace.write")(function* (
    input: SaveInput,
    goalsFrom: "stored" | "input",
  ) {
    const { goals: inputGoals, ...valid } = yield* decodeAgent(input.agent).pipe(
      Effect.mapError(() => failure("invalid_import")),
    );
    let goals = inputGoals;
    let profile = valid.profile;
    if (valid.archive && valid.archive.id !== valid.profile.id)
      return yield* failure("invalid_import");
    if (
      (valid.archive || valid.profile.id.startsWith("grok-bot:")) &&
      valid.recovery.disposition === "ready" &&
      (!valid.recovery.verifiedAt ||
        !valid.recovery.evidence.length ||
        valid.recovery.blockers.length)
    )
      return yield* failure("recovery_required");
    if (input.expectedRevision > 0) {
      const previous = yield* readFromDb(valid.profile.id);
      if (previous.revision !== input.expectedRevision) return yield* failure("conflict");
      if (encodeArchive(previous.archive) !== encodeArchive(valid.archive))
        return yield* failure("invalid_import");
      if (goalsFrom === "stored") goals = previous.goals;
      // A client that predates tool access decodes the profile without the field and sends it
      // back without it. Only an explicit list, even an empty one, changes what is stored.
      if (profile.blockedToolGroups === undefined && previous.profile.blockedToolGroups) {
        profile = { ...profile, blockedToolGroups: previous.profile.blockedToolGroups };
      }
    } else if (goalsFrom === "stored") {
      goals = undefined;
    }
    const next: WorkspaceAgent = {
      ...valid,
      profile,
      ...(goals === undefined ? {} : { goals }),
      revision: input.expectedRevision + 1,
      updatedAt: yield* timestamp,
    };
    invalidateCache();
    const saved = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const others = yield* listFromDb;
          const bindings = new Set([
            ...(next.threadIds ?? []),
            ...(next.primaryThreadId ? [next.primaryThreadId] : []),
          ]);
          if (
            others.some(
              (a) =>
                a.profile.id !== next.profile.id &&
                [a.primaryThreadId, ...(a.threadIds ?? [])].some((id) => id && bindings.has(id)),
            )
          )
            return yield* failure("conflict");
          const stored = yield* persistAvatar(next);
          const rows =
            input.expectedRevision === 0
              ? yield* sql`INSERT INTO workbench_agents (id,revision,document) VALUES (${stored.profile.id},${stored.revision},${encodeAgent(stored)}) ON CONFLICT(id) DO NOTHING RETURNING id`
              : yield* sql`UPDATE workbench_agents SET revision=${stored.revision}, document=${encodeAgent(stored)} WHERE id=${stored.profile.id} AND revision=${input.expectedRevision} RETURNING id`;
          if (rows.length !== 1) return yield* failure("conflict");
          return stored;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))),
        Effect.ensuring(Effect.sync(invalidateCache)),
      );
    return yield* hydrateAvatar(saved);
  });
  const save = (input: SaveInput) => write(input, "stored");
  const saveGoals = (input: SaveInput) => write(input, "input");
  const importAgents = Effect.fn("AgentWorkspace.import")(function* (input: ImportInput) {
    const importPayload = encodeImport(input);
    if (Buffer.byteLength(importPayload, "utf8") > 10 * 1024 * 1024)
      return yield* failure("invalid_import");
    const fingerprint = NodeCrypto.createHash("sha256").update(importPayload).digest("hex");
    invalidateCache();
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* sql<{
            fingerprint: string;
            receipt: string;
          }>`SELECT fingerprint,receipt FROM workbench_agent_imports WHERE id=${input.receiptId}`;
          if (existing[0]) {
            if (existing[0].fingerprint !== fingerprint) return yield* failure("conflict");
            return yield* decodeReceipt(existing[0].receipt).pipe(
              Effect.mapError(() => failure("storage")),
            );
          }
          if (new Set(input.agents.map((a) => a.profile.id)).size !== input.agents.length)
            return yield* failure("invalid_import");
          let added = 0,
            enriched = 0;
          for (const incoming of input.agents) {
            if (incoming.archive && incoming.archive.id !== incoming.profile.id)
              return yield* failure("invalid_import");
            const rows =
              yield* sql<AgentRow>`SELECT revision, document FROM workbench_agents WHERE id=${incoming.profile.id}`;
            const previous = rows[0] ? yield* decodeRow(rows[0]) : null;
            const bindings = incoming.threadIds ?? [];
            const allAgents = yield* list;
            if (
              allAgents.some(
                (a) =>
                  a.profile.id !== incoming.profile.id &&
                  [a.primaryThreadId, ...(a.threadIds ?? [])].some(
                    (id) => id && bindings.includes(id),
                  ),
              )
            )
              return yield* failure("conflict");
            const archive = incoming.archive
              ? {
                  ...incoming.archive,
                  messages: [
                    ...new Map(
                      [...(previous?.archive?.messages ?? []), ...incoming.archive.messages].map(
                        (m) => [m.id, m],
                      ),
                    ).values(),
                  ].sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0)),
                }
              : (previous?.archive ?? null);
            if (archive && archive.messages.length > 5000) return yield* failure("invalid_import");
            const hasNewHistory =
              previous &&
              archive &&
              archive.messages.some(
                (m) =>
                  !(previous.archive?.messages ?? []).some(
                    (old) =>
                      old.id === m.id &&
                      old.text === m.text &&
                      old.role === m.role &&
                      old.timestampMs === m.timestampMs,
                  ),
              );
            const recovery = hasNewHistory
              ? {
                  ...previous.recovery,
                  disposition: "blocked" as const,
                  verifiedAt: null,
                  blockers: [
                    ...previous.recovery.blockers
                      .filter(
                        (b) =>
                          b !==
                          "New source history was recovered. Reconcile it with current work before continuing.",
                      )
                      .slice(0, 99),
                    "New source history was recovered. Reconcile it with current work before continuing.",
                  ],
                }
              : previous?.recovery;
            const agent: WorkspaceAgent = {
              profile: previous
                ? {
                    ...previous.profile,
                    ...(!previous.profile.avatar && incoming.profile.avatar
                      ? { avatar: incoming.profile.avatar }
                      : {}),
                  }
                : incoming.profile,
              archive,
              revision: (previous?.revision ?? 0) + 1,
              recovery: recovery ?? {
                disposition:
                  archive || incoming.profile.id.startsWith("grok-bot:") ? "blocked" : "ready",
                summary:
                  archive || incoming.profile.id.startsWith("grok-bot:")
                    ? (incoming.recoveryDraft?.summary ??
                      "Imported local cache. Active work has not been verified.")
                    : "New Workbench agent.",
                blockers:
                  archive || incoming.profile.id.startsWith("grok-bot:")
                    ? [
                        ...(incoming.recoveryDraft?.blockers ?? []),
                        "Verify latest source conversation, files, tools, and running routines before resuming.",
                      ]
                    : [],
                verifiedAt: null,
                evidence: incoming.recoveryDraft?.evidence ?? [],
              },
              memories: previous?.memories ?? [],
              // Goals are server-local: an import neither brings goals in nor drops this server's.
              ...(previous?.goals === undefined ? {} : { goals: previous.goals }),
              threadIds: [
                ...new Set([...(previous?.threadIds ?? []), ...(incoming.threadIds ?? [])]),
              ],
              routineOwnershipVerified: hasNewHistory
                ? false
                : (previous?.routineOwnershipVerified ?? false),
              archivedAt: previous?.archivedAt ?? null,
              primaryThreadId: previous?.primaryThreadId ?? incoming.threadIds?.[0] ?? null,
              updatedAt: yield* timestamp,
            };
            const stored = yield* persistAvatar(agent);
            yield* sql`INSERT INTO workbench_agents (id,revision,document) VALUES (${stored.profile.id},${stored.revision},${encodeAgent(stored)}) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,document=excluded.document`;
            if (previous) enriched++;
            else added++;
          }
          const receipt = {
            receiptId: input.receiptId,
            added,
            enriched,
            importedAt: yield* timestamp,
          };
          yield* sql`INSERT INTO workbench_agent_imports (id,fingerprint,payload,receipt) VALUES (${input.receiptId},${fingerprint},${encodeImport(input)},${encodeReceipt(receipt)})`;
          return receipt;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))),
        Effect.ensuring(Effect.sync(invalidateCache)),
      );
  });
  const attachWorker = (
    agentId: string,
    threadId: string,
  ): Effect.Effect<ReadonlyArray<string>, AgentWorkspaceError> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const owner = yield* threadAgent(threadId);
          if (owner !== null && owner.agentId !== agentId) return yield* failure("conflict");
          const agent = yield* readFromDb(agentId);
          if (agent.threadIds?.includes(threadId)) return [] as ReadonlyArray<string>;
          const { threadIds, evictedThreadIds } = partitionWorkerThread(
            agent.threadIds ?? [],
            agent.primaryThreadId,
            threadId,
          );
          yield* write(
            {
              agent: { ...agent, threadIds },
              expectedRevision: agent.revision,
            },
            "stored",
          );
          return evictedThreadIds;
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))));

  const prepare = Effect.fn("AgentWorkspace.prepare")(function* (
    input: typeof AgentContinuationInput.Type,
  ) {
    return prepareAgentContinuation(yield* read(input.id), input.maxCharacters);
  });
  const enrichMessage = Effect.fn("AgentWorkspace.enrichMessage")(function* (input: {
    commandId: string;
    threadId: string;
    text: string;
    scheduled: boolean;
    acceptedReplay?: boolean;
  }) {
    const fingerprint = NodeCrypto.createHash("sha256")
      .update(input.threadId + "\n" + input.text + "\n" + String(input.scheduled))
      .digest("hex");
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const prior = yield* sql<{
            fingerprint: string;
            text: string;
          }>`SELECT fingerprint,text FROM workbench_agent_contexts WHERE command_id=${input.commandId}`;
          if (prior[0]) {
            if (prior[0].fingerprint !== fingerprint) return yield* failure("conflict");
            // Only the orchestrator may attest that this command already has an accepted receipt.
            if (input.acceptedReplay) return prior[0].text;
          }
          const candidates = yield* list;
          const agent = candidates.find(
            (a) => a.primaryThreadId === input.threadId || a.threadIds?.includes(input.threadId),
          );
          if (!agent) {
            if (prior[0]) return yield* failure("recovery_required");
            return input.text;
          }
          if (agent.archivedAt) return yield* failure("recovery_required");
          if (
            (agent.archive || agent.profile.id.startsWith("grok-bot:")) &&
            (agent.recovery.disposition !== "ready" || agent.recovery.blockers.length)
          )
            return yield* failure("recovery_required");
          if (
            input.scheduled &&
            (agent.archive || agent.profile.id.startsWith("grok-bot:")) &&
            !agent.routineOwnershipVerified
          )
            return yield* failure("recovery_required");
          // An interrupted attempt may have context but no accepted command. Current
          // recovery and ownership must still authorize that pending retry.
          if (prior[0]) return prior[0].text;
          const context = prepareAgentContinuation(agent, 24000);
          let directorDirectChatPrompt = "";
          if (
            !input.scheduled &&
            agent.primaryThreadId === input.threadId &&
            !isDirectorPlannerThread(input.threadId) &&
            !isDirectorWorkerThread(input.threadId)
          ) {
            const directorRows = yield* sql<{ director_agent_id: string | null }>`
              SELECT director_agent_id FROM director_board WHERE id = 1
            `.pipe(
              Effect.orElseSucceed(
                () => [] as ReadonlyArray<{ readonly director_agent_id: string | null }>,
              ),
            );
            if (directorRows[0]?.director_agent_id === agent.profile.id) {
              directorDirectChatPrompt = [
                "",
                "Interactive Chief-of-Staff Chat Mode:",
                "- This is the owner's direct interactive chat with you. Automated board planning runs separately on your background planner thread so this conversation stays fast and responsive.",
                "- Answer direct questions, status checks, investigations, and quick edits immediately in chat using board_status, item_inspect, checkin_list, rule_list, kb_search, and codebase tools — do NOT force outcome_add ticket creation for questions or quick things you can resolve right here.",
                "- Only call outcome_add when Owner asks for multi-step or delegated team work that genuinely belongs on the board.",
                "- For board hygiene and triage, inspect items with item_inspect, answer non-hard-stop worker questions with item_answer, close obsolete/duplicate queued or non-hard-stop items with item_close (with a clear note), and audit/dismiss resolved check-ins with checkin_list/checkin_dismiss. Ironclad hard stops (client sends, purchases, secrets, deletes, pricing, approved client wording) always go to Owner via item_escalate_to_owner with a clear recommendation.",
              ].join("\n");
            }
          }
          const request = input.text.replace(
            /^<workbench-agent>[\s\S]*?<\/workbench-agent>\s*/,
            "",
          );
          const text = `<workbench-agent>\n${context.context}${directorDirectChatPrompt}\n</workbench-agent>\n\n${request}`;
          yield* sql`INSERT INTO workbench_agent_contexts (command_id,fingerprint,text) VALUES (${input.commandId},${fingerprint},${text})`;
          return text;
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))));
  });
  const changed = yield* PubSub.sliding<void>(1);
  const notify = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.tap(() => PubSub.publish(changed, undefined)));
  return AgentWorkspace.of({
    attachWorker: (agentId, threadId) => notify(attachWorker(agentId, threadId)),
    list,
    changes: Stream.fromPubSub(changed),
    blockedToolGroups,
    threadAgent,
    read,
    save: (input) => notify(save(input)),
    saveGoals: (input) => notify(saveGoals(input)),
    importAgents: (input) => notify(importAgents(input)),
    prepare,
    enrichMessage,
  });
});
export const layer = Layer.effect(AgentWorkspace, make);
