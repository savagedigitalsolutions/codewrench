import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AGENT_BRIEF_TASK_ID,
  AgentWorkspaceError,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  agentGoalTaskId,
  type AgentBriefSettings,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import type { RelaySummaryAlertRequest } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as DevicePush from "../push/DevicePush.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentBrief from "./AgentBrief.ts";
import * as AgentDirector from "./AgentDirector.ts";
import { collectBriefFacts } from "./agentBriefFacts.ts";
import { AGENT_BRIEF_PROMPT, briefInputs, composeBriefPrompt } from "./agentBriefPrompt.ts";
import * as AgentWorkspace from "./AgentWorkspace.ts";

const mainThread = ThreadId.make("main-thread");
const projectId = "project-1" as ProjectId;
const OFF = DEFAULT_SERVER_SETTINGS.agentBrief;
const DIRECTOR = DEFAULT_SERVER_SETTINGS.director2;
const ON: AgentBriefSettings = { ...OFF, enabled: true };

const agent: WorkspaceAgent = {
  profile: {
    id: "agent-1",
    name: "Chief of staff",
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
  routineOwnershipVerified: true,
  primaryThreadId: mainThread,
  updatedAt: "2026-10-24T00:00:00.000Z",
};

const at = (iso: string) => DateTime.makeUnsafe(iso);
const shell = (overrides: Partial<Record<keyof OrchestrationV2ThreadShell, unknown>> = {}) =>
  ({
    id: mainThread,
    projectId,
    title: "Main",
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: null,
    deletedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: mainThread },
    settledOverride: null,
    snoozedUntil: null,
    latestRunId: null,
    latestRunCompletedAt: null,
    activeRunId: null,
    hasActionableProposedPlan: false,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    lastError: null,
    updatedAt: at("2026-10-24T07:00:00.000Z"),
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const asking = (id: string, request: string) =>
  shell({
    id,
    title: `Task ${id}`,
    activeRunId: `run-${id}`,
    pendingRuntimeRequest: { id: request, kind: "user_input", createdAt: at("2026-10-24T07:00Z") },
  });

interface FakeMessage {
  readonly id: string;
  readonly runId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly streaming: boolean;
  readonly scheduledTaskId?: string;
  readonly createdAt: DateTime.Utc;
}

interface Fakes {
  readonly shells: Ref.Ref<ReadonlyArray<OrchestrationV2ThreadShell>>;
  readonly messages: Ref.Ref<ReadonlyArray<FakeMessage>>;
  readonly runs: Ref.Ref<ReadonlyArray<{ id: string; userMessageId: string; status: string }>>;
  readonly sent: Ref.Ref<ReadonlyArray<{ text: string; threadId: string }>>;
  readonly pushed: Ref.Ref<ReadonlyArray<DevicePush.SummaryAlert>>;
  /** What went through the relay, and which phones the direct path was told to skip. */
  readonly relayed: Ref.Ref<ReadonlyArray<RelaySummaryAlertRequest>>;
  readonly skipped: Ref.Ref<ReadonlyArray<ReadonlySet<string> | undefined>>;
  readonly snapshotReads: Ref.Ref<number>;
}

const RELAY_PHONES: ReadonlySet<string> = new Set(["relay-phone"]);

const makeLayer = (fakes: Fakes) => {
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getShellSnapshot: () =>
      Ref.update(fakes.snapshotReads, (n) => n + 1).pipe(
        Effect.andThen(Ref.get(fakes.shells)),
        Effect.map((all) => ({ threads: all }) as never),
      ),
    getThreadShell: (id) =>
      Ref.get(fakes.shells).pipe(
        Effect.map((all) => (all.find((candidate) => candidate.id === id) ?? null) as never),
      ),
    sendToThread: (input) =>
      Ref.update(fakes.sent, (all) => [
        ...all,
        { text: input.text, threadId: input.threadId },
      ]).pipe(Effect.as({ run: { id: "run-sent" } } as never)),
    getThreadRecords: (_threadId: unknown, _fields: unknown, filter?: unknown) =>
      Effect.gen(function* () {
        const f = (filter ?? {}) as {
          runIds?: ReadonlyArray<string>;
          messageIds?: ReadonlyArray<string>;
          messageRunIds?: ReadonlyArray<string>;
          messageRoles?: ReadonlyArray<string>;
        };
        const runs = (yield* Ref.get(fakes.runs)).filter(
          (run) => f.runIds === undefined || f.runIds.includes(run.id),
        );
        const messages = (yield* Ref.get(fakes.messages)).filter(
          (m) =>
            (f.messageIds === undefined || f.messageIds.includes(m.id)) &&
            (f.messageRunIds === undefined || f.messageRunIds.includes(m.runId)) &&
            (f.messageRoles === undefined || f.messageRoles.includes(m.role)),
        );
        return { runs, messages } as never;
      }),
    streamDomainEvents: Stream.empty as never,
  });
  const push = Layer.succeed(
    DevicePush.DevicePush,
    DevicePush.DevicePush.of({
      status: Effect.succeed({ ios: true, android: false }),
      register: () => Effect.void,
      unregister: () => Effect.void,
      start: () => Effect.void,
      canSendSummary: Effect.succeed(true),
      sendSummary: (alert, reachedByRelay) =>
        Ref.update(fakes.pushed, (all) => [...all, alert]).pipe(
          Effect.andThen(Ref.update(fakes.skipped, (all) => [...all, reachedByRelay])),
          Effect.as("sent" as const),
        ),
      sendCall: () => Effect.die("The brief never rings."),
    }),
  );
  const relay = Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({
    sendSummary: (alert) =>
      Ref.update(fakes.relayed, (all) => [...all, alert]).pipe(Effect.as(RELAY_PHONES)),
  });
  const base = Layer.mergeAll(
    AgentWorkspace.layer,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: ProviderInstanceId.make("claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: agent.updatedAt,
          models: [
            { slug: "claude-opus-5-5", name: "Test model", isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
      ]),
    }),
    threads,
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    NodeCrypto.layer,
    // No polling loop: these tests move the test clock and run the brief by hand.
    Layer.succeed(
      Scheduler.Scheduler,
      Scheduler.Scheduler.of({ register: () => Effect.void, open: Effect.void }),
    ),
    ServerSettings.layerTest(),
    push,
    relay,
  ).pipe(Layer.provideMerge(SqlitePersistenceMemory));
  return AgentBrief.layer.pipe(
    Layer.provideMerge(ScheduledTaskService.layer),
    Layer.provideMerge(base),
  );
};

