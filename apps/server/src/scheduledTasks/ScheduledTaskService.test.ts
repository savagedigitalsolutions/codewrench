import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type OrgModelGuide,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskError,
  RunId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as SqlError from "effect/unstable/sql/SqlError";

import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ModelGuide from "../director/ModelGuide.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

import { harness, input, now as dispatchTime } from "./ScheduledTaskService.testHarness.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      // Ids that cannot decode as ScheduledTaskId — empty, whitespace-only,
      // and NULL (SQLite's TEXT primary key admits it).
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      // An unparseable next_run_at sorts before every real timestamp, so it
      // passes the due filter and would defect the poll if not skipped.
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map(({ task }) => task.id),
      ["due-earlier", "due-now"],
    );
    // Corrupt rows sort between the healthy due rows; each is skipped with a
    // warning instead of stopping the poll.
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    // The typed diagnostic carries a taskId only when the stored id itself
    // decodes; the corrupt-id rows are still skipped, not fatal.
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "blocks unknown restart outcomes and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      // An interval that decodes but overflows the representable DateTime
      // range must not defect recovery or the poll.
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        // A due row with an unparseable next_run_at must not defect the poll
        // before the healthy due tasks run.
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      // it.effect freezes the clock; pin it just past the seeded due time so
      // the poll sees the rows as due.
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      // Runs are dispatched serially, so the fourth dispatch can only happen
      // after the first three runs' completions were recorded — a drain
      // receipt for the poll fiber, never a sleep. The fourth launch is held
      // open so its in-flight state is observed deterministically.
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(AgentWorkspace.AgentWorkspace)({
                  threadAgent: () => Effect.succeed(null),
                  list: Effect.succeed([]),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      Effect.andThen((n) =>
                        n === 4
                          ? Deferred.succeed(lastDispatched, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseLast)),
                            )
                          : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          // The poll loop delays before its first pass, so the frozen test
          // clock must advance once to trigger it.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          // The fourth dispatch implies the first three completions landed;
          // markRunning commits before dispatch, so due-third is 'running'.
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 9);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "blocked");
      assert.isNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "running");
      assert.equal(byId.get(null)?.last_run_status, "running");
      assert.equal(byId.get("stuck-huge")?.last_run_status, "blocked");
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "running");
        assert.isTrue(row?.last_run_error?.includes("receipt unavailable") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "treats a next_run_at corrupted before the dispatch re-read as not due instead of defecting the poll",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      // Equal next_run_at means dispatch order follows task_id order.
      for (const row of [
        { id: "run-a", next: now, status: "never" },
        { id: "run-b-victim", next: now, status: "never" },
        { id: "run-c", next: now, status: "never" },
        { id: "run-d", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                Layer.mock(AgentWorkspace.AgentWorkspace)({
                  threadAgent: () => Effect.succeed(null),
                  list: Effect.succeed([]),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      // A concurrent writer (the CLI shares the SQLite file)
                      // corrupts the next row between the poll read and its
                      // dispatch re-read. Serial dispatch makes the
                      // interleaving deterministic.
                      Effect.andThen((n) =>
                        n === 1
                          ? sql`UPDATE scheduled_tasks
                                SET next_run_at = ''
                                WHERE task_id = 'run-b-victim'`.pipe(Effect.asVoid, Effect.orDie)
                          : n === 3
                            ? Deferred.succeed(lastDispatched, undefined).pipe(
                                Effect.andThen(Deferred.await(releaseLast)),
                              )
                            : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          yield* TestClock.adjust("6 seconds");
          // The third dispatch (run-d) can only happen after the victim's
          // re-read was handled — a receipt that the poll fiber survived.
          yield* Deferred.await(lastDispatched);
          assert.equal(yield* Ref.get(dispatched), 3);
          const rows = yield* sql<{
            task_id: string;
            last_run_status: string;
            next_run_at: string | null;
            run_count: number;
          }>`SELECT task_id, last_run_status, next_run_at, run_count
             FROM scheduled_tasks ORDER BY task_id`;
          const byId = new Map(rows.map((row) => [row.task_id, row]));
          const victim = byId.get("run-b-victim");
          assert.equal(victim?.last_run_status, "never");
          assert.equal(victim?.run_count, 0);
          assert.equal(victim?.next_run_at, "");
          for (const id of ["run-a", "run-c"]) {
            const row = byId.get(id);
            assert.equal(row?.last_run_status, "running");
            assert.equal(row?.run_count, 1);
          }
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

const stopScheduledRun = (itemType: string, status = "cancelled", forServerRestart = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'turn-item:provider:codex:native-item:workspace-preparation%3A' || run_id,
        thread_id, run_id, 0, 'command_execution', 'completed', ${dispatchTime}, '{}'
      FROM orchestration_v2_projection_runs WHERE status = 'running'`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'item:' || run_id, thread_id, run_id, 1, ${itemType}, 'completed', ${dispatchTime},
        json_object('forServerRestart', ${forServerRestart ? 1 : 0})
      FROM orchestration_v2_projection_runs WHERE status = 'running'`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status},
      completed_at = ${dispatchTime} WHERE status = 'running'`;
  });

it.effect("a pre-tool cancelled run retries once due and resumes its cadence on success", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(dispatchTime));
    const h = yield* harness;
    yield* h.service.upsert(input);
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    yield* stopScheduledRun("handoff");
    yield* h.poll;
    const [waiting] = (yield* h.service.list()).tasks;
    assert.isTrue(waiting!.enabled);
    assert.equal(waiting!.lastRunStatus, "waiting");
    assert.equal(waiting!.nextRunAt, "2026-10-26T11:01:00.000Z");
    yield* TestClock.adjust("59 seconds");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 1);
    yield* TestClock.adjust("1 second");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 2);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE status = 'running'`;
    yield* h.poll;
    const [done] = (yield* h.service.list()).tasks;
    assert.equal(done!.lastRunStatus, "succeeded");
    assert.equal(done!.execution?.retryCount, 0);
    assert.equal(done!.nextRunAt, "2026-10-26T12:01:00.000Z");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("server interruptions get two bounded retries before returning to normal cadence", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(dispatchTime));
    const h = yield* harness;
    yield* h.service.upsert(input);
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    for (const delay of ["1 minute", "2 minutes"] as const) {
      yield* stopScheduledRun("run_interrupt_request", "interrupted", true);
      yield* h.poll;
      yield* TestClock.adjust(delay);
      yield* h.poll;
    }
    yield* stopScheduledRun("handoff");
    yield* h.poll;
    const [task] = (yield* h.service.list()).tasks;
    assert.equal(yield* Ref.get(h.dispatches), 3);
    assert.isTrue(task!.enabled);
    assert.equal(task!.execution?.retryCount, 0);
    assert.equal(task!.nextRunAt, "2026-10-26T12:03:00.000Z");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each(["dynamic_tool", "assistant_message", "run_interrupt_request"])(
  "a cancelled scheduled run with %s still blocks for reconciliation",
  (itemType) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(dispatchTime));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* TestClock.adjust("1 hour");
      yield* h.poll;
      yield* stopScheduledRun(itemType);
      yield* h.poll;
      const restarted = yield* harness;
      yield* restarted.poll;
      const [task] = (yield* restarted.service.list()).tasks;
      assert.isFalse(task!.enabled);
      assert.equal(task!.lastRunStatus, "blocked");
      assert.isNull(task!.nextRunAt);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "startup repairs a legacy pre-tool cancelled scheduled slot and preserves a manual pause",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(dispatchTime));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* TestClock.adjust("1 hour");
      yield* h.poll;
      yield* stopScheduledRun("notification");
      const reason =
        "Run failed or dispatch outcome is uncertain. Reconcile history, permissions, and external actions before resuming.";
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL, last_run_status = 'blocked',
      last_run_error = ${reason}, execution_json = json_set(execution_json, '$.failureClass', 'unknown',
      '$.messageId', NULL, '$.reason', ${reason})`;
      const restarted = yield* harness;
      yield* restarted.poll;
      const [task] = (yield* restarted.service.list()).tasks;
      assert.isTrue(task!.enabled);
      assert.equal(task!.execution?.retryCount, 1);
      assert.equal(task!.nextRunAt, "2026-10-26T11:01:00.000Z");
      yield* restarted.service.setEnabled({ id: task!.id, enabled: false });
      const paused = yield* harness;
      yield* TestClock.adjust("2 minutes");
      yield* paused.poll;
      assert.isFalse((yield* paused.service.list()).tasks[0]!.enabled);
      assert.equal(yield* Ref.get(paused.dispatches), 0);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a sweep stopped three times in one slot counts that slot as failed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(dispatchTime));
    const h = yield* harness;
    yield* h.service.upsert({ ...input, jobKind: "sweep" });
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    for (const delay of ["1 minute", "2 minutes"] as const) {
      yield* stopScheduledRun("run_interrupt_request", "interrupted", true);
      yield* h.poll;
      yield* TestClock.adjust(delay);
      yield* h.poll;
    }
    yield* stopScheduledRun("handoff");
    yield* h.poll;
    const [task] = (yield* h.service.list()).tasks;
    assert.equal(yield* Ref.get(h.dispatches), 3);
    assert.equal(task!.lastRunStatus, "failed");
    assert.isTrue(task!.enabled);
    assert.equal(task!.execution?.failedSlots, 1);
    assert.equal(task!.execution?.retryCount, 0);
    assert.equal(task!.nextRunAt, "2026-10-26T12:03:00.000Z");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const privateLaneWeeklyHarness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const beforeNextScheduledTaskUpdate = yield* Ref.make<Effect.Effect<void> | null>(null);
  const interceptedSql = new Proxy(sql, {
    apply(target, thisArg, argArray) {
      const statement = Reflect.apply(target, thisArg, argArray);
      const strings = argArray[0];
      if (Array.isArray(strings) && strings.join("").includes("UPDATE scheduled_tasks")) {
        const updateStatement = statement as Effect.Effect<
          ReadonlyArray<unknown>,
          SqlError.SqlError
        >;
        return Effect.gen(function* () {
          const hook = yield* Ref.getAndSet(beforeNextScheduledTaskUpdate, null);
          if (hook !== null) {
            yield* hook;
          }
          return yield* updateStatement;
        });
      }
      return statement;
    },
  });
  const poll = yield* Ref.make(Effect.void);
  const localAvailable = yield* Ref.make(false);
  const admitted = yield* Ref.make<ReadonlyArray<string>>([]);
  const dispatched = yield* Ref.make<ReadonlyArray<string>>([]);
  const nextThread = yield* Ref.make(0);

  const localSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("local"),
    model: "qwen4-35b-a3b-think",
  };
  const cloudSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
  };
  const guide: OrgModelGuide = {
    version: 1,
    accounts: {
      local: { name: "Local" },
      claudeAgent: { name: "Claude 1" },
      codex: { name: "ChatGPT" },
    },
    models: {
      "qwen4-35b-a3b-think": "Qwen4 Think",
      "claude-opus-5-5": "Claude Opus",
      "gpt-6.2-astra": "GPT-6.2 Astra",
    },
    jobs: {
      sweep: {
        instanceId: "local",
        model: "qwen4-35b-a3b-think",
        fallback: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        why: "Sweep runs locally.",
      },
      planning: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
        why: "Planning prefers Claude.",
      },
      build: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
        why: "Build prefers Claude.",
      },
      copy: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
        why: "Copy prefers Claude.",
      },
      research: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
        why: "Research prefers Claude.",
      },
      review: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
        why: "Review prefers Claude.",
      },
    },
  };
  const makeProvider = (instanceId: string, driver: string, models: ReadonlyArray<string>) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  });
  const providers = [
    makeProvider("local", "claudeAgent", ["qwen4-35b-a3b-think"]),
    makeProvider("claudeAgent", "claudeAgent", ["claude-opus-5-5"]),
    makeProvider("codex", "codex", ["gpt-6.2-astra"]),
  ];

  const context = yield* Layer.build(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient, interceptedSql),
          NodeCrypto.layer,
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [localSelection.instanceId]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  environment: [
                    {
                      name: "ANTHROPIC_BASE_URL",
                      value: "http://127.0.0.1:8080",
                      sensitive: false,
                    },
                  ],
                },
              },
            }),
          }),
          Layer.mock(AgentWorkspace.AgentWorkspace)({
            threadAgent: () => Effect.succeed(null),
            list: Effect.succeed([
              {
                profile: {
                  id: "org:finance-admin",
                  modelSelection: localSelection,
                },
                goals: [{ id: "org:finance-admin", status: "active" }],
              },
            ] as never),
            attachWorker: () => Effect.succeed([]),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers as never),
          }),
          Layer.succeed(ModelGuide.ModelGuide, {
            current: Effect.succeed(guide),
            set: () => Effect.void,
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
            sendToThread: (request) =>
              Effect.gen(function* () {
                const n = yield* Ref.updateAndGet(nextThread, (count) => count + 1);
                const selection = request.modelSelection!;
                yield* Ref.update(dispatched, (all) => [
                  ...all,
                  `${selection.instanceId}:${selection.model}`,
                ]);
                const runId = `run:${request.messageId}`;
                const at = DateTime.formatIso(yield* DateTime.now);
                yield* sql`INSERT INTO orchestration_v2_projection_messages
                  (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
                  VALUES (${request.messageId}, ${request.threadId}, ${runId}, NULL, 'user', 0, ${at}, ${at},
                    json_object('scheduledTaskId', ${request.scheduledTaskId}))`;
                yield* sql`INSERT INTO orchestration_v2_projection_runs
                  (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
                  VALUES (${runId}, ${request.threadId}, ${n}, 'claudeAgent', NULL, 'running', ${at}, NULL,
                    json_object('providerInstanceId', ${selection.instanceId}))`;
                return { run: { id: runId } } as never;
              }).pipe(Effect.orDie),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (request) =>
              Effect.gen(function* () {
                const n = yield* Ref.updateAndGet(nextThread, (count) => count + 1);
                const threadId = ThreadId.make(`finance-thread-${n}`);
                if (!request.prepareOnly) {
                  yield* Ref.update(dispatched, (all) => [
                    ...all,
                    `${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                  ]);
                  const message = request.initialMessage!;
                  const runId = `run:${message.messageId}`;
                  const at = DateTime.formatIso(yield* DateTime.now);
                  yield* sql`INSERT INTO orchestration_v2_projection_messages
                    (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
                    VALUES (${message.messageId}, ${threadId}, ${runId}, NULL, 'user', 0, ${at}, ${at},
                      json_object('scheduledTaskId', ${message.scheduledTaskId}))`;
                  yield* sql`INSERT INTO orchestration_v2_projection_runs
                    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
                    VALUES (${runId}, ${threadId}, ${n}, 'claudeAgent', NULL, 'running', ${at}, NULL,
                      json_object('providerInstanceId', ${request.modelSelection.instanceId}))`;
                }
                return { threadId } as never;
              }).pipe(Effect.orDie),
          }),
          Layer.mock(RoutingService.RoutingService)({
            scheduledRunAccount: () =>
              Effect.succeed({ selection: cloudSelection, reason: "cloud fallback" }),
            admitTurn: (req) =>
              Effect.gen(function* () {
                yield* Ref.update(admitted, (all) => [...all, `${req.instanceId}:${req.model}`]);
                if (req.instanceId === "local" && !(yield* Ref.get(localAvailable))) {
                  return {
                    title: "Local model unavailable",
                    failureClass: "provider_error" as const,
                    code: "local_unavailable",
                    resetAt: null,
                    message: "local / qwen4-35b-a3b-think is transiently unavailable.",
                  };
                }
                return null;
              }),
          }),
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, effect: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const env = yield* Effect.context<R>();
                yield* Ref.set(poll, effect.pipe(Effect.provideContext(env), Effect.orDie));
              }),
            open: Effect.void,
          }),
        ),
      ),
    ),
  );

  const weeklySlotIso = "2026-12-21T10:15:00.000Z";
  const slotParts = DateTime.toParts(
    DateTime.setZone(DateTime.makeUnsafe(weeklySlotIso), DateTime.zoneMakeLocal()),
  );
  const weeklyTask: ScheduledTaskUpsertInput = {
    id: ScheduledTaskId.make("agent-goal:org:finance-admin"),
    title: "Weekly Finance and Admin Review",
    prompt: "Run weekly finance review",
    projectId: ProjectId.make("project:finance"),
    threadId: null,
    enabled: true,
    schedule: {
      type: "fixed_time",
      timeOfDay: `${String(slotParts.hour).padStart(2, "0")}:${String(slotParts.minute).padStart(2, "0")}`,
      weekdays: [slotParts.weekDay],
    },
    workspaceStrategy: { type: "root" },
    modelSelection: cloudSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  };

  return {
    service: Context.get(context, ScheduledTaskService.ScheduledTaskService),
    poll: Ref.get(poll).pipe(Effect.flatten),
    beforeNextScheduledTaskUpdate,
    localAvailable,
    admitted,
    dispatched,
    weeklyTask,
    weeklySlotIso,
    nextWeekSlotIso: "2026-12-28T10:15:00.000Z",
    completeRunningRuns: Effect.gen(function* () {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${at}
        WHERE status = 'running'`;
    }),
  };
});

it.effect(
  "a weekly private-lane wake waiting for local retries before next week and runs strictly locally on recovery",
  () =>
    Effect.gen(function* () {
      // Create the schedule 15 minutes before the Monday 10:15 weekly slot.
      yield* TestClock.setTime(Date.parse("2026-12-21T10:00:00.000Z"));
      const h = yield* privateLaneWeeklyHarness;
      const created = (yield* h.service.upsert(h.weeklyTask)).task;
      assert.equal(created.nextRunAt, h.weeklySlotIso);

      // Wake at the Monday 10:15 slot while local is unavailable and cloud accounts are healthy.
      yield* TestClock.setTime(Date.parse(h.weeklySlotIso));
      yield* h.poll;

      const waiting = (yield* h.service.list()).tasks[0]!;
      assert.equal(waiting.lastRunStatus, "waiting");
      assert.equal(waiting.execution?.failureClass, "validation_error");
      assert.equal(waiting.execution?.retryCount, 1);
      assert.equal(waiting.execution?.nextEligibleAt, "2026-12-21T10:20:00.000Z");
      assert.equal(waiting.nextRunAt, "2026-12-21T10:20:00.000Z");
      assert.notEqual(waiting.nextRunAt, h.nextWeekSlotIso);
      assert.equal(waiting.runCount, 0);
      assert.deepEqual(yield* Ref.get(h.dispatched), []);
      assert.deepEqual(yield* Ref.get(h.admitted), ["local:qwen4-35b-a3b-think"]);

      // A poll before nextEligibleAt does not re-attempt or dispatch.
      yield* TestClock.adjust("4 minutes");
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.dispatched), []);
      assert.deepEqual(yield* Ref.get(h.admitted), ["local:qwen4-35b-a3b-think"]);

      // Local recovers and the server polls 20 minutes after the 10:20 retry (past the 10-minute
      // fixed-time missed-run grace window): the parked retry is NOT skipped to next week.
      yield* Ref.set(h.localAvailable, true);
      yield* TestClock.setTime(Date.parse("2026-12-21T10:40:00.000Z"));
      yield* h.poll;

      const running = (yield* h.service.list()).tasks[0]!;
      assert.equal(running.lastRunStatus, "running");
      assert.equal(running.runCount, 1);
      assert.isNull(running.lastRunError);
      assert.equal(running.execution?.retryCount, 0);
      assert.isNull(running.execution?.nextEligibleAt);
      assert.isNull(running.execution?.reason);
      assert.isNull(running.execution?.failureClass);
      assert.deepEqual(yield* Ref.get(h.dispatched), ["local:qwen4-35b-a3b-think"]);
      assert.deepEqual(yield* Ref.get(h.admitted), [
        "local:qwen4-35b-a3b-think",
        "local:qwen4-35b-a3b-think",
      ]);

      // Completing the recovered wake advances normally to next week's slot.
      yield* h.completeRunningRuns;
      yield* h.poll;
      const done = (yield* h.service.list()).tasks[0]!;
      assert.equal(done.lastRunStatus, "succeeded");
      assert.equal(done.nextRunAt, h.nextWeekSlotIso);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "repeated private-lane local unavailability respects bounded backoff and caps at the next regular slot without cloud fallback",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-21T10:00:00.000Z"));
      const h = yield* privateLaneWeeklyHarness;
      yield* h.service.upsert(h.weeklyTask);

      // Attempt 1 (10:15) -> +5m (10:20)
      yield* TestClock.setTime(Date.parse("2026-12-21T10:15:00.000Z"));
      yield* h.poll;
      let task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.execution?.retryCount, 1);
      assert.equal(task.execution?.nextEligibleAt, "2026-12-21T10:20:00.000Z");
      assert.equal(task.nextRunAt, "2026-12-21T10:20:00.000Z");

      // Repeated polls inside the backoff window do not tight-loop.
      yield* TestClock.setTime(Date.parse("2026-12-21T10:16:00.000Z"));
      yield* h.poll;
      yield* TestClock.setTime(Date.parse("2026-12-21T10:19:00.000Z"));
      yield* h.poll;
      assert.equal((yield* Ref.get(h.admitted)).length, 1);

      // Attempt 2 (10:20) -> +15m (10:35)
      yield* TestClock.setTime(Date.parse("2026-12-21T10:20:00.000Z"));
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.execution?.retryCount, 2);
      assert.equal(task.execution?.nextEligibleAt, "2026-12-21T10:35:00.000Z");
      assert.equal(task.nextRunAt, "2026-12-21T10:35:00.000Z");

      // Attempt 3 (10:35) -> +60m (11:35)
      yield* TestClock.setTime(Date.parse("2026-12-21T10:35:00.000Z"));
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.execution?.retryCount, 3);
      assert.equal(task.execution?.nextEligibleAt, "2026-12-21T11:35:00.000Z");
      assert.equal(task.nextRunAt, "2026-12-21T11:35:00.000Z");

      // Mid-backoff poll does not re-check before 11:35.
      yield* TestClock.setTime(Date.parse("2026-12-21T11:05:00.000Z"));
      yield* h.poll;
      assert.equal((yield* Ref.get(h.admitted)).length, 3);

      // Attempt 4 (11:35) -> stays capped at +60m (12:35)
      yield* TestClock.setTime(Date.parse("2026-12-21T11:35:00.000Z"));
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.execution?.retryCount, 4);
      assert.equal(task.execution?.nextEligibleAt, "2026-12-21T12:35:00.000Z");
      assert.equal(task.nextRunAt, "2026-12-21T12:35:00.000Z");

      // When a retry fires 25 minutes before next week's slot, the 60m backoff caps at
      // next week's regular slot instead of overshooting it.
      yield* TestClock.setTime(Date.parse("2026-12-28T09:50:00.000Z"));
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.execution?.retryCount, 5);
      assert.equal(task.execution?.nextEligibleAt, h.nextWeekSlotIso);
      assert.equal(task.nextRunAt, h.nextWeekSlotIso);

      // Zero cloud fallbacks occurred across all retries.
      assert.deepEqual(yield* Ref.get(h.dispatched), []);
      const attempts = yield* Ref.get(h.admitted);
      assert.equal(attempts.length, 5);
      assert.isTrue(attempts.every((entry) => entry === "local:qwen4-35b-a3b-think"));

      // Once local recovers at the capped slot, it runs cleanly on local and resets wait state.
      yield* Ref.set(h.localAvailable, true);
      yield* TestClock.setTime(Date.parse(h.nextWeekSlotIso));
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "running");
      assert.equal(task.execution?.retryCount, 0);
      assert.isNull(task.execution?.nextEligibleAt);
      assert.isNull(task.execution?.reason);
      assert.deepEqual(yield* Ref.get(h.dispatched), ["local:qwen4-35b-a3b-think"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each([
  ["at a later timestamp", 1_000],
  ["within the same millisecond", 0],
] as const)(
  "enabling a disabled private-local-wait task does not clobber a concurrently claimed manual run (%s)",
  ([_label, claimDelayMs]) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-21T10:00:00.000Z"));
      const h = yield* privateLaneWeeklyHarness;
      yield* h.service.upsert(h.weeklyTask);

      // Park the weekly private-lane task in a private-local-wait state, then disable it.
      yield* TestClock.setTime(Date.parse(h.weeklySlotIso));
      yield* h.poll;
      const disabled = (yield* h.service.setEnabled({ id: h.weeklyTask.id!, enabled: false })).task;
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.lastRunStatus, "waiting");
      assert.equal(disabled.execution?.retryCount, 1);
      assert.isNull(disabled.execution?.messageId);

      // Local recovers. Right between setEnabled's loadTask and its fenced UPDATE,
      // a concurrent manual run claims the disabled private-local-wait task.
      yield* Ref.set(h.localAvailable, true);
      const claimedTask = yield* Ref.make<ScheduledTask | null>(null);
      yield* Ref.set(
        h.beforeNextScheduledTaskUpdate,
        Effect.gen(function* () {
          if (claimDelayMs > 0) {
            yield* TestClock.adjust(`${claimDelayMs} millis`);
          }
          const { task } = yield* h.service.runNow({ id: h.weeklyTask.id! });
          yield* Ref.set(claimedTask, task);
        }).pipe(Effect.orDie),
      );

      const { task: enabled } = yield* h.service.setEnabled({
        id: h.weeklyTask.id!,
        enabled: true,
      });
      const claimed = yield* Ref.get(claimedTask);
      assert.isNotNull(claimed);
      assert.equal(claimed.lastRunStatus, "running");
      assert.isNotNull(claimed.execution?.messageId);

      // setEnabled retried after the fenced UPDATE missed, enabling the schedule while
      // preserving the concurrently claimed run status and execution_json state.
      assert.equal(enabled.enabled, true);
      assert.equal(enabled.nextRunAt, h.nextWeekSlotIso);
      assert.equal(enabled.lastRunStatus, "running");
      assert.equal(enabled.runCount, 1);
      assert.isNull(enabled.lastRunError);
      assert.deepEqual(enabled.execution, claimed.execution);

      // Confirm persisted state matches and the in-flight run still settles cleanly on completion.
      const persisted = (yield* h.service.list()).tasks[0]!;
      assert.equal(persisted.enabled, true);
      assert.equal(persisted.lastRunStatus, "running");
      assert.deepEqual(persisted.execution, claimed.execution);

      yield* h.completeRunningRuns;
      yield* h.poll;
      const done = (yield* h.service.list()).tasks[0]!;
      assert.equal(done.enabled, true);
      assert.equal(done.lastRunStatus, "succeeded");
      assert.equal(done.nextRunAt, h.nextWeekSlotIso);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "enabling a disabled private-local-wait task fails as not found if deleted before the fenced update",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-21T10:00:00.000Z"));
      const h = yield* privateLaneWeeklyHarness;
      yield* h.service.upsert(h.weeklyTask);

      yield* TestClock.setTime(Date.parse(h.weeklySlotIso));
      yield* h.poll;
      yield* h.service.setEnabled({ id: h.weeklyTask.id!, enabled: false });

      yield* Ref.set(
        h.beforeNextScheduledTaskUpdate,
        h.service.delete({ id: h.weeklyTask.id! }).pipe(Effect.asVoid, Effect.orDie),
      );

      const error = yield* Effect.flip(
        h.service.setEnabled({ id: h.weeklyTask.id!, enabled: true }),
      );
      assert.instanceOf(error, ScheduledTaskError);
      assert.equal(error.message, "Schedule task not found.");
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const unboundAdmissionHarness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const nextThread = yield* Ref.make(0);
  const launched = yield* Ref.make<ReadonlyArray<string>>([]);
  const sent = yield* Ref.make<ReadonlyArray<string>>([]);
  const shells = yield* Ref.make(
    new Map<
      string,
      {
        readonly id: ThreadId;
        readonly projectId: ProjectId;
        readonly status: "completed" | "idle";
        readonly interactionMode: "default" | "plan";
        readonly activeRunId: RunId | null;
        readonly activeProviderThreadId: string;
        readonly archivedAt: string | null;
        readonly stoppedByRestart: boolean;
        readonly itemCount: number;
        readonly modelSelection?: ModelSelection;
      }
    >(),
  );
  const heldAccounts = yield* Ref.make(new Set<string>());
  const failoverSelection = yield* Ref.make<ModelSelection | null>(null);
  const guide = yield* Ref.make<OrgModelGuide | null>(null);
  const scheduledRunAccountCalls = yield* Ref.make(0);
  const admitCalls = yield* Ref.make<ReadonlyArray<string>>([]);
  const resetAt = "2026-12-26T03:01:21.000Z";

  const codexPrimary: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.3-astra",
  };
  const codexFailover: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex-2"),
    model: "gpt-6.3-astra",
  };

  const context = yield* Layer.build(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              routingMode: "automatic",
            }),
          }),
          Layer.mock(ModelGuide.ModelGuide)({
            current: Ref.get(guide),
          }),
          Layer.mock(AgentWorkspace.AgentWorkspace)({
            threadAgent: () => Effect.succeed(null),
            list: Effect.succeed([
              {
                profile: {
                  id: "org:ops",
                  modelSelection: codexPrimary,
                },
                goals: [{ id: "goal:ops-check", status: "active" }],
              },
            ] as never),
            attachWorker: () => Effect.succeed([]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shells).pipe(Effect.map((map) => (map.get(threadId) ?? null) as never)),
            getThreadRecords: (threadId) =>
              Effect.gen(function* () {
                const shell = (yield* Ref.get(shells)).get(threadId);
                const rows = yield* sql<{
                  run_id: string;
                  ordinal: number;
                  status: string;
                }>`SELECT run_id, ordinal, status FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} ORDER BY ordinal ASC`;
                return {
                  providerThreads:
                    shell === undefined
                      ? []
                      : [
                          {
                            id: shell.activeProviderThreadId,
                            status: "idle",
                            contextUsage: { usedTokens: 1200 },
                          },
                        ],
                  runs: rows.map((row) => ({
                    id: RunId.make(row.run_id),
                    ordinal: row.ordinal,
                    status: row.status,
                  })),
                } as never;
              }).pipe(Effect.orDie),
            sendToThread: (request) =>
              Effect.gen(function* () {
                const sel = request.modelSelection ?? codexPrimary;
                yield* Ref.update(sent, (all) => [
                  ...all,
                  `${request.threadId}:${sel.instanceId}:${sel.model}`,
                ]);
                const runId = `run:${request.messageId}`;
                const at = DateTime.formatIso(yield* DateTime.now);
                const prior = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
                  FROM orchestration_v2_projection_runs WHERE thread_id = ${request.threadId}`;
                const ordinal = Number(prior[0]?.count ?? 0) + 1;
                yield* sql`INSERT INTO orchestration_v2_projection_messages
                  (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
                  VALUES (${request.messageId}, ${request.threadId}, ${runId}, NULL, 'user', 0, ${at}, ${at},
                    json_object('scheduledTaskId', ${request.scheduledTaskId}))`;
                yield* sql`INSERT INTO orchestration_v2_projection_runs
                  (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
                  VALUES (${runId}, ${request.threadId}, ${ordinal}, 'codex', NULL, 'running', ${at}, NULL,
                    json_object('providerInstanceId', ${sel.instanceId}))`;
                return { run: { id: runId } } as never;
              }).pipe(Effect.orDie),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (request) =>
              Effect.gen(function* () {
                const n = yield* Ref.updateAndGet(nextThread, (count) => count + 1);
                const threadId = ThreadId.make(`sched-thread-${n}`);
                yield* Ref.update(shells, (map) => {
                  const next = new Map(map);
                  next.set(threadId, {
                    id: threadId,
                    projectId: request.projectId,
                    status: "completed",
                    interactionMode: request.interactionMode,
                    activeRunId: null,
                    activeProviderThreadId: `provider-${threadId}`,
                    archivedAt: null,
                    stoppedByRestart: false,
                    itemCount: 2,
                    modelSelection: request.modelSelection,
                  });
                  return next;
                });
                if (!request.prepareOnly) {
                  yield* Ref.update(launched, (all) => [
                    ...all,
                    `${threadId}:${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                  ]);
                  const message = request.initialMessage!;
                  const runId = `run:${message.messageId}`;
                  const at = DateTime.formatIso(yield* DateTime.now);
                  yield* sql`INSERT INTO orchestration_v2_projection_messages
                    (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
                    VALUES (${message.messageId}, ${threadId}, ${runId}, NULL, 'user', 0, ${at}, ${at},
                      json_object('scheduledTaskId', ${message.scheduledTaskId}))`;
                  yield* sql`INSERT INTO orchestration_v2_projection_runs
                    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
                    VALUES (${runId}, ${threadId}, ${n}, 'codex', NULL, 'running', ${at}, NULL,
                      json_object('providerInstanceId', ${request.modelSelection.instanceId}))`;
                }
                return { threadId } as never;
              }).pipe(Effect.orDie),
          }),
          Layer.mock(RoutingService.RoutingService)({
            scheduledRunAccount: () =>
              Effect.gen(function* () {
                yield* Ref.update(scheduledRunAccountCalls, (count) => count + 1);
                const fallback = yield* Ref.get(failoverSelection);
                return fallback === null
                  ? null
                  : { selection: fallback, reason: "alternate codex account has room" };
              }),
            admitTurn: (req) =>
              Effect.gen(function* () {
                yield* Ref.update(admitCalls, (all) => [...all, `${req.instanceId}:${req.model}`]);
                if ((yield* Ref.get(heldAccounts)).has(req.instanceId)) {
                  return {
                    title: "Account quota exhausted",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    resetAt,
                    message: `${req.instanceId} is quota-exhausted until ${resetAt}.`,
                  };
                }
                return null;
              }),
          }),
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, effect: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const env = yield* Effect.context<R>();
                yield* Ref.set(poll, effect.pipe(Effect.provideContext(env), Effect.orDie));
              }),
            open: Effect.void,
          }),
        ),
      ),
    ),
  );

  const countRuns = sql<{
    count: number;
  }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs`.pipe(
    Effect.map((rows) => Number(rows[0]?.count ?? 0)),
  );

  const completeAllRuns = Effect.gen(function* () {
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${at}
      WHERE status = 'running'`;
  });

  const makeNonGoalTask = (id: string): ScheduledTaskUpsertInput => ({
    id: ScheduledTaskId.make(id),
    title: "Post-Call Promises",
    prompt: "Check recorded calls and draft follow-ups",
    projectId: ProjectId.make("project:acme"),
    threadId: null,
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    workspaceStrategy: { type: "root" },
    modelSelection: codexPrimary,
    runtimeMode: "full-access",
    interactionMode: "default",
  });

  return {
    service: Context.get(context, ScheduledTaskService.ScheduledTaskService),
    poll: Ref.get(poll).pipe(Effect.flatten),
    nextThread,
    launched,
    sent,
    heldAccounts,
    failoverSelection,
    guide,
    scheduledRunAccountCalls,
    admitCalls,
    resetAt,
    codexPrimary,
    codexFailover,
    countRuns,
    completeAllRuns,
    makeNonGoalTask,
  };
});

it.effect(
  "non-goal new_thread schedule on an exhausted provider parks as waiting without launching a thread or failed run, and resumes after resetAt",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      yield* Ref.set(h.heldAccounts, new Set(["codex"]));
      yield* h.service.upsert(h.makeNonGoalTask("post-call-promises-20261225"));

      // Advance past the due time while codex is quota-exhausted with no eligible failover.
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:30.000Z"));
      yield* h.poll;

      const parked = (yield* h.service.list()).tasks[0]!;
      assert.equal(parked.lastRunStatus, "waiting");
      assert.equal(parked.execution?.failureClass, "usage_limit");
      assert.equal(parked.execution?.quotaProviderId, "codex");
      assert.equal(parked.execution?.nextEligibleAt, h.resetAt);
      assert.equal(parked.nextRunAt, h.resetAt);
      assert.include(parked.execution?.reason ?? "", "quota-exhausted");
      assert.equal(parked.runCount, 0);
      assert.deepEqual(yield* Ref.get(h.launched), []);
      assert.equal(yield* Ref.get(h.nextThread), 0);
      assert.equal(yield* h.countRuns, 0);

      // Once resetAt passes and codex admits turns again, polling resumes cleanly once.
      yield* Ref.set(h.heldAccounts, new Set());
      yield* TestClock.setTime(Date.parse("2026-12-26T03:01:22.000Z"));
      yield* h.poll;

      const resumed = (yield* h.service.list()).tasks[0]!;
      assert.equal(resumed.lastRunStatus, "running");
      assert.equal(resumed.runCount, 1);
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.equal(yield* h.countRuns, 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "non-goal new_thread schedule on an exhausted provider with eligible failover launches once on the admitted fallback with no second account choice",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      yield* Ref.set(h.heldAccounts, new Set(["codex"]));
      yield* Ref.set(h.failoverSelection, h.codexFailover);
      yield* h.service.upsert(h.makeNonGoalTask("post-call-failover"));

      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:30.000Z"));
      yield* h.poll;

      const running = (yield* h.service.list()).tasks[0]!;
      assert.equal(running.lastRunStatus, "running");
      assert.equal(running.runCount, 1);
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex-2:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("non-goal new_thread schedule on a healthy provider launches normally", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
    const h = yield* unboundAdmissionHarness;
    yield* h.service.upsert(h.makeNonGoalTask("post-call-healthy"));

    yield* TestClock.setTime(Date.parse("2026-12-25T22:10:30.000Z"));
    yield* h.poll;

    const running = (yield* h.service.list()).tasks[0]!;
    assert.equal(running.lastRunStatus, "running");
    assert.equal(running.runCount, 1);
    assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);
    assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "non-goal reuse_thread schedule reuses healthy thread, parks as waiting on an exhausted provider without a failed run or orphan thread, and moves cleanly on failover without a second account choice",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      yield* h.service.upsert(h.makeNonGoalTask("post-call-reuse"));

      // Run 1 launches and completes, storing sched-thread-1 as run_thread_id for reuse.
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.equal((yield* h.service.list()).tasks[0]?.lastRunStatus, "succeeded");

      // Run 2 while healthy reuses sched-thread-1 via sendToThread without asking routing for a
      // discretionary account move (so a roomier sibling preference cannot evict it).
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:11:05.000Z"));
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.sent), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.equal((yield* h.service.list()).tasks[0]?.lastRunStatus, "succeeded");

      // Run 3 fires while codex is exhausted and no failover is eligible: parks as waiting
      // before claiming or calling sendToThread/launch.
      yield* Ref.set(h.heldAccounts, new Set(["codex"]));
      yield* TestClock.setTime(Date.parse("2026-12-25T22:12:10.000Z"));
      yield* h.poll;

      const parked = (yield* h.service.list()).tasks[0]!;
      assert.equal(parked.lastRunStatus, "waiting");
      assert.equal(parked.execution?.failureClass, "usage_limit");
      assert.equal(parked.execution?.quotaProviderId, "codex");
      assert.equal(parked.execution?.nextEligibleAt, h.resetAt);
      assert.equal(parked.runCount, 2);
      assert.deepEqual(yield* Ref.get(h.sent), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.nextThread), 1);
      assert.equal(yield* h.countRuns, 2);

      // When a failover account becomes available while waiting, reconcileTask checks
      // alternateReady once to clear the wait, executeTask admits once, and reusableRunThread +
      // threadLaunch reuse that exact admitted selection with zero additional account lookups.
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* Ref.set(h.failoverSelection, h.codexFailover);
      const moved = yield* h.service.runNow({ id: ScheduledTaskId.make("post-call-reuse") });
      assert.equal(moved.task.lastRunStatus, "running");
      assert.equal(moved.task.runCount, 3);
      assert.deepEqual(yield* Ref.get(h.sent), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
      ]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 2);

      // And from a settled (non-waiting) reuse_thread state with a remembered run_thread_id,
      // failing over to a different account performs strictly one account-choice lookup across
      // admission, reusableRunThread, and threadLaunch.launch.
      yield* h.completeAllRuns;
      yield* h.poll;
      yield* Ref.set(h.heldAccounts, new Set(["codex", "codex-2"]));
      yield* Ref.set(h.failoverSelection, {
        instanceId: ProviderInstanceId.make("codex-3"),
        model: "gpt-6.3-astra",
      });
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:13:20.000Z"));
      yield* h.poll;
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 1);
      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
        "sched-thread-3:codex-3:gpt-6.3-astra",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "manual trigger parks exhausted non-goal new_thread schedules as waiting while standing goal schedules keep their existing path",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      yield* Ref.set(h.heldAccounts, new Set(["codex"]));

      // Manual runNow on an exhausted non-goal schedule parks cleanly with waiting metadata.
      yield* h.service.upsert(h.makeNonGoalTask("manual-exhausted-schedule"));
      const manualResult = yield* h.service.runNow({
        id: ScheduledTaskId.make("manual-exhausted-schedule"),
      });
      assert.equal(manualResult.task.lastRunStatus, "waiting");
      assert.equal(manualResult.waitingForCapacity, true);
      assert.equal(manualResult.waitingUntil, h.resetAt);
      assert.equal(manualResult.task.execution?.quotaProviderId, "codex");
      assert.equal(manualResult.task.runCount, 0);
      assert.deepEqual(yield* Ref.get(h.launched), []);
      assert.equal(yield* h.countRuns, 0);

      // Standing goal schedule (goalId !== null) still uses the goal wake path (prepareOnly + sendToThread).
      yield* Ref.set(h.heldAccounts, new Set());
      const goalTaskId = ScheduledTaskId.make("agent-goal:goal:ops-check");
      yield* h.service.upsert({
        ...h.makeNonGoalTask(goalTaskId),
        id: goalTaskId,
      });
      const goalResult = yield* h.service.runNow({ id: goalTaskId });
      assert.equal(goalResult.task.lastRunStatus, "running");
      assert.equal(goalResult.task.runCount, 1);
      const sentDispatches = yield* Ref.get(h.sent);
      assert.equal(sentDispatches.length, 1);
      assert.isTrue(
        sentDispatches[0]?.startsWith("director-worker:wake:agent-goal:goal:ops-check:") &&
          sentDispatches[0]?.endsWith(":codex:gpt-6.3-astra"),
      );
      assert.deepEqual(yield* Ref.get(h.launched), []);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "non-goal reuse_thread schedule reuses its thread when automatic routing prefers a roomier sibling on a healthy primary",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;

      // Case A: Healthy primary (codex), router prefers sibling (codex-2) from Run 1.
      // Run 1 launches sched-thread-1 on codex-2; Runs 2-4 reuse sched-thread-1 on codex-2
      // (matching the thread's admitted account) with zero extra launches or routing churn.
      yield* Ref.set(h.failoverSelection, h.codexFailover);
      yield* h.service.upsert(h.makeNonGoalTask("auto-route-sibling-from-run-1"));

      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex-2:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 1);

      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      for (const timestamp of [
        "2026-12-25T22:11:05.000Z",
        "2026-12-25T22:12:10.000Z",
        "2026-12-25T22:13:15.000Z",
      ]) {
        yield* TestClock.setTime(Date.parse(timestamp));
        yield* h.poll;
        yield* h.completeAllRuns;
        yield* h.poll;
      }
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex-2:gpt-6.3-astra"]);
      assert.deepEqual(yield* Ref.get(h.sent), [
        "sched-thread-1:codex-2:gpt-6.3-astra",
        "sched-thread-1:codex-2:gpt-6.3-astra",
        "sched-thread-1:codex-2:gpt-6.3-astra",
      ]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);
      assert.equal(yield* Ref.get(h.nextThread), 1);

      // If the reused sibling (codex-2) later becomes exhausted while primary (codex) is healthy,
      // the next run stops reusing the held codex-2 thread and launches cleanly on admitted codex.
      yield* Ref.set(h.heldAccounts, new Set(["codex-2"]));
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:14:20.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 1);
      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex-2:gpt-6.3-astra",
        "sched-thread-2:codex:gpt-6.3-astra",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "discretionary automatic-routing preference starting on run 2 does not evict a reusable thread on a healthy primary",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      yield* h.service.upsert(h.makeNonGoalTask("auto-route-sibling-from-run-2"));

      // Run 1: router has no alternate preference, so sched-thread-1 launches on primary (codex).
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);

      // Runs 2-4: primary (codex) remains healthy and clear of any floor while automatic routing
      // starts preferring a roomier sibling (codex-2). Discretionary routing must not evict
      // sched-thread-1 or send a mismatched account into it.
      yield* Ref.set(h.failoverSelection, h.codexFailover);
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      for (const timestamp of [
        "2026-12-25T22:11:05.000Z",
        "2026-12-25T22:12:10.000Z",
        "2026-12-25T22:13:15.000Z",
      ]) {
        yield* TestClock.setTime(Date.parse(timestamp));
        yield* h.poll;
        yield* h.completeAllRuns;
        yield* h.poll;
      }
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.deepEqual(yield* Ref.get(h.sent), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-1:codex:gpt-6.3-astra",
      ]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);
      assert.equal(yield* Ref.get(h.nextThread), 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "editing a schedule's account (same model and options) dispatches later runs on the new account instead of reusing the old account's thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      const baseTask = h.makeNonGoalTask("edit-schedule-account");
      yield* h.service.upsert(baseTask);

      // Run 1 launches on codex and remembers sched-thread-1.
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);
      assert.deepEqual(yield* Ref.get(h.sent), []);

      // Edit the schedule to codex-2 (same model and options). Run 2 must launch fresh on codex-2
      // instead of sending into sched-thread-1 on codex, and Run 3 must reuse sched-thread-2.
      yield* h.service.upsert({ ...baseTask, modelSelection: h.codexFailover });
      yield* TestClock.setTime(Date.parse("2026-12-25T22:11:05.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:12:10.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;

      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
      ]);
      assert.deepEqual(yield* Ref.get(h.sent), ["sched-thread-2:codex-2:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);

      // Also verify that an off-primary thread chosen via automatic routing is invalidated when
      // the schedule's configured account is later edited to a third account (codex-3).
      yield* h.service.setEnabled({ id: baseTask.id!, enabled: false });
      const autoTask = h.makeNonGoalTask("edit-schedule-account-after-auto-route");
      yield* h.service.upsert(autoTask);
      yield* Ref.set(h.failoverSelection, h.codexFailover);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:13:15.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
        "sched-thread-3:codex-2:gpt-6.3-astra",
      ]);

      const codexThird: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex-3"),
        model: "gpt-6.3-astra",
      };
      yield* Ref.set(h.failoverSelection, null);
      yield* h.service.upsert({ ...autoTask, modelSelection: codexThird });
      yield* TestClock.setTime(Date.parse("2026-12-25T22:14:20.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;

      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
        "sched-thread-3:codex-2:gpt-6.3-astra",
        "sched-thread-4:codex-3:gpt-6.3-astra",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "changing a Model Guide account alone (same model and options) starts a fresh thread on the new guide account",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      const makeGuide = (reviewInstanceId: string): OrgModelGuide => ({
        version: 1,
        accounts: {
          codex: { name: "Codex 1", effortOption: "reasoningEffort" },
          "codex-2": { name: "Codex 2", effortOption: "reasoningEffort" },
          "codex-3": { name: "Codex 3", effortOption: "reasoningEffort" },
        },
        models: {},
        jobs: {
          planning: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
            why: "planning",
          },
          build: { instanceId: "codex", model: "gpt-6.3-astra", effort: "high", why: "build" },
          review: {
            instanceId: reviewInstanceId,
            model: "gpt-6.3-astra",
            effort: "high",
            why: "review",
          },
          copy: { instanceId: "codex", model: "gpt-6.3-astra", effort: "medium", why: "copy" },
          research: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
            why: "research",
          },
          sweep: { instanceId: "codex", model: "gpt-6.3-astra", effort: "low", why: "sweep" },
        },
      });
      yield* Ref.set(h.guide, makeGuide("codex"));
      yield* h.service.upsert({
        ...h.makeNonGoalTask("guide-account-change"),
        jobKind: "review",
      });

      // Run 1 launches on the initial Model Guide account (codex).
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex:gpt-6.3-astra"]);

      // Update ONLY the Model Guide account from codex -> codex-2 (same model and options,
      // without touching the schedule row). Run 2 must launch fresh on codex-2, and Run 3 must
      // reuse sched-thread-2 on codex-2.
      yield* Ref.set(h.guide, makeGuide("codex-2"));
      yield* TestClock.setTime(Date.parse("2026-12-25T22:11:05.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:12:10.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;

      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
      ]);
      assert.deepEqual(yield* Ref.get(h.sent), ["sched-thread-2:codex-2:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);

      // Even when an off-primary thread was chosen via automatic routing while the guide pointed
      // to codex-2, changing the guide account to codex-3 (same model and options) invalidates
      // reuse of that off-primary thread and launches fresh on codex-3.
      yield* h.service.setEnabled({
        id: ScheduledTaskId.make("guide-account-change"),
        enabled: false,
      });
      yield* Ref.set(h.failoverSelection, {
        ...h.codexPrimary,
        options: [{ id: "reasoningEffort", value: "high" }],
      });
      yield* h.service.upsert({
        ...h.makeNonGoalTask("guide-account-change-after-auto-route"),
        jobKind: "review",
      });
      yield* TestClock.setTime(Date.parse("2026-12-25T22:13:15.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
        "sched-thread-3:codex:gpt-6.3-astra",
      ]);

      yield* Ref.set(h.failoverSelection, null);
      yield* Ref.set(h.guide, makeGuide("codex-3"));
      yield* TestClock.setTime(Date.parse("2026-12-25T22:14:20.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;

      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex:gpt-6.3-astra",
        "sched-thread-2:codex-2:gpt-6.3-astra",
        "sched-thread-3:codex:gpt-6.3-astra",
        "sched-thread-4:codex-3:gpt-6.3-astra",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "failover-to-sibling thread is reused while primary stays unavailable and returns to primary once primary recovers",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-25T22:09:00.000Z"));
      const h = yield* unboundAdmissionHarness;
      yield* Ref.set(h.heldAccounts, new Set(["codex"]));
      yield* Ref.set(h.failoverSelection, h.codexFailover);
      yield* h.service.upsert(h.makeNonGoalTask("failover-returns-on-recovery"));

      // Run 1: primary (codex) is held, so the schedule fails over onto codex-2 and marks the
      // remembered thread origin as failover=true.
      yield* TestClock.setTime(Date.parse("2026-12-25T22:10:00.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex-2:gpt-6.3-astra"]);
      assert.deepEqual((yield* h.service.list()).tasks[0]?.execution?.runThreadOrigin, {
        threadId: "sched-thread-1",
        primaryInstanceId: "codex",
        failover: true,
      });

      // Run 2: primary (codex) is STILL held. Reuse the healthy failover thread (sched-thread-1)
      // on codex-2 without extra launches or routing lookups.
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:11:05.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), ["sched-thread-1:codex-2:gpt-6.3-astra"]);
      assert.deepEqual(yield* Ref.get(h.sent), ["sched-thread-1:codex-2:gpt-6.3-astra"]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);

      // Run 3: primary (codex) recovers and automatic routing no longer prefers codex-2. Because
      // sched-thread-1 was a failover thread, the schedule returns to primary (codex) on a fresh
      // thread (sched-thread-2).
      yield* Ref.set(h.heldAccounts, new Set());
      yield* Ref.set(h.failoverSelection, null);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:12:10.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.launched), [
        "sched-thread-1:codex-2:gpt-6.3-astra",
        "sched-thread-2:codex:gpt-6.3-astra",
      ]);
      assert.deepEqual((yield* h.service.list()).tasks[0]?.execution?.runThreadOrigin, {
        threadId: "sched-thread-2",
        primaryInstanceId: "codex",
        failover: false,
      });

      // Run 4: primary remains healthy, so sched-thread-2 is reused on codex with 0 routing calls.
      yield* Ref.set(h.scheduledRunAccountCalls, 0);
      yield* TestClock.setTime(Date.parse("2026-12-25T22:13:15.000Z"));
      yield* h.poll;
      yield* h.completeAllRuns;
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.sent), [
        "sched-thread-1:codex-2:gpt-6.3-astra",
        "sched-thread-2:codex:gpt-6.3-astra",
      ]);
      assert.equal(yield* Ref.get(h.scheduledRunAccountCalls), 0);
      assert.equal(yield* Ref.get(h.nextThread), 2);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);
