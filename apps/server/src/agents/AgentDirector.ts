import * as NodeCrypto from "node:crypto";
import {
  DirectorConfig,
  DirectorReport,
  DirectorError,
  DirectorRun,
  ThreadId,
  type DirectorAdoptInput,
  type DirectorConfigureInput,
  type DirectorSnapshot,
  type DirectorReconcileInput,
  ScheduledTask,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export class AgentDirector extends Context.Service<
  AgentDirector,
  {
    readonly reconcile: (
      input: typeof DirectorReconcileInput.Type,
    ) => Effect.Effect<DirectorSnapshot, DirectorError>;
    readonly report: (
      threadId: string,
      report: DirectorReport,
    ) => Effect.Effect<DirectorRun, DirectorError>;
    readonly snapshot: Effect.Effect<DirectorSnapshot, DirectorError>;
    readonly configure: (
      input: typeof DirectorConfigureInput.Type,
    ) => Effect.Effect<DirectorSnapshot, DirectorError>;
    readonly adopt: (
      input: typeof DirectorAdoptInput.Type,
    ) => Effect.Effect<DirectorSnapshot, DirectorError>;
    readonly managed: (taskId: string) => Effect.Effect<boolean, DirectorError>;
    readonly claim: (task: ScheduledTask) => Effect.Effect<
      {
        readonly managed: boolean;
        readonly run: DirectorRun | null;
        readonly agentId: string | null;
      },
      DirectorError
    >;
    readonly finish: (
      id: string,
      status: DirectorRun["status"],
      runId: string | null,
      detail: string | null,
    ) => Effect.Effect<void, DirectorError>;
    readonly active: Effect.Effect<DirectorRun | null, DirectorError>;
  }
>()("t3/agents/AgentDirector") {}
const failure = (reason: DirectorError["reason"]) => new DirectorError({ reason });
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(DirectorConfig));
const decodeRun = Schema.decodeUnknownEffect(DirectorRun);
const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(DirectorReport));
const encodeConfig = Schema.encodeEffect(Schema.fromJsonString(DirectorConfig));
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(DirectorReport));
const decodeWorkspaceStrategy = Schema.decodeEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Standalone legacy tools can omit settings; the server always supplies them.
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const runs = (activeOnly: boolean) =>
    sql`
    SELECT id, task_id AS taskId, worker_thread_id AS workerThreadId, message_id AS messageId,
      run_id AS runId, status, created_at AS createdAt, detail, report FROM agent_director_runs
    ${activeOnly ? sql`WHERE status IN ('claimed', 'dispatched', 'uncertain')` : sql``}
    ORDER BY created_at DESC, rowid DESC LIMIT 50
  `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(rows, (row) =>
          Effect.gen(function* () {
            const report = row.report === null ? null : yield* decodeReport(row.report);
            return yield* decodeRun({ ...row, report });
          }),
        ),
      ),
      Effect.mapError(() => failure("storage")),
    );
  const state = Effect.gen(function* () {
    const rows = yield* sql<{
      revision: number;
      config: string;
    }>`SELECT revision, config FROM agent_director WHERE id=1`;
    if (!rows[0]) return yield* failure("storage");
    return {
      revision: rows[0].revision,
      config: yield* decodeConfig(rows[0].config).pipe(Effect.mapError(() => failure("storage"))),
    };
  }).pipe(Effect.mapError(() => failure("storage")));
  const snapshot = Effect.gen(function* () {
    const current = yield* state;
    const rows = yield* sql<{
      task_id: ScheduledTask["id"];
      worker_thread_id: string;
      paused: number;
      retry_after: string | null;
    }>`SELECT * FROM agent_director_responsibilities ORDER BY rowid`;
    return {
      ...current,
      responsibilities: rows.map((r) => ({
        taskId: r.task_id,
        workerThreadId: ThreadId.make(r.worker_thread_id),
        paused: r.paused === 1,
        nextCheckAt: r.retry_after,
      })),
      runs: yield* runs(false),
    };
  }).pipe(Effect.mapError(() => failure("storage")));
  const validAgent = (id: string | null) =>
    Effect.gen(function* () {
      if (id === null) return yield* failure("invalid_agent");
      const agent = yield* agents.read(id).pipe(Effect.mapError(() => failure("invalid_agent")));
      if (
        agent.archivedAt ||
        agent.recovery.disposition !== "ready" ||
        agent.recovery.blockers.length
      )
        return yield* failure("invalid_agent");
      return agent;
    });
  const configure = (input: typeof DirectorConfigureInput.Type) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* state;
          if (current.revision !== input.expectedRevision) return yield* failure("conflict");
          if (
            input.config.enabled ||
            (input.config.agentId !== null && input.config.agentId !== current.config.agentId)
          )
            yield* validAgent(input.config.agentId);
          if (
            current.config.agentId !== input.config.agentId &&
            ((yield* runs(true)).length ||
              (yield* sql`SELECT task_id FROM agent_director_responsibilities LIMIT 1`).length)
          )
            return yield* failure("active_run");
          const config = yield* encodeConfig(input.config).pipe(
            Effect.mapError(() => failure("storage")),
          );
          yield* sql`UPDATE agent_director SET revision=revision+1, config=${config} WHERE id=1`;
          return yield* snapshot;
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))));
  const adopt = (input: typeof DirectorAdoptInput.Type) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* state;
          if (current.revision !== input.expectedRevision) return yield* failure("conflict");
          if (input.release === true) {
            const owned =
              yield* sql`SELECT task_id FROM agent_director_responsibilities WHERE task_id=${input.taskId}`;
            if (!owned.length) return yield* failure("invalid_task");
            if ((yield* runs(true)).some((run) => run.taskId === input.taskId))
              return yield* failure("active_run");
            yield* sql`UPDATE scheduled_tasks SET enabled=0,next_run_at=NULL WHERE task_id=${input.taskId}`;
            yield* sql`DELETE FROM agent_director_responsibilities WHERE task_id=${input.taskId}`;
            yield* sql`UPDATE agent_director SET revision=revision+1 WHERE id=1`;
            return yield* snapshot;
          }
          const tasks = yield* sql<{
            thread_id: string | null;
            last_run_status: string;
            workspace_strategy_json: string;
          }>`SELECT thread_id,last_run_status,workspace_strategy_json FROM scheduled_tasks WHERE task_id=${input.taskId}`;
          const task = tasks[0];
          if (!task) return yield* failure("invalid_task");
          const strategy = yield* decodeWorkspaceStrategy(task.workspace_strategy_json).pipe(
            Effect.mapError(() => failure("invalid_task")),
          );
          if (strategy.type !== "root") return yield* failure("invalid_task");
          const existing =
            yield* sql`SELECT task_id FROM agent_director_responsibilities WHERE task_id=${input.taskId}`;
          if (!input.paused || !existing.length) yield* validAgent(current.config.agentId);
          if (!existing.length) {
            if (task.last_run_status === "running") return yield* failure("active_run");
            if (task.thread_id !== null) {
              const records = yield* threads
                .getThreadRecords(ThreadId.make(task.thread_id), ["messages", "runs"])
                .pipe(Effect.mapError(() => failure("invalid_task")));
              const ids = new Set(
                records.messages
                  .filter((m) => m.scheduledTaskId === input.taskId)
                  .map((m) => m.runId),
              );
              if (
                records.runs.some(
                  (r) =>
                    ids.has(r.id) &&
                    (r.status === "queued" || ThreadManagementService.isActiveRun(r)),
                )
              )
                return yield* failure("active_run");
            }
          }
          const worker = `director-worker:${NodeCrypto.createHash("sha256").update(`${current.config.agentId}:${input.taskId}`).digest("hex")}`;
          yield* sql`INSERT INTO agent_director_responsibilities (task_id,worker_thread_id,paused) VALUES (${input.taskId},${worker},${input.paused ? 1 : 0}) ON CONFLICT(task_id) DO UPDATE SET paused=excluded.paused, retry_after=NULL, failures=0`;
          yield* sql`UPDATE agent_director SET revision=revision+1 WHERE id=1`;
          return yield* snapshot;
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))));
  const active = runs(true).pipe(Effect.map((rows) => rows[0] ?? null));
  const managed = (taskId: string) =>
    sql`SELECT task_id FROM agent_director_responsibilities WHERE task_id=${taskId}`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(() => failure("storage")),
    );
  const claim = (task: ScheduledTask) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const row = (yield* sql<{
            worker_thread_id: string;
            paused: number;
            retry_after: string | null;
          }>`SELECT * FROM agent_director_responsibilities WHERE task_id=${task.id}`)[0];
          if (!row) {
            // Fence migration against a legacy dispatch, in the same transaction as ownership lookup.
            yield* sql`UPDATE scheduled_tasks SET last_run_status='running' WHERE task_id=${task.id}`;
            return { managed: false, run: null, agentId: null };
          }
          const { config } = yield* state;
          const held = { managed: true, run: null, agentId: config.agentId };
          // Retain ownership so held work never falls through to plain schedule delivery.
          // Shadow alone observes the legacy scheduler; enabled retires new legacy admission,
          // even when the new kernel is paused or shadowing. Rollback leaves all rows intact.
          if (settings._tag === "Some") {
            const current = yield* settings.value.getSettings.pipe(
              Effect.mapError(() => failure("storage")),
            );
            if (current.director2.enabled) return held;
          }
          if (
            !config.enabled ||
            row.paused ||
            task.workspaceStrategy.type !== "root" ||
            config.excludedProjectIds.includes(task.projectId)
          )
            return held;
          yield* validAgent(config.agentId);
          if ((yield* active) !== null) return held;
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          if (row.retry_after !== null && row.retry_after > createdAt) return held;
          const dayStart = `${createdAt.slice(0, 10)}T00:00:00.000Z`;
          const count = yield* sql<{
            n: number;
          }>`SELECT COUNT(*) AS n FROM agent_director_runs WHERE created_at >= ${dayStart}`;
          if ((count[0]?.n ?? 0) >= config.maxRunsPerDay) return held;
          const id = `director:${task.id}:${NodeCrypto.randomUUID()}`;
          const run: DirectorRun = {
            id,
            taskId: task.id,
            workerThreadId: ThreadId.make(row.worker_thread_id),
            messageId: `${id}:message`,
            runId: null,
            status: "claimed",
            createdAt,
            detail: null,
          };
          yield* sql`INSERT INTO agent_director_runs (id,task_id,worker_thread_id,message_id,status,created_at) VALUES (${id},${task.id},${row.worker_thread_id},${run.messageId},'claimed',${createdAt})`;
          return { managed: true, run, agentId: config.agentId };
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))));
  const finish = (
    id: string,
    status: DirectorRun["status"],
    runId: string | null,
    detail: string | null,
  ) =>
    sql`UPDATE agent_director_runs SET status=CASE WHEN ${status} = 'dispatched' AND json_extract(report, '$.state') = 'uncertain' THEN 'uncertain' ELSE ${status} END, run_id=${runId}, detail=${detail} WHERE id=${id} AND status <> 'completed'`.pipe(
      Effect.asVoid,
      Effect.mapError(() => failure("storage")),
    );
  const report = (threadId: string, report: DirectorReport) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const receipt = yield* active;
          if (!receipt || receipt.workerThreadId !== threadId) return yield* failure("conflict");
          const encodedReport = yield* encodeReport(report).pipe(
            Effect.mapError(() => failure("storage")),
          );
          yield* sql`UPDATE agent_director_runs SET report=${encodedReport} WHERE id=${receipt.id}`;
          if (report.state === "unavailable") {
            const rows = yield* sql<{
              failures: number;
            }>`SELECT failures FROM agent_director_responsibilities WHERE task_id=${receipt.taskId}`;
            const failures = Math.min((rows[0]?.failures ?? 0) + 1, 5);
            const retryAt = DateTime.formatIso(
              DateTime.add(yield* DateTime.now, { minutes: Math.min(60, 5 * 2 ** (failures - 1)) }),
            );
            yield* sql`UPDATE agent_director_responsibilities SET failures=${failures}, retry_after=${retryAt} WHERE task_id=${receipt.taskId}`;
          } else {
            yield* sql`UPDATE agent_director_responsibilities SET failures=0,retry_after=NULL WHERE task_id=${receipt.taskId}`;
          }
          if (report.state === "uncertain")
            yield* sql`UPDATE agent_director_runs SET status='uncertain' WHERE id=${receipt.id}`;
          if (report.state === "owner_decision" || report.state === "uncertain") {
            yield* sql`UPDATE agent_director_responsibilities SET paused=1 WHERE task_id=${receipt.taskId}`;
            yield* sql`UPDATE agent_director SET revision=revision+1 WHERE id=1`;
          }
          return {
            ...receipt,
            report,
            status: report.state === "uncertain" ? ("uncertain" as const) : receipt.status,
          };
        }),
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.fail(failure("storage"))));
  const reconcile = (input: typeof DirectorReconcileInput.Type) =>
    Effect.gen(function* () {
      const receipt = yield* active;
      if (
        !receipt ||
        receipt.id !== input.id ||
        receipt.status !== "uncertain" ||
        !input.note.trim()
      )
        return yield* failure("conflict");
      const shell = yield* threads
        .getThreadShell(receipt.workerThreadId)
        .pipe(Effect.mapError(() => failure("storage")));
      if (shell?.activeRunId) return yield* failure("active_run");
      if (shell) {
        const records = yield* threads
          .getThreadRecords(receipt.workerThreadId, ["runs"])
          .pipe(Effect.mapError(() => failure("storage")));
        if (
          records.runs.some((r) => r.status === "queued" || ThreadManagementService.isActiveRun(r))
        )
          return yield* failure("active_run");
      }
      yield* finish(
        receipt.id,
        "completed",
        receipt.runId,
        `Owner reconciled: ${input.note.trim()}`,
      );
      return yield* snapshot;
    });
  return AgentDirector.of({
    snapshot,
    configure,
    adopt,
    claim,
    finish,
    active,
    reconcile,
    report,
    managed,
  });
});
export const layer = Layer.effect(AgentDirector, make);