const withHarness = <A, E>(
  body: (
    fakes: Fakes,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fakes: Fakes = {
      shells: yield* Ref.make<ReadonlyArray<OrchestrationV2ThreadShell>>([shell()]),
      messages: yield* Ref.make<ReadonlyArray<FakeMessage>>([]),
      runs: yield* Ref.make<ReadonlyArray<{ id: string; userMessageId: string; status: string }>>(
        [],
      ),
      sent: yield* Ref.make<ReadonlyArray<{ text: string; threadId: string }>>([]),
      pushed: yield* Ref.make<ReadonlyArray<DevicePush.SummaryAlert>>([]),
      relayed: yield* Ref.make<ReadonlyArray<RelaySummaryAlertRequest>>([]),
      skipped: yield* Ref.make<ReadonlyArray<ReadonlySet<string> | undefined>>([]),
      snapshotReads: yield* Ref.make(0),
    };
    return yield* Effect.scoped(body(fakes).pipe(Effect.provide(makeLayer(fakes))));
  });

/** Saves the agent and makes it Main, as the Agents tab's picker does. */
const chooseMain = Effect.gen(function* () {
  yield* (yield* AgentWorkspace.AgentWorkspace).save({ agent, expectedRevision: 0 });
  const director = yield* AgentDirector.AgentDirector;
  const { revision, config } = yield* director.snapshot;
  yield* director.configure({
    expectedRevision: revision,
    config: { ...config, agentId: "agent-1" },
  });
});

const briefTask = Effect.gen(function* () {
  const { tasks } = yield* (yield* ScheduledTaskService.ScheduledTaskService).list();
  return tasks.find((task) => task.id === AGENT_BRIEF_TASK_ID);
});

