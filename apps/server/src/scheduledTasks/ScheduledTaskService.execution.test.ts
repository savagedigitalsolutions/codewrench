// @effect-diagnostics preferSchemaOverJson:off - predates the integration line; some uses sit inside SQL templates, where a next-line comment would become SQL.
import { assert, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";
import {
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { harness, input, now } from "./ScheduledTaskService.testHarness.ts";

afterEach(() => vi.unstubAllGlobals());

it.effect(
  "dispatch acceptance remains running; restart blocks overlap and failed outcome pauses",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const first = yield* harness;
      yield* first.service.upsert(input);
      const dispatched = yield* first.service.runNow({ id: input.id! });
      assert.equal(dispatched.task.lastRunStatus, "running");
      assert.equal(dispatched.task.runCount, 1);
      const restarted = yield* harness;
      const second = yield* Effect.result(restarted.service.runNow({ id: input.id! }));
      assert.equal(second._tag, "Failure");
      assert.equal(yield* Ref.get(restarted.dispatches), 0);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed', completed_at = ${now}`;
      yield* restarted.poll;
      const task = (yield* restarted.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "blocked");
      assert.equal(task.enabled, false);
      assert.equal(task.nextRunAt, null);
      assert.equal(task.runCount, 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("empty precheck creates no conversation or run and retains hourly cadence", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          complete: true,
          observedAt: now,
          checkpoint: "1",
          scopes: ["all-mail"],
          cases: [],
        }),
      ),
    );
    const { service, dispatches } = yield* harness;
    yield* service.upsert({
      ...input,
      precheck: { endpoint: "https://inbox.example/precheck", scopes: ["all-mail"] },
    });
    const { task } = yield* service.runNow({ id: input.id! });
    assert.equal(task.lastRunStatus, "skipped");
    assert.equal(task.runCount, 0);
    assert.equal(task.nextRunAt, "2026-10-26T11:00:00.000Z");
    assert.equal(yield* Ref.get(dispatches), 0);
    // Old clients omitting new fields cannot erase configuration.
    assert.deepEqual((yield* service.upsert(input)).task.precheck, task.precheck);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const failRun = (failureClass: string, retryable = false, withTool = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed', completed_at = ${now}`;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'error:' || run_id, 'thread', run_id, NULL, NULL, NULL, NULL, 1, 'error', 'failed', ${now},
        ${JSON.stringify({ failure: { class: failureClass, message: "Failed", code: null, retryable } })}
      FROM orchestration_v2_projection_runs`;
    if (withTool)
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'tool:' || run_id, 'thread', run_id, NULL, NULL, NULL, NULL, 2, 'dynamic_tool', 'completed', ${now}, '{}'
      FROM orchestration_v2_projection_runs`;
  });

it.effect(
  "unknown-reset quota waits on actual provider and automatically resumes after verified recovery",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      // Selected provider is deliberately absent. Routing owns fallback; scheduler still dispatches.
      yield* h.service.runNow({ id: input.id! });
      assert.equal(yield* Ref.get(h.dispatches), 1);
      yield* failRun("usage_limit");
      yield* h.poll;
      let task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.enabled, true);
      assert.equal(task.execution?.quotaProviderId, "actual");
      yield* TestClock.adjust("1 hour");
      yield* h.poll;
      // Asked once when the refusal parks the task, once when the wait falls due.
      assert.deepEqual(yield* Ref.get(h.inspected), ["actual", "actual"]);
      assert.equal(yield* Ref.get(h.dispatches), 1);
      yield* Ref.set(h.quota, { blocked: false, resetAt: null });
      yield* TestClock.adjust("1 hour");
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "running");
      assert.equal(yield* Ref.get(h.dispatches), 2);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "transient retries are bounded and any tool activity makes a failed run unsafe to repeat",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.service.runNow({ id: input.id! });
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* failRun("transport_error", true);
        yield* h.poll;
        const task = (yield* h.service.list()).tasks[0]!;
        assert.equal(task.lastRunStatus, attempt < 2 ? "waiting" : "blocked");
        if (attempt < 2) {
          yield* TestClock.adjust(attempt === 0 ? "1 minute" : "2 minutes");
          yield* h.poll;
        }
      }
      assert.equal(yield* Ref.get(h.dispatches), 3);
      yield* h.service.setEnabled({ id: input.id!, enabled: true });
      yield* TestClock.adjust("1 hour");
      yield* h.poll;
      yield* failRun("transport_error", true, true);
      yield* h.poll;
      assert.equal((yield* h.service.list()).tasks[0]?.lastRunStatus, "blocked");
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "permission failures stay paused until explicit resume and config updates retain the binding",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.service.runNow({ id: input.id! });
      yield* failRun("permission_error");
      yield* h.poll;
      yield* TestClock.adjust("2 hours");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 1);
      const paused = (yield* h.service.list()).tasks[0]!;
      assert.equal(paused.lastRunStatus, "blocked");
      const resumed = yield* h.service.upsert({ ...input, precheck: null });
      assert.equal(resumed.task.lastRunStatus, "never");
      assert.equal(resumed.task.id, input.id);
      assert.equal(resumed.task.threadId, input.threadId);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "uncertain source cases are durably retained while the schedule pauses without dispatch",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          Response.json({
            complete: true,
            observedAt: now,
            checkpoint: "uncertain-1",
            scopes: ["personal"],
            cases: [
              { id: "send", scope: "personal", revision: "1", state: "uncertain", dueAt: null },
            ],
          }),
        ),
      );
      const h = yield* harness;
      yield* h.service.upsert({
        ...input,
        precheck: { endpoint: "http://127.0.0.1/precheck", scopes: ["personal"] },
      });
      const { task } = yield* h.service.runNow({ id: input.id! });
      assert.equal(task.enabled, false);
      assert.equal(task.lastRunStatus, "blocked");
      assert.equal(task.execution?.outstanding[0]?.state, "uncertain");
      assert.equal(task.execution?.checkpoint, "uncertain-1");
      assert.equal(yield* Ref.get(h.dispatches), 0);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "legacy dispatch-succeeded rows reconcile actual failure without enabling a paused task",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.service.runNow({ id: input.id! });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded', execution_json = NULL, enabled = 0, next_run_at = NULL`;
      yield* failRun("validation_error");
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "blocked");
      assert.equal(task.execution?.failureClass, "validation_error");
      assert.equal(task.enabled, false);
      assert.equal(task.runCount, 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "admission usage-limit metadata preserves reset time without counting an early retry",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.service.runNow({ id: input.id! });
      yield* failRun("usage_limit");
      const sql = yield* SqlClient.SqlClient;
      const resetAt = "2026-10-26T10:05:00.000Z";
      yield* sql`UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.failure.resetAt', ${resetAt}, '$.failure.code', 'provider_quota')
      WHERE type = 'error'`;
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.execution?.failureClass, "usage_limit");
      assert.equal(task.execution?.nextEligibleAt, resetAt);
      assert.equal(task.nextRunAt, resetAt);
      yield* TestClock.adjust("4 minutes");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 1);
      yield* Ref.set(h.quota, { blocked: false, resetAt: null });
      yield* TestClock.adjust("1 minute");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 2);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

