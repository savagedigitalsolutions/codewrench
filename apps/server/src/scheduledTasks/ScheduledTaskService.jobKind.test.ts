import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type DirectorJobKind,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrgModelGuide,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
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
import * as RoutingService from "../routing/RoutingService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const now = "2026-12-05T10:00:00.000Z";
const projectId = ProjectId.make("project-job-kind");

const pinnedFallbackSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-5-5",
  options: [{ id: "effort", value: "medium" }],
};

const guideV1: OrgModelGuide = {
  version: 1,
  accounts: {
    claudeAgent: { name: "Claude 1", effortOption: "effort" },
    codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
  },
  models: {},
  jobs: {
    planning: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      effort: "high",
      why: "planning",
    },
    build: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      effort: "high",
      fallback: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high" },
      why: "build",
    },
    review: {
      instanceId: "codex",
      model: "gpt-6.2-astra",
      effort: "high",
      fallback: { instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
      why: "review v1",
    },
    copy: {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      effort: "medium",
      why: "copy",
    },
    research: {
      instanceId: "codex",
      model: "gpt-6.2-astra",
      effort: "high",
      why: "research",
    },
    sweep: {
      instanceId: "codex",
      model: "gpt-6.2-astra",
      effort: "low",
      why: "sweep v1",
    },
  },
};