it.effect("creates nothing while the brief is off, then one task in Main's conversation", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* chooseMain;
      const brief = yield* AgentBrief.AgentBrief;
      yield* brief.reconcile(null, OFF);
      yield* brief.reconcile(OFF, { ...OFF, notifyDone: true });
      assert.isUndefined(yield* briefTask);

      yield* brief.reconcile(OFF, ON);
      const task = yield* briefTask;
      assert.equal(task?.enabled, true);
      assert.equal(task?.threadId, mainThread);
      assert.equal(task?.projectId, projectId);
      assert.equal(task?.prompt, AGENT_BRIEF_PROMPT);
      assert.equal(task?.interactionMode, "default");
      assert.deepEqual(task?.schedule, {
        type: "fixed_time",
        timeOfDay: "08:00",
        weekdays: [1, 2, 3, 4, 5],
      });
    }),
  ),
);

it.effect("turning the brief off pauses its task and never deletes it", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* chooseMain;
      const brief = yield* AgentBrief.AgentBrief;
      yield* brief.reconcile(OFF, ON);
      yield* brief.reconcile(ON, OFF);
      const paused = yield* briefTask;
      assert.equal(paused?.enabled, false);
      assert.isNull(paused?.nextRunAt);

      // Changing an alert switch is not a change of the brief: the task stays paused.
      yield* brief.reconcile(OFF, { ...OFF, notifyFailed: false });
      assert.equal((yield* briefTask)?.enabled, false);

      // Turning it on again resumes the same task at the new time.
      yield* brief.reconcile(OFF, { ...ON, timeOfDay: "07:15" });
      const resumed = yield* briefTask;
      assert.equal(resumed?.enabled, true);
      assert.equal(resumed?.schedule.type === "fixed_time" && resumed.schedule.timeOfDay, "07:15");
      assert.equal(
        (yield* (yield* ScheduledTaskService.ScheduledTaskService).list()).tasks.length,
        1,
      );
    }),
  ),
);

it.effect("at startup a task paused in Schedules stays paused while the setting is on", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* chooseMain;
      const brief = yield* AgentBrief.AgentBrief;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      yield* brief.reconcile(OFF, ON);
      yield* tasks.setEnabled({ id: AGENT_BRIEF_TASK_ID, enabled: false });
      yield* brief.reconcile(null, ON);
      assert.equal((yield* briefTask)?.enabled, false);
    }),
  ),
);

it.effect("waits for a Main agent, then creates the brief once there is one", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const brief = yield* AgentBrief.AgentBrief;
      yield* brief.reconcile(OFF, ON);
      assert.isUndefined(yield* briefTask);
      yield* brief.keepInStep;
      assert.isUndefined(yield* briefTask);

      yield* chooseMain;
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({ agentBrief: ON });
      yield* brief.keepInStep;
      const task = yield* briefTask;
      assert.equal(task?.enabled, true);
      assert.equal(task?.threadId, mainThread);
    }),
  ),
);

it.effect("holds the task to the setting: a pause that did not happen is made later", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* chooseMain;
      const settings = yield* ServerSettings.ServerSettingsService;
      const brief = yield* AgentBrief.AgentBrief;
      yield* settings.updateSettings({ agentBrief: ON });
      yield* brief.reconcile(OFF, ON);
      // The setting goes off without its change being applied (as when that pause failed).
      yield* settings.updateSettings({ agentBrief: OFF });
      assert.equal((yield* briefTask)?.enabled, true);
      yield* brief.keepInStep;
      assert.equal((yield* briefTask)?.enabled, false);
      // Resumed by hand in Schedules while the setting is off: paused again, never deleted.
      yield* (yield* ScheduledTaskService.ScheduledTaskService).setEnabled({
        id: AGENT_BRIEF_TASK_ID,
        enabled: true,
      });
      yield* brief.keepInStep;
      assert.equal((yield* briefTask)?.enabled, false);
    }),
  ),
);

it.effect("a brief run is sent the fixed request plus today's facts", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      yield* chooseMain;
      yield* Ref.update(fakes.shells, (all) => [...all, asking("seo", "req-1")]);
      yield* (yield* AgentBrief.AgentBrief).reconcile(OFF, ON);
      yield* (yield* ScheduledTaskService.ScheduledTaskService).runNow({ id: AGENT_BRIEF_TASK_ID });
      const [sent] = yield* Ref.get(fakes.sent);
      assert.equal(sent?.threadId, mainThread);
      assert.isTrue(sent?.text.startsWith(AGENT_BRIEF_PROMPT));
      assert.include(sent?.text ?? "", "Needs me:\n- Task seo: A question is waiting.");
    }),
  ),
);