/** Leaves the task waiting on the "actual" account's usage limit until `resetAt`. */
const parkOnQuota = (h: Effect.Success<typeof harness>, resetAt: string) =>
  Effect.gen(function* () {
    yield* h.service.upsert(input);
    yield* h.service.runNow({ id: input.id! });
    yield* failRun("usage_limit");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.failure.resetAt', ${resetAt})
      WHERE type = 'error'`;
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "waiting");
    assert.equal(task.execution?.quotaProviderId, "actual");
    assert.equal(task.nextRunAt, resetAt);
  });

const spare = { instanceId: ProviderInstanceId.make("spare"), model: "gpt-5" };
const resetAt = "2026-10-29T00:00:00.000Z";

it.effect("moving a quota-parked task to an account with room releases it at once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* parkOnQuota(h, resetAt);
    yield* Ref.set(h.accounts, { spare: { blocked: false, resetAt: null } });
    const { task } = yield* h.service.upsert({ ...input, modelSelection: spare });
    assert.equal(task.lastRunStatus, "never");
    assert.equal(task.execution?.nextEligibleAt, null);
    assert.equal(task.execution?.quotaProviderId, null);
    assert.equal(task.execution?.failureClass, null);
    assert.equal(task.nextRunAt, "2026-10-26T11:00:00.000Z");
    // A manual run is no longer held back by the old account's reset.
    const ran = yield* h.service.runNow({ id: input.id! });
    assert.equal(ran.task.lastRunStatus, "running");
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("moving a quota-parked task to a blocked account waits on the new account", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* parkOnQuota(h, resetAt);
    const spareReset = "2026-10-27T00:00:00.000Z";
    yield* Ref.set(h.accounts, { spare: { blocked: true, resetAt: spareReset } });
    const { task } = yield* h.service.upsert({ ...input, modelSelection: spare });
    assert.equal(task.lastRunStatus, "waiting");
    assert.equal(task.execution?.failureClass, "usage_limit");
    assert.equal(task.execution?.quotaProviderId, "spare");
    assert.equal(task.execution?.nextEligibleAt, spareReset);
    assert.equal(task.nextRunAt, spareReset);
    yield* h.service.runNow({ id: input.id! });
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("an edit that keeps the account keeps the quota wait", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* parkOnQuota(h, resetAt);
    yield* h.service.upsert({ ...input, prompt: "Review inbox and calendar" });
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "waiting");
    assert.equal(task.execution?.quotaProviderId, "actual");
    assert.equal(task.execution?.nextEligibleAt, resetAt);
    assert.equal(task.nextRunAt, resetAt);
    assert.equal(task.prompt, "Review inbox and calendar");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const claude = { instanceId: ProviderInstanceId.make("actual"), model: "claude-opus-5-5" };

/** Leaves a Claude Opus task waiting on an account-wide usage hold on "actual" until `resetAt`. */
const parkOpusOnQuota = (h: Effect.Success<typeof harness>) =>
  Effect.gen(function* () {
    yield* Ref.set(h.quota, { blocked: true, resetAt });
    yield* h.service.upsert({ ...input, modelSelection: claude });
    yield* h.service.runNow({ id: input.id! });
    yield* failRun("usage_limit");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.failure.resetAt', ${resetAt})
      WHERE type = 'error'`;
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "waiting");
    assert.equal(task.execution?.failureClass, "usage_limit");
    assert.equal(task.nextRunAt, resetAt);
  });

