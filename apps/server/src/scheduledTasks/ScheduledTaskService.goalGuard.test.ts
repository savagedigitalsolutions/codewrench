import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  agentGoalTaskId,
  type ModelSelection,
  type OrgModelGuide,
  ProviderInstanceId,
  type WorkbenchAgentGoal,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ModelGuide from "../director/ModelGuide.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const now = "2026-09-09T12:00:00.000Z";

const goal = (id: string, status: WorkbenchAgentGoal["status"]): WorkbenchAgentGoal => ({
  id,
  title: `Goal ${id}`,
  outcome: "Keep it done.",
  schedule: { type: "interval", everyMs: 60_000 } as WorkbenchAgentGoal["schedule"],
  autonomy: "propose",
  status,
  scheduledTaskId: agentGoalTaskId(id),
  createdAt: now,
  updatedAt: now,
});

const agent = (
  id: string,
  goals: ReadonlyArray<WorkbenchAgentGoal>,
  archivedAt: string | null,
): WorkspaceAgent => ({
  profile: {
    id,
    name: id,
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
  goals,
  archivedAt,
  updatedAt: now,
});

const insertTask = (id: string, nextRunAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: id,
      title: "task",
      prompt: "Run task",
      enabled: 1,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "project:test",
      thread_id: "thread:test",
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "server",
      created_at: now,
      updated_at: now,
      next_run_at: nextRunAt,
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}`;
  });

it.effect("a due goal task only runs when a live, active goal stands behind it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const workspace = yield* AgentWorkspace.AgentWorkspace;
    yield* workspace.saveGoals({
      agent: agent("live-agent", [goal("live", "active")], null),
      expectedRevision: 0,
    });
    yield* workspace.saveGoals({
      agent: agent("archived-agent", [goal("archived", "active")], "2026-09-01T00:00:00.000Z"),
      expectedRevision: 0,
    });
    yield* workspace.saveGoals({
      agent: agent("paused-agent", [goal("paused", "paused")], null),
      expectedRevision: 0,
    });
    // Due in this order: the poll runs tasks one at a time, so the plain task's dispatch is
    // the receipt that every goal task before it was already decided.
    yield* insertTask("agent-goal:orphan", "2026-09-09T11:00:00.000Z");
    yield* insertTask("agent-goal:archived", "2026-09-09T11:01:00.000Z");
    yield* insertTask("agent-goal:paused", "2026-09-09T11:02:00.000Z");
    yield* insertTask("agent-goal:live", "2026-09-09T11:03:00.000Z");
    yield* insertTask("plan-task", "2026-09-09T11:03:20.000Z");
    yield* insertTask("busy-task", "2026-09-09T11:03:30.000Z");
    yield* sql`UPDATE scheduled_tasks SET thread_id = task_id WHERE task_id IN ('plan-task', 'busy-task')`;
    yield* insertTask("plain-task", "2026-09-09T11:04:00.000Z");

    const sent = yield* Ref.make<
      ReadonlyArray<{ readonly taskId: string | undefined; readonly mode: string }>
    >([]);
    const plainSent = yield* Deferred.make<void>();
    yield* TestClock.setTime(Date.parse(now) + 1_000);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    projectId: "project:test",
                    archivedAt: null,
                    interactionMode: threadId === "plan-task" ? "plan" : "default",
                    activeRunId: threadId === "busy-task" ? "owner-run" : null,
                  } as never),
                sendToThread: (input) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    { taskId: input.scheduledTaskId, mode: input.mode ?? "" },
                  ]).pipe(
                    Effect.andThen(
                      input.scheduledTaskId === "plain-task"
                        ? Deferred.succeed(plainSent, undefined)
                        : Effect.void,
                    ),
                    Effect.as({} as never),
                  ),
              }),
              Layer.succeed(AgentWorkspace.AgentWorkspace, workspace),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        // The poll loop delays before its first pass, so the frozen clock advances once.
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.await(plainSent);
      }),
    );

    // Both the live goal and the ordinary task wait for active owner work.
    assert.deepEqual(yield* Ref.get(sent), [
      { taskId: "agent-goal:live", mode: "queue" },
      { taskId: "plain-task", mode: "queue" },
    ]);
    const rows = yield* sql<{
      task_id: string;
      enabled: number;
      next_run_at: string | null;
      run_count: number;
      last_run_status: string;
      last_wake: string | null;
    }>`SELECT task_id, enabled, next_run_at, run_count, last_run_status,
        json_extract(execution_json, '$.lastWakeMessageId') AS last_wake
      FROM scheduled_tasks ORDER BY task_id`;
    const byId = new Map(rows.map((row) => [row.task_id, row]));
    for (const id of ["plan-task", "busy-task"]) {
      const row = byId.get(id);
      assert.equal(row?.enabled, 1, id);
      assert.isNotNull(row?.next_run_at, id);
      assert.equal(row?.run_count, 0, id);
      assert.equal(row?.last_run_status, "never", id);
    }
    for (const id of ["agent-goal:orphan", "agent-goal:archived", "agent-goal:paused"]) {
      const row = byId.get(id);
      assert.equal(row?.enabled, 0, id);
      assert.isNull(row?.next_run_at, id);
      assert.equal(row?.run_count, 0, id);
      assert.equal(row?.last_run_status, "never", id);
    }
    // A department wake whose outcome is unknown goes on at its next slot (2026-12-20); its
    // next wake first waits for this one to finish. An ordinary task still stops for a person.
    const live = byId.get("agent-goal:live");
    assert.equal(live?.enabled, 1);
    assert.equal(live?.run_count, 1);
    assert.equal(live?.last_run_status, "failed");
    assert.isNotNull(live?.next_run_at);
    assert.match(live?.last_wake ?? "", /^scheduled-task-message:agent-goal:live:/);
    assert.equal(byId.get("plain-task")?.enabled, 0);
  }).pipe(Effect.provide(AgentWorkspace.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory)))),
);

it.effect("a goal wake takes the model guide's effort when its model names none", () =>
  Effect.gen(function* () {
    const workspace = yield* AgentWorkspace.AgentWorkspace;
    yield* workspace.saveGoals({
      agent: agent("guided-agent", [goal("guided", "active")], null),
      expectedRevision: 0,
    });
    yield* insertTask("agent-goal:guided", "2026-09-09T11:00:00.000Z");
    const pick = (effort: string) => ({
      instanceId: "codex",
      model: "gpt-5",
      effort,
      why: "Fits.",
    });
    const guide: OrgModelGuide = {
      version: 1,
      accounts: { codex: { name: "ChatGPT", effortOption: "reasoningEffort" } },
      models: { "gpt-5": "GPT-5" },
      jobs: {
        planning: pick("low"),
        build: pick("high"),
        review: pick("high"),
        copy: pick("high"),
        research: pick("high"),
        sweep: pick("high"),
      },
    };
    const sent = yield* Deferred.make<ModelSelection | undefined>();
    yield* TestClock.setTime(Date.parse(now) + 1_000);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed({
                    projectId: "project:test",
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                  } as never),
                sendToThread: (input) =>
                  Deferred.succeed(sent, input.modelSelection).pipe(Effect.as({} as never)),
              }),
              Layer.succeed(AgentWorkspace.AgentWorkspace, workspace),
              ModelGuide.layer,
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        yield* Effect.provide(
          ModelGuide.ModelGuide.pipe(Effect.flatMap((service) => service.set(guide))),
          context,
        );
        yield* TestClock.adjust("6 seconds");
        assert.deepEqual(yield* Deferred.await(sent), {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
    );
  }).pipe(Effect.provide(AgentWorkspace.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory)))),
);

/**
 * The goal's last wake ended without success: failed and going on, or switched off at the third.
 * `waitSince` is when the next wake first waited for it, if one did.
 */
const lastWakeFailed = (
  taskId: string,
  messageId: string,
  status: "failed" | "blocked",
  waitSince?: string,
) => {
  const failed = status === "failed";
  const execution = JSON.stringify({
    messageId: null,
    lastWakeMessageId: messageId,
    ...(waitSince === undefined ? {} : { lastWakeWaitSince: waitSince }),
    checkedAt: null,
    checkpoint: null,
    outstanding: [],
    retryCount: 0,
    failedSlots: failed ? 1 : 3,
    nextEligibleAt: null,
    reason: "The last run failed.",
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET last_run_status = ${status},
        run_count = ${failed ? 1 : 3},
        enabled = ${failed ? 1 : 0},
        next_run_at = CASE WHEN ${failed ? 1 : 0} = 1 THEN next_run_at ELSE NULL END,
        last_run_error = 'The last run failed.',
        execution_json = ${execution}
      WHERE task_id = ${taskId}`;
  });
};