const briefServices = Effect.gen(function* () {
  return {
    threads: yield* ThreadManagementService.ThreadManagementService,
    agents: yield* AgentWorkspace.AgentWorkspace,
    director: yield* AgentDirector.AgentDirector,
    sql: yield* SqlClient.SqlClient,
  };
});

it.effect("keeps private work in the owner's counts and out of the shared brief", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      yield* chooseMain;
      const services = yield* briefServices;
      const { agents, sql } = services;
      const brief = yield* AgentBrief.AgentBrief;
      yield* TestClock.setTime(Date.parse("2026-10-24T09:00:00.000Z"));
      yield* brief.reconcile(OFF, ON);
      assert.isNull(yield* brief.checkHeadline);
      const lane = "org:finance-admin";
      yield* agents.saveGoals({
        expectedRevision: 0,
        agent: {
          ...agent,
          profile: { ...agent.profile, id: lane },
          primaryThreadId: "opaque-home",
          threadIds: ["opaque-secondary", "director-worker:owned"],
          archivedAt: agent.updatedAt,
          goals: [
            {
              id: "opaque-goal",
              title: "Restricted goal",
              outcome: "Test",
              schedule: { type: "fixed_time", timeOfDay: "12:00" },
              status: "active",
              autonomy: "propose",
              scheduledTaskId: agentGoalTaskId("opaque-goal"),
              createdAt: agent.updatedAt,
              updatedAt: agent.updatedAt,
            },
          ],
        },
      });
      yield* Ref.update(fakes.shells, (all) => [
        ...all,
        asking("seo", "req"),
        shell({
          ...asking("opaque-home", "private"),
          title: "Restricted home",
          latestVisibleMessage: { role: "assistant", text: "Restricted reply" },
        }),
        shell({ id: "opaque-secondary", status: "failed", lastError: "Restricted error" }),
        shell({ id: "agent:" + lane, title: "Restricted canonical", activeRunId: "active" }),
        shell({
          id: "fork",
          title: "Restricted copy",
          lineage: {
            parentThreadId: "opaque-secondary",
            rootThreadId: "opaque-secondary",
            relationshipToParent: "fork",
          },
          latestRunId: "finished",
          latestRunCompletedAt: at("2026-10-24T08:00:00Z"),
        }),
      ]);
      yield* sql`
        INSERT INTO workbench_agent_checkins
          (id, agent_id, goal_id, thread_id, created_at, summary, needs_from_owner, source, status)
        VALUES
          ('one', ${lane}, 'old-goal', 'old-thread', '2026-10-24', 'Test', 'Restricted owner', 'agent', 'pending'),
          ('two', 'agent-1', 'opaque-goal', 'old-wake', '2026-10-24', 'Test', 'Restricted goal', 'agent', 'pending'),
          ('three', 'agent-1', 'g3', 'director-worker:owned', '2026-10-24', 'Test', 'Restricted worker', 'agent', 'pending'),
          ('four', 'agent-1', 'g4', ${mainThread}, '2026-10-24', 'Test', 'Review the report?', 'agent', 'pending')
      `;
      assert.equal(yield* brief.checkHeadline, "1 thing in progress and 7 that need you");
      const facts = yield* collectBriefFacts(services);
      assert.deepEqual(
        facts.shells.map((s) => s.id),
        [mainThread, "seo"],
      );
      assert.deepEqual(
        facts.checkIns.map((c) => c.id),
        ["four"],
      );
      const base = (yield* briefTask)!;
      const inputs = briefInputs({
        facts,
        tasks: [
          { id: "agent-goal:opaque-goal" },
          { id: "agent-goal:" + lane },
          { id: "previous", runThreadId: ThreadId.make("opaque-secondary") },
          { id: "bound", threadId: ThreadId.make("opaque-home") },
          {
            id: "wake",
            threadId: ThreadId.make("director-worker:wake:agent-goal:opaque-goal:123:scheduled"),
          },
          { id: "public", title: "Publish report" },
        ].map((task) => ({
          ...base,
          threadId: null,
          title: "Restricted schedule",
          ...task,
          id: ScheduledTaskId.make(task.id),
          nextRunAt: "2026-10-24T12:00:00.000Z",
        })),
        sinceMs: null,
        nowMs: Date.parse("2026-10-24T09:00:00Z"),
        endOfDayMs: Date.parse("2026-10-24T23:59:59Z"),
      });
      assert.deepEqual(
        inputs.scheduledToday.map((t) => t.title),
        ["Publish report"],
      );
      assert.equal(inputs.headline, "Nothing in progress and 2 that need you");
      assert.notInclude(composeBriefPrompt(AGENT_BRIEF_PROMPT, inputs), "Restricted");
      yield* (yield* ScheduledTaskService.ScheduledTaskService).runNow({ id: AGENT_BRIEF_TASK_ID });
      const [sent] = yield* Ref.get(fakes.sent);
      assert.include(sent!.text, "Task seo: A question is waiting.");
      assert.include(sent!.text, "Review the report?");
      assert.notInclude(sent!.text, "Restricted");
    }),
  ),
);