it.effect("a usage wait is released before the reset once the hold narrows to another model", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* parkOpusOnQuota(h);
    // The account-wide record narrows to Fable's own allowance; Opus runs again.
    yield* Ref.set(h.quota, { blocked: true, resetAt, scope: ["fable"] });
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "never");
    assert.equal(task.execution?.failureClass, null);
    assert.equal(task.execution?.nextEligibleAt, null);
    assert.equal(task.execution?.quotaProviderId, null);
    // The next run follows the hourly schedule from the release: one run, no burst.
    assert.equal(task.nextRunAt, "2026-10-26T11:05:00.000Z");
    assert.equal(yield* Ref.get(h.dispatches), 1);
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "running");
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a usage wait whose own model is still blocked stays parked until the reset", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* parkOpusOnQuota(h);
    // Narrowed, but to a scope that still covers Opus.
    yield* Ref.set(h.quota, { blocked: true, resetAt, scope: ["opus"] });
    for (const step of ["5 minutes", "1 hour", "1 day"] as const) {
      yield* TestClock.adjust(step);
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.execution?.nextEligibleAt, resetAt);
      assert.equal(task.nextRunAt, resetAt);
    }
    assert.equal(yield* Ref.get(h.dispatches), 1);
    // A manual run is still held back by the wait.
    yield* h.service.runNow({ id: input.id! });
    assert.equal(yield* Ref.get(h.dispatches), 1);
    // At the reset the record has expired; the task runs once.
    yield* Ref.set(h.quota, { blocked: false, resetAt: null });
    yield* TestClock.setTime(Date.parse(resetAt));
    yield* h.poll;
    assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "running");
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a disabled task waiting on usage is left untouched when the hold lifts", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* parkOpusOnQuota(h);
    const sql = yield* SqlClient.SqlClient;
    // Disabled directly, as an older build or the owner may have left it, keeping the wait.
    yield* sql`UPDATE scheduled_tasks SET enabled = 0`;
    const before = (yield* h.service.list()).tasks[0]!;
    yield* Ref.set(h.quota, { blocked: false, resetAt: null });
    yield* Ref.set(h.inspected, []);
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    const after = (yield* h.service.list()).tasks[0]!;
    assert.deepEqual(after, before);
    assert.deepEqual(yield* Ref.get(h.inspected), []);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a usage refusal on a hold scoped to another model does not park the task", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* Ref.set(h.quota, { blocked: true, resetAt, scope: ["fable"] });
    yield* h.service.upsert({ ...input, modelSelection: claude });
    yield* h.service.runNow({ id: input.id! });
    yield* failRun("usage_limit");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.failure.resetAt', ${resetAt})
      WHERE type = 'error'`;
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "failed");
    assert.equal(task.enabled, true);
    assert.equal(task.execution?.nextEligibleAt, null);
    assert.equal(task.nextRunAt, "2026-10-26T11:00:00.000Z");
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

/**
 * The recorded shape of a refusal before the run starts (2026-11-25 to 2026-11-27, six schedules):
 * CodeWrench's own "Preparing workspace" step, then the provider's usage-limit error, and no tool
 * call. The preparation step is stored as a `command_execution` item.
 */
const refuseBeforeStart = (reset: string) =>
  Effect.gen(function* () {
    yield* failRun("usage_limit");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.failure.resetAt', ${reset}, '$.failure.code', 'provider_quota_exhausted')
      WHERE type = 'error'`;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'turn-item:provider:claudeAgent:native-item:workspace-preparation%3A' || replace(run_id, ':', '%3A'),
        'thread', run_id, NULL, NULL, NULL, NULL, 0, 'command_execution', 'running', ${now},
        '{"type":"command_execution","input":"Preparing workspace"}'
      FROM orchestration_v2_projection_runs WHERE status = 'failed'`;
  });

it.effect(
  "a usage refusal before the run starts waits on the limit and never switches the schedule off",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      // Both accounts are out.
      yield* Ref.set(h.quota, { blocked: true, resetAt });
      yield* h.service.upsert({ ...input, modelSelection: claude });
      yield* h.service.runNow({ id: input.id! });
      yield* refuseBeforeStart(resetAt);
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.enabled, true);
      assert.equal(task.execution?.failureClass, "usage_limit");
      assert.equal(task.execution?.nextEligibleAt, resetAt);
      assert.equal(task.nextRunAt, resetAt);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a usage refusal after the run used a tool still blocks for a person to reconcile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* Ref.set(h.quota, { blocked: true, resetAt });
    yield* h.service.upsert({ ...input, modelSelection: claude });
    yield* h.service.runNow({ id: input.id! });
    yield* refuseBeforeStart(resetAt);
    yield* failRun("usage_limit", false, true);
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "blocked");
    assert.equal(task.enabled, false);
    assert.equal(task.nextRunAt, null);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

/** The thread's usage-limit recovery, as UsageLimitRecoveryWorker leaves it in the projection. */
const armResume = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json, provider_instance_id)
      VALUES ('thread', 'project', 'Email', 'claudeAgent', 'full-access', 'default', NULL, ${now}, ${now}, NULL, NULL,
        ${JSON.stringify({ limitRecovery: { runId, resetAt, autoResume: true, snooze: false } })}, 'actual')`;
  });