const guideV2: OrgModelGuide = {
  ...guideV1,
  jobs: {
    ...guideV1.jobs,
    review: {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      effort: "medium",
      fallback: { instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
      why: "review v2",
    },
  },
};

const makeTaskInput = (
  id: string,
  overrides: Partial<ScheduledTaskUpsertInput> = {},
): ScheduledTaskUpsertInput => ({
  id: ScheduledTaskId.make(id),
  title: "Nightly review",
  prompt: "Review open diffs",
  projectId,
  threadId: null,
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  workspaceStrategy: { type: "root" },
  modelSelection: pinnedFallbackSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

it.effect("persists, updates, preserves, and clears optional jobKind", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: () => Effect.succeed(null),
              list: Effect.succeed([]),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void, open: Effect.void }),
          ),
        ),
      ),
    );
    const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);

    // Omitting jobKind stores null (backward compatibility).
    const legacy = yield* service.upsert(makeTaskInput("legacy-task"));
    assert.strictEqual(legacy.task.jobKind, null);

    // Creating with jobKind persists it.
    const bound = yield* service.upsert(makeTaskInput("review-task", { jobKind: "review" }));
    assert.strictEqual(bound.task.jobKind, "review");

    // Partial edit omitting jobKind preserves existing jobKind.
    const preserved = yield* service.upsert(
      makeTaskInput("review-task", { prompt: "Review open diffs carefully" }),
    );
    assert.strictEqual(preserved.task.jobKind, "review");

    // Explicit update changes jobKind.
    const changed = yield* service.upsert(
      makeTaskInput("review-task", { jobKind: "build" satisfies DirectorJobKind }),
    );
    assert.strictEqual(changed.task.jobKind, "build");

    // Explicit null clears jobKind.
    const cleared = yield* service.upsert(makeTaskInput("review-task", { jobKind: null }));
    assert.strictEqual(cleared.task.jobKind, null);

    const listed = yield* service.list();
    assert.deepEqual(
      listed.tasks.map((t) => [t.id, t.jobKind]),
      [
        [ScheduledTaskId.make("legacy-task"), null],
        [ScheduledTaskId.make("review-task"), null],
      ],
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "resolves model and fallback live from ModelGuide on fresh runs and picks up guide updates automatically",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const guideRef = yield* Ref.make<OrgModelGuide | null>(guideV1);
      const launches = yield* Ref.make<ReadonlyArray<ModelSelection>>([]);
      const routingCalls = yield* Ref.make<
        ReadonlyArray<{
          readonly current: ModelSelection;
          readonly fallback: ModelSelection | null | undefined;
        }>
      >([]);
      const threadModels = new Map<ThreadId, ModelSelection>();
      let launchCounter = 0;

      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                threadAgent: () => Effect.succeed(null),
                list: Effect.succeed([]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed(
                    threadModels.has(threadId)
                      ? ({
                          id: threadId,
                          projectId,
                          archivedAt: null,
                          interactionMode: "default",
                          activeRunId: null,
                          activeProviderThreadId: ProviderThreadId.make(`pt-${threadId}`),
                          modelSelection: threadModels.get(threadId)!,
                        } as unknown as OrchestrationV2ThreadShell)
                      : null,
                  ),
                getThreadRecords: (threadId) =>
                  Effect.succeed({
                    providerThreads: [
                      {
                        id: ProviderThreadId.make(`pt-${threadId}`),
                        contextUsage: { usedTokens: 1_000 },
                      },
                    ],
                  } as never),
                sendToThread: () => Effect.die("expected fresh launch when model guide changes"),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (request) =>
                  Effect.gen(function* () {
                    launchCounter += 1;
                    const threadId = ThreadId.make(`thread-${launchCounter}`);
                    threadModels.set(threadId, request.modelSelection);
                    yield* Ref.update(launches, (all) => [...all, request.modelSelection]);
                    return { threadId } as never;
                  }),
              }),
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: () => Effect.succeed(null),
                scheduledRunAccount: (input) =>
                  Ref.update(routingCalls, (all) => [
                    ...all,
                    { current: input.current, fallback: input.fallback },
                  ]).pipe(Effect.as(null)),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Ref.get(guideRef),
                set: () => Effect.void,
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );

      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
      const taskId = ScheduledTaskId.make("live-review-schedule");
      yield* service.upsert(makeTaskInput(taskId, { jobKind: "review" }));

      // Run 1: Guide v1 maps review -> codex / gpt-6.2-astra (high). Its Claude Opus fallback is
      // on another account, so this ordinary schedule drops it and waits for its own (2026-12-20).
      yield* service.runNow({ id: taskId });
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = ${taskId}`;

      // Update live Model Guide to v2 WITHOUT modifying the scheduled task.
      yield* Ref.set(guideRef, guideV2);

      // Run 2: picks up Guide v2 -> claudeAgent / claude-sonnet-5-5 (medium) with its same-account
      // Opus fallback, even though Run 1 left a low-context reusable run_thread_id on the old model.
      yield* service.runNow({ id: taskId });

      assert.deepEqual(yield* Ref.get(launches), [
        {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-astra",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-5-5",
          options: [{ id: "effort", value: "medium" }],
        },
      ]);

      assert.deepEqual(yield* Ref.get(routingCalls), [
        {
          current: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-astra",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          fallback: undefined,
        },
        {
          current: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
          fallback: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
      ]);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "resolves jobKind live without RoutingService, keeps null jobKind backward-compatible, and refuses Finance with only cloud choices",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const launches = yield* Ref.make<
        ReadonlyArray<{ readonly task: string; readonly model: ModelSelection }>
      >([]);

      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                threadAgent: () => Effect.succeed(null),
                list: Effect.succeed([
                  {
                    profile: {
                      id: "org:finance-admin",
                      modelSelection: pinnedFallbackSelection,
                    },
                    goals: [{ id: "org:finance-admin", status: "active" }],
                  },
                ] as never),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (request) =>
                  Ref.update(launches, (all) => [
                    ...all,
                    {
                      task: String(request.scheduledTaskId ?? "unknown"),
                      model: request.modelSelection!,
                    },
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (request) =>
                  (request.prepareOnly
                    ? Effect.void
                    : Ref.update(launches, (all) => [
                        ...all,
                        { task: request.title, model: request.modelSelection },
                      ])
                  ).pipe(Effect.as({ threadId: ThreadId.make(`t-${request.title}`) } as never)),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Effect.succeed(guideV1),
                set: () => Effect.void,
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );

      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);

      // 1. jobKind set without RoutingService -> resolves live from ModelGuide.
      yield* service.upsert(makeTaskInput("sweep-task", { title: "sweep-task", jobKind: "sweep" }));
      yield* service.runNow({ id: ScheduledTaskId.make("sweep-task") });

      // 2. jobKind null -> uses stored modelSelection unchanged.
      yield* service.upsert(makeTaskInput("pinned-task", { title: "pinned-task", jobKind: null }));
      yield* service.runNow({ id: ScheduledTaskId.make("pinned-task") });

      // 3. Neither the cloud-only guide nor the saved cloud selection is safe for Finance.
      yield* service.upsert(
        makeTaskInput("agent-goal:org:finance-admin", {
          title: "finance-review",
          jobKind: "review",
        }),
      );
      const refused = yield* service.runNow({
        id: ScheduledTaskId.make("agent-goal:org:finance-admin"),
      });
      assert.equal(refused.task.lastRunStatus, "waiting");
      assert.match(refused.task.lastRunError ?? "", /local/);
      assert.equal(refused.task.runCount, 0);

      const recorded = yield* Ref.get(launches);
      assert.deepEqual(recorded[0], {
        task: "sweep-task",
        model: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-astra",
          options: [{ id: "reasoningEffort", value: "low" }],
        },
      });
      assert.deepEqual(recorded[1], {
        task: "pinned-task",
        model: pinnedFallbackSelection,
      });
      assert.lengthOf(recorded, 2);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