const wakeRow = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      enabled: number;
      last_run_status: string;
      last_run_error: string | null;
      failed_slots: number | null;
      last_wake: string | null;
      wait_since: string | null;
      next_run_at: string | null;
    }>`SELECT enabled, last_run_status, last_run_error, next_run_at,
        json_extract(execution_json, '$.failedSlots') AS failed_slots,
        json_extract(execution_json, '$.lastWakeMessageId') AS last_wake,
        json_extract(execution_json, '$.lastWakeWaitSince') AS wait_since
      FROM scheduled_tasks WHERE task_id = ${taskId}`;
    return rows[0];
  });

/**
 * A scheduler whose poll the test runs by hand. The thread `runningThreadId` has an active run
 * until `stillRunning` is set false, and cannot be read while `shellFails` is set; every thread
 * command and sent wake is recorded.
 */
const wakeHarness = (runningThreadId: string) =>
  Effect.gen(function* () {
    const workspace = yield* AgentWorkspace.AgentWorkspace;
    const stillRunning = yield* Ref.make(true);
    const shellFails = yield* Ref.make(false);
    const sent = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const commands = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const context = yield* Layer.build(
      Layer.provideMerge(
        ScheduledTaskService.layer,
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shellFails).pipe(
                Effect.flatMap((fails) =>
                  fails && threadId === runningThreadId
                    ? Effect.die("thread store unavailable")
                    : Ref.get(stillRunning).pipe(
                        Effect.map(
                          (running) =>
                            ({
                              projectId: "project:test",
                              archivedAt: null,
                              interactionMode: "default",
                              activeRunId:
                                running && threadId === runningThreadId ? "run-old" : null,
                            }) as never,
                        ),
                      ),
                ),
              ),
            sendToThread: (input) =>
              Ref.update(sent, (all) => [...all, input.scheduledTaskId]).pipe(
                Effect.as({} as never),
              ),
            dispatch: (command) =>
              Ref.update(commands, (all) => [...all, command]).pipe(Effect.as({} as never)),
          }),
          Layer.succeed(AgentWorkspace.AgentWorkspace, workspace),
          NodeCrypto.layer,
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
    );
    return {
      service: Context.get(context, ScheduledTaskService.ScheduledTaskService),
      poll: Effect.flatten(Ref.get(poll)),
      stillRunning,
      shellFails,
      sent,
      commands,
    };
  });