it.effect("resolves reassigned workers, old goal wakes and uncertain runs before counting", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      yield* chooseMain;
      const services = yield* briefServices;
      const { sql } = services;
      const lane = "org:finance-admin";
      yield* sql`
        INSERT INTO director_items
          (id, title, spec, state, priority, origin, created_at, updated_at, lane_agent_id, requested_by_agent_id, thread_id)
        VALUES
          ('owned', 'Test', 'Test', 'done', 'normal', 'owner', '2026-10-24', '2026-10-24', ${lane}, NULL, 'old-binding'),
          ('asked', 'Test', 'Test', 'done', 'normal', 'owner', '2026-10-24', '2026-10-24', 'agent-1', ${lane}, NULL)
      `;
      yield* sql`
        INSERT INTO agent_director_runs
          (id, task_id, worker_thread_id, message_id, status, created_at)
        VALUES ('run', 'task', 'director-worker:item:asked:on:local', 'message', 'uncertain', '2026-10-24')
      `;
      yield* sql`
        INSERT INTO workbench_agent_checkins
          (id, agent_id, goal_id, thread_id, created_at, summary, needs_from_owner, source, status)
        VALUES ('history', ${lane}, 'retired', 'old-home', '2026-10-23', 'Test', NULL, 'agent', 'dismissed'),
          ('public', 'agent-1', 'goal', ${mainThread}, '2026-10-23', 'Test', 'Public question', 'agent', 'pending')
      `;
      yield* sql`
        INSERT INTO workbench_agent_checkins
          (id, agent_id, goal_id, thread_id, created_at, summary, needs_from_owner, source, status)
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 50)
        SELECT 'item-' || n, 'agent-1', 'another', 'director-worker:item:owned:on:local',
               '2026-10-24', 'Test', 'Restricted question', 'agent', 'pending' FROM numbers
      `;
      yield* sql`
        INSERT INTO scheduled_tasks
          (task_id, title, prompt, enabled, schedule_json, project_id, thread_id, run_thread_id,
           workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
           created_by, creation_source, created_at, updated_at, last_run_status, run_count)
        VALUES
          (${agentGoalTaskId(lane)}, 'Test', 'Test', 0, '{"type":"interval","everyMs":60000}',
           ${projectId}, 'former-home', 'former-run', '{"type":"root"}',
           '{"instanceId":"local","model":"test"}', 'full-access', 'default',
           'user', 'server', ${agent.updatedAt}, ${agent.updatedAt}, 'never', 0)
      `;
      yield* Ref.update(fakes.shells, (all) => [
        ...all,
        asking("former-home", "old1"),
        asking("former-run", "old2"),
        asking("old-binding", "r1"),
        asking("old-home", "r2"),
        asking("director-worker:wake:agent-goal:retired:123:manual", "r3"),
        asking("director-worker:item:asked:on:local", "r4"),
        asking("public-work", "r5"),
      ]);
      const facts = yield* collectBriefFacts(services);
      assert.deepEqual(facts.uncertainRuns, []);
      assert.deepEqual(facts.checkIns, [
        { id: "public", title: "Check-in", detail: "Public question" },
      ]);
      assert.deepEqual(
        facts.shells.map((s) => s.id),
        [mainThread, "public-work"],
      );
    }),
  ),
);