/** Sends the recovery's "Continue where you left off." for `runId`; returns the new run's id. */
const resumeRun = (
  runId: string,
  status: string,
  options: { readonly kind?: "limit-move" | "limit-resume"; readonly withTool?: boolean } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const messageId =
      options.kind === "limit-resume"
        ? `limit-resume:thread:${runId}:${Date.parse(resetAt)}:legacy`
        : `limit-move:thread:${runId}`;
    const next = `run:${messageId}`;
    const at = "2026-10-26T10:01:00.000Z";
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${messageId}, 'thread', ${next}, NULL, 'user', 0, ${at}, ${at}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
      SELECT ${next}, 'thread', 100 + COUNT(*), 'claudeAgent', NULL, ${status}, ${at}, NULL, '{"providerInstanceId":"spare"}'
      FROM orchestration_v2_projection_runs`;
    if (status === "failed")
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${`error:${next}`}, 'thread', ${next}, NULL, NULL, NULL, NULL, 1, 'error', 'failed', ${at},
          ${JSON.stringify({ failure: { class: "usage_limit", message: "Failed", code: null, retryable: false, resetAt } })})`;
    if (options.withTool)
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${`tool:${next}`}, 'thread', ${next}, NULL, NULL, NULL, NULL, 2, 'dynamic_tool', 'completed', ${at}, '{}')`;
    return next;
  });

/** A Claude Opus task refused before its run started, waiting on "actual" until `resetAt`. */
const refusedAndWaiting = (h: Effect.Success<typeof harness>) =>
  Effect.gen(function* () {
    yield* Ref.set(h.quota, { blocked: true, resetAt });
    yield* h.service.upsert({ ...input, modelSelection: claude });
    yield* h.service.runNow({ id: input.id! });
    yield* refuseBeforeStart(resetAt);
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "waiting");
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      run_id: string;
    }>`SELECT run_id FROM orchestration_v2_projection_runs`;
    return rows[0]!.run_id;
  });

it.effect("a refused slot the limit resume finishes is settled and never run a second time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    const refused = yield* refusedAndWaiting(h);
    yield* armResume(refused);
    yield* resumeRun(refused, "completed");
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "succeeded");
    assert.equal(task.enabled, true);
    assert.equal(task.execution?.failureClass, null);
    assert.equal(task.execution?.messageId, null);
    // The next run follows the hourly schedule; the refused slot is not sent again.
    assert.equal(task.nextRunAt, "2026-10-26T11:05:00.000Z");
    assert.equal(yield* Ref.get(h.dispatches), 1);
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "a refused slot whose limit resume is still running is not run when the limit lifts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      const refused = yield* refusedAndWaiting(h);
      yield* armResume(refused);
      const resumed = yield* resumeRun(refused, "running");
      yield* Ref.set(h.quota, { blocked: false, resetAt: null });
      yield* TestClock.setTime(Date.parse(resetAt));
      yield* h.poll;
      assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "waiting");
      assert.equal(yield* Ref.get(h.dispatches), 1);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${resumed}`;
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "succeeded");
      assert.equal(task.enabled, true);
      assert.equal(yield* Ref.get(h.dispatches), 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "a refused slot armed for the limit resume is left to it at the reset, not run by the schedule",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      const refused = yield* refusedAndWaiting(h);
      yield* armResume(refused);
      yield* Ref.set(h.quota, { blocked: false, resetAt: null });
      yield* TestClock.setTime(Date.parse(resetAt));
      yield* h.poll;
      // Held briefly for the conversation's resume, still following the refused message.
      let task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.enabled, true);
      assert.equal(task.nextRunAt, "2026-10-29T00:10:00.000Z");
      assert.notEqual(task.execution?.messageId, null);
      // The resume arrives inside the grace and finishes: the slot is settled, never re-sent.
      const resumed = yield* resumeRun(refused, "running", { kind: "limit-resume" });
      yield* TestClock.adjust("2 minutes");
      yield* h.poll;
      assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "waiting");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${resumed}`;
      yield* TestClock.adjust("2 minutes");
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "succeeded");
      assert.equal(task.enabled, true);
      assert.equal(yield* Ref.get(h.dispatches), 1);
      yield* TestClock.adjust("15 minutes");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "a refused slot whose armed resume never comes is run by the schedule after the grace",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      const refused = yield* refusedAndWaiting(h);
      yield* armResume(refused);
      yield* Ref.set(h.quota, { blocked: false, resetAt: null });
      yield* TestClock.setTime(Date.parse(resetAt));
      yield* h.poll;
      assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "waiting");
      yield* TestClock.adjust("5 minutes");
      yield* h.poll;
      assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "waiting");
      assert.equal(yield* Ref.get(h.dispatches), 1);
      yield* TestClock.adjust("5 minutes");
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.lastRunStatus, "running");
      assert.equal(task.enabled, true);
      assert.equal(yield* Ref.get(h.dispatches), 2);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a refused slot in an archived conversation is run by the schedule at the reset", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    const refused = yield* refusedAndWaiting(h);
    yield* armResume(refused);
    // The recovery skips an archived conversation, so nothing else will answer the slot.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${now}`;
    yield* Ref.set(h.quota, { blocked: false, resetAt: null });
    yield* TestClock.setTime(Date.parse(resetAt));
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "running");
    assert.equal(task.enabled, true);
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a limit resume cancelled before it finished blocks for a person to reconcile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    const refused = yield* refusedAndWaiting(h);
    yield* resumeRun(refused, "cancelled");
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "blocked");
    assert.equal(task.enabled, false);
    assert.equal(task.nextRunAt, null);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a limit resume refused again keeps the wait until the next resume finishes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    const refused = yield* refusedAndWaiting(h);
    const again = yield* resumeRun(refused, "failed");
    yield* armResume(again);
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    assert.equal((yield* h.service.list()).tasks[0]!.lastRunStatus, "waiting");
    yield* resumeRun(again, "completed", { kind: "limit-resume" });
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "succeeded");
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a second refusal inside the grace keeps the schedule linked to the next resume", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    const refused = yield* refusedAndWaiting(h);
    yield* armResume(refused);
    yield* Ref.set(h.quota, { blocked: false, resetAt: null });
    yield* TestClock.setTime(Date.parse(resetAt));
    yield* h.poll;
    const waiting = (yield* h.service.list()).tasks[0]!;
    const again = yield* resumeRun(refused, "failed", { kind: "limit-resume" });
    yield* armResume(again);
    yield* TestClock.adjust("1 minute");
    yield* h.poll;
    yield* resumeRun(again, "running", { kind: "limit-resume" });
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 1);
    const rearmed = (yield* h.service.list()).tasks[0]!;
    assert.equal(rearmed.lastRunStatus, "waiting");
    assert.equal(rearmed.execution?.messageId, waiting.execution?.messageId);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a limit resume that used tools before failing blocks for a person to reconcile", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    const refused = yield* refusedAndWaiting(h);
    yield* resumeRun(refused, "failed", { withTool: true });
    yield* TestClock.adjust("5 minutes");
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "blocked");
    assert.equal(task.enabled, false);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("pre-start provider_error retries with 5m -> 15m -> 60m backoff before blocking", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert(input);
    yield* h.service.runNow({ id: input.id! });

    const expectedDelays = ["5 minutes", "15 minutes", "60 minutes"] as const;
    const expectedMs = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
    let expectedNowMs = Date.parse(now);

    for (let attempt = 0; attempt < 4; attempt++) {
      yield* failRun("provider_error");
      yield* h.poll;
      const task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.execution?.failureClass, "provider_error");
      if (attempt < 3) {
        assert.equal(task.enabled, true);
        assert.equal(task.lastRunStatus, "waiting");
        assert.equal(task.execution?.retryCount, attempt + 1);
        const expectedEligible = DateTime.formatIso(
          DateTime.makeUnsafe(expectedNowMs + expectedMs[attempt]!),
        );
        assert.equal(task.execution?.nextEligibleAt, expectedEligible);
        assert.equal(task.nextRunAt, expectedEligible);
        // Poll 1 minute early: still waiting, no premature dispatch.
        yield* TestClock.adjust("1 minute");
        expectedNowMs += 60_000;
        yield* h.poll;
        assert.equal(yield* Ref.get(h.dispatches), attempt + 1);
        // Advance the remaining backoff window: retry dispatches.
        const remainingMs = expectedMs[attempt]! - 60_000;
        yield* TestClock.adjust(`${remainingMs / 60_000} minutes`);
        expectedNowMs += remainingMs;
        yield* h.poll;
        assert.equal(yield* Ref.get(h.dispatches), attempt + 2);
      } else {
        assert.equal(task.enabled, false);
        assert.equal(task.lastRunStatus, "blocked");
        assert.equal(task.nextRunAt, null);
        assert.equal(task.execution?.retryCount, 3);
      }
    }
    assert.equal(yield* Ref.get(h.dispatches), 4);
    // Confirm expectedDelays array length matches backoff schedule.
    assert.equal(expectedDelays.length, 3);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "pre-start validation_error parks with bounded retry while tool activity blocks immediately",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.service.runNow({ id: input.id! });

      // Pre-start validation_error retries after 5m and stays enabled.
      yield* failRun("validation_error");
      yield* h.poll;
      let task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.enabled, true);
      assert.equal(task.lastRunStatus, "waiting");
      assert.equal(task.execution?.failureClass, "validation_error");
      assert.equal(task.execution?.retryCount, 1);
      assert.equal(
        task.execution?.nextEligibleAt,
        DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) + 5 * 60_000)),
      );

      // Advance 5m so the retry fires, then fail AFTER tool activity -> must block immediately.
      yield* TestClock.adjust("5 minutes");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 2);
      yield* failRun("provider_error", false, true);
      yield* h.poll;
      task = (yield* h.service.list()).tasks[0]!;
      assert.equal(task.enabled, false);
      assert.equal(task.lastRunStatus, "blocked");
      assert.equal(task.nextRunAt, null);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const morning = {
  regular: "2026-12-21T13:00:00.000Z",
  retry: "2026-12-20T15:35:55.203Z",
  observed: "2026-12-20T15:45:58.980Z",
  attempts: 2,
};
const afternoon = {
  regular: "2026-12-20T21:00:00.000Z",
  retry: "2026-12-19T21:15:15.967Z",
  observed: "2026-12-19T21:25:18.376Z",
  attempts: 1,
};