it.effect(
  "a goal's next wake waits while its failed last wake still runs, then archives that wake first",
  () =>
    Effect.gen(function* () {
      const workspace = yield* AgentWorkspace.AgentWorkspace;
      yield* workspace.saveGoals({
        agent: agent("live-agent", [goal("live", "active")], null),
        expectedRevision: 0,
      });
      const taskId = agentGoalTaskId("live");
      yield* insertTask(taskId, "2026-09-09T11:00:00.000Z");
      yield* lastWakeFailed(taskId, "scheduled-task-message:old", "failed");
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const h = yield* wakeHarness("director-worker:wake:old");

      // 1. The last wake is still running: Run Now is refused, and the due slot waits with the
      // reason shown instead of sending a second wake beside it.
      const refused = yield* Effect.result(h.service.runNow({ id: taskId }));
      assert.equal(refused._tag, "Failure");
      assert.match(
        refused._tag === "Failure" ? refused.failure.message : "",
        /last run of this goal is still finishing/,
      );
      yield* h.poll;
      const waiting = yield* wakeRow(taskId);
      assert.equal(waiting?.last_run_status, "failed");
      assert.equal(waiting?.enabled, 1);
      assert.match(waiting?.last_run_error ?? "", /last wake of this department is still running/);
      assert.equal(waiting?.last_wake, "scheduled-task-message:old");
      assert.deepEqual(yield* Ref.get(h.sent), []);
      assert.deepEqual(yield* Ref.get(h.commands), []);

      // 2. It ended: the next poll archives it, so nothing can resume it beside the new wake
      // (a usage-limit resume or Auto-Pilot failover skips archived threads), then sends the wake.
      yield* Ref.set(h.stillRunning, false);
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.commands), [
        {
          type: "thread.archive",
          commandId: "scheduled-task-wake-archive:scheduled-task-message:old",
          threadId: "director-worker:wake:old",
        },
      ]);
      assert.deepEqual(yield* Ref.get(h.sent), [taskId]);
      assert.isNull((yield* wakeRow(taskId))?.last_wake);
    }).pipe(
      Effect.scoped,
      Effect.provide(AgentWorkspace.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory))),
    ),
);

