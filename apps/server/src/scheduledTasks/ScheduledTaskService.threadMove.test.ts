import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  agentGoalTaskId,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentDirector from "../agents/AgentDirector.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../mcp/ThreadMetadataMcpService.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type { ProviderAdapterV2Shape } from "../orchestration-v2/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeOrchestratorV2ReplayLayerWithRegistry } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection: ModelSelection = { instanceId, model: "gpt-5.4" };
const environmentId = EnvironmentId.make("environment:thread-move-test");

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is started by these tests"),
} as ProviderAdapterV2Shape;

const providerSnapshot: ReadonlyArray<ServerProvider> = [
  {
    instanceId,
    driver,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    slashCommands: [],
    skills: [],
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-26T10:00:00.000Z",
    models: [
      {
        slug: modelSelection.model,
        name: "GPT-5.4",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
];

const makeScope = (threadId: ThreadId): McpInvocationScope => ({
  environmentId,
  threadId,
  providerSessionId: `provider-session:${threadId}`,
  providerInstanceId: instanceId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const makeTestLayer = (options?: { readonly enableAgentCrossProjectAccess?: boolean }) => {
  const database = SqlitePersistenceMemory;
  const adapterRegistry = ProviderAdapterRegistry.makeLayer([adapter]);
  const orchestration = makeOrchestratorV2ReplayLayerWithRegistry(
    { name: "scheduled-task-thread-move" },
    adapterRegistry,
    { databaseLayer: database, runEffectWorker: false },
  );
  const threadManagement = ThreadManagementService.layer.pipe(Layer.provide(orchestration));
  const settings = ServerSettings.layerTest({
    enableAgentCrossProjectAccess: options?.enableAgentCrossProjectAccess ?? false,
  }).pipe(Layer.orDie);
  const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(providerSnapshot),
  });
  const base = Layer.mergeAll(
    orchestration,
    ProjectStore.layer,
    threadManagement,
    adapterRegistry,
    providerRegistry,
    settings,
    NodeCrypto.layer,
    McpSessionRegistryTestkit.layer,
    Layer.mock(AgentWorkspace.AgentWorkspace)({
      list: Effect.succeed([]),
      threadAgent: () => Effect.succeed(null),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.succeed(Scheduler.Scheduler, {
      register: () => Effect.void,
      open: Effect.void,
    }),
  ).pipe(Layer.provideMerge(database));

  const scheduledTasks = ScheduledTaskService.layer.pipe(Layer.provideMerge(base));
  return Layer.mergeAll(
    scheduledTasks,
    OrchestratorMcpService.layer.pipe(Layer.provide(scheduledTasks)),
    ThreadMetadataMcpService.layer.pipe(Layer.provide(scheduledTasks)),
  );
};

let projectSequence = 0;

const createProject = Effect.fn("createProject")(function* (
  projectId: ProjectId,
  title: string,
  workspaceRoot: string,
) {
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const now = DateTime.formatIso(yield* DateTime.now);
  projectSequence += 1;
  yield* projectStore.apply({
    sequence: projectSequence,
    eventId: EventId.make(`evt:project:${projectId}:${projectSequence}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title,
      workspaceRoot,
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
});

const createThread = Effect.fn("createThread")(function* (
  threadId: ThreadId,
  projectId: ProjectId,
  title: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd:thread:${threadId}`),
    threadId,
    projectId,
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const moveThread = Effect.fn("moveThread")(function* (
  threadId: ThreadId,
  projectId: ProjectId,
  commandSuffix: string,
  title?: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.metadata.update",
    commandId: CommandId.make(`cmd:move:${threadId}:${commandSuffix}`),
    threadId,
    projectId,
    ...(title === undefined ? {} : { title }),
  });
});

describe("ScheduledTaskService bound schedule migration on thread project move", () => {
  it.effect(
    "immediately migrates paused, blocked, waiting, and running bound schedules while respecting #597 boundaries",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
        const director = yield* AgentDirector.AgentDirector;

        const projectA = ProjectId.make("project:move-source");
        const projectB = ProjectId.make("project:move-target");
        const movedThread = ThreadId.make("thread:move-bound");
        const otherThread = ThreadId.make("thread:move-other");
        const archivedThread = ThreadId.make("thread:move-archived");

        yield* createProject(projectA, "Project A", "/tmp/move-project-a");
        yield* createProject(projectB, "Project B", "/tmp/move-project-b");
        yield* createThread(movedThread, projectA, "Moved thread");
        yield* createThread(otherThread, projectA, "Other thread");
        yield* createThread(archivedThread, projectA, "Archived thread");

        const pausedId = ScheduledTaskId.make("scheduled-task:bound-paused");
        const blockedId = ScheduledTaskId.make("scheduled-task:bound-blocked");
        const waitingId = ScheduledTaskId.make("scheduled-task:bound-waiting");
        const runningId = ScheduledTaskId.make("scheduled-task:bound-running");
        const freshId = ScheduledTaskId.make("scheduled-task:unbound-fresh");
        const reusedId = ScheduledTaskId.make("scheduled-task:unbound-reused");
        const goalId = agentGoalTaskId("goal-stays-put");
        const directorId = ScheduledTaskId.make("scheduled-task:director-managed");
        const otherThreadTaskId = ScheduledTaskId.make("scheduled-task:other-thread");
        const archivedThreadTaskId = ScheduledTaskId.make("scheduled-task:archived-thread");

        const baseTask = {
          schedule: { type: "interval" as const, everyMs: 3_600_000 },
          workspaceStrategy: { type: "root" as const },
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          projectId: projectA,
        };

        yield* scheduledTasks.upsert({
          ...baseTask,
          id: pausedId,
          title: "Paused bound",
          prompt: "Check paused bound task",
          threadId: movedThread,
          enabled: false,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: blockedId,
          title: "Blocked bound",
          prompt: "Check blocked bound task",
          threadId: movedThread,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: waitingId,
          title: "Waiting bound",
          prompt: "Check waiting bound task",
          threadId: movedThread,
          enabled: true,
        });
        const runningCreated = yield* scheduledTasks.upsert({
          ...baseTask,
          id: runningId,
          title: "Running bound",
          prompt: "Check running bound task",
          threadId: movedThread,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: freshId,
          title: "Fresh unbound",
          prompt: "Run in fresh thread",
          threadId: null,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: reusedId,
          title: "Reused unbound",
          prompt: "Run in remembered thread",
          threadId: null,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: goalId,
          title: "Goal wake",
          prompt: "Goal wake prompt",
          threadId: movedThread,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: directorId,
          title: "Director managed",
          prompt: "Director managed prompt",
          threadId: movedThread,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: otherThreadTaskId,
          title: "Other thread bound",
          prompt: "Other thread prompt",
          threadId: otherThread,
          enabled: true,
        });
        yield* scheduledTasks.upsert({
          ...baseTask,
          id: archivedThreadTaskId,
          title: "Archived thread bound",
          prompt: "Archived thread prompt",
          threadId: archivedThread,
          enabled: true,
        });

        // Put rows in blocked / waiting / running states, remember reused run_thread_id,
        // adopt the Director-managed schedule, and archive archivedThread.
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'blocked' WHERE task_id = ${blockedId}`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting' WHERE task_id = ${waitingId}`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running' WHERE task_id = ${runningId}`;
        yield* sql`UPDATE scheduled_tasks SET run_thread_id = ${movedThread} WHERE task_id = ${reusedId}`;
        yield* sql`INSERT INTO agent_director_responsibilities (task_id, worker_thread_id, paused) VALUES (${directorId}, ${"director-worker:test"}, 0)`;
        assert.equal(yield* director.managed(directorId), true);

        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd:archive:archived-thread"),
          threadId: archivedThread,
        });

        // Move both movedThread (active) and archivedThread (archived) from Project A -> Project B.
        yield* moveThread(movedThread, projectB, "active-move");
        yield* moveThread(archivedThread, projectB, "archived-move");

        const byId = new Map((yield* scheduledTasks.list()).tasks.map((task) => [task.id, task]));

        // Eligible bound schedules migrate immediately regardless of paused/blocked/waiting/running state.
        assert.equal(byId.get(pausedId)?.projectId, projectB);
        assert.equal(byId.get(pausedId)?.enabled, false);
        assert.equal(byId.get(blockedId)?.projectId, projectB);
        assert.equal(byId.get(blockedId)?.lastRunStatus, "blocked");
        assert.equal(byId.get(waitingId)?.projectId, projectB);
        assert.equal(byId.get(waitingId)?.lastRunStatus, "waiting");
        assert.equal(byId.get(runningId)?.projectId, projectB);
        assert.equal(byId.get(runningId)?.lastRunStatus, "running");
        // In-flight run CAS fence on updated_at must stay untouched.
        assert.equal(byId.get(runningId)?.updatedAt, runningCreated.task.updatedAt);

        // #597 boundaries: fresh, reused, goal, Director-managed, other-thread, and archived-thread stay put.
        assert.equal(byId.get(freshId)?.projectId, projectA);
        assert.equal(byId.get(reusedId)?.projectId, projectA);
        assert.equal(byId.get(goalId)?.projectId, projectA);
        assert.equal(byId.get(directorId)?.projectId, projectA);
        assert.equal(byId.get(otherThreadTaskId)?.projectId, projectA);
        assert.equal(byId.get(archivedThreadTaskId)?.projectId, projectA);

        // Non-move metadata update (same projectId) does not disturb anything.
        yield* moveThread(movedThread, projectB, "rename-only", "Moved thread renamed");
        const afterRename = new Map(
          (yield* scheduledTasks.list()).tasks.map((task) => [task.id, task]),
        );
        assert.equal(afterRename.get(pausedId)?.projectId, projectB);
        assert.equal(afterRename.get(directorId)?.projectId, projectA);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "lets the moved thread manage and deduplicate paused/blocked/waiting schedules in the new project while revoking old-project agent access",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

        const projectA = ProjectId.make("project:mcp-old");
        const projectB = ProjectId.make("project:mcp-new");
        const movedThread = ThreadId.make("thread:mcp-moved");
        const oldPeerThread = ThreadId.make("thread:mcp-old-peer");

        yield* createProject(projectA, "Old Project", "/tmp/mcp-old");
        yield* createProject(projectB, "New Project", "/tmp/mcp-new");
        yield* createThread(movedThread, projectA, "Thread with schedules");
        yield* createThread(oldPeerThread, projectA, "Old project peer");

        const movedScope = makeScope(movedThread);
        const oldPeerScope = makeScope(oldPeerThread);

        const pausedCreated = yield* mcp.scheduleTask(movedScope, {
          title: "Paused digest",
          prompt: "Summarize paused work",
          enabled: false,
          bindToCurrentThread: true,
          schedule: { type: "interval", everyMs: 3_600_000 },
        });
        const blockedCreated = yield* mcp.scheduleTask(movedScope, {
          title: "Blocked check",
          prompt: "Check blocked queue",
          enabled: true,
          bindToCurrentThread: true,
          schedule: { type: "interval", everyMs: 7_200_000 },
        });
        const waitingCreated = yield* mcp.scheduleTask(movedScope, {
          title: "Waiting sync",
          prompt: "Sync waiting ledger",
          enabled: true,
          bindToCurrentThread: true,
          schedule: { type: "interval", everyMs: 10_800_000 },
        });

        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'blocked' WHERE task_id = ${blockedCreated.scheduledTaskId}`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting' WHERE task_id = ${waitingCreated.scheduledTaskId}`;

        // Before the move, an agent in the old project can see all 3 schedules.
        const oldPeerBefore = yield* mcp.listScheduledTasks(oldPeerScope);
        assert.equal(oldPeerBefore.tasks.length, 3);

        // Move the thread to Project B without firing any scheduled run.
        yield* moveThread(movedThread, projectB, "mcp-move");

        // (a) SQLite / ScheduledTaskService immediately reflects the new projectId.
        const rawById = new Map(
          (yield* scheduledTasks.list()).tasks.map((task) => [task.id, task]),
        );
        assert.equal(rawById.get(pausedCreated.scheduledTaskId)?.projectId, projectB);
        assert.equal(rawById.get(blockedCreated.scheduledTaskId)?.projectId, projectB);
        assert.equal(rawById.get(waitingCreated.scheduledTaskId)?.projectId, projectB);

        // (b) The moved thread's agent in the new project can list, update, deduplicate, and delete them.
        const movedListed = yield* mcp.listScheduledTasks(movedScope);
        assert.deepEqual(
          movedListed.tasks.map((task) => task.scheduledTaskId).toSorted(),
          [
            pausedCreated.scheduledTaskId,
            blockedCreated.scheduledTaskId,
            waitingCreated.scheduledTaskId,
          ].toSorted(),
        );
        for (const task of movedListed.tasks) {
          assert.equal(task.projectId, projectB);
        }

        const updatedPaused = yield* mcp.updateScheduledTask(movedScope, {
          scheduledTaskId: pausedCreated.scheduledTaskId,
          title: "Paused digest (updated in Project B)",
        });
        assert.equal(updatedPaused.scheduledTaskId, pausedCreated.scheduledTaskId);
        assert.equal(updatedPaused.projectId, projectB);
        assert.equal(updatedPaused.title, "Paused digest (updated in Project B)");

        // Creating the same bound schedule again from the moved thread must hit duplicate detection
        // on the migrated row instead of inserting a second schedule.
        const dedupedWaiting = yield* mcp.scheduleTask(movedScope, {
          title: "Waiting sync duplicate attempt",
          prompt: "  sync   waiting ledger ",
          enabled: true,
          bindToCurrentThread: true,
          schedule: { type: "interval", everyMs: 10_800_000 },
        });
        assert.equal(dedupedWaiting.scheduledTaskId, waitingCreated.scheduledTaskId);
        assert.equal((yield* scheduledTasks.list()).tasks.length, 3);

        // (c) Agents in the old project can no longer see, update, or delete any of the moved schedules.
        const oldPeerAfter = yield* mcp.listScheduledTasks(oldPeerScope);
        assert.deepEqual(oldPeerAfter.tasks, []);

        const oldPeerUpdateError = yield* Effect.flip(
          mcp.updateScheduledTask(oldPeerScope, {
            scheduledTaskId: pausedCreated.scheduledTaskId,
            title: "Unauthorized edit from old project",
          }),
        );
        assert.equal(oldPeerUpdateError.code, "task_not_found");

        const oldPeerDeleteError = yield* Effect.flip(
          mcp.deleteScheduledTask(oldPeerScope, {
            scheduledTaskId: waitingCreated.scheduledTaskId,
          }),
        );
        assert.equal(oldPeerDeleteError.code, "task_not_found");

        // Moved thread can still delete its migrated blocked schedule in the new project.
        const deletedBlocked = yield* mcp.deleteScheduledTask(movedScope, {
          scheduledTaskId: blockedCreated.scheduledTaskId,
        });
        assert.equal(deletedBlocked.deleted, true);
        assert.equal((yield* scheduledTasks.list()).tasks.length, 2);
      }).pipe(Effect.provide(makeTestLayer({ enableAgentCrossProjectAccess: false }))),
  );

  it.effect(
    "migrates bound schedules immediately on MCP move_project and notifies subscribeList subscribers",
    () =>
      Effect.gen(function* () {
        const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
        const threadMetadata = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;

        const projectA = ProjectId.make("project:sub-old");
        const projectB = ProjectId.make("project:sub-new");
        const movedThread = ThreadId.make("thread:sub-moved");

        yield* createProject(projectA, "Sub Old", "/tmp/sub-old");
        yield* createProject(projectB, "Sub New", "/tmp/sub-new");
        yield* createThread(movedThread, projectA, "Subscribed thread");

        const pausedId = ScheduledTaskId.make("scheduled-task:sub-paused");
        yield* scheduledTasks.upsert({
          id: pausedId,
          title: "Paused watched schedule",
          prompt: "Watch this task",
          projectId: projectA,
          threadId: movedThread,
          enabled: false,
          schedule: { type: "interval", everyMs: 3_600_000 },
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        const updates = yield* Queue.unbounded<ReadonlyArray<ProjectId>>();
        const watcher = yield* Effect.forkChild(
          scheduledTasks.subscribeList().pipe(
            Stream.take(2),
            Stream.runForEach((snapshot) =>
              Queue.offer(
                updates,
                snapshot.tasks.filter((t) => t.id === pausedId).map((t) => t.projectId),
              ),
            ),
          ),
        );

        const initialProjects = yield* Queue.take(updates);
        assert.deepEqual(initialProjects, [projectA]);

        yield* threadMetadata.update(makeScope(movedThread), {
          action: "move_project",
          projectId: projectB,
          clientRequestId: "move-via-mcp",
        });

        const movedProjects = yield* Queue.take(updates);
        assert.deepEqual(movedProjects, [projectB]);
        yield* Fiber.join(watcher);
      }).pipe(Effect.provide(makeTestLayer({ enableAgentCrossProjectAccess: true }))),
  );
});