const fixedTime = (slot: string) => {
  const { hour, minute } = DateTime.toParts(
    DateTime.setZone(DateTime.makeUnsafe(slot), DateTime.zoneMakeLocal()),
  );
  return { type: "fixed_time" as const, timeOfDay: `${hour}:${String(minute).padStart(2, "0")}` };
};

const waitingRetry = (
  slot = afternoon,
  schedule: ScheduledTaskSchedule = fixedTime(slot.regular),
) =>
  Effect.gen(function* () {
    const h = yield* harness;
    const due = Date.parse(slot.retry);
    yield* TestClock.setTime(due - (slot.attempts === 2 ? 20 : 5) * 60_000);
    yield* h.service.upsert({ ...input, schedule });
    yield* h.service.runNow({ id: input.id! });
    if (slot.attempts === 2) {
      yield* failRun("provider_error");
      yield* h.poll;
      yield* TestClock.setTime(due - 15 * 60_000);
      yield* h.poll;
    }
    yield* failRun("provider_error");
    yield* h.poll;
    const read = h.service
      .list()
      .pipe(Effect.map(({ tasks }) => tasks.find((t) => t.id === input.id)!));
    const waiting = yield* read;
    assert.equal(waiting.lastRunStatus, "waiting");
    assert.equal(waiting.nextRunAt, slot.retry);
    assert.equal(waiting.execution?.nextEligibleAt, slot.retry);
    assert.equal(waiting.execution?.retryCount, slot.attempts);
    return { ...h, read, waiting };
  });