it.effect("does not build a shared brief from threads with unreadable ownership", () =>
  withHarness(() =>
    Effect.gen(function* () {
      yield* chooseMain;
      const services = yield* briefServices;
      const failure = new AgentWorkspaceError({ reason: "storage" });
      const result = yield* Effect.result(
        collectBriefFacts({
          ...services,
          agents: { ...services.agents, list: Effect.fail(failure) },
        }),
      );
      assert.equal(result._tag, "Failure");
    }),
  ),
);

it.effect("the headline goes out on a new question, then at most once per 30 minutes", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      yield* chooseMain;
      const brief = yield* AgentBrief.AgentBrief;
      yield* TestClock.setTime(Date.parse("2026-10-24T09:00:00.000Z"));
      // The first look is a baseline: work already waiting does not alert.
      yield* Ref.update(fakes.shells, (all) => [...all, asking("a", "r1")]);
      assert.isNull(yield* brief.checkHeadline);

      yield* Ref.update(fakes.shells, (all) => [...all, asking("b", "r2")]);
      assert.equal(yield* brief.checkHeadline, "Nothing in progress and 2 that need you");
      const [alert] = yield* Ref.get(fakes.pushed);
      assert.equal(alert?.collapseId, "agent-headline");
      assert.equal(alert?.threadId, mainThread);

      yield* Ref.update(fakes.shells, (all) => [...all, asking("c", "r3")]);
      yield* TestClock.adjust("10 minutes");
      assert.isNull(yield* brief.checkHeadline);
      yield* TestClock.adjust("20 minutes");
      assert.equal(yield* brief.checkHeadline, "Nothing in progress and 3 that need you");
      assert.equal((yield* Ref.get(fakes.pushed)).length, 2);
    }),
  ),
);

