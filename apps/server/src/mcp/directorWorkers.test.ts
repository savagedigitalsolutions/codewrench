import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentApprovalsMcpService from "./AgentApprovalsMcpService.ts";
import * as AgentGoalsMcpService from "./AgentGoalsMcpService.ts";
import * as AgentSecretsMcpService from "./AgentSecretsMcpService.ts";
import * as AgentTeamMcpService from "./AgentTeamMcpService.ts";
import { DIRECTOR_WORKER_DENIED_TOOLS } from "./directorWorkers.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import { OrchestratorToolkitHandlersLive } from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectHandlersLive } from "./toolkits/project/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkitHandlersLive } from "./toolkits/thread/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const workerThreadId = ThreadId.make("director-worker:item:item_1");
const projectId = ProjectId.make("project-director-workers");
const instanceId = ProviderInstanceId.make("codex");

const workerScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-director-workers"),
  threadId: workerThreadId,
  providerSessionId: "provider-session-director-workers",
  providerInstanceId: instanceId,
  capabilities: new Set(["orchestration", "worktree"]),
  issuedAt: 1,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "director-workers", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "director-workers", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const workerShell = {
  id: workerThreadId,
  projectId,
  deletedAt: null,
  archivedAt: null,
  activeRunId: null,
  providerInstanceId: instanceId,
  runtimeMode: "full-access",
  interactionMode: "default",
  modelSelection: { instanceId, model: "gpt-5.4" },
} as unknown as OrchestrationV2ThreadShell;

// Reads of the worker's own thread succeed; anything that would act dies and fails the test.
const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadShell: () => Effect.succeed(workerShell),
  getProjectThreadRecords: () =>
    Effect.succeed({
      thread: workerShell,
      runtimeRequests: [],
      contextTransfers: [],
      turnItems: [],
      runs: [],
      messages: [],
    } as never),
  dispatch: () => Effect.die("dispatched a command"),
});

const registrations = Layer.mergeAll(
  McpServer.toolkit(OrchestratorToolkit).pipe(Layer.provide(OrchestratorToolkitHandlersLive)),
  McpServer.toolkit(ProjectToolkit).pipe(Layer.provide(ProjectHandlersLive)),
  McpServer.toolkit(ThreadToolkit).pipe(Layer.provide(ThreadToolkitHandlersLive)),
).pipe(
  Layer.provideMerge(McpServer.McpServer.layer),
  Layer.provide(
    Layer.mergeAll(
      threads,
      NodeCrypto.layer,
      ServerSettings.layerTest({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
      Layer.mock(AgentTeamMcpService.AgentTeamMcpService)({}),
      Layer.mock(AgentGoalsMcpService.AgentGoalsMcpService)({}),
      Layer.mock(AgentSecretsMcpService.AgentSecretsMcpService)({}),
      Layer.mock(AgentApprovalsMcpService.AgentApprovalsMcpService)({}),
      Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
    ),
  ),
);

const schedule = { type: "interval", everyMs: 3_600_000 };
const argsFor: Record<(typeof DIRECTOR_WORKER_DENIED_TOOLS)[number], Record<string, unknown>> = {
  t3_thread_launch: { title: "More work", message: "Do more" },
  t3_thread_fork: { sourcePoint: { type: "latest_stable" } },
  t3_thread_send: { threadId: "thread-other", message: "Start this" },
  create_threads: { threads: [{ title: "More", prompt: "Do more" }] },
  delegate_task: { task: "Do more" },
  executor_step: { task: "Do more" },
  agent_create: {
    name: "Helper",
    description: "",
    instructions: "Help",
    message: "Help me",
    clientRequestId: "worker-helper",
  },
  agent_send: { agent: "writer", message: "Do my item", clientRequestId: "worker-send" },
  schedule_task: { prompt: "Every hour", schedule },
  update_scheduled_task: { scheduledTaskId: "task-1", enabled: false },
  delete_scheduled_task: { scheduledTaskId: "task-1" },
  run_scheduled_task_now: { taskId: "task-1" },
  goal_set: { title: "Goal", outcome: "Outcome", schedule },
};

it.effect("a Director worker cannot start work outside its own item", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const name of DIRECTOR_WORKER_DENIED_TOOLS) {
      const result = yield* server
        .callTool({ name, arguments: argsFor[name] })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, workerScope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.structuredContent, name).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("Director workers do one item"),
      });
    }
  }).pipe(Effect.provide(registrations)),
);

it.effect("a goal wake may ask another agent but starts no other work outside the board", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const wakeScope = { ...workerScope, threadId: ThreadId.make("director-worker:wake:task-1:1") };
    for (const name of DIRECTOR_WORKER_DENIED_TOOLS) {
      const result = yield* server.callTool({ name, arguments: argsFor[name] }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, wakeScope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.catchDefect(() => Effect.succeed({ structuredContent: { code: "passed" } })),
      );
      if (name === "agent_send") {
        // Not refused by the worker rule; the mocked team service is what answers.
        expect(result.structuredContent, name).not.toMatchObject({ code: "capability_denied" });
      } else {
        expect(result.structuredContent, name).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("A goal wake cannot use"),
        });
      }
    }
  }).pipe(Effect.provide(registrations)),
);