it.effect.each([morning, afternoon])(
  "retires only the missed provider retry due $retry and keeps the regular slot",
  (slot) =>
    Effect.gen(function* () {
      const h = yield* waitingRetry(slot);
      yield* TestClock.setTime(Date.parse(slot.observed));
      yield* h.poll;
      yield* h.poll;
      const skipped = yield* h.read;
      assert.equal(skipped.nextRunAt, slot.regular);
      assert.equal(yield* Ref.get(h.dispatches), slot.attempts);
      assert.equal(skipped.lastRunStatus, "skipped");
      assert.match(skipped.lastRunError ?? "", /missed.*provider retry/i);
      assert.deepEqual(skipped.execution, {
        ...h.waiting.execution!,
        nextEligibleAt: null,
        reason: skipped.lastRunError,
      });
      assert.equal(skipped.lastRunAt, h.waiting.lastRunAt);
      assert.equal(skipped.runCount, slot.attempts);
      yield* TestClock.setTime(Date.parse(slot.regular));
      yield* h.poll;
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), slot.attempts + 1);
      assert.equal((yield* h.read).lastRunStatus, "running");
      yield* failRun("provider_error");
      yield* h.poll;
      assert.equal((yield* h.read).execution?.retryCount, slot.attempts + 1);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each([
  { label: "at exactly ten minutes", schedule: fixedTime(afternoon.regular), lateMs: 600_000 },
  { label: "on an overdue interval", schedule: input.schedule, lateMs: 600_001 },
] as const)("dispatches the provider retry once $label", ({ schedule, lateMs }) =>
  Effect.gen(function* () {
    const h = yield* waitingRetry(afternoon, schedule);
    yield* TestClock.setTime(Date.parse(afternoon.retry) - 1);
    yield* h.poll;
    assert.deepEqual(yield* h.read, h.waiting);
    yield* TestClock.adjust(lateMs + 1);
    yield* h.poll;
    yield* h.poll;
    assert.equal((yield* h.read).lastRunStatus, "running");
    assert.equal(yield* Ref.get(h.dispatches), 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("reconciles a pending receipt even after the retry window was missed", () =>
  Effect.gen(function* () {
    const h = yield* waitingRetry();
    yield* TestClock.setTime(Date.parse(afternoon.observed));
    yield* h.poll;
    assert.equal((yield* h.read).lastRunStatus, "skipped");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL`;
    yield* h.poll;
    const active = yield* h.read;
    assert.equal(active.lastRunStatus, "running");
    assert.isString(active.execution?.messageId);
    yield* TestClock.setTime(Date.parse(afternoon.regular));
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("does not infer a missed retry from a schedule edit or a later missed regular slot", () =>
  Effect.gen(function* () {
    const h = yield* waitingRetry();
    const schedule = fixedTime("2026-12-19T22:00:00.000Z");
    yield* h.service.upsert({ ...input, schedule });
    yield* TestClock.setTime(Date.parse(afternoon.observed));
    yield* h.poll;
    const edited = yield* h.read;
    assert.notEqual(edited.nextRunAt, afternoon.retry);
    assert.deepEqual(edited.execution, h.waiting.execution);
    yield* TestClock.setTime(Date.parse(edited.nextRunAt!) + 600_001);
    yield* h.poll;
    const missed = yield* h.read;
    assert.equal(missed.nextRunAt, "2026-12-20T22:00:00.000Z");
    assert.equal(missed.lastRunStatus, "waiting");
    assert.deepEqual(missed.execution, h.waiting.execution);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("retains the refused message and quota hold when its fixed-time reset is overdue", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* TestClock.setTime(Date.parse(afternoon.retry) - 60_000);
    yield* h.service.upsert({ ...input, schedule: fixedTime(afternoon.regular) });
    const { task } = yield* h.service.runNow({ id: input.id! });
    yield* Ref.set(h.quota, { blocked: true, resetAt: afternoon.retry });
    yield* failRun("usage_limit");
    yield* h.poll;
    yield* TestClock.setTime(Date.parse(afternoon.observed));
    yield* h.poll;
    const held = (yield* h.service.list()).tasks[0]!;
    assert.equal(held.lastRunStatus, "waiting");
    assert.equal(held.execution?.failureClass, "usage_limit");
    assert.isString(task.execution?.messageId);
    assert.equal(held.execution?.messageId, task.execution?.messageId);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each(
  Object.entries({
    "uncertain effects": {
      outstanding: [
        { id: "a", scope: "inbox", revision: "1", state: "uncertain" as const, dueAt: null },
      ],
    },
    "a linked message": { messageId: "pending" },
    "a precheck hold": { reason: "Precheck unavailable." },
  }),
)("does not replace %s with a missed provider retry", ([, change]) =>
  Effect.gen(function* () {
    const h = yield* waitingRetry();
    const sql = yield* SqlClient.SqlClient;
    const execution = { ...h.waiting.execution!, ...change };
    yield* sql`UPDATE scheduled_tasks SET execution_json = ${JSON.stringify(execution)}`;
    yield* TestClock.setTime(Date.parse(afternoon.observed));
    yield* h.poll;
    const held = yield* h.read;
    assert.equal(held.nextRunAt, afternoon.regular);
    assert.equal(held.lastRunStatus, "waiting");
    assert.deepEqual(held.execution, execution);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each(
  Object.entries({
    claim: "last_run_status = 'running'",
    pause: "enabled = 0, next_run_at = NULL",
    edit: "next_run_at = '2026-12-20T23:00:00.000Z'",
    reconciliation: "execution_json = json_set(execution_json, '$.messageId', 'new')",
  }),
)("a concurrent %s wins over a stale missed-slot write", ([label, update]) =>
  Effect.gen(function* () {
    const h = yield* waitingRetry();
    const sql = yield* SqlClient.SqlClient;
    // The first ordinary skip changes the second row after both were read by the same poll.
    yield* h.service.upsert({
      ...input,
      id: ScheduledTaskId.make("first"),
      schedule: fixedTime(afternoon.regular),
    });
    yield* sql`UPDATE scheduled_tasks SET next_run_at = '2026-12-19T21:00:00.000Z' WHERE task_id = 'first'`;
    yield* sql.unsafe(`CREATE TRIGGER race AFTER UPDATE ON scheduled_tasks WHEN NEW.task_id = 'first'
        BEGIN UPDATE scheduled_tasks SET ${update} WHERE task_id = 'schedule'; END`);
    yield* TestClock.setTime(Date.parse(afternoon.observed));
    yield* h.poll;
    const first = (yield* h.service.list()).tasks.find((t) => t.id === "first")!;
    assert.equal(first.nextRunAt, afternoon.regular);
    assert.equal(first.lastRunStatus, "never");
    assert.equal(first.execution, undefined);
    const current = yield* h.read;
    assert.equal(current.updatedAt, h.waiting.updatedAt);
    assert.equal(current.lastRunStatus, label === "claim" ? "running" : "waiting");
    assert.equal(
      current.nextRunAt,
      label === "pause" ? null : label === "edit" ? "2026-12-20T23:00:00.000Z" : afternoon.retry,
    );
    assert.equal(current.execution?.messageId, label === "reconciliation" ? "new" : null);
    assert.equal(yield* Ref.get(h.dispatches), 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "a sweep that fails goes on at its next slot, and three failed slots in a row switch it off",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert({ ...input, jobKind: "sweep" });
      yield* h.service.runNow({ id: input.id! });
      for (let slot = 1; slot <= 3; slot++) {
        yield* failRun("unknown");
        yield* h.poll;
        const task = (yield* h.service.list()).tasks[0]!;
        assert.equal(task.execution?.failedSlots, slot);
        assert.equal(task.execution?.retryCount, 0);
        if (slot < 3) {
          assert.equal(task.lastRunStatus, "failed");
          assert.equal(task.enabled, true);
          assert.isNotNull(task.nextRunAt);
          assert.match(task.lastRunError ?? "", /3 failed runs in a row switch it off/);
          yield* TestClock.adjust("1 hour");
          yield* h.poll;
          assert.equal(yield* Ref.get(h.dispatches), slot + 1);
        } else {
          assert.equal(task.lastRunStatus, "blocked");
          assert.equal(task.enabled, false);
          assert.equal(task.nextRunAt, null);
          assert.match(task.lastRunError ?? "", /switched itself off/);
        }
      }
      yield* TestClock.adjust("2 hours");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 3);
      // Switching it back on starts the count again.
      const { task: resumed } = yield* h.service.setEnabled({ id: input.id!, enabled: true });
      assert.equal(resumed.lastRunStatus, "never");
      assert.equal(resumed.enabled, true);
      assert.isUndefined(resumed.execution?.failedSlots);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a review's failed-slot count clears when a later slot succeeds", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const sql = yield* SqlClient.SqlClient;
    const h = yield* harness;
    yield* h.service.upsert({ ...input, jobKind: "review" });
    yield* h.service.runNow({ id: input.id! });
    yield* failRun("unknown");
    yield* h.poll;
    assert.equal((yield* h.service.list()).tasks[0]?.execution?.failedSlots, 1);
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 2);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${now}
      WHERE status = 'running'`;
    yield* h.poll;
    const task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "succeeded");
    assert.equal(task.enabled, true);
    assert.isUndefined(task.execution?.failedSlots);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("short retries start again at each new slot of a sweep", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert({ ...input, jobKind: "sweep" });
    yield* h.service.runNow({ id: input.id! });
    for (let attempt = 0; attempt < 3; attempt++) {
      yield* failRun("transport_error", true);
      yield* h.poll;
      if (attempt < 2) {
        assert.equal((yield* h.service.list()).tasks[0]?.lastRunStatus, "waiting");
        yield* TestClock.adjust(attempt === 0 ? "1 minute" : "2 minutes");
        yield* h.poll;
      }
    }
    assert.equal(yield* Ref.get(h.dispatches), 3);
    let task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "failed");
    assert.equal(task.enabled, true);
    assert.equal(task.execution?.retryCount, 0);
    assert.equal(task.execution?.failedSlots, 1);
    yield* TestClock.adjust("1 hour");
    yield* h.poll;
    assert.equal(yield* Ref.get(h.dispatches), 4);
    yield* failRun("transport_error", true);
    yield* h.poll;
    task = (yield* h.service.list()).tasks[0]!;
    assert.equal(task.lastRunStatus, "waiting");
    assert.equal(task.execution?.retryCount, 1);
    assert.equal(task.execution?.failedSlots, 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("switching a schedule off and on again clears its failed-slot count", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert({ ...input, jobKind: "sweep" });
    yield* h.service.runNow({ id: input.id! });
    yield* failRun("unknown");
    yield* h.poll;
    assert.equal((yield* h.service.list()).tasks[0]?.execution?.failedSlots, 1);
    yield* h.service.setEnabled({ id: input.id!, enabled: false });
    const { task } = yield* h.service.setEnabled({ id: input.id!, enabled: true });
    assert.equal(task.enabled, true);
    assert.isNotNull(task.nextRunAt);
    assert.isUndefined(task.execution?.failedSlots);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "a sweep refused on a hold scoped to another model goes on without counting the slot",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const h = yield* harness;
      yield* Ref.set(h.quota, { blocked: true, resetAt, scope: ["fable"] });
      yield* h.service.upsert({ ...input, jobKind: "sweep", modelSelection: claude });
      yield* h.service.runNow({ id: input.id! });
      // A refusal is the provider's limit, not a failed run, so three in a row never switch it off.
      for (let slot = 1; slot <= 3; slot++) {
        if (slot > 1) {
          yield* TestClock.adjust("1 hour");
          yield* h.poll;
          assert.equal(yield* Ref.get(h.dispatches), slot);
        }
        yield* failRun("usage_limit");
        yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.failure.resetAt', ${resetAt})
        WHERE type = 'error'`;
        yield* h.poll;
        const task = (yield* h.service.list()).tasks[0]!;
        assert.isUndefined(task.execution?.failedSlots);
        assert.equal(task.execution?.nextEligibleAt, null);
        assert.equal(task.lastRunStatus, "failed");
        assert.equal(task.enabled, true);
        assert.isNotNull(task.nextRunAt);
      }
      yield* TestClock.adjust("1 hour");
      yield* h.poll;
      assert.equal(yield* Ref.get(h.dispatches), 4);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);