it.effect("a goal check-in waiting for the person counts as something that needs them", () =>
  withHarness(() =>
    Effect.gen(function* () {
      const brief = yield* AgentBrief.AgentBrief;
      assert.isNull(yield* brief.checkHeadline);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO workbench_agent_checkins
          (id, agent_id, goal_id, thread_id, run_id, created_at, summary, needs_from_owner, source, status)
        VALUES ('c1', 'agent-1', 'g1', ${mainThread}, NULL, '2026-10-24T08:00:00.000Z',
                'Drafted two replies', 'Approve the reply to Dana?', 'agent', 'pending')
      `;
      assert.equal(yield* brief.checkHeadline, "Nothing in progress and 1 that needs you");
    }),
  ),
);

it.effect("with every alert switched off, the headline reads nothing", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        agentBrief: { ...OFF, notifyNeedsYou: false, notifyDone: false, notifyFailed: false },
      });
      const brief = yield* AgentBrief.AgentBrief;
      yield* Ref.update(fakes.shells, (all) => [...all, asking("a", "r1")]);
      assert.isNull(yield* brief.checkHeadline);
      assert.equal(yield* Ref.get(fakes.snapshotReads), 0);
    }),
  ),
);

it.effect("a thread once asked for on a Director call is news again for anything else", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const brief = yield* AgentBrief.AgentBrief;
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-10-24T08:00:00.000Z";
      const reported = asking("a", "told").id;
      yield* sql`
        INSERT INTO director_voice_work (id, call_id, kind, thread_id, title, state, result_key, created_at, updated_at)
        VALUES ('a', 'call-1', 'session', ${reported}, 'Test job', 'done', 'asked:told', ${at}, ${at})
      `;
      yield* settings.updateSettings({
        director2: { ...DIRECTOR, voiceDirectorReportsBack: true },
      });
      assert.isNull(yield* brief.checkHeadline);
      yield* Ref.update(fakes.shells, (all) => [...all, asking("a", "told")]);
      assert.isNull(yield* brief.checkHeadline);
      yield* Ref.update(fakes.shells, (all) => [
        ...all.filter(({ id }) => id !== reported),
        asking("a", "days later"),
      ]);
      assert.equal(yield* brief.checkHeadline, "Nothing in progress and 1 that needs you");
    }),
  ),
);

it.effect("work asked for on a Director call has its own alert, so the headline stays quiet", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const brief = yield* AgentBrief.AgentBrief;
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-10-24T08:00:00.000Z";
      for (const id of ["a", "b"]) {
        const threadId = asking(id, "r").id;
        yield* sql`
          INSERT INTO director_voice_work (id, call_id, kind, thread_id, title, state, created_at, updated_at)
          VALUES (${id}, 'call-1', 'session', ${threadId}, 'Test job', 'open', ${at}, ${at})
        `;
      }
      yield* settings.updateSettings({
        director2: { ...DIRECTOR, voiceDirectorReportsBack: true },
      });
      assert.isNull(yield* brief.checkHeadline);
      yield* Ref.update(fakes.shells, (all) => [...all, asking("a", "r1")]);
      assert.isNull(yield* brief.checkHeadline);
      // Other work is still news, and the count includes everything.
      yield* Ref.update(fakes.shells, (all) => [...all, asking("other", "r2")]);
      assert.equal(yield* brief.checkHeadline, "Nothing in progress and 2 that need you");
      // Switched off, it alerts as it always did.
      yield* settings.updateSettings({
        director2: { ...DIRECTOR, voiceDirectorReportsBack: false },
      });
      yield* TestClock.adjust("40 minutes");
      yield* Ref.update(fakes.shells, (all) => [...all, asking("b", "r3")]);
      assert.equal(yield* brief.checkHeadline, "Nothing in progress and 3 that need you");
    }),
  ),
);

it.effect("the headline respects the needs-you switch", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ agentBrief: { ...OFF, notifyNeedsYou: false } });
      const brief = yield* AgentBrief.AgentBrief;
      assert.isNull(yield* brief.checkHeadline);
      yield* Ref.update(fakes.shells, (all) => [...all, asking("a", "r1")]);
      assert.isNull(yield* brief.checkHeadline);
      assert.equal((yield* Ref.get(fakes.pushed)).length, 0);
    }),
  ),
);

it.effect("a finished brief is pushed once, and other runs are not", () =>
  withHarness((fakes) =>
    Effect.gen(function* () {
      yield* Ref.set(fakes.runs, [
        {
          id: "run-brief",
          userMessageId: "scheduled-task-message:agent-brief:1:scheduled",
          status: "completed",
        },
        { id: "run-chat", userMessageId: "m-chat", status: "completed" },
      ]);
      yield* Ref.set(fakes.messages, [
        {
          id: "scheduled-task-message:agent-brief:1:scheduled",
          runId: "run-brief",
          role: "user",
          text: "Write my morning brief",
          streaming: false,
          scheduledTaskId: AGENT_BRIEF_TASK_ID,
          createdAt: at("2026-10-24T08:00:00Z"),
        },
        {
          id: "a-brief",
          runId: "run-brief",
          role: "assistant",
          text: "SEO plan: Report is ready. Needs your OK on 3 links.",
          streaming: false,
          createdAt: at("2026-10-24T08:01:00Z"),
        },
        {
          id: "m-chat",
          runId: "run-chat",
          role: "user",
          text: "Pull them.",
          streaming: false,
          createdAt: at("2026-10-24T08:05:00Z"),
        },
      ]);
      const brief = yield* AgentBrief.AgentBrief;
      assert.isTrue(yield* brief.pushBrief(mainThread, RunId.make("run-brief")));
      assert.isFalse(yield* brief.pushBrief(mainThread, RunId.make("run-brief")));
      assert.isFalse(yield* brief.pushBrief(mainThread, RunId.make("run-chat")));
      const sent = {
        title: "Morning brief",
        body: "SEO plan: Report is ready. Needs your OK on 3 links.",
        collapseId: "agent-brief",
        threadId: mainThread,
      };
      assert.deepEqual(yield* Ref.get(fakes.pushed), [sent]);
      // The relay gets it too, and the direct path skips the phones the relay took.
      assert.deepEqual(yield* Ref.get(fakes.relayed), [sent]);
      assert.deepEqual(yield* Ref.get(fakes.skipped), [RELAY_PHONES]);
    }),
  ),
);
