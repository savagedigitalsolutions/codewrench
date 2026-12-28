import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ChatImageAttachment,
  EnvironmentId,
  DEPARTMENT_CAPACITY_WAIT,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  describeScheduledTaskRunNow,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpAttachmentInput } from "./attachment/input.ts";
import { McpSchema, McpServer, Tool } from "effect/unstable/ai";

import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as AgentWorkspace from "../../agents/AgentWorkspace.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../../provider/Services/ProviderRegistry.ts";
import * as ScheduledTasks from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../McpSessionRegistry.testkit.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { OrchestratorToolkit } from "./orchestrator/tools.ts";
import { PreviewToolkit } from "./preview/tools.ts";
import { PreviewControlsToolkit } from "./previewControls/tools.ts";
import { EnvironmentToolkit } from "./environment/tools.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import { ProjectToolkit } from "./project/tools.ts";
import { AttachmentToolkit } from "./attachment/tools.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { ThreadToolkit } from "./thread/tools.ts";
import { WorktreeToolkit } from "./worktree/tools.ts";
import { DeviceToolkit } from "./device/tools.ts";
import { PullRequestsToolkit } from "./pullRequests/tools.ts";
import { DirectorToolkit } from "./director/tools.ts";
import {
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
  resolveT3McpToolSummaryAction,
} from "@t3tools/shared/t3McpToolPresentation";

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);

it("publishes unique tool names with reference-free object-root inputs", () => {
  const names = new Set<string>();
  for (const toolkit of [
    OrchestratorToolkit,
    PreviewToolkit,
    WorktreeToolkit,
    ThreadToolkit,
    AttachmentToolkit,
    ProjectToolkit,
    EnvironmentToolkit,
    PreviewControlsToolkit,
    DeviceToolkit,
    PullRequestsToolkit,
    DirectorToolkit,
  ]) {
    for (const tool of Object.values(toolkit.tools)) {
      expect(names.has(tool.name)).toBe(false);
      names.add(tool.name);
      const schema = Tool.getJsonSchema(tool);
      expect(schema).toMatchObject({ type: "object" });
      // The published tool catalog must also work with providers without $ref support.
      expect(JSON.stringify(schema), tool.name).not.toContain('"$ref"');
      // Every published tool must have labels for its lifecycle, branding, and a summary.
      const definition = resolveT3McpToolDefinition(tool.name);
      expect(definition, tool.name).not.toBeNull();
      expect(
        definition?.labels.every((label) => label.trim().length > 0),
        tool.name,
      ).toBe(true);
      for (const name of [tool.name, `mcp__t3-code__${tool.name}`, `T3-code.${tool.name}`]) {
        expect(resolveT3McpToolPresentation(name)?.logo, name).toBe("t3-code");
        expect(resolveT3McpToolSummaryAction(name), name).not.toBeNull();
      }
    }
  }
  expect(names.has("t3_thread_publish")).toBe(true);
  expect(names.has("t3_thread_launch")).toBe(true);
  expect(names.has("t3_thread_start")).toBe(false);
});

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  threadId,
  providerSessionId: "mcp-core-session",
  providerInstanceId: ProviderInstanceId.make("codex"),
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

// What the production thread registration needs besides thread storage: run_scheduled_task_now
// reads the orchestrator service, which the registration itself must provide.
const threadToolkitServices = Layer.mergeAll(
  ServerSettings.layerTest(),
  McpSessionRegistryTestkit.layer,
  Layer.mock(AgentWorkspace.AgentWorkspace)({
    threadAgent: () => Effect.succeed(null),
    list: Effect.succeed([]),
  }),
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
);

it.effect("checks capability before accessing services through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.structuredContent).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      McpHttpServer.ThreadToolkitRegistrationLive.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provide(threadToolkitServices),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
      ),
    ),
  ),
);

it.effect("returns a bounded public failure without serializing storage causes", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.structuredContent).toEqual({
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.ThreadToolkitRegistrationLive.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provide(threadToolkitServices),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.fail(
                new OrchestratorProjectionError({
                  threadId,
                  cause: new Error("private-storage-path"),
                }),
              ),
          }),
        ),
      ),
    ),
  ),
);

// Regression: run_scheduled_task_now reads OrchestratorMcpService, which the production
// thread registration did not provide, so every live call died with "Service not found".
it.effect("reaches the orchestrator service from the production thread registration", () => {
  const reads: ThreadId[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-1" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(reads).toEqual([threadId]);
    expect(result.structuredContent).toMatchObject({ code: "orchestration_error" });
  }).pipe(
    Effect.provide(
      McpHttpServer.ThreadToolkitRegistrationLive.pipe(
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provide(threadToolkitServices),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: threadId,
                archivedAt: null,
                deletedAt: null,
                activeRunId: "run-1",
                providerInstanceId: scope.providerInstanceId,
                runtimeMode: "full-access",
                interactionMode: "default",
              } as never),
            getThreadRecords: (id) => {
              reads.push(id);
              return Effect.fail(
                new OrchestratorProjectionError({ threadId: id, cause: new Error("storage") }),
              );
            },
          }),
        ),
      ),
    ),
  );
});

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

