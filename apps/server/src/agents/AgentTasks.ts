import {
  AGENT_TASK_REQUEST_DETAIL_MAX,
  AGENT_TASKS_COMPLETED_PAGE,
  AgentTasksError,
  WorkspaceAgent,
  isDirectorWorkerThread,
  type AgentApproval,
  type AgentCheckIn,
  type AgentTaskCompletionInput,
  type AgentTaskCompletionResult,
  type AgentTaskRequest,
  type AgentTasksLiveEvent,
  type AgentTasksLiveInput,
  type DirectorRun,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { toShellApplicationEvent } from "../orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "../persistence/Services/OrchestrationEventStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as AgentApprovals from "./AgentApprovals.ts";
import * as AgentDirector from "./AgentDirector.ts";
import * as AgentGoals from "./AgentGoals.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";
import {
  buildAgentTaskSections,
  nextAgentTasksEvent,
  RUNAWAY_RUNS,
  RUNAWAY_WINDOW_MS,
  type AgentTasksSent,
  type TaskCompletionRecord,
} from "./agentTaskSections.ts";

/**
 * The Agents tab's Tasks list. `live` builds the sections here and streams only what changed;
 * `needsYouCount` is the length of Needs you right now, the number on the phone's app icon;
 * `complete` and `reopen` are the owner's Mark complete and its undo, reachable only from the
 * client's buttons (no agent tool calls them).
 */
export class AgentTasks extends Context.Service<
  AgentTasks,
  {
    readonly live: (
      input: AgentTasksLiveInput,
    ) => Stream.Stream<AgentTasksLiveEvent, AgentTasksError>;
    readonly needsYouCount: Effect.Effect<number, AgentTasksError>;
    readonly complete: (
      input: AgentTaskCompletionInput,
    ) => Effect.Effect<AgentTaskCompletionResult, AgentTasksError>;
    readonly reopen: (
      input: AgentTaskCompletionInput,
    ) => Effect.Effect<AgentTaskCompletionResult, AgentTasksError>;
  }
>()("t3/agents/AgentTasks") {}

/** How long a burst of thread events is gathered before the list is rebuilt once. */
const REBUILD_WINDOW = Duration.millis(200);
/** Time-based rules (snoozes ending, finished work ageing out of Ready) are checked this often. */
const CLOCK_TICK = Duration.minutes(1);
const PENDING_CHECK_IN_LIMIT = 200;
const REQUEST_FILE_LIMIT = 8;
const REQUEST_QUESTION_LIMIT = 10;

const storage = () => new AgentTasksError({ reason: "storage" });
const decodeAgent = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceAgent));

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