it.effect(
  "a goal switched back on after its third failed wake still waits for that wake to end",
  () =>
    Effect.gen(function* () {
      const workspace = yield* AgentWorkspace.AgentWorkspace;
      yield* workspace.saveGoals({
        agent: agent("live-agent", [goal("live", "active")], null),
        expectedRevision: 0,
      });
      const taskId = agentGoalTaskId("live");
      yield* insertTask(taskId, "2026-09-09T11:00:00.000Z");
      // Its next wake had waited for it since 10:00 when the schedule switched off.
      yield* lastWakeFailed(
        taskId,
        "scheduled-task-message:third",
        "blocked",
        "2026-09-09T10:00:00.000Z",
      );
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const h = yield* wakeHarness("director-worker:wake:third");

      // Switching it back on clears the failed count and that old wait, but keeps the wake it
      // must wait for.
      yield* h.service.setEnabled({ id: taskId, enabled: true });
      const enabled = yield* wakeRow(taskId);
      assert.equal(enabled?.enabled, 1);
      assert.equal(enabled?.last_run_status, "never");
      assert.isNull(enabled?.failed_slots);
      assert.isNull(enabled?.wait_since);
      assert.equal(enabled?.last_wake, "scheduled-task-message:third");
      assert.isString(enabled?.next_run_at);

      const refused = yield* Effect.result(h.service.runNow({ id: taskId }));
      assert.equal(refused._tag, "Failure");
      assert.deepEqual(yield* Ref.get(h.sent), []);

      // Its first slot back waits without counting: the wait starts afresh, not from 10:00.
      yield* TestClock.setTime(Date.parse(enabled?.next_run_at ?? "") + 1_000);
      yield* h.poll;
      const resumed = yield* wakeRow(taskId);
      assert.equal(resumed?.enabled, 1);
      assert.isNull(resumed?.failed_slots);
      assert.match(resumed?.last_run_error ?? "", /last wake of this department is still running/);
      assert.deepEqual(yield* Ref.get(h.sent), []);

      yield* Ref.set(h.stillRunning, false);
      yield* h.service.runNow({ id: taskId });
      assert.deepEqual(yield* Ref.get(h.commands), [
        {
          type: "thread.archive",
          commandId: "scheduled-task-wake-archive:scheduled-task-message:third",
          threadId: "director-worker:wake:third",
        },
      ]);
      assert.deepEqual(yield* Ref.get(h.sent), [taskId]);
    }).pipe(
      Effect.scoped,
      Effect.provide(AgentWorkspace.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory))),
    ),
);

it.effect(
  "a failed wake still running a full slot into the next wake's wait counts each further slot until its schedule switches off",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const workspace = yield* AgentWorkspace.AgentWorkspace;
      yield* workspace.saveGoals({
        agent: agent("live-agent", [goal("live", "active")], null),
        expectedRevision: 0,
      });
      const taskId = agentGoalTaskId("live");
      // The last wake started at 10:00 and ran for two hours before it failed. Its next slot,
      // 12:00:30, first waits for it at 12:00:31, so a full slot into that wait is 12:01:31.
      yield* insertTask(taskId, "2026-09-09T12:00:30.000Z");
      yield* sql`UPDATE scheduled_tasks SET last_run_at = '2026-09-09T10:00:00.000Z'
        WHERE task_id = ${taskId}`;
      yield* lastWakeFailed(taskId, "scheduled-task-message:stuck", "failed");
      yield* TestClock.setTime(Date.parse("2026-09-09T12:00:31.000Z"));
      const h = yield* wakeHarness("director-worker:wake:stuck");

      // 1. Its next slot waits for it without counting, however long ago it started, and notes
      // when the wait began.
      yield* h.poll;
      const waiting = yield* wakeRow(taskId);
      assert.equal(waiting?.failed_slots, 1);
      assert.equal(waiting?.enabled, 1);
      assert.equal(waiting?.wait_since, "2026-09-09T12:00:31.000Z");
      assert.match(waiting?.last_run_error ?? "", /last wake of this department is still running/);

      // 2. Less than a full slot into the wait, it still waits without counting.
      yield* TestClock.setTime(Date.parse("2026-09-09T12:01:00.000Z"));
      yield* h.poll;
      const stillWaiting = yield* wakeRow(taskId);
      assert.equal(stillWaiting?.failed_slots, 1);
      assert.equal(stillWaiting?.wait_since, "2026-09-09T12:00:31.000Z");

      // 3. A full slot into the wait it still runs: that slot counts as failed, and the schedule
      // goes on.
      yield* TestClock.setTime(Date.parse("2026-09-09T12:01:31.000Z"));
      yield* h.poll;
      const counted = yield* wakeRow(taskId);
      assert.equal(counted?.failed_slots, 2);
      assert.equal(counted?.last_run_status, "failed");
      assert.equal(counted?.enabled, 1);
      assert.equal(counted?.last_wake, "scheduled-task-message:stuck");
      assert.match(
        counted?.last_run_error ?? "",
        /\(thread director-worker:wake:stuck\) was still running a full slot later, so the schedule goes on at its next time/,
      );

      // 4. Its next slot is the third failed one in a row, so the schedule switches itself off.
      yield* TestClock.setTime(Date.parse("2026-09-09T12:02:32.000Z"));
      yield* h.poll;
      const off = yield* wakeRow(taskId);
      assert.equal(off?.failed_slots, 3);
      assert.equal(off?.last_run_status, "blocked");
      assert.equal(off?.enabled, 0);
      assert.match(
        off?.last_run_error ?? "",
        /switched itself off\. The last wake of this department \(thread director-worker:wake:stuck\) was still running a full slot later\./,
      );
      assert.deepEqual(yield* Ref.get(h.sent), []);
      assert.deepEqual(yield* Ref.get(h.commands), []);
    }).pipe(
      Effect.scoped,
      Effect.provide(AgentWorkspace.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory))),
    ),
);