describe("run_scheduled_task_now capacity messaging", () => {
  const runToolWithTask = (task: {
    readonly lastRunStatus: "running" | "waiting";
    readonly execution?: {
      readonly failureClass?: string | null;
      readonly quotaProviderId?: string | null;
      readonly nextEligibleAt?: string | null;
      readonly reason?: string | null;
    };
  }) => {
    const taskId = ScheduledTaskId.make("task-1");
    const fullTask = {
      id: taskId,
      title: "Nightly check",
      prompt: "run check",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId: ProjectId.make("mcp-core-project"),
      threadId: null,
      workspaceStrategy: { type: "inherit" },
      modelSelection: {
        instanceId: scope.providerInstanceId,
        model: "gpt-6.3-astra",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: { kind: "user" },
      creationSource: "user",
      createdAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
      nextRunAt: IsoDateTime.make("2026-12-21T19:00:00.000Z"),
      lastRunAt: IsoDateTime.make("2026-12-21T15:00:00.000Z"),
      lastRunStatus: task.lastRunStatus,
      lastRunError: null,
      runCount: task.lastRunStatus === "running" ? 1 : 0,
      execution: task.execution,
    };
    const services = Layer.mergeAll(
      ServerSettings.layerTest(),
      McpSessionRegistryTestkit.layer,
      Layer.mock(AgentWorkspace.AgentWorkspace)({
        threadAgent: () => Effect.succeed(null),
        list: Effect.succeed([]),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [fullTask as never] }),
        privateResponsibilities: Effect.succeed(new Set()),
        runNow: () =>
          Effect.succeed({
            task: fullTask as never,
            ...describeScheduledTaskRunNow(
              fullTask as never,
              Date.parse("2026-12-21T15:00:00.000Z"),
            ),
          }),
      }),
    );

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return yield* server
        .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-1" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    }).pipe(
      Effect.provide(
        McpHttpServer.ThreadToolkitRegistrationLive.pipe(
          Layer.provideMerge(McpServer.McpServer.layer),
          Layer.provide(services),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  id: threadId,
                  archivedAt: null,
                  deletedAt: null,
                  activeRunId: "run-1",
                  providerInstanceId: scope.providerInstanceId,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                } as never),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    projectId: ProjectId.make("mcp-core-project"),
                    archivedAt: null,
                    lineage: { parentThreadId: null },
                  },
                  runs: [],
                  messages: [],
                } as never),
            }),
          ),
        ),
      ),
    );
  };

  it.effect("reports plain Eastern Time capacity wait when parked on a known quota reset", () =>
    Effect.gen(function* () {
      const result = yield* runToolWithTask({
        lastRunStatus: "waiting",
        execution: {
          failureClass: "usage_limit",
          quotaProviderId: "codex",
          nextEligibleAt: IsoDateTime.make("2026-12-21T19:00:00.000Z"),
          reason: "Usage limit",
        },
      });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        taskId: "task-1",
        lastRunStatus: "waiting",
        waitingForCapacity: true,
        waitingUntil: "2026-12-21T19:00:00.000Z",
        message:
          "Waiting for capacity until 2:00 PM EST. The run will start automatically once capacity is available.",
      });
    }),
  );

  it.effect("reports plain unknown-reset capacity wait when parked on department capacity", () =>
    Effect.gen(function* () {
      const result = yield* runToolWithTask({
        lastRunStatus: "waiting",
        execution: {
          failureClass: "validation_error",
          quotaProviderId: null,
          nextEligibleAt: null,
          reason: DEPARTMENT_CAPACITY_WAIT,
        },
      });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        taskId: "task-1",
        lastRunStatus: "waiting",
        waitingForCapacity: true,
        waitingUntil: null,
        message:
          "Waiting for capacity (reset time unknown). The run will start automatically once capacity is available.",
      });
    }),
  );

  it.effect("reports started plainly when the scheduled task is free to run", () =>
    Effect.gen(function* () {
      const result = yield* runToolWithTask({ lastRunStatus: "running" });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        taskId: "task-1",
        lastRunStatus: "running",
        waitingForCapacity: false,
        waitingUntil: null,
        message: "Started. The result shows here when it finishes.",
      });
    }),
  );
});
