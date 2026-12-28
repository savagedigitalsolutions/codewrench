import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  AgentWorkspaceError,
  EnvironmentId,
  EventId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentReplies from "../agents/AgentReplies.ts";
import * as AgentSecrets from "../agents/AgentSecrets.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { v2PullRequestThread } from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "./McpSessionRegistry.testkit.ts";
import { AttachmentHandlersLive } from "./toolkits/attachment/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";

const primary = ThreadId.make("opaque-primary");
const secondary = ThreadId.make("opaque-secondary");
const canonical = ThreadId.make("agent:org:finance-admin");
const ordinary = ThreadId.make("ordinary");
const similar = ThreadId.make("agent:org:finance-admin-notes");
const foreign = ThreadId.make("another-project");
const projectId = ProjectId.make("test-project");
const local = ProviderInstanceId.make("local");
const cloud = ProviderInstanceId.make("codex");
const timestamp = "2026-12-10T00:00:00.000Z";
const agent: WorkspaceAgent = {
  profile: {
    id: "org:finance-admin",
    name: "Test owner",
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
  primaryThreadId: primary,
  threadIds: [secondary],
  archivedAt: null,
  updatedAt: timestamp,
};

const shell = (id: ThreadId) => ({
  ...v2PullRequestThread({
    id,
    projectId: id === foreign ? ProjectId.make("other-project") : projectId,
    title: id === similar ? "Finance discussion" : id,
    modelSelection: { instanceId: id === primary ? local : cloud, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestUserMessageAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
  }),
  activeRunId: RunId.make("live"),
  ...(id === similar
    ? {
        itemCount: 1,
        visibleItemCount: 2,
        forkedFrom: { type: "run" as const, threadId: primary, runId: RunId.make("source") },
        lineage: {
          parentThreadId: primary,
          relationshipToParent: "fork" as const,
          rootThreadId: primary,
        },
      }
    : {}),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-access", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-access", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const call = (
  name: string,
  args: Record<string, unknown>,
  threadId = ordinary,
  providerInstanceId = cloud,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        threadId,
        providerInstanceId,
        environmentId: EnvironmentId.make("test"),
        providerSessionId: "test",
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
    return result.structuredContent;
  });

// A fork marker precedes the ordinary thread's first local item. A one-row page must
// still return that item when its parent is private.
const timeline: ThreadManagement.ThreadManagementService["Service"]["getTimelinePage"] = (
  id,
  options,
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const occurredAt = shell(id).createdAt;
    for (const threadId of new Set([primary, id])) {
      yield* store.apply({
        id: EventId.make(`create-${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt,
        payload: { ...shell(threadId), lastVisitedAt: null },
      });
    }
    yield* store.apply({
      id: EventId.make("notice"),
      type: "turn-item.updated",
      threadId: id,
      occurredAt,
      payload: {
        id: TurnItemId.make("notice"),
        type: "system_notice",
        message: "local notice",
        threadId: id,
        runId: null,
        nodeId: null,
        parentItemId: null,
        nativeItemRef: null,
        providerThreadId: null,
        providerTurnId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: occurredAt,
      },
    });
    return yield* store.getTimelinePage(id, options);
  }).pipe(Effect.provide(ProjectionStore.layerMemory), Effect.orDie);

const harness = (crossProject = true) => {
  const reads: ThreadId[] = [];
  const writes: string[] = [];
  const ids = [primary, ordinary, secondary, canonical, similar];
  const records = (id: ThreadId) =>
    Effect.sync(() => {
      reads.push(id);
      return {
        thread: shell(id),
        runs: [],
        runtimeRequests: [],
        subagents: [],
        contextTransfers:
          id === similar
            ? [primary, ordinary].map((sourceThreadId) => ({
                id: `transfer-${sourceThreadId}`,
                sourceThreadId,
                targetThreadId: id,
                status: "consumed",
              }))
            : [],
        messages: [
          {
            role: "user",
            createdBy: "user",
            context: { records: [{ kind: "thread", threadId: secondary }] },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
    });
  const layer = Layer.mergeAll(
    McpHttpServer.OrchestratorToolkitRegistrationLive,
    McpHttpServer.ThreadToolkitRegistrationLive,
    McpServer.toolkit(AttachmentToolkit).pipe(Layer.provide(AttachmentHandlersLive)),
  ).pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        ServerSettings.layerTest({ enableAgentCrossProjectAccess: crossProject }),
        McpSessionRegistryTestkit.layer,
        Layer.mock(AgentGoals.AgentGoals)({}),
        Layer.mock(AgentReplies.AgentReplies)({}),
        Layer.mock(AgentSecrets.AgentSecrets)({}),
        Layer.mock(AgentApprovals.AgentApprovals)({}),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/test" }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(shell(id)),
          getThreadRecords: records,
          getProjectThreadRecords: (input) =>
            shell(input.threadId).projectId === input.projectId
              ? records(input.threadId)
              : Effect.fail(new ThreadManagement.ThreadManagementThreadNotFoundError(input)),
          getTimelinePage: timeline,
          listProjectThreads: () => Effect.succeed(ids.map(shell)),
          dispatch: (command) =>
            Effect.sync(() => {
              writes.push(command.type);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ThreadSearch.ThreadSearch)({
          search: () =>
            Effect.succeed({
              matches: [...ids, foreign].map((threadId) => ({
                threadId,
                projectId: shell(threadId).projectId,
                source: "user" as const,
                snippet: threadId,
                messageCreatedAt: null,
              })),
            }),
        }),
      ),
    ),
  );
  return { reads, writes, layer };
};

const workspace = AgentWorkspace.layer.pipe(Layer.provide(SqlitePersistenceMemory));
const seed = Effect.gen(function* () {
  const agents = yield* AgentWorkspace.AgentWorkspace;
  return yield* agents.save({ agent, expectedRevision: 0 });
});

it.effect(
  "refuses guessed private threads before reading records or writing, including user attachments",
  () => {
    const { layer, reads, writes } = harness();
    return Effect.gen(function* () {
      yield* seed;
      for (const threadId of [primary, secondary, canonical]) {
        for (const [tool, args] of [
          ["t3_thread_read", { threadId }],
          ["t3_thread_wait", { threadId }],
          ["t3_thread_send", { threadId, message: "test" }],
          [
            "t3_thread_send_attachments",
            {
              threadId,
              attachments: [
                {
                  type: "image",
                  id: "attachment",
                  name: "test.png",
                  mimeType: "image/png",
                  sizeBytes: 1,
                },
              ],
            },
          ],
          ["t3_thread_interrupt", { threadId }],
          ["t3_thread_update", { threadId, action: "rename", title: "changed" }],
          ["t3_queue_list", { threadId }],
          ["t3_pending_request_list", { threadId }],
          ["t3_thread_organize", { threadId, action: "pin" }],
        ] as const) {
          expect(yield* call(tool, args), tool).toMatchObject({
            _tag: "OrchestratorMcpFailure",
          });
        }
      }
      expect(reads.every((id) => id === ordinary)).toBe(true);
      expect(writes).toEqual([]);
      expect(yield* call("t3_thread_read", { threadId: foreign })).toMatchObject({
        thread: { threadId: foreign },
      });
      expect(
        yield* call("t3_thread_read", { threadId: similar, view: "activity", limit: 1 }),
      ).toMatchObject({
        thread: {
          threadId: similar,
          parentThreadId: null,
          relationshipToParent: null,
          itemCount: 1,
        },
        items: [{ sourceThreadId: similar, text: "local notice" }],
        nextPosition: 0,
        hasMore: false,
      });
      expect(yield* call("t3_thread_transfers", { threadId: similar })).toMatchObject({
        transfers: [{ sourceThreadId: ordinary, targetThreadId: similar }],
      });
      expect(yield* call("t3_thread_organize", { threadId: similar, action: "pin" })).toMatchObject(
        { sequence: 1 },
      );
      expect(writes).toEqual(["thread.pin"]);
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(workspace))));
  },
);

it.effect(
  "filters private matches before list pagination and preserves the search project boundary",
  () => {
    const { layer } = harness(false);
    return Effect.gen(function* () {
      yield* seed;
      expect(yield* call("t3_thread_list", { limit: 1 })).toMatchObject({
        total: 2,
        nextCursor: 1,
        threads: [{ threadId: ordinary }],
      });
      expect(yield* call("t3_thread_list", { cursor: 1, limit: 1 })).toMatchObject({
        total: 2,
        nextCursor: null,
        threads: [{ threadId: similar, parentThreadId: null, itemCount: 1 }],
      });
      expect(yield* call("t3_thread_list", { titleContains: "opaque" })).toMatchObject({
        total: 0,
        nextCursor: null,
        threads: [],
      });
      expect(yield* call("t3_thread_search", { query: "test" })).toMatchObject({
        matches: [{ threadId: ordinary }, { threadId: similar }],
      });
      expect(yield* call("t3_thread_read", { threadId: foreign })).toMatchObject({
        code: "thread_not_found",
      });
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(workspace))));
  },
);

it.effect(
  "grants private access only to the authenticated local owner and rechecks after archival",
  () => {
    const { layer, writes } = harness();
    return Effect.gen(function* () {
      const saved = yield* seed;
      const read = (caller: ThreadId, provider: ProviderInstanceId) =>
        call("t3_thread_read", { threadId: secondary }, caller, provider);
      for (const [caller, provider] of [
        [ordinary, local],
        [canonical, local],
        [primary, cloud],
      ] as const) {
        expect(yield* read(caller, provider)).toMatchObject({ _tag: "OrchestratorMcpFailure" });
      }
      expect(yield* read(primary, local)).toMatchObject({
        thread: { threadId: secondary },
      });
      expect(
        yield* call(
          "t3_thread_read",
          { threadId: similar, view: "activity", limit: 1 },
          primary,
          local,
        ),
      ).toMatchObject({
        thread: { parentThreadId: primary, itemCount: 2 },
        items: [{ sourceThreadId: primary, type: "fork" }],
        hasMore: true,
      });
      expect(
        yield* call("t3_thread_organize", { threadId: secondary, action: "pin" }, primary, local),
      ).toMatchObject({ sequence: 1 });
      const sourcePoint = { type: "latest_stable" };
      for (const [tool, args] of [
        ["t3_thread_configure", { modelSelection: { instanceId: cloud, model: "cloud" } }],
        ["t3_thread_fork", { sourcePoint }],
        ["t3_thread_merge_back", { sourcePoint, targetThreadId: ordinary }],
      ] as const) {
        expect(yield* call(tool, args, primary, local), tool).toMatchObject({
          code: "capability_denied",
        });
      }
      expect(writes).toEqual(["thread.pin"]);
      expect(yield* call("t3_thread_list", {}, primary, local)).toMatchObject({
        total: 5,
      });
      expect(yield* call("t3_thread_search", { query: "test" }, ordinary, local)).toMatchObject({
        matches: [{ threadId: ordinary }, { threadId: similar }, { threadId: foreign }],
      });
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.save({
        agent: { ...saved, archivedAt: timestamp },
        expectedRevision: saved.revision,
      });
      expect(yield* read(primary, local)).toMatchObject({
        _tag: "OrchestratorMcpFailure",
      });
      expect(yield* call("t3_thread_list", {})).toMatchObject({ total: 2 });
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(workspace))));
  },
);

it.effect("fails closed when the ownership index is unreadable", () => {
  const { layer, reads, writes } = harness();
  const unreadable = Effect.fail(new AgentWorkspaceError({ reason: "storage" }));
  const failedWorkspace = Layer.mock(AgentWorkspace.AgentWorkspace)({
    threadAgent: () => unreadable,
    list: unreadable,
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_organize", { threadId: secondary, action: "pin" })).toMatchObject(
      { _tag: "OrchestratorMcpFailure" },
    );
    expect(yield* call("t3_thread_list", {})).toMatchObject({
      _tag: "OrchestratorMcpFailure",
    });
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  }).pipe(Effect.provide(layer.pipe(Layer.provide(failedWorkspace))));
});

it.effect("requires the workspace list for batch results but keeps indexed reads available", () => {
  const { layer } = harness();
  const failedList = Layer.mock(AgentWorkspace.AgentWorkspace)({
    threadAgent: () => Effect.succeed(null),
    list: Effect.fail(new AgentWorkspaceError({ reason: "storage" })),
  });
  return Effect.gen(function* () {
    expect(yield* call("t3_thread_read", { threadId: ordinary })).toMatchObject({
      thread: { threadId: ordinary },
    });
    expect(yield* call("t3_thread_list", {})).toMatchObject({ code: "orchestration_error" });
    expect(yield* call("t3_thread_search", { query: "test" })).toMatchObject({
      code: "orchestration_error",
    });
  }).pipe(Effect.provide(layer.pipe(Layer.provide(failedList))));
});
