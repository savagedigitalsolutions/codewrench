import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import {
  ProjectId,
  ServerSettingsError,
  ScheduledTaskId,
  ThreadId,
  ProviderInstanceId,
  type ScheduledTask,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as AgentDirector from "./AgentDirector.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";

const time = "2026-10-23T09:00:00.000Z";
const agent: WorkspaceAgent = {
  profile: {
    id: "director",
    name: "Director",
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: null,
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId: null,
  archivedAt: null,
  updatedAt: time,
};
const task = (id: string): ScheduledTask => ({
  id: ScheduledTaskId.make(id),
  title: id,
  prompt: "Handle verified correspondence",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("owner"),
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "server",
  createdAt: time,
  updatedAt: time,
  nextRunAt: time,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
});
const base = Layer.mergeAll(
  AgentWorkspace.layer,
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: () => Effect.succeed(null),
    getThreadRecords: () => Effect.succeed({ messages: [], runs: [] } as never),
  }),
).pipe(Layer.provideMerge(SqlitePersistenceMemory));
const layer = AgentDirector.layer.pipe(Layer.provideMerge(base));
const seed = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(time));
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent, expectedRevision: 0 });
  const sql = yield* SqlClient.SqlClient;
  for (const id of ["inbox", "delivery"]) {
    yield* sql`INSERT INTO scheduled_tasks (task_id,title,prompt,enabled,schedule_json,project_id,thread_id,workspace_strategy_json,model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,updated_at,next_run_at,last_run_status,run_count)
      VALUES (${id},${id},'Verified work',1,'{"type":"interval","everyMs":60000}','project','owner','{"type":"root"}','{"instanceId":"codex","model":"gpt-6-astra"}','full-access','default','user','server',${time},${time},${time},'never',0)`;
  }
  const director = yield* AgentDirector.AgentDirector;
  const initial = yield* director.snapshot;
  const configured = yield* director.configure({
    expectedRevision: initial.revision,
    config: { ...initial.config, enabled: true, agentId: "director", maxRunsPerDay: 2 },
  });
  const first = yield* director.adopt({
    expectedRevision: configured.revision,
    taskId: ScheduledTaskId.make("inbox"),
    paused: false,
  });
  yield* director.adopt({
    expectedRevision: first.revision,
    taskId: ScheduledTaskId.make("delivery"),
    paused: false,
  });
  return director;
});
it.effect(
  "adopts in place, serializes claims across responsibilities, and retains uncertain outcomes",
  () =>
    Effect.gen(function* () {
      const director = yield* seed;
      const results = yield* Effect.all(
        [director.claim(task("inbox")), director.claim(task("delivery"))],
        { concurrency: 2 },
      );
      assert.equal(results.filter((r) => r.run !== null).length, 1);
      const receipt = results.find((r) => r.run)?.run;
      assert.isDefined(receipt);
      yield* director.finish(receipt!.id, "uncertain", null, "Transport lost after send");
      assert.isNull((yield* director.claim(task("delivery"))).run);
      assert.equal((yield* director.active)?.status, "uncertain");
      yield* director.reconcile({
        id: receipt!.id,
        note: "Verified provider history: nothing was sent",
      });
      yield* TestClock.adjust(1);
      assert.isNotNull((yield* director.claim(task("delivery"))).run);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM scheduled_tasks`;
      assert.equal(rows[0]?.n, 2);
      const snapshot = yield* director.snapshot;
      assert.equal(snapshot.responsibilities.length, 2);
      assert.equal(snapshot.runs.length, 2);
      assert.include(
        snapshot.runs.find((r) => r.id === receipt!.id)?.detail ?? "",
        "Owner reconciled",
      );
    }).pipe(Effect.provide(layer)),
);
it.effect(
  "global pause, project exclusion and responsibility pause never fall back to legacy delivery",
  () =>
    Effect.gen(function* () {
      const director = yield* seed;
      let current = yield* director.snapshot;
      current = yield* director.configure({
        expectedRevision: current.revision,
        config: { ...current.config, enabled: false },
      });
      assert.deepEqual(yield* director.claim(task("inbox")), {
        managed: true,
        run: null,
        agentId: "director",
      });
      current = yield* director.configure({
        expectedRevision: current.revision,
        config: {
          ...current.config,
          enabled: true,
          excludedProjectIds: [ProjectId.make("project")],
        },
      });
      assert.isNull((yield* director.claim(task("inbox"))).run);
      current = yield* director.configure({
        expectedRevision: current.revision,
        config: { ...current.config, excludedProjectIds: [] },
      });
      current = yield* director.adopt({
        expectedRevision: current.revision,
        taskId: ScheduledTaskId.make("inbox"),
        paused: true,
      });
      assert.isNull((yield* director.claim(task("inbox"))).run);
      yield* director.adopt({
        expectedRevision: current.revision,
        taskId: ScheduledTaskId.make("inbox"),
        paused: false,
      });
      assert.isNotNull((yield* director.claim(task("inbox"))).run);
      assert.equal((yield* director.claim(task("unmanaged"))).managed, false);
    }).pipe(Effect.provide(layer)),
);
it.effect("daily limit survives completion and resets only on a new UTC day", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    for (let i = 0; i < 2; i++) {
      yield* TestClock.adjust(1);
      const receipt = (yield* director.claim(task("inbox"))).run!;
      yield* director.finish(receipt.id, "completed", `run:${i}`, "Provider completed");
    }
    assert.isNull((yield* director.claim(task("inbox"))).run);
    yield* TestClock.adjust(86_400_000);
    assert.isNotNull((yield* director.claim(task("inbox"))).run);
  }).pipe(Effect.provide(layer)),
);
it.effect("stale settings cannot overwrite a newer pause and adoption keeps the same worker", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const before = yield* director.snapshot;
    const after = yield* director.adopt({
      expectedRevision: before.revision,
      taskId: ScheduledTaskId.make("inbox"),
      paused: true,
    });
    assert.equal(
      before.responsibilities[0]?.workerThreadId,
      after.responsibilities[0]?.workerThreadId,
    );
    const error = yield* director
      .configure({ expectedRevision: before.revision, config: before.config })
      .pipe(Effect.flip);
    assert.equal(error.reason, "conflict");
    assert.equal((yield* director.snapshot).responsibilities[0]?.paused, true);
  }).pipe(Effect.provide(layer)),
);
it.effect(
  "reports retain evidence, pause only the responsibility needing a decision, and reject other workers",
  () =>
    Effect.gen(function* () {
      const director = yield* seed;
      const receipt = (yield* director.claim(task("inbox"))).run!;
      const report = {
        state: "owner_decision" as const,
        summary: "Choose whether to approve the refund",
        evidence: [
          {
            source: "provider:message:123",
            observedAt: time,
            detail: "Customer requested a refund",
          },
        ],
      };
      assert.equal(
        (yield* director.report("different-worker", report).pipe(Effect.flip)).reason,
        "conflict",
      );
      yield* director.report(receipt.workerThreadId, report);
      yield* director.finish(receipt.id, "completed", "run:report", "Provider completed");
      const snapshot = yield* director.snapshot;
      assert.deepEqual(snapshot.runs[0]?.report, report);
      assert.equal(snapshot.responsibilities.find((r) => r.taskId === "inbox")?.paused, true);
      assert.equal(snapshot.responsibilities.find((r) => r.taskId === "delivery")?.paused, false);
      assert.isNull((yield* director.claim(task("inbox"))).run);
    }).pipe(Effect.provide(layer)),
);
it.effect("a fresh service instance retains the active claim instead of executing again", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const receipt = (yield* director.claim(task("inbox"))).run!;
    const restarted = yield* AgentDirector.AgentDirector.pipe(Effect.provide(AgentDirector.layer));
    assert.equal((yield* restarted.active)?.id, receipt.id);
    assert.isNull((yield* restarted.claim(task("delivery"))).run);
  }).pipe(Effect.provide(layer)),
);
it.effect("migration refuses an in-flight legacy dispatch", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM agent_director_responsibilities WHERE task_id='inbox'`;
    // The scheduler's unmanaged claim reserves the legacy row before it sends.
    assert.equal((yield* director.claim(task("inbox"))).managed, false);
    const state = yield* director.snapshot;
    const error = yield* director
      .adopt({
        expectedRevision: state.revision,
        taskId: ScheduledTaskId.make("inbox"),
        paused: false,
      })
      .pipe(Effect.flip);
    assert.equal(error.reason, "active_run");
  }).pipe(Effect.provide(layer)),
);
it.effect("releasing ownership preserves receipts and leaves the original schedule disabled", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const state = yield* director.snapshot;
    yield* director.adopt({
      expectedRevision: state.revision,
      taskId: ScheduledTaskId.make("inbox"),
      paused: true,
      release: true,
    });
    assert.equal(yield* director.managed("inbox"), false);
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      enabled: number;
      next_run_at: string | null;
    }>`SELECT enabled,next_run_at FROM scheduled_tasks WHERE task_id='inbox'`;
    assert.equal(rows[0]?.enabled, 0);
    assert.isNull(rows[0]?.next_run_at);
  }).pipe(Effect.provide(layer)),
);
it.effect("unavailable evidence backs off instead of repeatedly checking the same outage", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const receipt = (yield* director.claim(task("inbox"))).run!;
    yield* director.report(receipt.workerThreadId, {
      state: "unavailable",
      summary: "Inbox provider is unavailable",
      evidence: [],
    });
    yield* director.finish(
      receipt.id,
      "completed",
      "run:outage",
      "Provider completed with unavailable evidence",
    );
    assert.isNull((yield* director.claim(task("inbox"))).run);
    assert.equal(
      (yield* director.snapshot).responsibilities[0]?.nextCheckAt,
      "2026-10-23T09:05:00.000Z",
    );
    yield* TestClock.adjust("5 minutes");
    assert.isNotNull((yield* director.claim(task("inbox"))).run);
  }).pipe(Effect.provide(layer)),
);
it.effect("an external-action uncertainty cannot be overwritten by a late dispatch receipt", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const receipt = (yield* director.claim(task("inbox"))).run!;
    yield* director.report(receipt.workerThreadId, {
      state: "uncertain",
      summary: "Email transport timed out after submission",
      evidence: [
        {
          source: "send-ledger:123",
          observedAt: time,
          detail: "No accepted provider message id yet",
        },
      ],
    });
    yield* director.finish(receipt.id, "dispatched", "run:uncertain", "Provider accepted the turn");
    assert.equal((yield* director.active)?.status, "uncertain");
    assert.isNull((yield* director.claim(task("delivery"))).run);
    assert.equal((yield* director.snapshot).responsibilities[0]?.paused, true);
  }).pipe(Effect.provide(layer)),
);
it.effect("release cannot disable a schedule that the director does not own", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM agent_director_responsibilities WHERE task_id='inbox'`;
    const state = yield* director.snapshot;
    assert.equal(
      (yield* director
        .adopt({
          expectedRevision: state.revision,
          taskId: ScheduledTaskId.make("inbox"),
          paused: true,
          release: true,
        })
        .pipe(Effect.flip)).reason,
      "invalid_task",
    );
    assert.equal(
      (yield* sql<{
        enabled: number;
      }>`SELECT enabled FROM scheduled_tasks WHERE task_id='inbox'`)[0]?.enabled,
      1,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["not-json", '{"state":"resolved"}'])(
  "returns a storage error for malformed persisted report %s",
  (storedReport) =>
    Effect.gen(function* () {
      const director = yield* seed;
      const receipt = (yield* director.claim(task("inbox"))).run!;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agent_director_runs SET report=${storedReport} WHERE id=${receipt.id}`;
      assert.equal((yield* director.snapshot.pipe(Effect.flip)).reason, "storage");
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["not-json", "null", '{"type":"unknown"}'])(
  "rejects malformed stored workspace strategy %s without changing ownership",
  (strategy) =>
    Effect.gen(function* () {
      const director = yield* seed;
      const before = yield* director.snapshot;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE scheduled_tasks SET workspace_strategy_json=${strategy} WHERE task_id='inbox'`;
      const error = yield* director
        .adopt({
          expectedRevision: before.revision,
          taskId: ScheduledTaskId.make("inbox"),
          paused: true,
        })
        .pipe(Effect.flip);
      assert.equal(error.reason, "invalid_task");
      assert.deepEqual(yield* director.snapshot, before);
    }).pipe(Effect.provide(layer)),
);

it.effect("retry timing crosses midnight in UTC using the controlled clock", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    yield* TestClock.setTime(Date.parse("2026-10-23T23:58:00.000Z"));
    const receipt = (yield* director.claim(task("inbox"))).run!;
    assert.equal(receipt.createdAt, "2026-10-23T23:58:00.000Z");
    yield* director.report(receipt.workerThreadId, {
      state: "unavailable",
      summary: "Provider unavailable",
      evidence: [],
    });
    yield* director.finish(receipt.id, "completed", null, "Unavailable");
    assert.equal(
      (yield* director.snapshot).responsibilities[0]?.nextCheckAt,
      "2026-10-24T00:03:00.000Z",
    );
    yield* TestClock.adjust("4 minutes");
    assert.isNull((yield* director.claim(task("inbox"))).run);
    yield* TestClock.adjust("1 minute");
    assert.isNotNull((yield* director.claim(task("inbox"))).run);
  }).pipe(Effect.provide(layer)),
);

const rolloutLayer = layer.pipe(Layer.provideMerge(ServerSettingsService.layerTest()));

it.effect("Director 2.0 holds legacy admission, drains uncertain work, and supports rollback", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const settings = yield* ServerSettingsService;
    const receipt = (yield* director.claim(task("inbox"))).run!;
    yield* settings.updateSettings({
      director2: { ...(yield* settings.getSettings).director2, enabled: true, shadow: true },
    });
    yield* director.report(receipt.workerThreadId, {
      state: "uncertain",
      summary: "Provider disconnected after an external action",
      evidence: [],
    });
    yield* director.finish(receipt.id, "uncertain", null, "Connection lost");
    yield* director.reconcile({ id: receipt.id, note: "Verified no external action occurred" });
    const before = yield* director.snapshot;
    assert.equal(before.runs[0]?.status, "completed");
    assert.deepEqual(yield* director.claim(task("delivery")), {
      managed: true,
      run: null,
      agentId: "director",
    });
    yield* settings.updateSettings({
      director2: { ...(yield* settings.getSettings).director2, shadow: false },
    });
    assert.isNull((yield* director.claim(task("delivery"))).run);
    assert.deepEqual(yield* director.snapshot, before);
    // Unadopted schedules remain ordinary schedules, even while Director 2.0 is enabled.
    assert.equal((yield* director.claim(task("plain"))).managed, false);
    yield* settings.updateSettings({
      director2: { ...(yield* settings.getSettings).director2, enabled: false, shadow: true },
    });
    assert.isNotNull((yield* director.claim(task("delivery"))).run);
  }).pipe(Effect.provide(rolloutLayer)),
);

it.effect(
  "a settings read failure refuses legacy admission without losing ownership or history",
  () =>
    Effect.gen(function* () {
      const director = yield* seed;
      const before = yield* director.snapshot;
      const error = yield* director.claim(task("delivery")).pipe(Effect.flip);
      assert.equal(error.reason, "storage");
      assert.equal(yield* director.managed("delivery"), true);
      assert.deepEqual(yield* director.snapshot, before);
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.mock(ServerSettingsService)({
              getSettings: Effect.fail(
                new ServerSettingsError({ settingsPath: "test", operation: "read-file" }),
              ),
            }),
          ),
        ),
      ),
    ),
);

it.effect("the scheduler refuses manual legacy runs without advancing the schedule", () =>
  Effect.gen(function* () {
    const director = yield* seed;
    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({
      director2: { ...(yield* settings.getSettings).director2, enabled: true },
    });
    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
          ),
        ),
      ),
    );
    const scheduler = Context.get(context, ScheduledTaskService.ScheduledTaskService);
    const before = yield* scheduler.list();
    const result = yield* scheduler.runNow({ id: task("delivery").id }).pipe(Effect.result);
    assert.equal(result._tag, "Failure");
    assert.deepEqual(yield* scheduler.list(), before);
    assert.equal((yield* director.snapshot).runs.length, 0);
  }).pipe(Effect.scoped, Effect.provide(rolloutLayer)),
);
