import type { CommandId } from "@t3tools/contracts";
import { delegatedTaskIdentity } from "../orchestration-v2/IdAllocator.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  agentGoalTaskId,
  AgentWorkspaceError,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrgModelGuide,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DelegatedWorkspace from "../orchestration-v2/DelegatedWorkspaceService.ts";
import type { ProviderAdapterV2Shape } from "../orchestration-v2/ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelGuide from "../director/ModelGuide.ts";
import * as RoutingService from "../routing/RoutingService.ts";

/** These suites assert the project boundary, which is the non-default setting. */
const projectScopedSettings = ServerSettings.layerTest({ enableAgentCrossProjectAccess: false });

describe("OrchestratorMcpService", () => {
  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: "terminal result",
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [{ id: childRunId, ordinal: 1, status: "completed" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let hasNestedWork = true;
      let held = true;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? hasNestedWork
                  ? {
                      ...parentProjection,
                      subagents: parentProjection.subagents.map((task) => ({
                        ...task,
                        result: null,
                        status: "running" as const,
                      })),
                    }
                  : parentProjection
                : hasNestedWork
                  ? {
                      ...childProjection,
                      runs: held
                        ? [
                            {
                              ...childProjection.runs[0]!,
                              status: "starting" as const,
                              admissionHoldReason: "Waiting for a free slot (16 running)",
                            },
                          ]
                        : childProjection.runs,
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        threadId: parentThreadId,
        providerSessionId: "provider-session:mcp-ack",
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const queued = yield* service.taskStatus(scope, taskId);
        assert.equal(queued.status, "queued");
        assert.equal(queued.activity?.phase, "held");
        assert.equal(queued.activity?.reason, "Waiting for a free slot (16 running)");
        held = false;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect("does not dispose delivery when a nonterminal task has no active child run", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-child");
      const taskId = NodeId.make("node:mcp-cancel-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel"),
        threadId: parentThreadId,
        providerSessionId: "provider-session:mcp-cancel",
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-unstarted-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect("does not dispose delivery when the child interrupt fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(Effect.fail(new Error("simulated interrupt failure") as never)),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-failed"),
        threadId: parentThreadId,
        providerSessionId: "provider-session:mcp-cancel-failed",
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-failed-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["run.interrupt"],
        );
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect("returns cancel requested when post-interrupt disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        threadId: parentThreadId,
        providerSessionId: "provider-session:mcp-cancel-dispose-failed",
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["run.interrupt", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );
});

describe("capabilityModels", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium", isDefault: true },
      { id: "high", label: "High" },
    ],
  };
  const fastMode = { id: "fastMode", label: "Fast", type: "boolean" as const };
  const models = [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: { optionDescriptors: [effort, fastMode] },
    },
    {
      slug: "claude-opus-4-1",
      name: "Claude Opus 4.1",
      isCustom: false,
      isLegacy: true,
      capabilities: { optionDescriptors: [effort] },
    },
    { slug: "qwen38", name: "qwen38", isCustom: true, capabilities: null },
  ];

  it("summarizes current models with compact choices and names legacy ones by id", () => {
    assert.deepEqual(OrchestratorMcpService.capabilityModels(models, "summary", true), {
      models: [
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          choices: { effort: "low|medium*|high", fastMode: "true|false" },
        },
        { id: "qwen38" },
      ],
      legacyModels: ["claude-opus-4-1"],
    });
  });

  it("stars the catalog's current value, booleans included", () => {
    const selected = [
      {
        ...models[0]!,
        capabilities: {
          optionDescriptors: [
            { ...effort, currentValue: "high" },
            { ...fastMode, currentValue: false },
          ],
        },
      },
    ];
    assert.deepEqual(
      OrchestratorMcpService.capabilityModels(selected, "summary", true).models[0]?.choices,
      { effort: "low|medium|high*", fastMode: "true|false*" },
    );
  });

  it("lists no models for an instance that cannot run child work", () => {
    assert.deepEqual(OrchestratorMcpService.capabilityModels(models, "summary", false), {
      models: [],
    });
  });

  it("returns every model with full descriptors on request", () => {
    const full = OrchestratorMcpService.capabilityModels(models, "full", false).models;
    assert.deepEqual(
      full.map((model) => [model.id, model.label, model.isLegacy ?? false]),
      [
        ["claude-opus-5-5", "Claude Opus 5.5", false],
        ["claude-opus-4-1", "Claude Opus 4.1", true],
        ["qwen38", "qwen38", false],
      ],
    );
    assert.deepEqual(full[0]?.options, [effort, fastMode]);
  });
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    threadId: parentThreadId,
    providerSessionId: "provider-session:mcp-providers",
    providerInstanceId: codexInstanceId,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({ instanceId } as unknown as ProviderAdapterV2Shape)
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const signedOutInstanceId = ProviderInstanceId.make("anthropic-api");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          // Antigravity has a live orchestration adapter through the provider
          // instance registry even though no adapter driver entry exists in
          // the static built-in list.
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          // A second Antigravity instance whose adapter resolves but whose
          // provider state still blocks delegation.
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          forkShadow,
          // Its last real turn was refused for its sign-in: not offered at all.
          {
            ...providerSnapshot({
              instanceId: signedOutInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            }),
            status: "error",
            auth: { status: "unauthenticated" },
            message: "API Error: 400 This API key is not scoped to a workspace.",
          },
        ];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope, { detail: "full" });
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          assert.isUndefined(byId.get(signedOutInstanceId));
          providers = providers.filter((provider) => provider.instanceId !== signedOutInstanceId);
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope, { detail: "full" });
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          // The default summary lists the same targets for instances that can run child work,
          // and none for an instance that cannot.
          const summary = yield* service.capabilities(scope);
          for (const provider of providers) {
            const entry = summary.providers.find(
              (candidate) => candidate.providerInstanceId === provider.instanceId,
            );
            assert.deepEqual(
              entry?.models.map((model) => model.id),
              entry?.canRunChildTask === true ? provider.models.map((model) => model.slug) : [],
            );
          }

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isTrue(
            fork!.constraints.includes("No V2 provider adapter is registered."),
            `expected missing-adapter constraint, got ${fork!.constraints.join(" | ")}`,
          );
          assert.isTrue(
            fork!.constraints.includes("Driver 'forkOnly' is not registered in this build."),
          );
        }).pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(projectScopedSettings),
              Layer.provide(dependencies),
            ),
          ),
        );
      }),
  );

  it.effect(
    "delegates to an Antigravity instance whose adapter resolves through the registry",
    () =>
      Effect.gen(function* () {
        let delegated = false;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId: antigravityInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "ant-model",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(delegated ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    delegated = true;
                  }),
                ),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: antigravityInstanceId,
                driver: ProviderDriverKind.make("antigravity"),
                model: "ant-model",
              }),
            ]),
          }),
          adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: antigravityInstanceId, model: "ant-model" },
            mode: "async",
            clientRequestId: "delegate-antigravity-1",
          });
          assert.equal(result.status, "running");
          assert.equal(result.providerInstanceId, antigravityInstanceId);
          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 1);
          const request = commands[0] as {
            type: string;
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(request.type, "delegated_task.request");
          assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
          assert.equal(request.modelSelection.model, "ant-model");
        }).pipe(
          Effect.provide(
            OrchestratorMcpService.layer.pipe(
              Layer.provide(projectScopedSettings),
              Layer.provide(dependencies),
            ),
          ),
        );
      }),
  );

  it.effect("resolves a driverKind target to a capable Antigravity instance", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId: antigravityInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "ant-model",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("antigravity") },
          mode: "async",
          clientRequestId: "delegate-antigravity-driver-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
        assert.equal(request.modelSelection.model, "ant-model");
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect("lets Auto-Pilot pick the account for a task that names no target", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const routedTasks = yield* Ref.make<ReadonlyArray<RoutingService.SelectInput>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId: antigravityInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "ant-model",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(RoutingService.RoutingService)({
          select: (input) =>
            Ref.update(routedTasks, (tasks) => [...tasks, input]).pipe(
              Effect.as({
                selection: { instanceId: antigravityInstanceId, model: "ant-model" },
                skill: null,
              }),
            ),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          mode: "async",
          clientRequestId: "delegate-autopilot-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          commandId: CommandId;
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
        assert.equal(request.modelSelection.model, "ant-model");
        const routed = (yield* Ref.get(routedTasks))[0]!;
        assert.equal(routed.threadId, delegatedTaskIdentity(request.commandId).threadId);
        assert.equal(routed.messageId, delegatedTaskIdentity(request.commandId).messageId);
        assert.equal(routed.attachSkills, false);
        assert.equal(routed.delegationObjective, "Summarize the diff.");
        assert.ok(routed.eligibleInstanceIds?.includes(antigravityInstanceId));
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect("keeps the target an agent names instead of asking Auto-Pilot", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId: antigravityInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "ant-model",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(RoutingService.RoutingService)({
          select: () => Effect.die("A named target must not be routed"),
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("antigravity") },
          mode: "async",
          clientRequestId: "delegate-antigravity-driver-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
        assert.equal(request.modelSelection.model, "ant-model");
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  describe("own worktree", () => {
    const ownWorktreeTask = {
      id: taskId,
      threadId: parentThreadId,
      runId: parentRunId,
      parentNodeId,
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: codexInstanceId,
      providerThreadId: null,
      childThreadId,
      nativeTaskRef: null,
      prompt: "Implement the fix.",
      title: null,
      model: "gpt-5.4",
      status: "running",
      result: null,
      startedAt: null,
      completedAt: null,
    };

    const newWorkspace: DelegatedWorkspace.DelegatedWorkspace = {
      branch: "fix/child-branch",
      worktreePath: "/repo-worktrees/child",
      workspaceRoot: "/repo",
      created: true,
    };

    const makeHarness = Effect.fn("makeOwnWorktreeHarness")(function* (options: {
      readonly provision: DelegatedWorkspace.DelegatedWorkspaceService["Service"]["provision"];
      readonly existingChild?: { readonly branch: string | null; readonly worktreePath: string };
    }) {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const shellReads = yield* Ref.make(0);
      const provisioned = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const prepared = yield* Ref.make<
        ReadonlyArray<DelegatedWorkspace.DelegatedWorkspacePrepareInput>
      >([]);
      const discarded = yield* Ref.make<ReadonlyArray<DelegatedWorkspace.DelegatedWorkspace>>([]);
      let delegated = false;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [ownWorktreeTask] : [])
                : childProjection,
            ),
          getThreadShell: () =>
            Ref.update(shellReads, (count) => count + 1).pipe(
              Effect.as((options.existingChild ?? null) as never),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: ownWorktreeTask },
                  },
                ],
              } as never),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.succeed(
          DelegatedWorkspace.DelegatedWorkspaceService,
          DelegatedWorkspace.DelegatedWorkspaceService.of({
            provision: (input) =>
              Ref.update(provisioned, (inputs) => [...inputs, input]).pipe(
                Effect.andThen(options.provision(input)),
              ),
            discard: (workspace) => Ref.update(discarded, (items) => [...items, workspace]),
            prepare: (input) => Ref.update(prepared, (inputs) => [...inputs, input]),
          }),
        ),
      );
      return {
        layer: OrchestratorMcpService.layer.pipe(
          Layer.provide(projectScopedSettings),
          Layer.provide(dependencies),
        ),
        dispatched,
        shellReads,
        provisioned,
        prepared,
        discarded,
      };
    });

    it.effect("gives the child the new branch and worktree and starts it after setup", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ provision: () => Effect.succeed(newWorkspace) });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Implement the fix.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            mode: "async",
            clientRequestId: "delegate-own-worktree-1",
            workspaceStrategy: { type: "worktree", baseRef: "main", branch: "fix/child-branch" },
          });
          assert.deepEqual(result.workspace, {
            branch: "fix/child-branch",
            worktreePath: "/repo-worktrees/child",
          });
          assert.deepEqual(yield* Ref.get(harness.provisioned), [
            {
              projectId,
              strategy: { type: "worktree", baseRef: "main", branch: "fix/child-branch" },
            },
          ]);
          const commands = yield* Ref.get(harness.dispatched);
          assert.equal(commands.length, 1);
          const request = commands[0] as {
            readonly type: string;
            readonly commandId: CommandId;
            readonly parentThreadId: ThreadId;
            readonly workspace?: unknown;
          };
          assert.equal(request.type, "delegated_task.request");
          // The parent keeps its own checkout; only the child is pointed elsewhere.
          assert.equal(request.parentThreadId, parentThreadId);
          assert.deepEqual(request.workspace, {
            branch: "fix/child-branch",
            worktreePath: "/repo-worktrees/child",
            deferStart: true,
          });
          const prepared = yield* Ref.get(harness.prepared);
          assert.equal(prepared.length, 1);
          assert.equal(
            prepared[0]?.childThreadId,
            delegatedTaskIdentity(request.commandId).threadId,
          );
          assert.deepEqual(prepared[0]?.workspace, newWorkspace);
          assert.isEmpty(yield* Ref.get(harness.discarded));
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("returns an error and creates no child when provisioning fails", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          provision: () =>
            Effect.fail(
              new DelegatedWorkspace.DelegatedWorkspaceError({
                detail: "Branch 'fix/taken' already exists.",
              }),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const error = yield* service
            .delegateTask(scope, {
              task: "Implement the fix.",
              target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
              mode: "async",
              clientRequestId: "delegate-own-worktree-fail-1",
              workspaceStrategy: { type: "worktree", baseRef: "main", branch: "fix/taken" },
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "orchestration_error");
          assert.include(error.message, "no task was created");
          assert.include(error.message, "Branch 'fix/taken' already exists.");
          assert.isEmpty(yield* Ref.get(harness.dispatched));
          assert.isEmpty(yield* Ref.get(harness.prepared));
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("delegates exactly as before when no workspace strategy is given", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          provision: () => Effect.die("an omitted strategy must not provision"),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Implement the fix.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            mode: "async",
            clientRequestId: "delegate-shared-worktree-1",
          });
          assert.isUndefined(result.workspace);
          assert.equal(yield* Ref.get(harness.shellReads), 0);
          assert.isEmpty(yield* Ref.get(harness.provisioned));
          assert.isEmpty(yield* Ref.get(harness.prepared));
          const commands = yield* Ref.get(harness.dispatched);
          assert.equal(commands.length, 1);
          assert.notProperty(commands[0] as object, "workspace");
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("honours an existing worktree and starts the child at once", () =>
      Effect.gen(function* () {
        const existing: DelegatedWorkspace.DelegatedWorkspace = {
          branch: "fix/stack-2",
          worktreePath: "/repo-worktrees/stack-2",
          workspaceRoot: "/repo",
          created: false,
        };
        const harness = yield* makeHarness({ provision: () => Effect.succeed(existing) });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Implement the fix.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            mode: "async",
            clientRequestId: "delegate-existing-worktree-1",
            workspaceStrategy: {
              type: "existing_worktree",
              worktreePath: "/repo-worktrees/stack-2",
            },
          });
          assert.deepEqual(result.workspace, {
            branch: "fix/stack-2",
            worktreePath: "/repo-worktrees/stack-2",
          });
          assert.deepEqual(yield* Ref.get(harness.provisioned), [
            {
              projectId,
              strategy: { type: "existing_worktree", worktreePath: "/repo-worktrees/stack-2" },
            },
          ]);
          const commands = yield* Ref.get(harness.dispatched);
          assert.deepEqual((commands[0] as { readonly workspace?: unknown }).workspace, {
            branch: "fix/stack-2",
            worktreePath: "/repo-worktrees/stack-2",
            deferStart: false,
          });
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("reuses the child's worktree when the same request is replayed", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          provision: () => Effect.die("a replay must not provision a second worktree"),
          existingChild: { branch: "fix/child-branch", worktreePath: "/repo-worktrees/child" },
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Implement the fix.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            mode: "async",
            clientRequestId: "delegate-own-worktree-1",
            workspaceStrategy: { type: "worktree", baseRef: "main", branch: "fix/child-branch" },
          });
          assert.deepEqual(result.workspace, {
            branch: "fix/child-branch",
            worktreePath: "/repo-worktrees/child",
          });
          assert.isEmpty(yield* Ref.get(harness.provisioned));
          assert.isEmpty(yield* Ref.get(harness.prepared));
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("refuses a new worktree when the owner switched worktrees off", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          provision: () => Effect.die("a switched-off scope must not provision"),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const error = yield* service
            .delegateTask(
              { ...scope, blockedGroups: new Set(["worktree"]) },
              {
                task: "Implement the fix.",
                target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
                mode: "async",
                clientRequestId: "delegate-own-worktree-off-1",
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              },
            )
            .pipe(Effect.flip);
          assert.equal(error.code, "capability_denied");
          assert.isEmpty(yield* Ref.get(harness.provisioned));
          assert.isEmpty(yield* Ref.get(harness.dispatched));
        }).pipe(Effect.provide(harness.layer));
      }),
    );
  });

  it.effect("rejects delegation to a signed-out instance and names one that works", () =>
    Effect.gen(function* () {
      const signedOutInstanceId = ProviderInstanceId.make("anthropic-api");
      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
      const refusal = "API Error: 400 This API key is not scoped to a workspace.";
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: claudeInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            }),
            {
              ...providerSnapshot({
                instanceId: signedOutInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-sonnet-4-6",
              }),
              status: "error",
              auth: { status: "unauthenticated" },
              message: refusal,
            },
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, claudeInstanceId, signedOutInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: signedOutInstanceId },
            mode: "async",
            clientRequestId: "delegate-signed-out-1",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "provider_unavailable");
        assert.include(error.message, refusal);
        // The same driver's working instance is the one named.
        assert.include(error.message, `Use providerInstanceId ${claudeInstanceId} instead`);
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect("rejects delegation to a provider without a registered adapter", () =>
    Effect.gen(function* () {
      const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
      const forkShadow = yield* buildUnavailableProviderSnapshot({
        driverKind: "forkOnly",
        instanceId: forkOnlyInstanceId,
        reason: "Driver 'forkOnly' is not registered in this build.",
        checkedAt: "2026-09-13T00:00:00.000Z",
      });
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            forkShadow,
          ]),
        }),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const byInstance = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: forkOnlyInstanceId },
            mode: "async",
            clientRequestId: "delegate-fork-1",
          })
          .pipe(Effect.flip);
        assert.equal(byInstance.code, "provider_unavailable");
        assert.isTrue(byInstance.message.includes("No V2 provider adapter is registered."));

        const byDriver = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("forkOnly") },
            mode: "async",
            clientRequestId: "delegate-fork-2",
          })
          .pipe(Effect.flip);
        assert.equal(byDriver.code, "provider_unavailable");
        assert.isTrue(
          byDriver.message.includes("No V2 provider adapter is registered for driver forkOnly."),
        );
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(projectScopedSettings),
            Layer.provide(dependencies),
          ),
        ),
      );
    }),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: "gpt-5.4",
                  enabled: testCase.inheritedEnabled,
                }),
                providerSnapshot({
                  instanceId: codexAltInstanceId,
                  driver: testCase.candidateDriver,
                  model: "codex-alt-model",
                  enabled: testCase.peerEnabled,
                }),
              ]),
            }),
            adapterRegistryLayer([codexInstanceId, codexAltInstanceId]),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target = testCase.explicit
              ? ({
                  providerInstanceId:
                    testCase.selectedInstanceId === null
                      ? codexInstanceId
                      : testCase.selectedInstanceId,
                } as const)
              : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              OrchestratorMcpService.layer.pipe(
                Layer.provide(projectScopedSettings),
                Layer.provide(dependencies),
              ),
            ),
          );
        }
      }),
  );
});
describe("OrchestratorMcpService schedules", () => {
  const scheduleProjectId = ProjectId.make("project:schedule-default");
  const scheduleParentThreadId = ThreadId.make("thread:schedule-default-parent");
  const scheduleScope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:schedule-default"),
    threadId: scheduleParentThreadId,
    providerSessionId: "provider-session:schedule-default",
    providerInstanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
    capabilities: new Set(["orchestration", "worktree"]),
    issuedAt: 1,
  };
  const effortOption = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ["low", "medium", "high"].map((id) => ({ id, label: id })),
  };
  const makeScheduleProvider = (
    instanceId: string,
    driver: string,
    models: ReadonlyArray<string>,
    over: Partial<ServerProvider> = {},
  ): ServerProvider =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: models.map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: { optionDescriptors: [effortOption] },
      })),
      ...over,
    }) as unknown as ServerProvider;

  const scheduleGuide: OrgModelGuide = {
    version: 1,
    accounts: {
      antigravity_antigravity_rm_2: { name: "Antigravity - RM 2", effortOption: "effort" },
      antigravity_antigravity_rm: { name: "Antigravity - RM", effortOption: "effort" },
      antigravity_antigravity_alpha: { name: "Antigravity - Alpha", effortOption: "effort" },
      local: { name: "Local" },
    },
    models: {
      "gemini-4-neon": "Gemini 4 Neon",
      "qwen4-35b-a3b": "Qwen4 35B-A3B",
    },
    jobs: {
      planning: {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
        model: "gemini-4-neon",
        effort: "high",
        why: "Planning",
      },
      build: {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
        model: "gemini-4-neon",
        effort: "high",
        why: "Build",
      },
      review: {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
        model: "gemini-4-neon",
        effort: "high",
        why: "Review",
      },
      copy: {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
        model: "gemini-4-neon",
        effort: "medium",
        why: "Copy",
      },
      research: {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
        model: "gemini-4-neon",
        effort: "medium",
        why: "Research",
      },
      sweep: {
        instanceId: ProviderInstanceId.make("local"),
        model: "qwen4-35b-a3b",
        why: "Routine checks",
        fallback: {
          instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
          model: "gemini-4-neon",
          effort: "low",
        },
      },
    },
  };

  interface ScheduleOptions {
    readonly parentSelection: ModelSelection;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly autoPilotAccounts?: Readonly<Record<string, { readonly use?: boolean }>>;
    readonly guide?: OrgModelGuide | null;
    readonly agents?: readonly WorkspaceAgent[] | "unreadable" | "missing";
    readonly tasks?: readonly ScheduledTask[];
    readonly managedPrivate?: ScheduledTaskId;
  }

  const scheduleHarness = (options: ScheduleOptions) =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
      const deleted = yield* Ref.make<ReadonlyArray<ScheduledTaskId>>([]);
      const agents = options.agents ?? [];
      const agentLayer =
        agents === "missing"
          ? Layer.empty
          : Layer.mock(AgentWorkspace.AgentWorkspace)({
              list:
                agents === "unreadable"
                  ? Effect.fail(new AgentWorkspaceError({ reason: "storage" }))
                  : Effect.succeed(agents),
              threadAgent: (id) => {
                const owner =
                  agents === "unreadable"
                    ? undefined
                    : agents.find(
                        (agent) => agent.primaryThreadId === id || agent.threadIds?.includes(id),
                      );
                return Effect.succeed(
                  owner ? { agentId: owner.profile.id, archived: !!owner.archivedAt } : null,
                );
              },
            });
      const parentProjection = {
        thread: {
          id: scheduleParentThreadId,
          projectId: scheduleProjectId,
          modelSelection: options.parentSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        runs: [],
        contextTransfers: [],
        subagents: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const adapterIds = options.providers.map((entry) => entry.instanceId);
      const modelGuideLayer =
        options.guide === undefined
          ? Layer.empty
          : Layer.succeed(ModelGuide.ModelGuide, {
              current: Effect.succeed(options.guide),
              set: () => Effect.void,
            });
      const settingsLayer = ServerSettings.layerTest({
        enableAgentCrossProjectAccess: false,
        ...(options.autoPilotAccounts === undefined
          ? {}
          : { autoPilotAccounts: options.autoPilotAccounts }),
      });
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        settingsLayer,
        agentLayer,
        modelGuideLayer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (id) =>
            Effect.succeed({ ...parentProjection, thread: { ...parentProjection.thread, id } }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options.providers),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed(adapterIds),
          get: (instanceId) =>
            adapterIds.includes(instanceId)
              ? Effect.succeed({ instanceId } as unknown as ProviderAdapterV2Shape)
              : Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                ),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          privateResponsibilities: Effect.succeed(
            new Set(options.managedPrivate ? [options.managedPrivate] : []),
          ),
          list: () => Effect.succeed({ tasks: options.tasks ?? [] }),
          delete: ({ id }) => Ref.update(deleted, (ids) => [...ids, id]).pipe(Effect.as({ id })),
          upsert: (upsertInput) =>
            Ref.update(captured, (items) => [...items, upsertInput]).pipe(
              Effect.as({
                task: {
                  id: upsertInput.id ?? ScheduledTaskId.make("scheduled-task:test-1"),
                  title: upsertInput.title,
                  prompt: upsertInput.prompt,
                  enabled: upsertInput.enabled ?? true,
                  schedule: upsertInput.schedule,
                  projectId: upsertInput.projectId,
                  threadId: upsertInput.threadId ?? null,
                  runThreadId: null,
                  workspaceStrategy: upsertInput.workspaceStrategy,
                  modelSelection: upsertInput.modelSelection,
                  ...(upsertInput.jobKind === undefined ? {} : { jobKind: upsertInput.jobKind }),
                  runtimeMode: upsertInput.runtimeMode,
                  interactionMode: upsertInput.interactionMode,
                  createdBy: upsertInput.createdBy ?? "agent",
                  creationSource: upsertInput.creationSource ?? "mcp",
                  createdAt: "2026-12-13T00:00:00.000Z",
                  updatedAt: "2026-12-13T00:00:00.000Z",
                  nextRunAt: "2026-12-13T01:00:00.000Z",
                  lastRunStatus: "never",
                } as unknown as ScheduledTask,
              }),
            ),
        }),
      );
      const serviceLayer = OrchestratorMcpService.layer.pipe(Layer.provide(dependencies));
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(serviceLayer),
      );
      return { service, captured, deleted };
    });

  const runScheduleTask = (
    options: ScheduleOptions & {
      readonly input: Parameters<
        OrchestratorMcpService.OrchestratorMcpServiceShape["scheduleTask"]
      >[1];
    },
  ) =>
    Effect.gen(function* () {
      const { service, captured } = yield* scheduleHarness(options);
      const summary = yield* service.scheduleTask(scheduleScope, options.input);
      const upserts = yield* Ref.get(captured);
      return { summary, upsert: upserts[0]! };
    });

  const local = ProviderInstanceId.make("local");
  const localOwner = { ...scheduleScope, providerInstanceId: local };
  const other = { ...localOwner, threadId: ThreadId.make("other-agent") };
  const generic = { ...scheduleScope, threadId: ThreadId.make("generic") };
  const input = {
    prompt: "Synthetic prompt",
    schedule: { type: "interval", everyMs: 60_000 },
  } as const;
  const bound = {
    ...input,
    id: ScheduledTaskId.make("bound"),
    title: "Private title",
    threadId: ThreadId.make("secondary"),
    projectId: scheduleProjectId,
    modelSelection: { instanceId: local, model: "test-local" },
    enabled: true,
    workspaceStrategy: { type: "root" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  } satisfies ScheduledTask;
  const goal = { ...bound, id: agentGoalTaskId("opaque-id"), threadId: null };
  const ordinary = {
    ...bound,
    id: ScheduledTaskId.make("ordinary"),
    threadId: other.threadId,
    title: "Shared",
    prompt: "Shared",
  };
  const privateAgent = {
    profile: { id: "org:finance-admin" },
    primaryThreadId: scheduleParentThreadId,
    threadIds: [bound.threadId],
    goals: [{ id: "opaque-id", status: "paused" }],
  } as unknown as WorkspaceAgent;
  const fixtures = {
    agents: [
      privateAgent,
      {
        ...privateAgent,
        profile: { ...privateAgent.profile, id: "org:other" },
        primaryThreadId: other.threadId,
        threadIds: [],
        goals: [{ ...privateAgent.goals![0]!, id: "other-goal" }],
      },
    ],
    tasks: [
      bound,
      goal,
      ordinary,
      { ...ordinary, id: ScheduledTaskId.make("outside"), projectId: ProjectId.make("outside") },
    ],
    parentSelection: bound.modelSelection,
    providers: [
      makeScheduleProvider(local, "claudeAgent", ["test-local"]),
      makeScheduleProvider("codex", "codex", ["test-cloud"]),
    ],
    autoPilotAccounts: { local: { use: false } },
  };

  it.effect("hides private managed responsibilities even before their first worker exists", () =>
    Effect.gen(function* () {
      const { service } = yield* scheduleHarness({ ...fixtures, managedPrivate: ordinary.id });
      assert.deepEqual((yield* service.listScheduledTasks(generic)).tasks, []);
      assert.equal(
        (yield* Effect.flip(service.deleteScheduledTask(generic, { scheduledTaskId: ordinary.id })))
          .code,
        "task_not_found",
      );
    }),
  );

  it.effect(
    "hides private goals and bound schedules from other agents and generic threads, including guessed ids",
    () =>
      Effect.gen(function* () {
        const { service, captured, deleted } = yield* scheduleHarness(fixtures);
        for (const scope of [generic, other]) {
          const listed = yield* service.listScheduledTasks(scope);
          assert.deepEqual(
            listed.tasks.map((task) => task.scheduledTaskId),
            [ordinary.id],
          );
          for (const task of [bound, goal]) {
            const scheduledTaskId = task.id;
            assert.equal(
              (yield* Effect.flip(
                service.updateScheduledTask(scope, { scheduledTaskId, bindToCurrentThread: true }),
              )).code,
              "task_not_found",
            );
            assert.equal(
              (yield* Effect.flip(service.deleteScheduledTask(scope, { scheduledTaskId }))).code,
              "task_not_found",
            );
          }
        }
        assert.deepEqual(yield* Ref.get(captured), []);
        assert.deepEqual(yield* Ref.get(deleted), []);
      }),
  );

  it.effect(
    "requires a verified local owner and preserves private bindings and model selection",
    () =>
      Effect.gen(function* () {
        const { service, captured, deleted } = yield* scheduleHarness(fixtures);
        const target = { providerInstanceId: ProviderInstanceId.make("codex") };
        assert.equal(
          (yield* Effect.flip(service.listScheduledTasks(scheduleScope))).code,
          "capability_denied",
        );
        for (const call of [
          service.scheduleTask(scheduleScope, { ...input, bindToCurrentThread: true }),
          service.scheduleTask(localOwner, input),
          service.scheduleTask(localOwner, { ...input, bindToCurrentThread: true, target }),
          service.updateScheduledTask(localOwner, {
            scheduledTaskId: bound.id,
            bindToCurrentThread: false,
          }),
          service.updateScheduledTask(localOwner, { scheduledTaskId: bound.id, target }),
          service.updateScheduledTask(localOwner, {
            scheduledTaskId: ordinary.id,
            prompt: input.prompt,
          }),
        ])
          assert.equal((yield* Effect.flip(call)).code, "capability_denied");
        assert.deepEqual(yield* Ref.get(captured), []);
        const listed = yield* service.listScheduledTasks(localOwner);
        assert.deepEqual(
          listed.tasks.slice(0, 2).map((task) => task.scheduledTaskId),
          [bound.id, goal.id],
        );
        yield* service.scheduleTask(localOwner, { ...input, bindToCurrentThread: true });
        yield* service.updateScheduledTask(localOwner, {
          scheduledTaskId: bound.id,
          enabled: false,
        });
        assert.deepEqual(
          (yield* Ref.get(captured)).map((task) => [task.threadId, task.modelSelection]),
          [
            [localOwner.threadId, bound.modelSelection],
            [bound.threadId, bound.modelSelection],
          ],
        );
        yield* service.deleteScheduledTask(localOwner, { scheduledTaskId: goal.id });
        assert.deepEqual(yield* Ref.get(deleted), [goal.id]);
      }),
  );

  it.effect(
    "never grants access by thread name and prevents moving private text into another agent's goal",
    () =>
      Effect.gen(function* () {
        const reserved = ThreadId.make("agent:org:finance-admin");
        const otherGoal = { ...ordinary, id: agentGoalTaskId("other-goal") };
        const { service, captured } = yield* scheduleHarness({
          ...fixtures,
          tasks: [
            otherGoal,
            { ...bound, threadId: reserved },
            { ...goal, id: agentGoalTaskId("unknown") },
          ],
        });
        const listed = yield* service.listScheduledTasks(generic);
        assert.deepEqual(
          listed.tasks.map((task) => task.scheduledTaskId),
          [otherGoal.id],
        );
        yield* Effect.flip(service.listScheduledTasks({ ...localOwner, threadId: reserved }));
        yield* Effect.flip(
          service.updateScheduledTask(localOwner, {
            scheduledTaskId: otherGoal.id,
            bindToCurrentThread: true,
            prompt: input.prompt,
          }),
        );
        assert.deepEqual(yield* Ref.get(captured), []);
      }),
  );

  it.effect("fails closed when ownership cannot be read or the owner is archived", () =>
    Effect.gen(function* () {
      for (const agents of [
        "missing",
        "unreadable",
        [{ ...privateAgent, archivedAt: bound.updatedAt }],
      ] as const) {
        const { service, captured, deleted } = yield* scheduleHarness({ ...fixtures, agents });
        yield* Effect.flip(service.listScheduledTasks(localOwner));
        yield* Effect.flip(service.scheduleTask(localOwner, input));
        yield* Effect.flip(service.deleteScheduledTask(localOwner, { scheduledTaskId: bound.id }));
        assert.deepEqual(yield* Ref.get(captured), []);
        assert.deepEqual(yield* Ref.get(deleted), []);
      }
    }),
  );

  it.effect(
    "checks create replays and duplicate matches before they can overwrite a private schedule",
    () =>
      Effect.gen(function* () {
        const replay = {
          ...bound,
          id: ScheduledTaskId.make("scheduled-task:command:mcp:session:schedule-task:retry"),
        };
        const { service, captured } = yield* scheduleHarness({
          ...fixtures,
          tasks: [goal, replay],
        });
        yield* Effect.flip(service.scheduleTask(generic, input));
        yield* Effect.flip(
          service.scheduleTask(
            { ...generic, providerSessionId: "session" },
            {
              ...input,
              prompt: "Replacement",
              clientRequestId: "retry",
            },
          ),
        );
        assert.deepEqual(yield* Ref.get(captured), []);
      }),
  );

  it.effect("keeps ordinary project schedules editable by generic threads and other agents", () =>
    Effect.gen(function* () {
      const { service, captured, deleted } = yield* scheduleHarness(fixtures);
      yield* service.scheduleTask(other, { ...input, prompt: "Other" });
      yield* service.updateScheduledTask(generic, {
        scheduledTaskId: ordinary.id,
        bindToCurrentThread: false,
      });
      yield* service.deleteScheduledTask(other, { scheduledTaskId: ordinary.id });
      assert.deepEqual(
        (yield* Ref.get(captured)).map((task) => task.threadId),
        [null, null],
      );
      assert.deepEqual(yield* Ref.get(deleted), [ordinary.id]);
    }),
  );

  it.effect(
    "defaults fresh schedules to the org Model Guide sweep jobKind instead of pinning retired claudeAgent",
    () =>
      Effect.gen(function* () {
        const providers = [
          makeScheduleProvider("claudeAgent", "claudeAgent", [
            "claude-sonnet-5-5",
            "claude-opus-5-5",
          ]),
          makeScheduleProvider("local", "claudeAgent", ["qwen4-35b-a3b"]),
          makeScheduleProvider("antigravity_antigravity_rm_2", "antigravity", ["gemini-4-neon"]),
          makeScheduleProvider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
        ];
        const { summary, upsert } = yield* runScheduleTask({
          parentSelection: {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
            model: "gemini-4-neon",
          },
          providers,
          autoPilotAccounts: { claudeAgent: { use: false }, local: { use: false } },
          guide: scheduleGuide,
          input: {
            prompt: "Verify spend after fix",
            schedule: { type: "interval", everyMs: 3_600_000 },
          },
        });
        assert.equal(summary.jobKind, "sweep");
        assert.equal(upsert.jobKind, "sweep");
        assert.deepEqual(upsert.modelSelection, {
          instanceId: ProviderInstanceId.make("local"),
          model: "qwen4-35b-a3b",
        });
      }),
  );

  it.effect(
    "respects explicit jobKind with Model Guide resolution and never pins retired claudeAgent",
    () =>
      Effect.gen(function* () {
        const providers = [
          makeScheduleProvider("claudeAgent", "claudeAgent", ["claude-sonnet-5-5"]),
          makeScheduleProvider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
        ];
        const { summary, upsert } = yield* runScheduleTask({
          parentSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-5-5",
          },
          providers,
          autoPilotAccounts: { claudeAgent: { use: false } },
          guide: scheduleGuide,
          input: {
            prompt: "Audit competitor pricing",
            schedule: { type: "interval", everyMs: 3_600_000 },
            jobKind: "research",
          },
        });
        assert.equal(summary.jobKind, "research");
        assert.equal(upsert.jobKind, "research");
        assert.deepEqual(upsert.modelSelection, {
          instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "medium" }],
        });
      }),
  );

  it.effect(
    "moves off retired claudeAgent onto an active Auto-Pilot provider when no Model Guide is loaded",
    () =>
      Effect.gen(function* () {
        const providers = [
          makeScheduleProvider("claudeAgent", "claudeAgent", ["claude-sonnet-5-5"]),
          makeScheduleProvider("antigravity_antigravity_rm_2", "antigravity", ["gemini-4-neon"]),
        ];
        const { upsert } = yield* runScheduleTask({
          parentSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
          providers,
          autoPilotAccounts: { claudeAgent: { use: false } },
          guide: null,
          input: {
            prompt: "Check health",
            schedule: { type: "interval", everyMs: 3_600_000 },
          },
        });
        assert.equal(upsert.jobKind, undefined);
        assert.deepEqual(upsert.modelSelection, {
          instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
          model: "gemini-4-neon",
        });
      }),
  );

  it.effect(
    "preserves explicit target, explicit null jobKind, and thread-bound schedules without injecting a default jobKind",
    () =>
      Effect.gen(function* () {
        const providers = [
          makeScheduleProvider("claudeAgent", "claudeAgent", ["claude-sonnet-5-5"]),
          makeScheduleProvider("antigravity_antigravity_rm", "antigravity", ["gemini-4-neon"]),
          makeScheduleProvider("antigravity_antigravity_rm_2", "antigravity", ["gemini-4-neon"]),
          makeScheduleProvider("local", "claudeAgent", ["qwen4-35b-a3b"]),
        ];
        const autoPilotAccounts = { claudeAgent: { use: false }, local: { use: false } };
        const parentSelection: ModelSelection = {
          instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
          model: "gemini-4-neon",
        };

        const explicitTarget = yield* runScheduleTask({
          parentSelection,
          providers,
          autoPilotAccounts,
          guide: scheduleGuide,
          input: {
            prompt: "Pinned task",
            schedule: { type: "interval", everyMs: 3_600_000 },
            target: {
              providerInstanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
              model: "gemini-4-neon",
            },
          },
        });
        assert.equal(explicitTarget.upsert.jobKind, undefined);
        assert.deepEqual(explicitTarget.upsert.modelSelection, {
          instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
          model: "gemini-4-neon",
        });

        const explicitNullJobKind = yield* runScheduleTask({
          parentSelection,
          providers,
          autoPilotAccounts,
          guide: scheduleGuide,
          input: {
            prompt: "No jobKind task",
            schedule: { type: "interval", everyMs: 3_600_000 },
            jobKind: null,
          },
        });
        assert.equal(explicitNullJobKind.upsert.jobKind, null);
        assert.deepEqual(explicitNullJobKind.upsert.modelSelection, parentSelection);

        const threadBound = yield* runScheduleTask({
          parentSelection,
          providers,
          autoPilotAccounts,
          guide: scheduleGuide,
          input: {
            prompt: "Bound thread check",
            schedule: { type: "interval", everyMs: 3_600_000 },
            bindToCurrentThread: true,
          },
        });
        assert.equal(threadBound.upsert.threadId, scheduleParentThreadId);
        assert.equal(threadBound.upsert.jobKind, undefined);
        assert.deepEqual(threadBound.upsert.modelSelection, parentSelection);
      }),
  );
});