it.effect(
  "a goal's next wake waits while its last wake's thread cannot be read, then archives it first",
  () =>
    Effect.gen(function* () {
      const workspace = yield* AgentWorkspace.AgentWorkspace;
      yield* workspace.saveGoals({
        agent: agent("live-agent", [goal("live", "active")], null),
        expectedRevision: 0,
      });
      const taskId = agentGoalTaskId("live");
      yield* insertTask(taskId, "2026-09-09T11:00:00.000Z");
      yield* lastWakeFailed(taskId, "scheduled-task-message:unread", "failed");
      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const h = yield* wakeHarness("director-worker:wake:unread");
      yield* Ref.set(h.shellFails, true);

      // 1. Its thread cannot be read: Run Now is refused, and the due slot waits with the reason
      // shown, without counting or sending a wake beside one it cannot see.
      const refused = yield* Effect.result(h.service.runNow({ id: taskId }));
      assert.equal(refused._tag, "Failure");
      assert.match(
        refused._tag === "Failure" ? refused.failure.message : "",
        /last run of this goal could not be checked/,
      );
      yield* h.poll;
      yield* h.poll;
      const waiting = yield* wakeRow(taskId);
      assert.equal(waiting?.failed_slots, 1);
      assert.equal(waiting?.last_run_status, "failed");
      assert.equal(waiting?.enabled, 1);
      assert.match(waiting?.last_run_error ?? "", /could not be checked or archived/);
      assert.equal(waiting?.last_wake, "scheduled-task-message:unread");
      assert.deepEqual(yield* Ref.get(h.sent), []);
      assert.deepEqual(yield* Ref.get(h.commands), []);

      // 2. A full slot into the wait it still cannot be read: that slot counts as failed, and the
      // reason names the thread to look at.
      yield* TestClock.setTime(Date.parse(now) + 61_000);
      yield* h.poll;
      const counted = yield* wakeRow(taskId);
      assert.equal(counted?.failed_slots, 2);
      assert.equal(counted?.last_run_status, "failed");
      assert.equal(counted?.enabled, 1);
      assert.match(
        counted?.last_run_error ?? "",
        /\(thread director-worker:wake:unread\) still could not be checked or archived a full slot later, so the schedule goes on at its next time/,
      );
      assert.deepEqual(yield* Ref.get(h.sent), []);
      assert.deepEqual(yield* Ref.get(h.commands), []);

      // 3. It can be read again and has ended: at its next slot it is archived first, then the new
      // wake goes out.
      yield* Ref.set(h.shellFails, false);
      yield* Ref.set(h.stillRunning, false);
      yield* TestClock.setTime(Date.parse(counted?.next_run_at ?? ""));
      yield* h.poll;
      assert.deepEqual(yield* Ref.get(h.commands), [
        {
          type: "thread.archive",
          commandId: "scheduled-task-wake-archive:scheduled-task-message:unread",
          threadId: "director-worker:wake:unread",
        },
      ]);
      assert.deepEqual(yield* Ref.get(h.sent), [taskId]);
      const sentRow = yield* wakeRow(taskId);
      assert.isNull(sentRow?.last_wake);
      assert.isNull(sentRow?.wait_since);
    }).pipe(
      Effect.scoped,
      Effect.provide(AgentWorkspace.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory))),
    ),
);