type Trigger =
  | { readonly kind: "threads"; readonly threadIds: ReadonlyArray<ThreadId> }
  | { readonly kind: "agents" }
  | { readonly kind: "other" };

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
  const goals = yield* AgentGoals.AgentGoals;
  const director = yield* AgentDirector.AgentDirector;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const workspace = yield* AgentWorkspace.AgentWorkspace;
  const approvalStore = yield* AgentApprovals.AgentApprovals;
  const completionChanges = yield* PubSub.sliding<void>(1);

  // Runs in the window that the thread started itself (no person, schedule or other thread sent
  // the message), for threads that ran lately.
  // Read through the (thread_id, ordinal) index, so only those threads' runs are scanned.
  const loadRunaways = (shells: Iterable<OrchestrationV2ThreadShell>, nowMs: number) => {
    const since = nowMs - RUNAWAY_WINDOW_MS;
    const recent: string[] = [];
    for (const shell of shells) {
      const requested = shell.latestRunRequestedAt;
      if (requested != null && DateTime.toEpochMillis(requested) >= since) recent.push(shell.id);
    }
    if (recent.length === 0) return Effect.succeed(new Map<string, number>());
    return sql<{ readonly thread_id: string; readonly runs: number }>`
      SELECT run.thread_id AS thread_id, COUNT(*) AS runs
      FROM orchestration_v2_projection_runs AS run
      LEFT JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
      WHERE run.thread_id IN ${sql.in(recent)}
        AND run.requested_at >= ${DateTime.formatIso(DateTime.makeUnsafe(since))}
        AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(message.payload_json, '$.senderThreadId') IS NULL
        AND COALESCE(json_extract(message.payload_json, '$.createdBy'), 'system') <> 'user'
      GROUP BY run.thread_id
      HAVING COUNT(*) >= ${RUNAWAY_RUNS}
    `.pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.thread_id, Number(row.runs)]))),
      Effect.mapError(storage),
    );
  };

  const loadCompletions = sql<{
    readonly source_kind: string;
    readonly source_id: string;
    readonly completed_at: string | null;
    readonly reopened_at: string | null;
  }>`SELECT source_kind, source_id, completed_at, reopened_at FROM workbench_task_completions`.pipe(
    Effect.map(
      (rows) =>
        new Map<string, TaskCompletionRecord>(
          rows.map((row) => [
            `${row.source_kind}:${row.source_id}`,
            { completedAt: row.completed_at, reopenedAt: row.reopened_at },
          ]),
        ),
    ),
    Effect.mapError(storage),
  );

  // Every agent with its goals and threads. Avatars are not needed here, so documents are read
  // without loading their images.
  const loadAgents = sql<{ readonly document: string }>`
    SELECT document FROM workbench_agents ORDER BY rowid
  `.pipe(
    Effect.mapError(storage),
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) => Effect.option(decodeAgent(row.document))),
    ),
    Effect.map((agents) => agents.flatMap((agent) => (agent._tag === "Some" ? [agent.value] : []))),
  );

  const loadCheckIns: Effect.Effect<ReadonlyArray<AgentCheckIn>> = goals
    .listCheckIns({ status: "pending", needsOwner: true, limit: PENDING_CHECK_IN_LIMIT })
    .pipe(
      Effect.map((page) => page.checkIns),
      Effect.orElseSucceed(() => []),
    );
  const loadDirector: Effect.Effect<{
    readonly agentId: string | null;
    readonly runs: ReadonlyArray<DirectorRun>;
  }> = director.snapshot.pipe(
    Effect.map((snapshot) => ({ agentId: snapshot.config.agentId, runs: snapshot.runs })),
    Effect.orElseSucceed(() => ({ agentId: null, runs: [] })),
  );
  // Sign-in, spend and secret-use requests wait on the person like a question does.
  const loadApprovals: Effect.Effect<ReadonlyArray<AgentApproval>> = approvalStore.list.pipe(
    Effect.map((result) => result.approvals),
    Effect.orElseSucceed(() => []),
  );

  const loadSchedules: Effect.Effect<ReadonlyArray<ScheduledTask>> = scheduledTasks.list().pipe(
    Effect.map((result) => result.tasks),
    Effect.orElseSucceed(() => []),
  );

  /** What a card needs to answer a pending request in place. Null when the request is gone. */
  const loadRequest = Effect.fn("AgentTasks.loadRequest")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    const pending = shell.pendingRuntimeRequest;
    if (pending === null) return null;
    const records = yield* threads.getThreadRecords(shell.id, ["runtimeRequests", "turnItems"], {
      turnItemTypes: ["approval_request", "user_input_request"],
    });
    const request = records.runtimeRequests.find(
      (candidate) => candidate.id === pending.id && candidate.status === "pending",
    );
    if (request === undefined) return null;
    const capability = request.responseCapability.type;
    const base = {
      id: request.id,
      kind: request.kind,
      createdAt: DateTime.formatIso(request.createdAt),
    };
    if (request.kind === "user_input") {
      const item = records.turnItems.findLast(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      if (item?.type !== "user_input_request") return null;
      return {
        ...base,
        respondable: capability !== "not_resumable",
        detail: null,
        questions: item.questions.slice(0, REQUEST_QUESTION_LIMIT),
      } satisfies AgentTaskRequest;
    }
    const item = records.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
    );
    const approval = item?.type === "approval_request" ? item : undefined;
    // A change approval often has no prompt; the changes it waits on are its summary.
    const files =
      approval && !approval.prompt && request.kind === "file-change" && approval.runId !== null
        ? (yield* threads.getThreadRecords(shell.id, ["turnItems"], {
            turnItemTypes: ["file_change"],
            turnItemRunIds: [approval.runId],
            turnItemStatuses: ["pending", "running", "waiting"],
          })).turnItems.flatMap((change) =>
            change.type === "file_change"
              ? [
                  {
                    name: change.fileName,
                    ...(change.additions === undefined ? {} : { additions: change.additions }),
                    ...(change.deletions === undefined ? {} : { deletions: change.deletions }),
                  },
                ]
              : [],
          )
        : [];
    return {
      ...base,
      // The chat only answers approvals over a live provider session, and so does this card.
      respondable:
        capability === "live" &&
        request.kind !== "dynamic_tool_call" &&
        request.kind !== "auth_refresh",
      detail: approval?.prompt ? clip(approval.prompt, AGENT_TASK_REQUEST_DETAIL_MAX) : null,
      ...(approval?.appName ? { appName: approval.appName } : {}),
      ...(approval?.options ? { options: approval.options } : {}),
      ...(files.length > 0 ? { files: files.slice(0, REQUEST_FILE_LIMIT) } : {}),
      ...(files.length > REQUEST_FILE_LIMIT
        ? { moreFiles: files.length - REQUEST_FILE_LIMIT }
        : {}),
    } satisfies AgentTaskRequest;
  });

  const live: AgentTasks["Service"]["live"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const startSequence = yield* applicationEvents.latestApplicationSequence.pipe(
          Effect.mapError(storage),
        );
        const snapshot = yield* threads
          .getShellSnapshot({ location: "active" })
          .pipe(Effect.mapError(storage));
        const shells = new Map<string, OrchestrationV2ThreadShell>();
        // Every conversation this subscriber has looked up, archived ones included, so a helper
        // whose conversation was archived is not shown again as a helper without one.
        const looked = new Set<string>();
        // Incremental indexes maintained on shell upsert/delete so hot streaming rebuilds do not
        // rescan every active thread in the workspace to find pending requests or subagent children.
        const pendingRequestShellIds = new Set<string>();
        const pendingChildLookups = new Set<string>();
        const recordShell = (threadId: string, shell: OrchestrationV2ThreadShell | null) => {
          looked.add(threadId);
          if (shell === null || shell.deletedAt != null) {
            shells.delete(threadId);
            pendingRequestShellIds.delete(threadId);
            return;
          }
          shells.set(threadId, shell);
          if (shell.pendingRuntimeRequest !== null && shell.archivedAt === null) {
            pendingRequestShellIds.add(threadId);
          } else {
            pendingRequestShellIds.delete(threadId);
          }
          for (const task of shell.pendingBackgroundTasks ?? []) {
            if (task.kind === "subagent" && "childThreadId" in task && task.childThreadId) {
              const childId = task.childThreadId as string;
              if (!looked.has(childId)) pendingChildLookups.add(childId);
            }
          }
        };
        for (const shell of snapshot.threads) {
          looked.add(shell.id);
        }
        for (const shell of snapshot.threads) {
          recordShell(shell.id, shell);
        }
        const requests = new Map<string, AgentTaskRequest>();
        let sources: {
          readonly agents: ReadonlyArray<WorkspaceAgent>;
          readonly checkIns: ReadonlyArray<AgentCheckIn>;
          readonly director: {
            readonly agentId: string | null;
            readonly runs: ReadonlyArray<DirectorRun>;
          };
          readonly schedules: ReadonlyArray<ScheduledTask>;
          readonly completions: ReadonlyMap<string, TaskCompletionRecord>;
          readonly approvals: ReadonlyArray<AgentApproval>;
          readonly runaways: ReadonlyMap<string, number>;
        } | null = null;
        const sent = yield* Ref.make<AgentTasksSent | null>(null);
        const completedLimit = input.completedLimit ?? AGENT_TASKS_COMPLETED_PAGE;

        const lookUp = (threadIds: Iterable<string>) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              threads.getThreadShell(threadId as ThreadId).pipe(
                Effect.map((shell) => {
                  recordShell(threadId, shell);
                }),
                Effect.orElseSucceed(() => undefined),
              ),
            { concurrency: 8, discard: true },
          );

        const refreshRequests = (changed: ReadonlySet<string>) =>
          Effect.gen(function* () {
            const wanted = new Set<string>();
            for (const threadId of pendingRequestShellIds) {
              const shell = shells.get(threadId);
              if (shell === undefined) continue;
              const pending = shell.pendingRuntimeRequest;
              if (pending === null || shell.archivedAt !== null) continue;
              wanted.add(pending.id);
              // A change on the thread can end the session that could answer it; read it again.
              if (requests.has(pending.id) && !changed.has(shell.id)) continue;
              const loaded = yield* loadRequest(shell).pipe(Effect.orElseSucceed(() => null));
              if (loaded !== null) requests.set(pending.id, loaded);
              else requests.delete(pending.id);
            }
            for (const id of requests.keys()) if (!wanted.has(id)) requests.delete(id);
          });

        const rebuild = (triggers: ReadonlyArray<Trigger>) =>
          Effect.gen(function* () {
            const changed = new Set<string>();
            for (const trigger of triggers) {
              if (trigger.kind === "threads") {
                for (const threadId of trigger.threadIds) changed.add(threadId);
              }
            }
            let unseen = false;
            for (const threadId of changed) {
              if (!looked.has(threadId)) {
                unseen = true;
                break;
              }
            }
            if (changed.size > 0) {
              yield* lookUp(changed);
            }
            // Helpers name their own conversation; look up any newly discovered ones not yet seen.
            if (pendingChildLookups.size > 0) {
              const unseenChildren: string[] = [];
              for (const childId of pendingChildLookups) {
                if (!looked.has(childId)) unseenChildren.push(childId);
              }
              pendingChildLookups.clear();
              if (unseenChildren.length > 0) {
                yield* lookUp(unseenChildren);
              }
            }
            yield* refreshRequests(changed);
            // Thread events come in bursts while agents stream, so the other sources are read
            // again only when they can have changed: their own feeds, the clock, an agent save,
            // a conversation this list has not seen, or a Director worker's events.
            const full = sources === null || triggers.some((trigger) => trigger.kind === "other");
            const agentsMoved = triggers.some((trigger) => trigger.kind === "agents") || unseen;
            const directorMoved = [...changed].some(isDirectorWorkerThread);
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            if (full) {
              const [agents, checkIns, director, schedules, completions, approvals, runaways] =
                yield* Effect.all(
                  [
                    loadAgents,
                    loadCheckIns,
                    loadDirector,
                    loadSchedules,
                    loadCompletions,
                    loadApprovals,
                    // Read with the other feeds, at least once a minute, not on every event.
                    loadRunaways(shells.values(), nowMs),
                  ],
                  { concurrency: "unbounded" },
                );
              sources = {
                agents,
                checkIns,
                director,
                schedules,
                completions,
                approvals,
                runaways,
              };
            } else if (sources !== null && (agentsMoved || directorMoved)) {
              const [agents, director] = yield* Effect.all(
                [agentsMoved ? loadAgents : Effect.succeed(sources.agents), loadDirector],
                { concurrency: "unbounded" },
              );
              sources = { ...sources, agents, director };
            }
            const current = sources!;
            const built = buildAgentTaskSections({
              threads: [...shells.values()],
              agents: current.agents,
              ...(input.assignments ? { assignments: input.assignments } : {}),
              directorAgentId: current.director.agentId,
              checkIns: current.checkIns,
              directorRuns: current.director.runs,
              scheduledTasks: current.schedules,
              completions: current.completions,
              approvals: current.approvals,
              requests,
              runaways: current.runaways,
              nowMs,
            });
            const next = nextAgentTasksEvent(
              yield* Ref.get(sent),
              built,
              completedLimit,
              input.sections,
            );
            if (next === null) return null;
            yield* Ref.set(sent, next.sent);
            return next.event;
          });

        const other: Trigger = { kind: "other" };
        // Every feed is attached when the stream starts and the first build waits for the first
        // batch, so a change landing between the snapshot above and that build is not missed.
        // The feeds that send their current state first just add one more trigger to that batch.
        const triggers = Stream.mergeAll(
          [
            Stream.make(other),
            applicationEvents
              .streamProjectedApplicationEvents({
                afterSequence: startSequence,
                project: toShellApplicationEvent,
              })
              .pipe(
                Stream.filter((event) => !("aggregateKind" in event)),
                Stream.map((event): Trigger => ({
                  kind: "threads",
                  threadIds: "aggregateKind" in event ? [] : [event.event.threadId],
                })),
                Stream.mapError(storage),
              ),
            Stream.fromPubSub(completionChanges).pipe(Stream.map(() => other)),
            workspace.changes.pipe(Stream.map((): Trigger => ({ kind: "agents" }))),
            goals.subscribeCheckIns({ status: "pending" }).pipe(
              Stream.map(() => other),
              Stream.orElseSucceed(() => other),
            ),
            scheduledTasks.subscribeList().pipe(
              Stream.map(() => other),
              Stream.orElseSucceed(() => other),
            ),
            approvalStore.subscribe.pipe(
              Stream.map(() => other),
              Stream.orElseSucceed(() => other),
            ),
            Stream.tick(CLOCK_TICK).pipe(
              Stream.drop(1),
              Stream.map(() => other),
            ),
          ],
          { concurrency: "unbounded" },
        );
        return triggers.pipe(
          Stream.groupedWithin(512, REBUILD_WINDOW),
          Stream.mapEffect((batch) => rebuild(Array.from(batch))),
          Stream.filter((event): event is AgentTasksLiveEvent => event !== null),
        );
      }),
    );

  const record = Effect.fn("AgentTasks.record")(function* (
    input: AgentTaskCompletionInput,
    action: "complete" | "reopen",
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* (
      action === "complete"
        ? sql<{ readonly completed_at: string | null; readonly reopened_at: string | null }>`
          INSERT INTO workbench_task_completions (source_kind, source_id, completed_at)
          VALUES (${input.kind}, ${input.id}, ${now})
          ON CONFLICT (source_kind, source_id) DO UPDATE SET completed_at = excluded.completed_at
          RETURNING completed_at, reopened_at
        `
        : sql<{ readonly completed_at: string | null; readonly reopened_at: string | null }>`
          INSERT INTO workbench_task_completions (source_kind, source_id, reopened_at)
          VALUES (${input.kind}, ${input.id}, ${now})
          ON CONFLICT (source_kind, source_id) DO UPDATE SET reopened_at = excluded.reopened_at
          RETURNING completed_at, reopened_at
        `
    ).pipe(Effect.mapError(storage));
    yield* PubSub.publish(completionChanges, undefined);
    const row = rows[0];
    return {
      kind: input.kind,
      id: input.id,
      completedAt: row?.completed_at ?? null,
      reopenedAt: row?.reopened_at ?? null,
    } satisfies AgentTaskCompletionResult;
  });

  // The first event of a fresh list is its full state, built the same way the clients see it.
  const needsYouCount = live({ sections: ["needs-you"], completedLimit: 1 }).pipe(
    Stream.runHead,
    Effect.map(
      Option.match({ onNone: () => 0, onSome: (first) => first.order["needs-you"].length }),
    ),
  );

  return AgentTasks.of({
    live,
    needsYouCount,
    complete: (input) => record(input, "complete"),
    reopen: (input) => record(input, "reopen"),
  });
});

export const layer = Layer.effect(AgentTasks, make);
