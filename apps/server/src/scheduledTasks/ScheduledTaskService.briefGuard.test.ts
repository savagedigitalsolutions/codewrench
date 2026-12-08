import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { AGENT_BRIEF_TASK_ID, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const now = "2026-10-24T12:00:00.000Z";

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
      thread_id: null,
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

/** Runs one poll with the brief due before a plain task, and returns what was launched. */
const pollWithBrief = (briefEnabled: boolean) =>
  Effect.gen(function* () {
    yield* insertTask(AGENT_BRIEF_TASK_ID, "2026-10-24T11:00:00.000Z");
    yield* insertTask("plain-task", "2026-10-24T11:01:00.000Z");
    const launched = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const origins = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const plainLaunched = yield* Deferred.make<void>();
    yield* TestClock.setTime(Date.parse(now) + 1_000);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) => {
                  const taskId = input.initialMessage?.scheduledTaskId;
                  return Ref.update(launched, (all) => [...all, taskId]).pipe(
                    Effect.andThen(Ref.update(origins, (all) => [...all, input.origin])),
                    Effect.andThen(
                      taskId === "plain-task"
                        ? Deferred.succeed(plainLaunched, undefined)
                        : Effect.void,
                    ),
                    Effect.as({} as never),
                  );
                },
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              AgentWorkspace.layer,
              NodeCrypto.layer,
              Scheduler.layer,
              ServerSettings.layerTest({
                agentBrief: { ...DEFAULT_SERVER_SETTINGS.agentBrief, enabled: briefEnabled },
              }),
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.await(plainLaunched);
      }),
    );
    const sql = yield* SqlClient.SqlClient;
    const [brief] = yield* sql<{ enabled: number; run_count: number }>`
      SELECT enabled, run_count FROM scheduled_tasks WHERE task_id = ${AGENT_BRIEF_TASK_ID}
    `;
    return { launched: yield* Ref.get(launched), origins: yield* Ref.get(origins), brief };
  }).pipe(Effect.provide(SqlitePersistenceMemory));

it.effect("a due brief does not run while its setting is off, and is paused instead", () =>
  Effect.gen(function* () {
    const { launched, origins, brief } = yield* pollWithBrief(false);
    assert.deepEqual(launched, ["plain-task"]);
    // A thread a scheduled task starts is marked, so lists can tuck it away.
    assert.deepEqual(origins, ["scheduled"]);
    assert.equal(brief?.enabled, 0);
    assert.equal(brief?.run_count, 0);
  }),
);

it.effect("a due brief runs while its setting is on", () =>
  Effect.gen(function* () {
    const { launched, brief } = yield* pollWithBrief(true);
    assert.deepEqual(launched, [AGENT_BRIEF_TASK_ID, "plain-task"]);
    assert.equal(brief?.enabled, 0);
    assert.equal(brief?.run_count, 1);
  }),
);
