import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  AgentWorkspaceError,
  DirectorItemRanOn,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type DirectorItemId,
  type ModelSelection,
  type OrgModelGuide,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { KernelItem } from "./DirectorDecide.ts";
import * as DirectorDispatch from "./DirectorDispatch.ts";
import * as ModelGuide from "./ModelGuide.ts";

const time = "2026-10-30T09:00:00.000Z";
const agent = (overrides: Partial<WorkspaceAgent> = {}): WorkspaceAgent => ({
  profile: {
    id: "writer",
    name: "Writer",
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    },
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId: null,
  archivedAt: null,
  updatedAt: time,
  ...overrides,
});

const item: KernelItem = {
  id: "item_1" as DirectorItemId,
  initiativeId: null,
  parentItemId: null,
  projectId: null,
  title: "Answer the oldest five",
  spec: "Draft replies; never send.\n\nDepartment handoff:\nThe draft is in notes.md.",
  acceptance: [{ kind: "file", target: "drafts.md" }],
  laneAgentId: "writer",
  state: "running",
  priority: "normal",
  origin: "owner",
  attempts: 1,
  maxAttempts: 3,
  dependsOn: [],
  threadId: null,
  runId: null,
  expectedMinutes: 30,
  startedAt: time,
  lastProgressAt: time,
  leaseExpiresAt: time,
  nextAttemptAt: null,
  holdReason: null,
  question: null,
  questionKind: null,
  lastError: "Ran out of time.",
  costUsd: 0,
  budgetCapUsd: null,
  dispatchAcceptedAt: null,
  createdAt: time,
  updatedAt: time,
  revision: 1,
  plannerRequestedAt: null,
  ownerApprovedAt: null,
  hardStopApprovedAt: null,
};

type ExistingWorkerSpec =
  | string
  | {
      readonly instanceId: string;
      readonly status?: "idle" | "running" | "failed" | "completed" | "cancelled";
      readonly activeRunId?: string | null;
    };

const availableRouter = Layer.mock(RoutingService.RoutingService)({
  scheduledRunAccount: () => Effect.succeed(null),
  admitTurn: () => Effect.succeed(null),
});
const account = (instanceId: string, driver: string, ...models: string[]) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: models.map((slug) => ({ slug })),
});
const availableRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
  getProviders: Effect.succeed([
    account(
      "claudeAgent",
      "claudeAgent",
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-haiku-5-5",
    ),
    account("claude-2", "claudeAgent", "fable", "claude-fable-5-2"),
    account("codex", "codex", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-5.4"),
    account("alternate", "codex", "gpt-6.3-astra", "other"),
    account("antigravity", "antigravity", "gemini-3.8-flash-high"),
    account("antigravity_antigravity_rm_2", "antigravity", "gemini-4-neon"),
    account("antigravity_antigravity_alpha", "antigravity", "gemini-4-neon"),
    account("local", "claudeAgent", "qwen4-35b-a3b"),
  ] as never),
});
const defaultServices = Layer.unwrap(
  Effect.gen(function* () {
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
    return Layer.mergeAll(
      Option.isSome(registry) ? Layer.empty : availableRegistry,
      Option.isSome(routing) ? Layer.empty : availableRouter,
    );
  }),
);

const harness = (
  target: WorkspaceAgent,
  /** Worker conversations that already exist, by thread id, with the instance each runs on. */
  existing: ReadonlyMap<string, ExistingWorkerSpec> = new Map(),
  refuse?: ThreadManagement.ThreadManagementServiceShape["sendToThread"],
  routingMode: "automatic" | "manual" = "automatic",
  attachmentError?: AgentWorkspaceError,
  settingsOverride?: Parameters<typeof ServerSettingsService.layerTest>[0],
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<Array<string>>([]);
    const models = yield* Ref.make<Array<string>>([]);
    const archived = yield* Ref.make<Array<string>>([]);
    const sent = yield* Ref.make<
      Array<{ text: string; mode: string; threadId: string; model?: string }>
    >([]);
    const layer = DirectorDispatch.layer.pipe(
      Layer.provide(
        Layer.mock(AgentWorkspace.AgentWorkspace)({
          read: () => Effect.succeed(target),
          threadAgent: () => Effect.succeed({ agentId: target.profile.id, archived: false }),
          attachWorker: (agentId, threadId) =>
            attachmentError
              ? Effect.fail(attachmentError)
              : Ref.update(calls, (c) => [...c, `attach ${agentId} ${threadId}`]).pipe(
                  Effect.as([]),
                ),
        }),
      ),
      Layer.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => {
            const entry = existing.get(threadId);
            if (entry === undefined) return Effect.succeed(null);
            const spec = typeof entry === "string" ? { instanceId: entry } : entry;
            return Effect.succeed({
              id: threadId,
              projectId: ProjectId.make("home"),
              archivedAt: null,
              deletedAt: null,
              pinnedAt: null,
              activeRunId: spec.activeRunId ?? null,
              activityRunStatus: spec.status === "running" ? "running" : null,
              pendingRuntimeRequest: null,
              pendingAccessRequest: null,
              pendingBackgroundTasks: [],
              status: spec.status ?? "failed",
              modelSelection: { instanceId: spec.instanceId, model: "m" },
            } as never);
          },
          dispatch: (command) =>
            command.type === "thread.archive"
              ? Ref.update(archived, (ids) => [...ids, command.threadId]).pipe(
                  Effect.as({} as never),
                )
              : Effect.succeed({} as never),
          sendToThread: (input) =>
            refuse?.(input) ??
            Ref.update(sent, (s) => [
              ...s,
              {
                text: input.text,
                mode: input.mode,
                threadId: input.threadId,
                ...(input.modelSelection ? { model: input.modelSelection.model } : {}),
              },
            ]).pipe(Effect.as({ run: { id: RunId.make("run-9") } } as never)),
        }),
      ),
      Layer.provide(
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Ref.update(models, (m) => [...m, input.modelSelection?.model ?? "none"]).pipe(
              Effect.andThen(
                Ref.update(calls, (c) => [
                  ...c,
                  `launch ${input.threadId} ${input.projectId} prepareOnly=${input.prepareOnly} ${input.runtimeMode}`,
                ]),
              ),
              Effect.as({} as never),
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
        }),
      ),
      Layer.provide(
        ServerSettingsService.layerTest(
          settingsOverride ?? {
            defaultRuntimeMode: "full-access",
            routingMode,
            providerInstances: {
              [ProviderInstanceId.make("local")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                environment: [
                  { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:8080", sensitive: false },
                ],
              },
            },
          },
        ),
      ),
    );
    return {
      calls,
      models,
      sent,
      archived,
      withoutServices: layer,
      layer: layer.pipe(Layer.provide(defaultServices)),
    };
  });

describe("DirectorDispatch.start", () => {
  it.effect("reports the workspace refusal when attachment fails", () =>
    Effect.gen(function* () {
      const { sent, layer } = yield* harness(
        agent(),
        new Map(),
        undefined,
        "automatic",
        new AgentWorkspaceError({ reason: "conflict" }),
      );
      const error = yield* Effect.gen(function* () {
        return yield* Effect.flip((yield* DirectorDispatch.DirectorDispatch).start(item, 1));
      }).pipe(Effect.provide(layer));
      assert.include(error.message, "conflict");
      assert.deepEqual(yield* Ref.get(sent), []);
    }),
  );

  it.effect("prepares the item's own conversation under its agent and queues the work", () =>
    Effect.gen(function* () {
      const { calls, sent, layer } = yield* harness(agent());
      const run = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 2);
      }).pipe(Effect.provide(layer));
      const { ranOn, ...where } = run;
      assert.deepEqual(where, {
        threadId: "director-worker:item:item_1",
        runId: "run-9",
        projectId: "scratch",
      });
      // With no model of its own the item runs on its agent's, and says so.
      assert.equal(ranOn?.selection.model, "claude-opus-5-5");
      assert.equal(ranOn?.accountName, "Claude 1");
      assert.equal(ranOn?.reason, "The agent's own model.");
      assert.deepEqual(yield* Ref.get(calls), [
        "launch director-worker:item:item_1 scratch prepareOnly=true full-access",
        "attach writer director-worker:item:item_1",
      ]);
      const [message] = yield* Ref.get(sent);
      // Background work never steers a conversation.
      assert.equal(message?.mode, "queue");
      assert.include(message?.text ?? "", "Department handoff:\nThe draft is in notes.md.");
      assert.include(message?.text ?? "", "attempt 2 of 3");
      assert.include(message?.text ?? "", "the file drafts.md exists");
      assert.include(message?.text ?? "", "The last attempt did not finish: Ran out of time.");
      assert.include(message?.text ?? "", "Never send a message to a client");
    }),
  );

  it.effect(
    "a retry moves to a fresh conversation when the agent's model is on another instance",
    () =>
      Effect.gen(function* () {
        // The card's conversation was made on claudeAgent; the agent has since moved to claude-2.
        const base = agent();
        const moved = agent({
          profile: {
            ...base.profile,
            modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
          },
        });
        const { calls, sent, models, layer } = yield* harness(
          moved,
          new Map([["director-worker:item:item_1", "claudeAgent"]]),
        );
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 3);
        }).pipe(Effect.provide(layer));
        const fresh = "director-worker:item:item_1:on:claude-2";
        assert.equal(run.threadId, fresh);
        assert.deepEqual(yield* Ref.get(calls), [
          `launch ${fresh} scratch prepareOnly=true full-access`,
          `attach writer ${fresh}`,
        ]);
        assert.deepEqual(yield* Ref.get(models), ["fable"]);
        assert.deepEqual(
          (yield* Ref.get(sent)).map((message) => message.threadId),
          [fresh],
        );
        // The worker's evidence_submit still finds its item from the new conversation.
        assert.equal(DirectorDispatch.directorItemIdOfThread(fresh), "item_1");
      }),
  );

  it.effect(
    "archives the superseded idle or failed worker conversation after failover sends to the replacement",
    () =>
      Effect.gen(function* () {
        const base = agent();
        const moved = agent({
          profile: {
            ...base.profile,
            modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
          },
        });
        const { archived, layer } = yield* harness(
          moved,
          new Map([
            ["director-worker:item:item_1", { instanceId: "claudeAgent", status: "failed" }],
          ]),
        );
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 3);
        }).pipe(Effect.provide(layer));
        assert.equal(run.threadId, "director-worker:item:item_1:on:claude-2");
        assert.deepEqual(yield* Ref.get(archived), ["director-worker:item:item_1"]);
      }),
  );

  it.effect(
    "does not archive a superseded worker conversation while it is still running or when failover send fails",
    () =>
      Effect.gen(function* () {
        const base = agent();
        const moved = agent({
          profile: {
            ...base.profile,
            modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
          },
        });
        const runningHarness = yield* harness(
          moved,
          new Map([
            [
              "director-worker:item:item_1",
              { instanceId: "claudeAgent", status: "running", activeRunId: "run-active" },
            ],
          ]),
        );
        yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 3);
        }).pipe(Effect.provide(runningHarness.layer));
        assert.deepEqual(yield* Ref.get(runningHarness.archived), []);

        const failedSendHarness = yield* harness(
          moved,
          new Map([["director-worker:item:item_1", { instanceId: "claudeAgent", status: "idle" }]]),
          () => Effect.fail({ message: "provider unavailable" } as never),
        );
        const err = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 3);
        }).pipe(Effect.provide(failedSendHarness.layer), Effect.flip);
        assert.include(err.message, "provider unavailable");
        assert.deepEqual(yield* Ref.get(failedSendHarness.archived), []);
      }),
  );

  it.effect("a retry stays in its conversation while the agent's instance is unchanged", () =>
    Effect.gen(function* () {
      const { calls, sent, layer } = yield* harness(
        agent(),
        new Map([["director-worker:item:item_1", "claudeAgent"]]),
      );
      const run = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 2);
      }).pipe(Effect.provide(layer));
      const { ranOn: _ranOn, ...where } = run;
      assert.deepEqual(where, {
        threadId: "director-worker:item:item_1",
        runId: "run-9",
        projectId: "home",
      });
      assert.deepEqual(yield* Ref.get(calls), ["attach writer director-worker:item:item_1"]);
      assert.equal((yield* Ref.get(sent)).length, 1);
    }),
  );

  it.effect("reuses the moved conversation on a later retry instead of preparing another", () =>
    Effect.gen(function* () {
      const base = agent();
      const moved = agent({
        profile: {
          ...base.profile,
          modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
        },
      });
      const fresh = "director-worker:item:item_1:on:claude-2";
      const { calls, layer } = yield* harness(
        moved,
        new Map([
          ["director-worker:item:item_1", "claudeAgent"],
          [fresh, "claude-2"],
        ]),
      );
      const run = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 4);
      }).pipe(Effect.provide(layer));
      assert.equal(run.threadId, fresh);
      assert.deepEqual(yield* Ref.get(calls), [`attach writer ${fresh}`]);
    }),
  );

  it.effect("refuses an archived agent before touching anything", () =>
    Effect.gen(function* () {
      const { calls, sent, layer } = yield* harness(agent({ archivedAt: time }));
      const error = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 1);
      }).pipe(Effect.provide(layer), Effect.flip);
      assert.include(error.message, "archived");
      assert.deepEqual(yield* Ref.get(calls), []);
      assert.deepEqual(yield* Ref.get(sent), []);
    }),
  );

  it.effect("runs a department's helpers on its helper model, falling back to the owner's", () =>
    Effect.gen(function* () {
      const base = agent();
      const helper = agent({
        profile: {
          ...base.profile,
          helperModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-5-5",
          },
        },
      });
      const first = yield* harness(helper);
      yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 1);
      }).pipe(Effect.provide(first.layer));
      assert.deepEqual(yield* Ref.get(first.models), ["claude-haiku-5-5"]);

      // An explicit null helper model means "use the owner's model".
      const owner = agent({ profile: { ...base.profile, helperModelSelection: null } });
      const second = yield* harness(owner);
      yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 1);
      }).pipe(Effect.provide(second.layer));
      assert.deepEqual(yield* Ref.get(second.models), ["claude-opus-5-5"]);
    }),
  );
});

const guide: OrgModelGuide = {
  version: 1,
  accounts: {
    claudeAgent: { name: "Claude 1", effortOption: "effort" },
    "claude-2": { name: "Claude 2", effortOption: "effort" },
    codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
  },
  models: { "claude-fable-5-2": "Fable 5.2", "gpt-6.2-astra": "GPT-6.2 Astra" },
  jobs: {
    planning: {
      instanceId: "claudeAgent",
      model: "claude-fable-5-2",
      effort: "high",
      fallback: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high" },
      why: "Judgement and breaking work down.",
    },
    build: { instanceId: "claudeAgent", model: "claude-opus-5-5", why: "Writes code." },
    review: { instanceId: "codex", model: "gpt-6.2-astra", why: "Another family reads it." },
    copy: { instanceId: "claudeAgent", model: "claude-sonnet-5-5", why: "Words." },
    research: { instanceId: "claudeAgent", model: "claude-opus-5-5", why: "Reading." },
    sweep: { instanceId: "claudeAgent", model: "claude-haiku-5-5", why: "Cheap checks." },
  },
};

describe("DirectorDispatch.start with an item model", () => {
  const planning = (pinned: boolean): KernelItem => ({
    ...item,
    jobKind: "planning",
    model: pinned
      ? ModelGuide.resolveItemModel({
          guide,
          jobKind: "planning",
          pinned: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-fable-5-2" },
        })
      : ModelGuide.resolveItemModel({ guide, jobKind: "planning", pinned: null }),
  });
  const withGuide = Layer.effect(
    ModelGuide.ModelGuide,
    Effect.gen(function* () {
      const service = yield* ModelGuide.ModelGuide;
      yield* service.set(guide);
      return service;
    }),
  ).pipe(Layer.provide(ModelGuide.layer));
  /**
   * A router that moves every run it may balance to claude-2, and records the asks. Nothing is
   * on a usage hold, so a run it may move only when held stays where it is.
   */
  const routing = (asked: Ref.Ref<Array<string>>) =>
    Layer.mock(RoutingService.RoutingService)({
      scheduledRunAccount: (input) =>
        Ref.update(asked, (all) => [
          ...all,
          `${input.current.model} fallback=${input.fallback?.model ?? "none"} ${input.what}${input.onlyWhenHeld ? " if held" : ""}`,
        ]).pipe(
          Effect.as(
            input.onlyWhenHeld
              ? null
              : {
                  selection: { ...input.current, instanceId: ProviderInstanceId.make("claude-2") },
                  reason: "Claude 2 has more room, so this item started there.",
                },
          ),
        ),
      admitTurn: () => Effect.succeed(null),
    });

  it.effect("re-reads the current board build route when dispatching an older filed item", () =>
    Effect.gen(function* () {
      const root = agent();
      const worker = agent({ profile: { ...root.profile, id: "org:platform-engineering" } });
      const run = yield* harness(worker);
      const next: OrgModelGuide = {
        ...guide,
        boardJobs: {
          build: {
            instanceId: "antigravity_antigravity_rm_2",
            model: "gemini-4-neon",
            why: "Eligible implementation.",
          },
        },
      };
      const filed = ModelGuide.resolveItemModel({ guide, jobKind: "build", pinned: null });
      assert.equal(filed?.selection.model, "claude-opus-5-5");
      const result = yield* Effect.gen(function* () {
        yield* (yield* ModelGuide.ModelGuide).set(next);
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(
          {
            ...item,
            laneAgentId: worker.profile.id,
            jobKind: "build",
            model: filed,
          },
          1,
        );
      }).pipe(Effect.provide(run.layer.pipe(Layer.provideMerge(withGuide))));
      assert.equal(result.ranOn?.selection.model, "gemini-4-neon");
    }),
  );

  it.effect(
    "resolves Scout build items via ModelGuide instead of falling back to local helperModelSelection",
    () =>
      Effect.gen(function* () {
        const base = agent();
        const platformEngineering = agent({
          profile: {
            ...base.profile,
            id: "org:platform-engineering",
            name: "Platform Engineering",
            helperModelSelection: {
              instanceId: ProviderInstanceId.make("local"),
              model: "qwen4-35b-a3b",
            },
          },
        });
        const scoutBuildItem: KernelItem = {
          ...item,
          laneAgentId: "org:platform-engineering",
          jobKind: "build",
          model: ModelGuide.resolveItemModel({
            guide,
            jobKind: "build",
            pinned: null,
            laneAgentId: "org:platform-engineering",
          }),
        };
        const untypedItem: KernelItem = {
          ...item,
          laneAgentId: "org:platform-engineering",
          jobKind: null,
          model: null,
        };

        const guided = yield* harness(platformEngineering);
        const guidedRun = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(scoutBuildItem, 1);
        }).pipe(Effect.provide(guided.layer.pipe(Layer.provide(withGuide))));
        assert.deepEqual(yield* Ref.get(guided.models), ["claude-opus-5-5"]);
        assert.equal(guidedRun.ranOn?.selection.instanceId, "claudeAgent");
        assert.equal(guidedRun.ranOn?.selection.model, "claude-opus-5-5");
        assert.include(guidedRun.ranOn?.reason ?? "", "Build:");

        const fallback = yield* harness(platformEngineering);
        const fallbackRun = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(untypedItem, 1);
        }).pipe(Effect.provide(fallback.layer.pipe(Layer.provide(withGuide))));
        assert.deepEqual(yield* Ref.get(fallback.models), ["qwen4-35b-a3b"]);
        assert.equal(fallbackRun.ranOn?.selection.instanceId, "local");
        assert.equal(fallbackRun.ranOn?.reason, "The agent's own model.");
      }),
  );

  it.effect("runs on the guide's model for its job kind before the agent's own", () =>
    Effect.gen(function* () {
      const { sent, models, layer } = yield* harness(agent());
      const run = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(planning(false), 1);
      }).pipe(Effect.provide(layer.pipe(Layer.provide(withGuide))));
      assert.deepEqual(yield* Ref.get(models), ["claude-fable-5-2"]);
      assert.equal((yield* Ref.get(sent))[0]?.model, "claude-fable-5-2");
      assert.equal(run.ranOn?.modelName, "Fable 5.2");
      assert.equal(run.ranOn?.accountName, "Claude 1");
      assert.deepEqual(run.ranOn?.selection.options, [{ id: "effort", value: "high" }]);
      assert.include(run.ranOn?.reason ?? "", "Planning:");
    }),
  );

  it.effect("lets the router pick the account, offering the guide's fallback", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      const { layer } = yield* harness(agent());
      const run = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(planning(false), 1);
      }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, routing(asked)]))));
      assert.deepEqual(yield* Ref.get(asked), [
        "claude-fable-5-2 fallback=gpt-6.2-astra this item",
      ]);
      assert.equal(run.ranOn?.selection.instanceId, "claude-2");
      assert.equal(run.ranOn?.accountName, "Claude 2");
      assert.include(run.ranOn?.reason ?? "", "Claude 2 has more room");
    }),
  );

  it.effect("keeps a pinned model on its own account", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      const { layer } = yield* harness(agent());
      const run = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(planning(true), 1);
      }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, routing(asked)]))));
      // Asked only whether its own account holds it: a pin is never balanced elsewhere.
      assert.deepEqual(yield* Ref.get(asked), ["claude-fable-5-2 fallback=none this item if held"]);
      assert.equal(run.ranOn?.selection.instanceId, "claudeAgent");
      assert.equal(run.ranOn?.selection.model, "claude-fable-5-2");
      assert.equal(run.ranOn?.reason, "Owner chose this model for the item.");
    }),
  );

  it.effect("reads a parked item's hold for the account and model it would run on now", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      // Both Claude accounts hold Fable only, as the quota store records a Fable-only limit.
      const gate = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: () => Effect.succeed(null),
        admitTurn: (input) =>
          Ref.update(asked, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
            Effect.as(
              input.model.includes("fable")
                ? ({ failureClass: "usage_limit", code: "provider_quota_exhausted" } as never)
                : null,
            ),
          ),
      });
      const pinned = (instanceId: string, model: string): KernelItem => ({
        ...item,
        model: ModelGuide.resolveItemModel({
          guide,
          jobKind: "planning",
          pinned: { instanceId: ProviderInstanceId.make(instanceId), model },
        }),
      });
      const { layer } = yield* harness(agent());
      const held = yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        return [
          yield* dispatch.providerHeld(pinned("claudeAgent", "claude-fable-5-2")),
          yield* dispatch.providerHeld(pinned("claudeAgent", "claude-opus-5-5")),
          yield* dispatch.providerHeld(pinned("codex", "gpt-6.2-sol")),
          // No agent to run it: unknown, so it stays held.
          yield* dispatch.providerHeld({ ...item, laneAgentId: null }),
        ];
      }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, gate]))));
      assert.deepEqual(held, [true, false, false, true]);
      assert.deepEqual(yield* Ref.get(asked), [
        "claudeAgent/claude-fable-5-2",
        "claude-2/claude-fable-5-2",
        "claudeAgent/claude-opus-5-5",
        "codex/gpt-6.2-sol",
      ]);
    }),
  );

  it.effect("with the router off, starts a held item on the fallback it names", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      // Claude 1 and Claude 2 both hold Fable; ChatGPT is free. Guided items ask with
      // balanceSameDriver even in manual mode and still fall back when all same-driver accounts are held.
      const router = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: (input) =>
          Ref.update(asked, (all) => [
            ...all,
            `route ${input.current.instanceId}/${input.current.model} fallback=${input.fallback?.model ?? "none"}${input.balanceSameDriver ? " balanceSameDriver" : ""}${input.onlyWhenHeld ? " if held" : ""}`,
          ]).pipe(
            Effect.as(
              (input.onlyWhenHeld || input.balanceSameDriver) && input.fallback
                ? {
                    selection: input.fallback,
                    reason:
                      "Claude 1 has no room for claude-fable-5-2, so this item started on ChatGPT.",
                  }
                : null,
            ),
          ),
        admitTurn: (input) =>
          Ref.update(asked, (all) => [...all, `admit ${input.instanceId}/${input.model}`]).pipe(
            Effect.as(
              input.model.includes("fable")
                ? ({ failureClass: "usage_limit", code: "provider_quota_exhausted" } as never)
                : null,
            ),
          ),
      });
      const { layer, sent } = yield* harness(agent(), new Map(), undefined, "manual");
      const out = yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        const held = yield* dispatch.providerHeld(planning(false));
        const run = yield* dispatch.start(planning(false), 1);
        return { held, run };
      }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router]))));
      assert.isFalse(out.held);
      assert.equal(out.run.ranOn?.selection.instanceId, "codex");
      assert.equal(out.run.ranOn?.selection.model, "gpt-6.2-astra");
      assert.include(out.run.ranOn?.reason ?? "", "started on ChatGPT");
      assert.equal((yield* Ref.get(sent))[0]?.model, "gpt-6.2-astra");
      assert.deepEqual((yield* Ref.get(asked)).slice(0, 2), [
        "route claudeAgent/claude-fable-5-2 fallback=gpt-6.2-astra balanceSameDriver",
        "admit codex/gpt-6.2-astra",
      ]);
    }),
  );

  it.effect(
    "with the router off (manual), guided items still balance across same-driver accounts while pinned items stay onlyWhenHeld",
    () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<Array<string>>([]);
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: (input) =>
            Ref.update(asked, (all) => [
              ...all,
              `${input.current.model}${input.balanceSameDriver ? " balanceSameDriver" : ""}${input.onlyWhenHeld ? " if held" : ""}`,
            ]).pipe(
              Effect.as(
                input.balanceSameDriver
                  ? {
                      selection: {
                        ...input.current,
                        instanceId: ProviderInstanceId.make("claude-2"),
                      },
                      reason: "Claude 2 has more room, so this item started there.",
                    }
                  : null,
              ),
            ),
          admitTurn: () => Effect.succeed(null),
        });
        const { layer } = yield* harness(agent(), new Map(), undefined, "manual");
        const guidedRun = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(planning(false), 1);
        }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router]))));
        assert.equal(guidedRun.ranOn?.selection.instanceId, "claude-2");
        assert.equal(guidedRun.ranOn?.selection.model, "claude-fable-5-2");

        const pinnedRun = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(planning(true), 1);
        }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router]))));
        assert.equal(pinnedRun.ranOn?.selection.instanceId, "claudeAgent");
        assert.equal(pinnedRun.ranOn?.selection.model, "claude-fable-5-2");

        assert.deepEqual(yield* Ref.get(asked), [
          "claude-fable-5-2 balanceSameDriver",
          "claude-fable-5-2 if held",
        ]);
      }),
  );

  it.effect("keeps a held item with no fallback parked, and any refusal counts as held", () =>
    Effect.gen(function* () {
      const router = (refusal: object) =>
        Layer.mock(RoutingService.RoutingService)({
          // Nowhere else serves the model and the item names no fallback.
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () => Effect.succeed(refusal as never),
        });
      const pinnedFable: KernelItem = { ...planning(true) };
      assert.isNull(pinnedFable.model?.fallback ?? null);
      const { layer } = yield* harness(agent(), new Map(), undefined, "manual");
      const read = (refusal: object) =>
        Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).providerHeld(pinnedFable);
        }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router(refusal)]))));
      assert.isTrue(yield* read({ failureClass: "usage_limit", code: "provider_quota_exhausted" }));
      // The router could not read the quota: unverifiable, so it stays parked.
      assert.isTrue(
        yield* read({
          title: "Provider eligibility unavailable",
          message: "Could not verify provider quota or spending controls.",
        }),
      );
    }),
  );

  it.effect("keeps a parked item held when no router can say otherwise", () =>
    Effect.gen(function* () {
      const { withoutServices, sent } = yield* harness(agent());
      yield* Effect.gen(function* () {
        const service = yield* DirectorDispatch.DirectorDispatch;
        assert.isTrue(yield* service.providerHeld(item));
        const result = yield* service.start(item, 1).pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        assert.deepEqual(yield* Ref.get(sent), []);
      }).pipe(Effect.provide(withoutServices));
    }),
  );

  it.effect(
    "re-resolves guide-picked items from the live model guide on dispatch while keeping pins verbatim",
    () =>
      Effect.gen(function* () {
        const staleGuide: OrgModelGuide = {
          ...guide,
          accounts: {
            ...guide.accounts,
            antigravity: { name: "Antigravity" },
          },
          models: {
            ...guide.models,
            "gemini-3.8-flash-high": "Gemini 3.8 Flash (High)",
            "gemini-4-argon": "Gemini 4 Argon",
          },
          jobs: {
            ...guide.jobs,
            planning: {
              instanceId: "antigravity",
              model: "gemini-3.8-flash-high",
              fallback: { instanceId: "antigravity", model: "gemini-4-argon" },
              why: "Stale creation-time model.",
            },
          },
        };
        const staleGuideItem: KernelItem = {
          ...item,
          jobKind: "planning",
          model: ModelGuide.resolveItemModel({
            guide: staleGuide,
            jobKind: "planning",
            pinned: null,
          }),
        };
        const pinnedStaleItem: KernelItem = {
          ...item,
          jobKind: "planning",
          model: ModelGuide.resolveItemModel({
            guide: staleGuide,
            jobKind: "planning",
            pinned: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-3.8-flash-high",
            },
          }),
        };
        const asked = yield* Ref.make<Array<string>>([]);
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: (input) =>
            Ref.update(asked, (all) => [
              ...all,
              `route ${input.current.instanceId}/${input.current.model} fallback=${input.fallback?.model ?? "none"}`,
            ]).pipe(Effect.as(null)),
          admitTurn: (input) =>
            Ref.update(asked, (all) => [...all, `admit ${input.instanceId}/${input.model}`]).pipe(
              Effect.as(null),
            ),
        });
        const { sent, models, layer } = yield* harness(agent());
        const guideRun = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(staleGuideItem, 1);
        }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router]))));
        assert.equal(guideRun.ranOn?.selection.instanceId, "claudeAgent");
        assert.equal(guideRun.ranOn?.selection.model, "claude-fable-5-2");
        assert.include(guideRun.ranOn?.reason ?? "", "Judgement and breaking work down.");
        assert.deepEqual(yield* Ref.get(models), ["claude-fable-5-2"]);
        assert.equal((yield* Ref.get(sent))[0]?.model, "claude-fable-5-2");
        assert.deepEqual(yield* Ref.get(asked), [
          "route claudeAgent/claude-fable-5-2 fallback=gpt-6.2-astra",
          "admit claudeAgent/claude-fable-5-2",
        ]);

        const pinAsked = yield* Ref.make<Array<string>>([]);
        const pinRouter = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: (input) =>
            Ref.update(pinAsked, (all) => [
              ...all,
              `route ${input.current.instanceId}/${input.current.model}`,
            ]).pipe(Effect.as(null)),
          admitTurn: (input) =>
            Ref.update(pinAsked, (all) => [
              ...all,
              `admit ${input.instanceId}/${input.model}`,
            ]).pipe(Effect.as(null)),
        });
        const pinHarness = yield* harness(agent());
        const pinRun = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(pinnedStaleItem, 1);
        }).pipe(Effect.provide(pinHarness.layer.pipe(Layer.provide([withGuide, pinRouter]))));
        assert.equal(pinRun.ranOn?.selection.instanceId, "antigravity");
        assert.equal(pinRun.ranOn?.selection.model, "gemini-3.8-flash-high");
        assert.equal(pinRun.ranOn?.reason, "Owner chose this model for the item.");
        assert.deepEqual(yield* Ref.get(pinAsked), [
          "route antigravity/gemini-3.8-flash-high",
          "admit antigravity/gemini-3.8-flash-high",
        ]);
      }),
  );

  it.effect(
    "parks a non-Claude item on provider_limit before launching when admitTurn refuses the chosen account",
    () =>
      Effect.gen(function* () {
        const admitted = yield* Ref.make<Array<string>>([]);
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: (input) =>
            Ref.update(admitted, (all) => [
              ...all,
              `${input.instanceId}/${input.model} user=${input.startedByUser}`,
            ]).pipe(
              Effect.as({
                title: "Provider usage limit reached",
                failureClass: "usage_limit",
                code: "provider_quota_exhausted",
                resetAt: "2026-12-06T06:00:00.000Z",
                message: `${input.instanceId} / ${input.model} is exhausted.`,
              }),
            ),
        });
        const { sent, models, layer } = yield* harness(agent());
        const result = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch)
            .start(planning(false), 1)
            .pipe(Effect.result);
        }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router]))));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.isTrue(result.failure.providerLimit);
          assert.equal(result.failure.resetAt, "2026-12-06T06:00:00.000Z");
          assert.equal(result.failure.reason, "claudeAgent / claude-fable-5-2 is exhausted.");
        }
        assert.deepEqual(yield* Ref.get(admitted), [
          "claudeAgent/claude-fable-5-2 user=false",
          "claude-2/claude-fable-5-2 user=false",
          "codex/gpt-6.2-astra user=false",
        ]);
        assert.deepEqual(yield* Ref.get(models), []);
        assert.deepEqual(yield* Ref.get(sent), []);
      }),
  );

  it.effect(
    "checks admitTurn on the failover account chosen by scheduledRunAccount for non-Claude lanes",
    () =>
      Effect.gen(function* () {
        const admitted = yield* Ref.make<Array<string>>([]);
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: (input) =>
            Effect.succeed(
              input.fallback == null
                ? null
                : {
                    selection: input.fallback,
                    reason: "Claude 1 has no room, so this item moved to ChatGPT.",
                  },
            ),
          admitTurn: (input) =>
            Ref.update(admitted, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
              Effect.as({
                title: "Provider usage limit reached",
                failureClass: "usage_limit",
                code: "provider_quota_exhausted",
                resetAt: "2026-12-06T07:00:00.000Z",
                message: `${input.instanceId} / ${input.model} is also exhausted.`,
              }),
            ),
        });
        const { sent, models, layer } = yield* harness(agent());
        const result = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch)
            .start(planning(false), 1)
            .pipe(Effect.result);
        }).pipe(Effect.provide(layer.pipe(Layer.provide([withGuide, router]))));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.isTrue(result.failure.providerLimit);
          assert.equal(result.failure.resetAt, "2026-12-06T07:00:00.000Z");
          assert.equal(result.failure.reason, "codex / gpt-6.2-astra is also exhausted.");
        }
        assert.deepEqual(yield* Ref.get(admitted), [
          "codex/gpt-6.2-astra",
          "claudeAgent/claude-fable-5-2",
          "claude-2/claude-fable-5-2",
        ]);
        assert.deepEqual(yield* Ref.get(models), []);
        assert.deepEqual(yield* Ref.get(sent), []);
      }),
  );

  it.effect.skipIf(process.getuid === undefined)(
    "defers only discretionary guided local work on recent owner load and respects explicit alternatives",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        vi.stubEnv("HOME", home);
        const dir = home + "/.config/director5";
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
        const write = (body: string) =>
          fs.writeFileString(dir + "/admission.json", body, { mode: 0o600 });
        yield* TestClock.setTime(Date.parse(time));
        const providers = [
          {
            instanceId: ProviderInstanceId.make("local"),
            driver: "claudeAgent",
            displayName: "Local",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "qwen4-35b-a3b", name: "Qwen4", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
            driver: "antigravity",
            displayName: "Antigravity - Alpha",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
          },
        ];
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });

        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () => Effect.succeed(null),
        });
        const optional: KernelItem = {
          ...item,
          origin: "director",
          jobKind: null,
          model: {
            source: "guide",
            selection: { instanceId: ProviderInstanceId.make("local"), model: "qwen4-35b-a3b" },
            modelName: "Qwen4",
            fallback: null,
            reason: "Model guide for sweep.",
          },
        };
        const { layer } = yield* harness(agent());
        const env = layer.pipe(Layer.provide([withGuide, router, registry]));
        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          assert.isFalse(yield* dispatch.providerHeld(optional));
          const busy = '{"checkedAt":"2026-10-30T09:00:00.000Z","busy":true}';
          yield* write(busy);
          assert.isTrue(yield* dispatch.providerHeld(optional));
          const blocked = yield* dispatch.start(optional, 1).pipe(Effect.flip);
          assert.isTrue(blocked.providerLimit);
          assert.equal(blocked.resetAt, "2026-10-30T09:05:00.000Z");
          for (const priority of ["urgent", "high"] as const)
            assert.isFalse(yield* dispatch.providerHeld({ ...optional, priority }));
          for (const origin of ["owner", "voice"] as const)
            assert.isFalse(yield* dispatch.providerHeld({ ...optional, origin }));
          assert.isFalse(yield* dispatch.providerHeld({ ...optional, ownerApprovedAt: time }));
          const alt = {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
            model: "gemini-4-neon",
          };
          const run = yield* dispatch.start(
            { ...optional, model: { ...optional.model!, fallback: alt } },
            1,
          );
          assert.deepEqual(run.ranOn?.selection, alt);
          for (const signal of [
            busy.replace("true", "null"),
            busy.replace("true", "false"),
            busy.replace("true", 'true,"model":"new"'),
            busy.replace("09:00", "09:05"),
            busy.replace("09:00", "08:45"),
            "bad",
          ]) {
            yield* write(signal);
            assert.isFalse(yield* dispatch.providerHeld(optional));
          }
          yield* write(busy);
          yield* fs.chmod(dir + "/admission.json", 0o666);
          assert.isFalse(yield* dispatch.providerHeld(optional));
        }).pipe(Effect.provide(env));
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
        Effect.provide(NodeFileSystem.layer),
      ),
  );

  it.effect(
    "fails over via admitTurn to an admitted explicit fallback when scheduledRunAccount returns null on a held local primary",
    () =>
      Effect.gen(function* () {
        const admitted = yield* Ref.make<Array<string>>([]);
        const providers = [
          {
            instanceId: ProviderInstanceId.make("local"),
            driver: "claudeAgent",
            displayName: "Local",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "qwen4-35b-a3b", name: "Qwen4", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
            driver: "antigravity",
            displayName: "Antigravity - Alpha",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
          },
        ];
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: (input) =>
            Ref.update(admitted, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
              Effect.as(
                input.instanceId === "local"
                  ? {
                      title: "Provider usage limit reached",
                      failureClass: "usage_limit",
                      code: "provider_quota_exhausted",
                      resetAt: "2026-12-13T06:00:00.000Z",
                      message: "local / qwen4-35b-a3b is exhausted.",
                    }
                  : null,
              ),
            ),
        });
        const localSweepItem: KernelItem = {
          ...item,
          model: {
            source: "guide",
            selection: {
              instanceId: ProviderInstanceId.make("local"),
              model: "qwen4-35b-a3b",
            },
            fallback: {
              instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
              model: "gemini-4-neon",
            },
            modelName: "Qwen4",
            reason: "Model guide for sweep.",
          },
        };
        const { models, layer } = yield* harness(agent());
        const env = layer.pipe(Layer.provide([withGuide, router, registry]));
        const held = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).providerHeld(localSweepItem);
        }).pipe(Effect.provide(env));
        assert.isFalse(held);
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(localSweepItem, 1);
        }).pipe(Effect.provide(env));
        assert.equal(run.ranOn?.selection.instanceId, "antigravity_antigravity_alpha");
        assert.equal(run.ranOn?.selection.model, "gemini-4-neon");
        assert.deepEqual(yield* Ref.get(models), ["gemini-4-neon"]);
        assert.deepEqual(yield* Ref.get(admitted), [
          "local/qwen4-35b-a3b",
          "antigravity_antigravity_alpha/gemini-4-neon",
          "local/qwen4-35b-a3b",
          "antigravity_antigravity_alpha/gemini-4-neon",
        ]);
      }),
  );

  it.effect(
    "fails over via admitTurn to a ready same-driver sibling before cross-driver fallback when scheduledRunAccount returns null",
    () =>
      Effect.gen(function* () {
        const admitted = yield* Ref.make<Array<string>>([]);
        const providers = [
          {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
            driver: "antigravity",
            displayName: "Antigravity - CS",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
            driver: "antigravity",
            displayName: "Antigravity - RM",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: "codex",
            displayName: "ChatGPT",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gpt-6.2-astra", name: "GPT-6.2 Astra", isCustom: false }],
          },
        ];
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: (input) =>
            Ref.update(admitted, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
              Effect.as(
                input.instanceId === "antigravity_antigravity_rm_2"
                  ? {
                      title: "Provider usage limit reached",
                      failureClass: "usage_limit",
                      code: "provider_quota_exhausted",
                      resetAt: "2026-12-13T06:00:00.000Z",
                      message: "antigravity_antigravity_rm_2 / gemini-4-neon is exhausted.",
                    }
                  : null,
              ),
            ),
        });
        const agItem: KernelItem = {
          ...item,
          model: {
            source: "guide",
            selection: {
              instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
              model: "gemini-4-neon",
            },
            fallback: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-astra",
            },
            modelName: "Gemini 4 Neon",
            reason: "Model guide for planning.",
          },
        };
        const { models, layer } = yield* harness(agent());
        const env = layer.pipe(Layer.provide([withGuide, router, registry]));
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(agItem, 1);
        }).pipe(Effect.provide(env));
        assert.equal(run.ranOn?.selection.instanceId, "antigravity_antigravity_rm");
        assert.equal(run.ranOn?.selection.model, "gemini-4-neon");
        assert.deepEqual(yield* Ref.get(models), ["gemini-4-neon"]);
        assert.deepEqual(yield* Ref.get(admitted), [
          "antigravity_antigravity_rm_2/gemini-4-neon",
          "antigravity_antigravity_rm/gemini-4-neon",
        ]);
      }),
  );

  it.effect(
    "fails over via admitTurn when scheduledRunAccount returns a moved sibling that is refused by quota",
    () =>
      Effect.gen(function* () {
        const admitted = yield* Ref.make<Array<string>>([]);
        const providers = [
          {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
            driver: "antigravity",
            displayName: "Antigravity - CS",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
            driver: "antigravity",
            displayName: "Antigravity - RM",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: "codex",
            displayName: "ChatGPT",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "gpt-6.2-astra", name: "GPT-6.2 Astra", isCustom: false }],
          },
        ];
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          // Router returns a stale sibling move that has just hit a quota block in admitTurn.
          scheduledRunAccount: () =>
            Effect.succeed({
              selection: {
                instanceId: ProviderInstanceId.make("antigravity_antigravity_rm"),
                model: "gemini-4-neon",
              },
              reason: "Moved to Antigravity - RM.",
            }),
          admitTurn: (input) =>
            Ref.update(admitted, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
              Effect.as(
                input.instanceId === "codex"
                  ? null
                  : {
                      title: "Provider usage limit reached",
                      failureClass: "usage_limit",
                      code: "provider_quota_exhausted",
                      resetAt: "2026-12-16T08:00:00.000Z",
                      message: `${input.instanceId} / ${input.model} is exhausted.`,
                    },
              ),
            ),
        });
        const agItem: KernelItem = {
          ...item,
          model: {
            source: "guide",
            selection: {
              instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
              model: "gemini-4-neon",
            },
            fallback: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-astra",
            },
            modelName: "Gemini 4 Neon",
            reason: "Model guide for planning.",
          },
        };
        const { models, layer } = yield* harness(agent());
        const env = layer.pipe(Layer.provide([withGuide, router, registry]));
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(agItem, 1);
        }).pipe(Effect.provide(env));
        assert.equal(run.ranOn?.selection.instanceId, "codex");
        assert.equal(run.ranOn?.selection.model, "gpt-6.2-astra");
        assert.deepEqual(yield* Ref.get(models), ["gpt-6.2-astra"]);
        assert.deepEqual(yield* Ref.get(admitted), [
          "antigravity_antigravity_rm/gemini-4-neon",
          "antigravity_antigravity_rm_2/gemini-4-neon",
          "codex/gpt-6.2-astra",
        ]);
      }),
  );

  it.effect(
    "parks local-only work when local is held even if a stored Claude fallback is ready",
    () =>
      Effect.gen(function* () {
        const admitted = yield* Ref.make<Array<string>>([]);
        const providers = [
          {
            instanceId: ProviderInstanceId.make("local"),
            driver: "claudeAgent",
            displayName: "Local",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "qwen4-35b-a3b", name: "Qwen4", isCustom: false }],
          },
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: "claudeAgent",
            displayName: "Claude 1",
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false }],
          },
        ];
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: (input) =>
            Ref.update(admitted, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
              Effect.as(
                input.instanceId === "local"
                  ? {
                      title: "Provider usage limit reached",
                      failureClass: "usage_limit",
                      code: "provider_quota_exhausted",
                      resetAt: "2026-12-16T08:00:00.000Z",
                      message: "local / qwen4-35b-a3b is held.",
                    }
                  : null,
              ),
            ),
        });
        const financeItem: KernelItem = {
          ...item,
          laneAgentId: "org:finance-admin",
          model: {
            source: "guide",
            selection: {
              instanceId: ProviderInstanceId.make("local"),
              model: "qwen4-35b-a3b",
            },
            fallback: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
            modelName: "Qwen4",
            reason: "Local first for finance.",
          },
        };
        const { models, layer } = yield* harness(agent());
        const env = layer.pipe(Layer.provide([withGuide, router, registry]));
        const refused = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch)
            .start(financeItem, 1)
            .pipe(Effect.flip);
        }).pipe(Effect.provide(env));
        assert.isTrue(
          "_tag" in refused && refused._tag === "DirectorDispatchError" && refused.providerLimit,
        );
        assert.deepEqual(yield* Ref.get(models), []);
        assert.deepEqual(yield* Ref.get(admitted), ["local/qwen4-35b-a3b"]);
      }),
  );
});

describe("DirectorDispatch run ids", () => {
  it.effect("sends a run-again's attempts under run ids the first round never used", () =>
    Effect.gen(function* () {
      const commands: Array<string> = [];
      const { layer } = yield* harness(agent(), new Map(), (input) => {
        commands.push(`${input.commandId} ${input.messageId}`);
        return Effect.succeed({ run: { id: RunId.make("run-9") } } as never);
      });
      yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        yield* dispatch.start(item, 1);
        yield* dispatch.start({ ...item, runAgains: 2 }, 1);
      }).pipe(Effect.provide(layer));
      assert.deepEqual(commands, [
        "director:item_1:1:v1 director-item:item_1:1:v1",
        "director:item_1:r2:1:v1 director-item:item_1:r2:1:v1",
      ]);
    }),
  );

  it.effect("gives a refunded attempt fresh dispatch ids on the same account", () =>
    Effect.gen(function* () {
      const commands = new Map<string, string>();
      const messages = new Set<string>();
      const { layer } = yield* harness(agent(), new Map(), (input) => {
        assert.isFalse(commands.has(input.commandId));
        assert.isFalse(messages.has(input.messageId));
        commands.set(input.commandId, input.text);
        messages.add(input.messageId);
        return Effect.succeed({ run: { id: RunId.make(`run-${commands.size}`) } } as never);
      });
      yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        const first = yield* dispatch.start({ ...item, lastError: null }, 1);
        const retry = yield* dispatch.start(
          { ...item, revision: 4, lastError: "The account was on a usage hold." },
          1,
        );
        assert.equal(first.threadId, retry.threadId);
        assert.notEqual(first.runId, retry.runId);
      }).pipe(Effect.provide(layer));
      for (const prompt of commands.values()) assert.include(prompt, "(attempt 1 of 3)");
    }),
  );

  it.effect(
    "keeps a run-again's fresh run ids when the retry moves to the agent's current account",
    () =>
      Effect.gen(function* () {
        const base = agent();
        const moved = agent({
          profile: {
            ...base.profile,
            modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
          },
        });
        const fresh = "director-worker:item:item_1:on:claude-2";
        const commands: Array<string> = [];
        const { layer } = yield* harness(
          moved,
          new Map([
            ["director-worker:item:item_1", "claudeAgent"],
            [fresh, "claude-2"],
          ]),
          (input) => {
            commands.push(`${input.threadId} ${input.commandId} ${input.messageId}`);
            return Effect.succeed({ run: { id: RunId.make("run-9") } } as never);
          },
        );
        yield* Effect.gen(function* () {
          yield* (yield* DirectorDispatch.DirectorDispatch).start({ ...item, runAgains: 1 }, 2);
        }).pipe(Effect.provide(layer));
        assert.deepEqual(commands, [
          `${fresh} director:item_1:r1:2:v1:claude-2 director-item:item_1:r1:2:v1:claude-2`,
        ]);
      }),
  );

  it.effect(
    "injects active standing rules into the worker prompt while keeping ironclad rules",
    () =>
      Effect.gen(function* () {
        const { layer, sent } = yield* harness(agent(), new Map());
        yield* Effect.gen(function* () {
          yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 1, [
            "Prefer pnpm over npm in this repo.",
            "Post internal editor updates to CRM Team Chat without escalating.",
          ]);
        }).pipe(Effect.provide(layer));
        const messages = yield* Ref.get(sent);
        assert.lengthOf(messages, 1);
        assert.include(messages[0]!.text, "Standing rules approved by Owner");
        assert.include(messages[0]!.text, "never override the ironclad hard-stop rules");
        assert.include(messages[0]!.text, "- Prefer pnpm over npm in this repo.");
        assert.include(
          messages[0]!.text,
          "- Post internal editor updates to CRM Team Chat without escalating.",
        );
      }),
  );

  it.effect("tells the board why a run did not start when its run id was already used", () =>
    Effect.gen(function* () {
      const { layer } = yield* harness(agent(), new Map(), (input) =>
        Effect.fail(
          new Orchestrator.OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "message.dispatch",
            cause: new AgentWorkspaceError({ reason: "conflict" }),
          }) as never,
        ),
      );
      const error = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(item, 1);
      }).pipe(Effect.provide(layer), Effect.flip);
      assert.equal(
        error.message,
        "The run did not start: its run id was already used with different text.",
      );
    }),
  );
});

describe("DirectorDispatch.directorItemIdOfThread", () => {
  it("reads the item from first and moved worker conversations only", () => {
    assert.equal(DirectorDispatch.directorItemIdOfThread("director-worker:item:item_1"), "item_1");
    assert.equal(
      DirectorDispatch.directorItemIdOfThread("director-worker:item:item_1:on:claude-2"),
      "item_1",
    );
    assert.equal(DirectorDispatch.directorItemIdOfThread("director-worker:wake:abc"), null);
    assert.equal(DirectorDispatch.directorItemIdOfThread("director-worker:item:"), null);
    assert.equal(DirectorDispatch.directorItemIdOfThread("some-thread"), null);
  });
});

describe("DirectorDispatch.askPlanner", () => {
  const defaultPlanner = "director-planner:director:claude-2";
  const checkConcurrentAsks = (
    primary: string,
    planner: string,
    selection: ModelSelection = { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
    expected: ModelSelection = selection,
  ) =>
    Effect.gen(function* () {
      const stored = yield* Ref.make(
        agent({
          profile: {
            ...agent().profile,
            id: "director",
            name: "Director",
            modelSelection: selection,
          },
          primaryThreadId: primary,
        }),
      );
      const saves = yield* Ref.make(0);
      const launches = yield* Ref.make<Array<string>>([]);
      const commands = yield* Ref.make<Array<string>>([]);
      const sentTo = yield* Ref.make<Array<string>>([]);
      const sentModels = yield* Ref.make(new Map<string, ModelSelection | undefined>());
      const shells = yield* Ref.make(
        new Map([
          [
            primary,
            ProviderInstanceId.make(primary === defaultPlanner ? "claude-2" : "claudeAgent"),
          ],
        ]),
      );
      const layer = DirectorDispatch.layer.pipe(
        Layer.provide([availableRegistry, availableRouter]),
        Layer.provide(
          Layer.mock(AgentWorkspace.AgentWorkspace)({
            read: () => Ref.get(stored),
            // An optimistic write, like the real store: a stale revision is a conflict.
            save: ({ agent: next, expectedRevision }) =>
              Effect.gen(function* () {
                const current = yield* Ref.get(stored);
                if (current.revision !== expectedRevision)
                  return yield* new AgentWorkspaceError({ reason: "conflict" });
                const saved = { ...next, revision: current.revision + 1 };
                yield* Ref.set(stored, saved);
                yield* Ref.update(saves, (n) => n + 1);
                return saved;
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shells).pipe(
                Effect.map((known) => {
                  const instanceId = known.get(threadId);
                  return instanceId === undefined
                    ? null
                    : ({
                        id: threadId,
                        projectId: ProjectId.make("home"),
                        modelSelection: { instanceId, model: "m" },
                      } as never);
                }),
              ),
            sendToThread: (input) =>
              Ref.update(sentTo, (s) => [...s, input.threadId]).pipe(
                Effect.andThen(
                  Ref.update(sentModels, (models) =>
                    new Map(models).set(input.messageId!, input.modelSelection),
                  ),
                ),
                Effect.as({ run: { id: RunId.make("run-1") } } as never),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.yieldNow.pipe(
                Effect.andThen(Ref.update(commands, (ids) => [...ids, input.commandId])),
                Effect.andThen(Ref.update(launches, (l) => [...l, input.threadId ?? "none"])),
                Effect.andThen(
                  Ref.update(shells, (known) =>
                    new Map(known).set(input.threadId ?? "none", selection.instanceId),
                  ),
                ),
                Effect.as({} as never),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
          }),
        ),
        Layer.provide(ServerSettingsService.layerTest({ defaultRuntimeMode: "full-access" })),
      );
      const asked = yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        return yield* Effect.all(
          ["a", "b", "c", "d", "e", "f"].map((key) =>
            dispatch.askPlanner({
              directorAgentId: "director",
              key,
              escalate: key === "a",
              text: `Break down ${key}`,
            }),
          ),
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.provide(layer));
      assert.deepEqual(asked, [true, true, true, true, true, true]);
      // A rebuilt service must reuse the same background thread.
      yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        yield* dispatch.askPlanner({ directorAgentId: "director", key: "g", text: "Break down g" });
      }).pipe(Effect.provide(layer));
      assert.equal(yield* Ref.get(saves), 1);
      const requests = yield* Ref.get(sentModels);
      assert.deepEqual(requests.get("director-planner:a"), expected);
      assert.deepEqual(requests.get("director-planner:g"), selection);
      assert.deepEqual((yield* Ref.get(stored)).profile.modelSelection, selection);

      assert.deepEqual(yield* Ref.get(launches), [planner]);
      assert.deepEqual(yield* Ref.get(commands), [
        planner.replace("director-planner:", "director:planner-thread:"),
      ]);
      assert.deepEqual(
        yield* Ref.get(sentTo),
        Array.from({ length: 7 }, () => planner),
      );
      assert.equal((yield* Ref.get(stored)).primaryThreadId, primary);
      assert.isTrue(((yield* Ref.get(stored)).threadIds ?? []).includes(planner));
    });
  const astra = (effort: string): ModelSelection => ({
    instanceId: ProviderInstanceId.make("alternate"),
    model: "gpt-6.3-astra",
    options: [
      { id: "reasoningEffort", value: effort },
      { id: "other", value: true },
    ],
  });
  it.effect("raises only the complex planner turn on the chosen Codex account", () =>
    checkConcurrentAsks(
      "director-home",
      "director-planner:director:alternate",
      astra("medium"),
      astra("high"),
    ),
  );
  it.effect("preserves an explicit low effort", () =>
    checkConcurrentAsks("director-home", "director-planner:director:alternate", astra("low")),
  );
  it.effect("preserves other models", () =>
    checkConcurrentAsks("director-home", "director-planner:director:alternate", {
      ...astra("medium"),
      model: "other",
    }),
  );
  it.effect("moves the Director once when several outcomes ask at the same moment", () =>
    checkConcurrentAsks("director-home", defaultPlanner),
  );
  it.effect("keeps concurrent planner asks off a former planner promoted to primary", () =>
    checkConcurrentAsks(defaultPlanner, defaultPlanner + ":background"),
  );

  it.effect(
    "routes the background planner to an alternate account when the Director's account is held",
    () =>
      Effect.gen(function* () {
        const stored = yield* Ref.make(
          agent({
            profile: {
              ...agent().profile,
              id: "director",
              name: "Director",
              modelSelection: {
                instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
                model: "gemini-4-neon",
                options: [{ id: "effort", value: "high" }],
              },
            },
            primaryThreadId: "director-home",
          }),
        );
        const launches = yield* Ref.make<Array<string>>([]);
        const sentTo = yield* Ref.make<Array<string>>([]);
        const routeCalls = yield* Ref.make<
          Array<{ readonly from: string; readonly onlyWhenHeld: boolean | undefined }>
        >([]);
        const shells = yield* Ref.make(
          new Map<string, ProviderInstanceId>([
            ["director-home", ProviderInstanceId.make("antigravity_antigravity_rm_2")],
          ]),
        );
        const layer = DirectorDispatch.layer.pipe(
          Layer.provide(defaultServices),
          Layer.provide(
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              read: () => Ref.get(stored),
              save: ({ agent: next }) =>
                Ref.updateAndGet(stored, (current) => ({
                  ...next,
                  revision: current.revision + 1,
                })),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Ref.get(shells).pipe(
                  Effect.map((known) => {
                    const instanceId = known.get(threadId);
                    return instanceId === undefined
                      ? null
                      : ({
                          id: threadId,
                          projectId: ProjectId.make("home"),
                          modelSelection: { instanceId, model: "gemini-4-neon" },
                        } as never);
                  }),
                ),
              sendToThread: (input) =>
                Ref.update(sentTo, (all) => [
                  ...all,
                  `${input.threadId}:${input.modelSelection?.instanceId}`,
                ]).pipe(Effect.as({ run: { id: RunId.make("run-1") } } as never)),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Ref.update(launches, (all) => [
                  ...all,
                  `${input.threadId}:${input.modelSelection.instanceId}`,
                ]).pipe(
                  Effect.andThen(
                    Ref.update(shells, (known) =>
                      new Map(known).set(input.threadId ?? "none", input.modelSelection.instanceId),
                    ),
                  ),
                  Effect.as({} as never),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(RoutingService.RoutingService)({
              admitTurn: () => Effect.succeed(null),
              scheduledRunAccount: (input) =>
                Ref.update(routeCalls, (all) => [
                  ...all,
                  { from: input.current.instanceId, onlyWhenHeld: input.onlyWhenHeld },
                ]).pipe(
                  Effect.as({
                    selection: {
                      ...input.current,
                      instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
                    },
                    reason: "Antigravity - CS is held; Antigravity - Alpha has room.",
                  }),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
            }),
          ),
          Layer.provide(
            ServerSettingsService.layerTest({
              defaultRuntimeMode: "full-access",
              routingMode: "manual",
            }),
          ),
        );
        const asked = yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          return yield* dispatch.askPlanner({
            directorAgentId: "director",
            key: "held-failover",
            text: "Plan next batch",
          });
        }).pipe(Effect.provide(layer));
        assert.isTrue(asked);
        assert.deepEqual(yield* Ref.get(routeCalls), [
          { from: "antigravity_antigravity_rm_2", onlyWhenHeld: true },
        ]);
        const expected =
          "director-planner:director:antigravity_antigravity_alpha:antigravity_antigravity_alpha";
        assert.deepEqual(yield* Ref.get(launches), [expected]);
        assert.deepEqual(yield* Ref.get(sentTo), [expected]);
        assert.equal((yield* Ref.get(stored)).primaryThreadId, "director-home");
      }),
  );

  it.effect(
    "uses a dedicated planner thread even when primaryThreadId already matches the model",
    () =>
      Effect.gen(function* () {
        const stored = yield* Ref.make(
          agent({
            profile: {
              ...agent().profile,
              id: "director",
              name: "Director",
              modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "fable" },
            },
            primaryThreadId: "director-home",
            threadIds: ["director-home"],
          }),
        );
        const launches = yield* Ref.make<Array<string>>([]);
        const sentTo = yield* Ref.make<Array<string>>([]);
        const shells = yield* Ref.make(
          new Map([["director-home", ProviderInstanceId.make("claude-2")]]),
        );
        const layer = DirectorDispatch.layer.pipe(
          Layer.provide(defaultServices),
          Layer.provide(
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              read: () => Ref.get(stored),
              save: ({ agent: next, expectedRevision }) =>
                Effect.gen(function* () {
                  const current = yield* Ref.get(stored);
                  if (current.revision !== expectedRevision)
                    return yield* new AgentWorkspaceError({ reason: "conflict" });
                  const saved = { ...next, revision: current.revision + 1 };
                  yield* Ref.set(stored, saved);
                  return saved;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Ref.get(shells).pipe(
                  Effect.map((known) => {
                    const instanceId = known.get(threadId);
                    return instanceId === undefined
                      ? null
                      : ({
                          id: threadId,
                          projectId: ProjectId.make("home"),
                          modelSelection: { instanceId, model: "m" },
                        } as never);
                  }),
                ),
              sendToThread: (input) =>
                Ref.update(sentTo, (s) => [...s, input.threadId]).pipe(
                  Effect.as({ run: { id: RunId.make("run-1") } } as never),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (input) =>
                Ref.update(launches, (l) => [...l, input.threadId ?? "none"]).pipe(
                  Effect.andThen(
                    Ref.update(shells, (known) =>
                      new Map(known).set(
                        input.threadId ?? "none",
                        ProviderInstanceId.make("claude-2"),
                      ),
                    ),
                  ),
                  Effect.as({} as never),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
            }),
          ),
          Layer.provide(ServerSettingsService.layerTest({ defaultRuntimeMode: "full-access" })),
        );

        const asked = yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          return yield* dispatch.askPlanner({
            directorAgentId: "director",
            key: "triage-1",
            text: "Triage item_1",
          });
        }).pipe(Effect.provide(layer));

        const planner = "director-planner:director:claude-2";
        assert.isTrue(asked);
        assert.deepEqual(yield* Ref.get(launches), [planner]);
        assert.deepEqual(yield* Ref.get(sentTo), [planner]);
        assert.equal((yield* Ref.get(stored)).primaryThreadId, "director-home");
        assert.isTrue(((yield* Ref.get(stored)).threadIds ?? []).includes(planner));
      }),
  );
});

describe("DirectorDispatch local-only lane", () => {
  const finance = "org:finance-admin";
  const local = { instanceId: ProviderInstanceId.make("local"), model: "qwen4-35b-a3b-think" };
  const review: KernelItem = {
    ...item,
    laneAgentId: finance,
    jobKind: "review",
    model: ModelGuide.resolveItemModel({ guide, jobKind: "review", pinned: null }),
  };
  const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(
      [local, guide.jobs.build, guide.jobs.review].map((p) => ({
        instanceId: p.instanceId,
        driver: p.instanceId === "codex" ? "codex" : "claudeAgent",
        models: [{ slug: p.model }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      })) as never,
    ),
  });
  it.effect.each(["manual", "automatic"] as const)(
    "uses only the local seat for stored and pinned cloud picks in %s mode, including retries",
    (mode) =>
      Effect.gen(function* () {
        const held = yield* Ref.make(true);
        const asked = yield* Ref.make<string[]>([]);
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () =>
            Effect.succeed({
              selection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-opus-5-5",
              },
              reason: "More room.",
            }),
          admitTurn: ({ instanceId }) =>
            Effect.gen(function* () {
              yield* Ref.update(asked, (ids) => [...ids, instanceId]);
              return instanceId === "local" && (yield* Ref.get(held))
                ? {
                    title: "Held",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    message: "Held.",
                  }
                : null;
            }),
        });
        const h = yield* harness(
          agent({ profile: { ...agent().profile, id: finance, modelSelection: local } }),
          new Map(),
          undefined,
          mode,
        );
        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          assert.isTrue(yield* dispatch.providerHeld(review));
          const refused = yield* dispatch.start(review, 1).pipe(Effect.flip);
          assert.isTrue(refused.providerLimit);
          assert.deepEqual(yield* Ref.get(h.sent), []);
          yield* Ref.set(held, false);
          assert.isFalse(yield* dispatch.providerHeld(review));
          for (const model of [
            review.model!,
            { ...review.model!, source: "pinned" as const },
            null,
          ]) {
            const result = yield* dispatch.start({ ...review, model }, 2);
            assert.deepEqual(result.ranOn?.selection, local);
          }
          assert.deepEqual([...new Set(yield* Ref.get(asked))], ["local"]);
        }).pipe(Effect.provide(h.layer.pipe(Layer.provide([providers, router]))));
      }),
  );
  it.effect("refuses a follow-up note to a legacy Finance worker on Claude", () =>
    Effect.gen(function* () {
      const threadId = DirectorDispatch.directorItemThreadId(review.id);
      const h = yield* harness(
        agent({ profile: { ...agent().profile, id: finance, modelSelection: local } }),
        new Map([[threadId, "claudeAgent"]]),
      );
      const result = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch)
          .note({ itemId: review.id, threadId, projectId: null, key: "retry", text: "Continue." })
          .pipe(Effect.result);
      }).pipe(Effect.provide(h.layer));
      assert.equal(result._tag, "Failure");
      assert.deepEqual(yield* Ref.get(h.sent), []);
    }),
  );
  it.effect("holds local work when the endpoint cannot be verified", () =>
    Effect.gen(function* () {
      const h = yield* harness(
        agent({ profile: { ...agent().profile, id: finance, modelSelection: local } }),
      );
      const result = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch)
          .start(review, 2)
          .pipe(Effect.result);
      }).pipe(Effect.provide(h.withoutServices));
      assert.equal(result._tag, "Failure");
      assert.deepEqual(yield* Ref.get(h.sent), []);
    }),
  );
  it.effect("holds without a local model even when a Claude subscription is available", () =>
    Effect.gen(function* () {
      const h = yield* harness(agent({ profile: { ...agent().profile, id: finance } }));
      const router = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: () => Effect.succeed(null),
        admitTurn: () => Effect.succeed(null),
      });
      const result = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch)
          .start({ ...review, model: null }, 1)
          .pipe(Effect.result);
      }).pipe(Effect.provide(h.layer.pipe(Layer.provide([providers, router]))));
      assert.equal(result._tag, "Failure");
      assert.deepEqual(yield* Ref.get(h.sent), []);
    }),
  );
});

describe("DirectorDispatch.reconcileSupersededPlannerRuns", () => {
  it.effect(
    "cancels superseded queued planner runs on retired/non-active planner threads while preserving live and unsuperseded queued runs",
    () =>
      Effect.gen(function* () {
        const directorAgentId = "team:2a9a723bea635e130db36ac89241e1ba";
        const primaryThreadId = `director-planner:${directorAgentId}:codex`;
        const backgroundThreadId = `director-planner:${directorAgentId}:codex:background`;
        const retiredClaude2ThreadId = `director-planner:${directorAgentId}:claude-2`;
        const director = agent({
          profile: {
            ...agent().profile,
            id: directorAgentId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
          },
          primaryThreadId: ThreadId.make(primaryThreadId),
          threadIds: [ThreadId.make(primaryThreadId), ThreadId.make(backgroundThreadId)],
        });

        const cancelled: Array<{ threadId: string; runId: string }> = [];
        const sent: Array<{ threadId: string; messageId: string }> = [];

        const layer = DirectorDispatch.layer.pipe(
          Layer.provide(defaultServices),
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provide(
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              read: () => Effect.succeed(director),
              attachWorker: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) => {
                if (threadId === primaryThreadId || threadId === backgroundThreadId) {
                  return Effect.succeed({
                    id: ThreadId.make(threadId),
                    projectId: ProjectId.make("home"),
                    archivedAt: null,
                    deletedAt: null,
                    pinnedAt: null,
                    activeRunId: null,
                    activityRunStatus: null,
                    pendingRuntimeRequest: null,
                    pendingAccessRequest: null,
                    pendingBackgroundTasks: [],
                    status: "idle",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5.4",
                    },
                  } as never);
                }
                return Effect.succeed(null);
              },
              dispatch: (command) => {
                if (command.type === "queued-run.cancel") {
                  cancelled.push({ threadId: command.threadId, runId: command.runId });
                }
                return Effect.succeed({} as never);
              },
              sendToThread: (input) => {
                sent.push({ threadId: input.threadId, messageId: input.messageId });
                return Effect.succeed({ run: { id: RunId.make("run-new-ask") } } as never);
              },
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () => Effect.succeed({} as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
            }),
          ),
          Layer.provide(ServerSettingsService.layerTest({ defaultRuntimeMode: "full-access" })),
        );

        const seedRun = (
          sql: SqlClient.SqlClient,
          input: {
            runId: string;
            threadId: string;
            ordinal: number;
            status: "queued" | "running" | "completed";
            userMessageId: string;
            requestedAt: string;
            completedAt: string | null;
            admissionHoldReason?: string;
          },
        ) =>
          sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id,
              thread_id,
              ordinal,
              provider,
              status,
              requested_at,
              completed_at,
              payload_json
            ) VALUES (
              ${input.runId},
              ${input.threadId},
              ${input.ordinal},
              ${"codex"},
              ${input.status},
              ${input.requestedAt},
              ${input.completedAt},
              ${JSON.stringify({
                id: input.runId,
                userMessageId: input.userMessageId,
                ...(input.admissionHoldReason === undefined
                  ? {}
                  : { admissionHoldReason: input.admissionHoldReason }),
              })}
            )
          `;

        const result = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const dispatch = yield* DirectorDispatch.DirectorDispatch;

          // 1. Stranded queued run on primary :codex superseded by later completion on :codex:background
          yield* seedRun(sql, {
            runId: "run-primary-stranded-delivery",
            threadId: primaryThreadId,
            ordinal: 159,
            status: "queued",
            userMessageId: "director-planner:scout-goal:org:delivery-client-care:124810",
            requestedAt: "2026-12-14T19:26:00.000Z",
            completedAt: null,
          });
          yield* seedRun(sql, {
            runId: "run-bg-completed-delivery",
            threadId: backgroundThreadId,
            ordinal: 42,
            status: "completed",
            userMessageId: "director-planner:scout-goal:org:delivery-client-care:124814",
            requestedAt: "2026-12-15T10:00:00.000Z",
            completedAt: "2026-12-15T10:05:00.000Z",
          });

          // 2. Stranded legacy YYYY-MM-DD queued run on retired :claude-2 superseded by later completion
          yield* seedRun(sql, {
            runId: "run-claude2-stranded-cs",
            threadId: retiredClaude2ThreadId,
            ordinal: 32,
            status: "queued",
            userMessageId: "director-planner:scout-goal:org:client-services:2026-11-26",
            requestedAt: "2026-11-26T00:00:00.000Z",
            completedAt: null,
          });
          yield* seedRun(sql, {
            runId: "run-bg-completed-cs",
            threadId: backgroundThreadId,
            ordinal: 43,
            status: "completed",
            userMessageId: "director-planner:scout-goal:org:client-services:124814",
            requestedAt: "2026-12-15T11:00:00.000Z",
            completedAt: "2026-12-15T11:04:00.000Z",
          });

          // 3. Uncompleted stranded queued run on retired :codex with NO completion yet
          //    (must be cancelled immediately on startup/scout tick so replanning cannot deadlock)
          yield* seedRun(sql, {
            runId: "run-primary-finance-pending",
            threadId: primaryThreadId,
            ordinal: 161,
            status: "queued",
            userMessageId: "director-planner:scout-goal:org:finance-admin:124810",
            requestedAt: "2026-12-14T19:27:00.000Z",
            completedAt: null,
          });

          // 4. Uncompleted legacy YYYY-MM-DD queued run on retired :claude-2 with NO completion yet
          //    (must ALSO be cancelled immediately so it cannot stay stranded)
          yield* seedRun(sql, {
            runId: "run-claude2-legacy-uncompleted",
            threadId: retiredClaude2ThreadId,
            ordinal: 33,
            status: "queued",
            userMessageId: "director-planner:scout-goal:org:legacy-goal:2026-11-27",
            requestedAt: "2026-11-27T00:00:00.000Z",
            completedAt: null,
          });

          // 5. Admission-held queued run on retired :codex (must NOT be cancelled!)
          yield* seedRun(sql, {
            runId: "run-primary-admission-held",
            threadId: primaryThreadId,
            ordinal: 162,
            status: "queued",
            userMessageId: "director-planner:scout-goal:org:held-goal:124815",
            requestedAt: "2026-12-15T11:30:00.000Z",
            completedAt: null,
            admissionHoldReason: "Waiting for a free slot",
          });

          // 6. Live running run on retired :codex (must NOT be cancelled!)
          yield* seedRun(sql, {
            runId: "run-primary-live-running",
            threadId: primaryThreadId,
            ordinal: 163,
            status: "running",
            userMessageId: "director-planner:scout-goal:org:running-goal:124815",
            requestedAt: "2026-12-15T11:45:00.000Z",
            completedAt: null,
          });

          // 7. Interactive non-goal message queued on primary :codex (must NOT be cancelled!)
          yield* seedRun(sql, {
            runId: "run-primary-interactive",
            threadId: primaryThreadId,
            ordinal: 164,
            status: "queued",
            userMessageId: "message:user-interactive-1",
            requestedAt: "2026-12-15T11:50:00.000Z",
            completedAt: null,
          });

          // 8. Legitimate live queued run on active :codex:background (must NOT be cancelled!)
          yield* seedRun(sql, {
            runId: "run-bg-live-growth",
            threadId: backgroundThreadId,
            ordinal: 46,
            status: "queued",
            userMessageId: "director-planner:scout-goal:org:acme-growth-brand:124815",
            requestedAt: "2026-12-15T12:00:00.000Z",
            completedAt: null,
          });

          // Startup/scout reconciliation pass cancels all 4 unheld stranded/superseded retired-thread
          // scout-goal queued runs while preserving admission-held, running, interactive, and
          // active-background queued runs.
          const startupCancelled = yield* dispatch.reconcileSupersededPlannerRuns!({
            directorAgentId,
          });

          // Simulate those 4 runs transitioning to cancelled in SQLite before askPlanner runs.
          yield* sql`
            UPDATE orchestration_v2_projection_runs
            SET status = ${"cancelled"}
            WHERE run_id IN (
              ${"run-primary-stranded-delivery"},
              ${"run-claude2-stranded-cs"},
              ${"run-primary-finance-pending"},
              ${"run-claude2-legacy-uncompleted"}
            )
          `;

          // Now askPlanner dispatches a fresh ask for org:finance-admin on :codex:background
          // without touching any of the preserved runs.
          const asked = yield* dispatch.askPlanner({
            directorAgentId,
            key: "scout-goal:org:finance-admin:124815",
            text: "Plan finance-admin goal.",
          });

          return { startupCancelled, asked };
        }).pipe(Effect.provide(layer));

        assert.equal(result.startupCancelled, 4);
        assert.isTrue(result.asked);
        assert.deepEqual(cancelled, [
          { threadId: retiredClaude2ThreadId, runId: "run-claude2-stranded-cs" },
          { threadId: retiredClaude2ThreadId, runId: "run-claude2-legacy-uncompleted" },
          { threadId: primaryThreadId, runId: "run-primary-stranded-delivery" },
          { threadId: primaryThreadId, runId: "run-primary-finance-pending" },
        ]);
        assert.deepEqual(sent, [
          {
            threadId: backgroundThreadId,
            messageId: "director-planner:scout-goal:org:finance-admin:124815",
          },
        ]);
      }),
  );
});

describe("Director subscription admission", () => {
  const neon = { instanceId: "neon", model: "gemini-4-neon", why: "Plan." };
  const codex = { instanceId: "codex", model: "gpt-6.3-astra", effort: "high" };
  const fallback = { instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "medium" };
  const provider = (instanceId: string, driver: string, model: string) => ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: model }],
  });
  const configured: OrgModelGuide = {
    ...guide,
    jobs: {
      ...guide.jobs,
      planning: {
        ...neon,
        fallbacks: [
          { instanceId: "api", model: neon.model },
          { instanceId: "missing", model: neon.model },
          { instanceId: "signed-out", model: neon.model },
          { instanceId: "carbon", model: "gemini-4-carbon" },
          codex,
          fallback,
        ],
      },
    },
  };
  const providers = [
    { ...provider("neon", "antigravity", neon.model), availability: "unavailable" },
    {
      ...provider("api", "antigravity", neon.model),
      auth: { status: "authenticated", type: "gemini-api-key" },
    },
    { ...provider("signed-out", "antigravity", neon.model), auth: { status: "unauthenticated" } },
    provider("carbon", "antigravity", "gemini-4-carbon"),
    provider("codex", "codex", codex.model),
    provider("claudeAgent", "claudeAgent", fallback.model),
  ];
  const target: KernelItem = {
    ...item,
    jobKind: "planning",
    model: ModelGuide.resolveItemModel({ guide: configured, jobKind: "planning", pinned: null }),
  };
  const check = (allHeld: boolean, planner = false, seat = false) =>
    Effect.gen(function* () {
      const admitted = yield* Ref.make<string[]>([]);
      const router = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: () =>
          Effect.succeed({
            selection: { instanceId: ProviderInstanceId.make("api"), model: neon.model },
            reason: "Stale decision.",
          }),
        admitTurn: ({ instanceId }) =>
          Ref.update(admitted, (ids) => [...ids, instanceId]).pipe(
            Effect.as(
              instanceId === "codex" || allHeld
                ? {
                    title: "Held",
                    failureClass: "usage_limit",
                    code: "provider_quota_exhausted",
                    resetAt: "2026-12-21T08:00:00.000Z",
                    message: "Held.",
                  }
                : null,
            ),
          ),
      });
      const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(providers as never),
      });
      const loaded = Layer.effect(
        ModelGuide.ModelGuide,
        Effect.gen(function* () {
          const service = yield* ModelGuide.ModelGuide;
          yield* service.set(configured);
          return service;
        }),
      ).pipe(Layer.provide(ModelGuide.layer));
      const h = yield* harness(
        agent({
          profile: { ...agent().profile, modelSelection: target.model!.selection },
          primaryThreadId: "home",
          threadIds: ["director-planner:writer:claudeAgent", "director-planner:writer:api"],
        }),
        new Map([
          ["home", "neon"],
          ["director-planner:writer:claudeAgent", "claudeAgent"],
          ["director-planner:writer:api", "api"],
        ]),
      );
      yield* Effect.gen(function* () {
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        if (planner) {
          assert.equal(
            yield* dispatch.askPlanner({ directorAgentId: "writer", key: "test", text: "Plan." }),
            !allHeld,
          );
        } else {
          const worker = seat ? { ...target, model: null, jobKind: null } : target;
          assert.equal(yield* dispatch.providerHeld(worker), allHeld);
          yield* Ref.set(admitted, []);
          const result = yield* dispatch.start(worker, 1).pipe(Effect.result);
          if (result._tag === "Failure") {
            assert.isTrue(allHeld);
            assert.isTrue(result.failure.providerLimit);
            assert.equal(result.failure.resetAt, "2026-12-21T08:00:00.000Z");
          } else {
            assert.isFalse(allHeld);
            assert.deepEqual(result.success.ranOn?.selection.options, [
              { id: "effort", value: "medium" },
            ]);
          }
        }
      }).pipe(Effect.provide(h.layer.pipe(Layer.provide([loaded, registry, router]))));
      assert.deepEqual(yield* Ref.get(admitted), ["codex", "claudeAgent"]);
      assert.deepEqual(
        (yield* Ref.get(h.sent)).map((s) => s.model),
        allHeld ? [] : [fallback.model],
      );
    });
  it.effect(
    "skips unavailable, signed-out, paid and retired candidates and tries the next admitted fallback",
    () => check(false),
  );
  it.effect("parks without launching when all eligible accounts refuse admission", () =>
    check(true),
  );
  it.effect(
    "preserves a scarce Gemini allowance when the first fallback is unavailable and a later subscription has room",
    () =>
      Effect.gen(function* () {
        const usage = (usedPercent: number) => ({
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [
            { kind: "weekly", id: "gemini-week", label: "Gemini", usedPercent },
            { kind: "weekly", id: "3p-week", label: "Other", usedPercent: 100 },
          ],
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            { ...provider("neon", "antigravity", neon.model), usageLimits: usage(94) },
            { ...provider("agy2", "antigravity", neon.model), usageLimits: usage(99) },
            provider("codex", "codex", codex.model),
          ] as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () => Effect.succeed(null),
        });
        const h = yield* harness(agent());
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(target, 1);
        }).pipe(Effect.provide(h.layer.pipe(Layer.provide([registry, router]))));
        assert.equal(run.ranOn?.selection.instanceId, "codex");
      }),
  );
  // The board's own order, with Claude 2 first and 40% of its week kept for people.
  const floored: OrgModelGuide = {
    ...guide,
    accounts: { ...guide.accounts, "claude-2": { name: "Claude 2", agentFloorPercent: 40 } },
  };
  const onClaude2 = { instanceId: ProviderInstanceId.make("claude-2"), model: fallback.model };
  const onNeon = { instanceId: ProviderInstanceId.make("neon"), model: neon.model };
  const onCodex = { instanceId: ProviderInstanceId.make("codex"), model: codex.model };
  /** Percent used, and days to the weekly reset when the reading carries a pace. */
  type Reading = readonly [usedPercent: number, daysLeft?: number];
  const pacedRun = (input: {
    readonly picks: ReadonlyArray<ModelSelection>;
    readonly read: Record<string, Reading>;
    readonly pinned?: boolean;
    readonly held?: ReadonlyArray<string>;
    /** The agent whose item it is, instead of the writer. */
    readonly lane?: string;
  }) =>
    Effect.gen(function* () {
      const now = Date.parse("2026-12-21T12:00:00.000Z");
      yield* TestClock.setTime(now);
      const metered = (instanceId: string, driver: string, model: string) => {
        const reading = input.read[instanceId];
        const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(now + ms));
        return {
          ...provider(instanceId, driver, model),
          ...(reading && {
            usageLimits: {
              checkedAt: at(0),
              windows: [
                {
                  kind: "weekly",
                  id: driver === "antigravity" ? "gemini-week" : "week",
                  label: "Week",
                  usedPercent: reading[0],
                  ...(reading[1] !== undefined && { resetsAt: at(reading[1] * 86_400_000) }),
                },
              ],
            },
          }),
        };
      };
      const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([
          metered("neon", "antigravity", neon.model),
          metered("agy2", "antigravity", neon.model),
          metered("codex", "codex", codex.model),
          metered("claude-2", "claudeAgent", fallback.model),
        ] as never),
      });
      const router = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: () => Effect.succeed(null),
        admitTurn: ({ instanceId }) =>
          Effect.succeed(
            input.held?.includes(instanceId)
              ? {
                  title: "Held",
                  failureClass: "usage_limit" as const,
                  code: "provider_quota_exhausted",
                  resetAt: "2026-12-22T08:00:00.000Z",
                  message: "Held.",
                }
              : null,
          ),
      });
      const [first, ...rest] = input.picks;
      const listed: OrgModelGuide = {
        ...floored,
        jobs: { ...floored.jobs, planning: { ...first!, why: "Plan.", fallbacks: rest } },
      };
      const loaded = Layer.effect(
        ModelGuide.ModelGuide,
        Effect.gen(function* () {
          const service = yield* ModelGuide.ModelGuide;
          yield* service.set(listed);
          return service;
        }),
      ).pipe(Layer.provide(ModelGuide.layer));
      const writer = agent();
      const h = yield* harness(
        input.lane ? { ...writer, profile: { ...writer.profile, id: input.lane } } : writer,
      );
      const model = ModelGuide.resolveItemModel({
        guide: listed,
        jobKind: "planning",
        pinned: null,
      });
      const item = {
        ...target,
        ...(input.lane ? { laneAgentId: input.lane } : {}),
        model: input.pinned ? { ...model!, source: "pinned" as const } : model,
      };
      return yield* Effect.gen(function* () {
        const run = yield* (yield* DirectorDispatch.DirectorDispatch)
          .start(item, 1)
          .pipe(Effect.result);
        return run._tag === "Failure"
          ? { refused: run.failure.reason, limit: run.failure.providerLimit }
          : { on: run.success.ranOn?.selection.instanceId, why: run.success.ranOn?.reason };
      }).pipe(Effect.provide(h.layer.pipe(Layer.provide([loaded, registry, router]))));
    });

  it.effect("a board item leaves Claude 2 at its agent floor and keeps it above", () =>
    Effect.gen(function* () {
      for (const [used, on] of [
        [59, "claude-2"],
        [60, "codex"],
        [61, "codex"],
      ] as const) {
        const run = yield* pacedRun({
          picks: [onClaude2, onCodex],
          read: { "claude-2": [used] },
        });
        assert.equal(String(run.on), on, `${used}% used`);
      }
      const moved = yield* pacedRun({ picks: [onClaude2, onCodex], read: { "claude-2": [69] } });
      assert.include(moved.why, "Claude 2 (31% of its week left, and agents stop at 40%)");
    }),
  );
  it.effect("a board item uses a floored account without a reading only when all others fail", () =>
    Effect.gen(function* () {
      const picks = [onClaude2, onCodex];
      assert.equal((yield* pacedRun({ picks, read: {} })).on, "codex");
      assert.equal((yield* pacedRun({ picks, read: {}, held: ["codex"] })).on, "claude-2");
      assert.isUndefined((yield* pacedRun({ picks: [onClaude2], read: {} })).on);
    }),
  );
  it.effect("a board item waits, and says why, when only the agent floor is in the way", () =>
    Effect.gen(function* () {
      const run = yield* pacedRun({ picks: [onClaude2], read: { "claude-2": [69] } });
      assert.isTrue(run.limit);
      assert.include(run.refused, "Claude 2 (31% of its week left, and agents stop at 40%)");
      const unread = yield* pacedRun({ picks: [onClaude2], read: {} });
      assert.isTrue(unread.limit);
      assert.include(unread.refused, "Waiting for a usage reading from Claude 2.");
    }),
  );
  it.effect("the system auditor's items keep the guide's order, whatever the floor or pace", () =>
    Effect.gen(function* () {
      const run = yield* pacedRun({
        picks: [onClaude2, onCodex],
        read: { "claude-2": [69, 6], codex: [0, 1] },
        lane: "org:system-auditor",
      });
      assert.equal(run.on, "claude-2");
    }),
  );
  it.effect("an item someone pinned to Claude 2 still runs there below the floor", () =>
    Effect.gen(function* () {
      const run = yield* pacedRun({
        picks: [onClaude2, onCodex],
        read: { "claude-2": [69] },
        pinned: true,
      });
      assert.equal(run.on, "claude-2");
    }),
  );
  it.effect("board work prefers the listed account furthest under its weekly pace", () =>
    Effect.gen(function* () {
      // Half the week is gone: Neon is 30 points over its pace and Claude 2 is 30 under.
      const picks = [onNeon, onCodex, onClaude2];
      const ahead = yield* pacedRun({ picks, read: { neon: [80, 3.5], "claude-2": [20, 3.5] } });
      // Codex has no reading, so it cannot take Neon's turn.
      assert.equal(ahead.on, "claude-2");
      const codexFirst = yield* pacedRun({
        picks: [onCodex, onNeon, onClaude2],
        read: { neon: [80, 3.5], "claude-2": [20, 3.5] },
      });
      assert.equal(codexFirst.on, "codex");
      const two = [onNeon, onClaude2];
      const read = { neon: [80, 3.5], "claude-2": [20, 3.5] } as const;
      assert.equal((yield* pacedRun({ picks: two, read })).on, "claude-2");
      const close = { neon: [55, 3.5], "claude-2": [45, 3.5] } as const;
      assert.equal((yield* pacedRun({ picks: two, read: close })).on, "neon");
      // An account the guide does not list never gains a place from its pace.
      const spare = { neon: [55, 3.5], agy2: [0, 3.5], "claude-2": [45, 3.5] } as const;
      assert.equal((yield* pacedRun({ picks: two, read: spare })).on, "neon");
    }),
  );
  it.effect("uses the configured seat chain for unpinned jobs without a job kind", () =>
    check(false, false, true),
  );
  it.effect(
    "keeps a sibling's explicit effort even when the router carries the primary options",
    () =>
      Effect.gen(function* () {
        const sibling = {
          instanceId: ProviderInstanceId.make("agy2"),
          model: neon.model,
          options: [{ id: "effort", value: "medium" }],
        };
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            provider("neon", "antigravity", neon.model),
            provider("agy2", "antigravity", neon.model),
          ] as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: ({ current }) =>
            Effect.succeed({
              selection: { ...current, instanceId: sibling.instanceId },
              reason: "More room.",
            }),
          admitTurn: () => Effect.succeed(null),
        });
        const h = yield* harness(agent());
        const run = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).start(
            { ...target, model: { ...target.model!, fallback: sibling, fallbacks: [sibling] } },
            1,
          );
        }).pipe(Effect.provide(h.layer.pipe(Layer.provide([registry, router]))));
        assert.deepEqual(run.ranOn?.selection, sibling);
      }),
  );
  it.effect("checks planner admission against the full chain", () => check(false, true));
  it.effect("keeps the planner idle when every eligible account is held", () => check(true, true));

  it.effect(
    "dispatches local, claude-2 and codex board items when autoPilotAccounts.use is false, while blocking unsolicited siblings and disabled or paid accounts",
    () =>
      Effect.gen(function* () {
        const localModel = "qwen4-35b-a3b-think";
        const claudeModel = "claude-sonnet-5-5";
        const codexModel = "gpt-6.3-astra";
        const allProviders = [
          {
            ...provider("local", "claudeAgent", localModel),
            auth: { status: "authenticated" },
            usageLimits: undefined,
          },
          provider("claudeAgent", "claudeAgent", claudeModel),
          provider("claude-2", "claudeAgent", claudeModel),
          {
            ...provider("codex", "codex", codexModel),
            auth: { status: "authenticated", type: "chatgpt" },
            usageLimits: undefined,
          },
          {
            ...provider("paid-codex", "codex", codexModel),
            auth: { status: "authenticated", type: "chatgpt" },
            usageLimits: undefined,
          },
          {
            ...provider("disabled-codex", "codex", codexModel),
            auth: { status: "authenticated", type: "chatgpt" },
            usageLimits: undefined,
          },
        ];
        const manualSettings = {
          defaultRuntimeMode: "full-access" as const,
          routingMode: "manual" as const,
          providerInstances: {
            [ProviderInstanceId.make("local")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              environment: [
                { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:8080", sensitive: false },
              ],
            },
            [ProviderInstanceId.make("claude-2")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
            },
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
            },
            [ProviderInstanceId.make("paid-codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
            },
            [ProviderInstanceId.make("disabled-codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
            },
          },
          autoPilotAccounts: {
            [ProviderInstanceId.make("local")]: { use: false },
            [ProviderInstanceId.make("claude-2")]: { use: false },
            [ProviderInstanceId.make("codex")]: { use: false },
            [ProviderInstanceId.make("paid-codex")]: { use: false, billing: "paid" as const },
          },
        };
        const manualGuide: OrgModelGuide = {
          ...guide,
          accounts: {
            ...guide.accounts,
            local: { name: "Local" },
            "claude-2": { name: "Claude 2" },
            codex: { name: "ChatGPT" },
          },
          jobs: {
            ...guide.jobs,
            build: {
              instanceId: "codex",
              model: codexModel,
              fallback: { instanceId: "claude-2", model: claudeModel },
              why: "Build on Codex with Claude 2 fallback.",
            },
          },
        };
        const loadedGuide = Layer.effect(
          ModelGuide.ModelGuide,
          Effect.gen(function* () {
            const service = yield* ModelGuide.ModelGuide;
            yield* service.set(manualGuide);
            return service;
          }),
        ).pipe(Layer.provide(ModelGuide.layer));
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(allProviders as never),
        });
        const heldIds = yield* Ref.make(new Set<string>());
        const admitted = yield* Ref.make<Array<string>>([]);
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ instanceId, model }) =>
            Effect.gen(function* () {
              yield* Ref.update(admitted, (all) => [...all, `${instanceId}/${model}`]);
              return (yield* Ref.get(heldIds)).has(instanceId)
                ? {
                    title: "Held",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    resetAt: "2026-12-21T08:00:00.000Z",
                    message: `${instanceId} held.`,
                  }
                : null;
            }),
        });
        const runWith = (
          workerItem: KernelItem,
          owner = agent({
            profile: {
              ...agent().profile,
              id: workerItem.laneAgentId ?? "writer",
              modelSelection: workerItem.model?.selection ?? null,
            },
          }),
        ) =>
          Effect.gen(function* () {
            const h = yield* harness(
              owner,
              new Map(),
              undefined,
              "manual",
              undefined,
              manualSettings,
            );
            const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));
            return yield* Effect.gen(function* () {
              return yield* (yield* DirectorDispatch.DirectorDispatch).start(workerItem, 1);
            }).pipe(Effect.provide(env));
          });

        // 1. Explicitly configured local (Finance/Admin), claude-2, and codex all dispatch cleanly.
        for (const [laneAgentId, instanceId, model, source] of [
          ["org:finance-admin", "local", localModel, "guide"],
          ["org:acme-ops", "claude-2", claudeModel, "pinned"],
          ["org:codewrench", "codex", codexModel, "pinned"],
        ] as const) {
          const run = yield* runWith({
            ...item,
            laneAgentId,
            jobKind: null,
            model: {
              source,
              selection: { instanceId: ProviderInstanceId.make(instanceId), model },
              modelName: model,
              fallback: null,
              reason: "Configured Director account.",
            },
          });
          assert.equal(run.ranOn?.selection.instanceId, ProviderInstanceId.make(instanceId));
          assert.equal(run.ranOn?.selection.model, model);
        }

        // 1b. Org model-guide build item dispatches on codex, and falls back to claude-2 when codex is held.
        const guidedBuild: KernelItem = {
          ...item,
          jobKind: "build",
          model: ModelGuide.resolveItemModel({
            guide: manualGuide,
            jobKind: "build",
            pinned: null,
          }),
        };
        const guidedCodex = yield* runWith(guidedBuild);
        assert.equal(guidedCodex.ranOn?.selection.instanceId, "codex");
        yield* Ref.set(heldIds, new Set(["codex"]));
        const guidedClaude2 = yield* runWith(guidedBuild);
        assert.equal(guidedClaude2.ranOn?.selection.instanceId, "claude-2");

        // 2. Unsolicited sibling expansion does NOT spill onto claude-2 when autoPilotAccounts["claude-2"].use === false.
        yield* Ref.set(heldIds, new Set(["claudeAgent"]));
        yield* Ref.set(admitted, []);
        const spillRefused = yield* runWith({
          ...item,
          jobKind: null,
          model: {
            source: "guide",
            selection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: claudeModel },
            modelName: claudeModel,
            fallback: null,
            reason: "Primary Claude account only.",
          },
        }).pipe(Effect.flip);
        assert.isTrue(
          "_tag" in spillRefused &&
            spillRefused._tag === "DirectorDispatchError" &&
            spillRefused.providerLimit,
        );
        assert.deepEqual(yield* Ref.get(admitted), [`claudeAgent/${claudeModel}`]);

        // 3. Explicit fallback to claude-2 DOES dispatch even though autoPilotAccounts["claude-2"].use === false.
        const fallbackRun = yield* runWith({
          ...item,
          jobKind: null,
          model: {
            source: "guide",
            selection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: claudeModel },
            modelName: claudeModel,
            fallback: { instanceId: ProviderInstanceId.make("claude-2"), model: claudeModel },
            reason: "Configured fallback.",
          },
        });
        assert.equal(fallbackRun.ranOn?.selection.instanceId, "claude-2");

        // 4. Paid and disabled instances remain rejected even when explicitly pinned.
        yield* Ref.set(heldIds, new Set());
        for (const rejectedId of ["paid-codex", "disabled-codex"] as const) {
          const refused = yield* runWith({
            ...item,
            jobKind: null,
            model: {
              source: "pinned",
              selection: { instanceId: ProviderInstanceId.make(rejectedId), model: codexModel },
              modelName: codexModel,
              fallback: null,
              reason: "Pinned rejected account.",
            },
          }).pipe(Effect.flip);
          assert.isTrue(
            "_tag" in refused && refused._tag === "DirectorDispatchError" && refused.providerLimit,
          );
        }
      }),
  );
});

describe("DirectorDispatch author-aware review ordering", () => {
  const encodeRanOn = Schema.encodeSync(Schema.fromJsonString(DirectorItemRanOn));
  const reviewGuide: OrgModelGuide = {
    version: 1,
    accounts: {
      codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
      "claude-2": { name: "Claude 2", effortOption: "effort" },
      antigravity_rm: { name: "Antigravity RM" },
    },
    models: {
      "gpt-6.3-astra": "GPT-6.3 Astra",
      "claude-opus-5-5": "Claude Opus 5.5",
      "gemini-4-neon": "Gemini 4 Neon",
    },
    jobs: {
      ...guide.jobs,
      review: {
        instanceId: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
        why: "Independent review.",
        fallbacks: [
          { instanceId: "claude-2", model: "claude-opus-5-5", effort: "high" },
          { instanceId: "antigravity_rm", model: "gemini-4-neon" },
        ],
      },
    },
  };

  const reviewProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: "codex",
        driver: "codex",
        models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
      {
        instanceId: "claude-2",
        driver: "claudeAgent",
        models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
      {
        instanceId: "antigravity_rm",
        driver: "antigravity",
        models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
    ] as never),
  });

  const seedDependency = (
    sql: SqlClient.SqlClient,
    id: string,
    instanceId: string,
    model: string,
  ) => {
    const ranOn = encodeRanOn({
      selection: { instanceId: ProviderInstanceId.make(instanceId), model },
      modelName: model,
      accountName: instanceId,
      reason: "Build ran here.",
      runId: RunId.make("run_dep_" + id),
      at: time,
    });
    return sql`INSERT INTO director_items (id, title, spec, state, priority, origin, created_at, updated_at, ran_on_json)
      VALUES (${id}, ${"Dep " + id}, ${"Spec"}, ${"done"}, ${"normal"}, ${"director"}, ${time}, ${time}, ${ranOn})`;
  };

  it.effect(
    "prefers a different model family from dependency authors, respects lockouts, falls back to same-family last resort, and leaves pins and authorless reviews unchanged",
    () =>
      Effect.gen(function* () {
        const locked = yield* Ref.make<ReadonlySet<string>>(new Set());
        const h = yield* harness(agent());
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ instanceId }) =>
            Effect.gen(function* () {
              return (yield* Ref.get(locked)).has(instanceId)
                ? {
                    title: "Held",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    message: "Held.",
                  }
                : null;
            }),
        });
        const liveGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(reviewGuide),
            set: () => Effect.void,
          }),
        );
        const layer = h.withoutServices.pipe(
          Layer.provideMerge(
            Layer.mergeAll(SqlitePersistenceMemory, liveGuide, reviewProviders, router),
          ),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          yield* seedDependency(sql, "item_build_astra", "codex", "gpt-6.3-astra");

          const reviewItem: KernelItem = {
            ...item,
            id: "item_review_1" as DirectorItemId,
            jobKind: "review",
            dependsOn: ["item_build_astra" as DirectorItemId],
            model: ModelGuide.resolveItemModel({
              guide: reviewGuide,
              jobKind: "review",
              pinned: null,
            }),
          };

          // 1. Astra wrote the build -> review skips codex/gpt-6.3-astra and picks claude-2/claude-opus-5-5.
          const first = yield* dispatch.start(reviewItem, 1);
          assert.equal(first.ranOn?.selection.instanceId, "claude-2");
          assert.equal(first.ranOn?.selection.model, "claude-opus-5-5");
          assert.include(
            first.ranOn?.reason ?? "",
            "Moved Astra to last resort because it wrote the work being reviewed.",
          );

          // 2. First different-family choice (claude-2) locked out -> next different family (antigravity_rm), not codex.
          yield* Ref.set(locked, new Set(["claude-2"]));
          const second = yield* dispatch.start(reviewItem, 2);
          assert.equal(second.ranOn?.selection.instanceId, "antigravity_rm");
          assert.equal(second.ranOn?.selection.model, "gemini-4-neon");
          assert.include(second.ranOn?.reason ?? "", "Moved Astra to last resort");

          // 3. All different-family choices locked out -> same-family codex/gpt-6.3-astra used as last resort.
          yield* Ref.set(locked, new Set(["claude-2", "antigravity_rm"]));
          const lastResort = yield* dispatch.start(reviewItem, 3);
          assert.equal(lastResort.ranOn?.selection.instanceId, "codex");
          assert.equal(lastResort.ranOn?.selection.model, "gpt-6.3-astra");

          // 4. No known author keeps guide order (codex first) with no reorder note.
          yield* Ref.set(locked, new Set());
          const noAuthor = yield* dispatch.start({ ...reviewItem, dependsOn: [] }, 1);
          assert.equal(noAuthor.ranOn?.selection.instanceId, "codex");
          assert.equal(noAuthor.ranOn?.selection.model, "gpt-6.3-astra");
          assert.notInclude(noAuthor.ranOn?.reason ?? "", "last resort");

          // 5. Explicit pin is never reordered even when it matches the author family.
          const pinned = yield* dispatch.start(
            {
              ...reviewItem,
              model: {
                selection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-6.3-astra",
                },
                fallback: null,
                source: "pinned",
                modelName: "GPT-6.3 Astra",
                reason: "Owner chose this model for the item.",
              },
            },
            1,
          );
          assert.equal(pinned.ranOn?.selection.instanceId, "codex");
          assert.equal(pinned.ranOn?.selection.model, "gpt-6.3-astra");
          assert.notInclude(pinned.ranOn?.reason ?? "", "last resort");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "tries different-family scarce accounts above 80% before a same-family ready account, and still respects lockouts",
    () =>
      Effect.gen(function* () {
        const locked = yield* Ref.make<ReadonlySet<string>>(new Set());
        const h = yield* harness(agent());
        const meteredProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: "codex",
              driver: "codex",
              models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00.000Z",
                windows: [{ kind: "weekly", id: "weekly", label: "Weekly", usedPercent: 82 }],
              },
            },
            {
              instanceId: "claude-2",
              driver: "claudeAgent",
              models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00.000Z",
                windows: [{ kind: "weekly", id: "seven_day", label: "Weekly", usedPercent: 90 }],
              },
            },
            {
              instanceId: "antigravity_rm",
              driver: "antigravity",
              models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00.000Z",
                windows: [
                  { kind: "weekly", id: "gemini-week", label: "Gemini", usedPercent: 20 },
                  { kind: "weekly", id: "3p-week", label: "Other", usedPercent: 100 },
                ],
              },
            },
          ] as never),
        });
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ instanceId }) =>
            Effect.gen(function* () {
              return (yield* Ref.get(locked)).has(instanceId)
                ? {
                    title: "Held",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    message: "Held.",
                  }
                : null;
            }),
        });
        const liveGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(reviewGuide),
            set: () => Effect.void,
          }),
        );
        const layer = h.withoutServices.pipe(
          Layer.provideMerge(
            Layer.mergeAll(SqlitePersistenceMemory, liveGuide, meteredProviders, router),
          ),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          yield* seedDependency(sql, "item_build_neon", "antigravity_rm", "gemini-4-neon");

          const reviewItem: KernelItem = {
            ...item,
            id: "item_review_scarce" as DirectorItemId,
            jobKind: "review",
            dependsOn: ["item_build_neon" as DirectorItemId],
            model: ModelGuide.resolveItemModel({
              guide: reviewGuide,
              jobKind: "review",
              pinned: null,
            }),
          };

          // Neon wrote the build; codex (82%) and claude-2 (90%) are scarce while antigravity_rm (20%) is ready.
          // Must pick codex (different family, scarce), NOT antigravity_rm (Neon reviewing Neon).
          const first = yield* dispatch.start(reviewItem, 1);
          assert.equal(first.ranOn?.selection.instanceId, "codex");
          assert.equal(first.ranOn?.selection.model, "gpt-6.3-astra");

          // Codex locked out -> tries claude-2 (90%, different family) before antigravity_rm (ready, same family).
          yield* Ref.set(locked, new Set(["codex"]));
          const second = yield* dispatch.start(reviewItem, 2);
          assert.equal(second.ranOn?.selection.instanceId, "claude-2");
          assert.equal(second.ranOn?.selection.model, "claude-opus-5-5");

          // Both different-family accounts locked out -> falls back to antigravity_rm as last resort.
          yield* Ref.set(locked, new Set(["codex", "claude-2"]));
          const fallback = yield* dispatch.start(reviewItem, 3);
          assert.equal(fallback.ranOn?.selection.instanceId, "antigravity_rm");
          assert.equal(fallback.ranOn?.selection.model, "gemini-4-neon");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("excludes org:system-auditor from author-aware review reordering", () =>
    Effect.gen(function* () {
      const auditorId = "org:system-auditor";
      const auditorAgent = agent({
        profile: {
          ...agent().profile,
          id: auditorId,
        },
      });
      const h = yield* harness(auditorAgent);
      const router = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: () => Effect.succeed(null),
        admitTurn: () => Effect.succeed(null),
      });
      const liveGuide = Layer.succeed(
        ModelGuide.ModelGuide,
        ModelGuide.ModelGuide.of({
          current: Effect.succeed(reviewGuide),
          set: () => Effect.void,
        }),
      );
      const layer = h.withoutServices.pipe(
        Layer.provideMerge(
          Layer.mergeAll(SqlitePersistenceMemory, liveGuide, reviewProviders, router),
        ),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const dispatch = yield* DirectorDispatch.DirectorDispatch;
        yield* seedDependency(sql, "item_build_astra_aud", "codex", "gpt-6.3-astra");

        const auditorReview: KernelItem = {
          ...item,
          id: "item_review_auditor" as DirectorItemId,
          laneAgentId: auditorId,
          jobKind: "review",
          dependsOn: ["item_build_astra_aud" as DirectorItemId],
          model: ModelGuide.resolveItemModel({
            guide: reviewGuide,
            jobKind: "review",
            pinned: null,
            laneAgentId: auditorId,
          }),
        };

        const started = yield* dispatch.start(auditorReview, 1);
        assert.equal(started.ranOn?.selection.instanceId, "codex");
        assert.equal(started.ranOn?.selection.model, "gpt-6.3-astra");
        assert.notInclude(started.ranOn?.reason ?? "", "last resort");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "reads dependency author models leniently from malformed ran_on_json rows and avoids multiple author families",
    () =>
      Effect.gen(function* () {
        const h = yield* harness(agent());
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () => Effect.succeed(null),
        });
        const liveGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(reviewGuide),
            set: () => Effect.void,
          }),
        );
        const layer = h.withoutServices.pipe(
          Layer.provideMerge(
            Layer.mergeAll(SqlitePersistenceMemory, liveGuide, reviewProviders, router),
          ),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const dispatch = yield* DirectorDispatch.DirectorDispatch;

          // Malformed ran_on_json: readable selection.model, but missing required fields and wrong types.
          const partialRanOn = '{"selection":{"model":"gpt-6.3-astra"},"runId":12345,"at":null}';
          yield* sql`INSERT INTO director_items (id, title, spec, state, priority, origin, created_at, updated_at, ran_on_json)
            VALUES (${"item_dep_partial"}, ${"Partial"}, ${"Spec"}, ${"done"}, ${"normal"}, ${"director"}, ${time}, ${time}, ${partialRanOn})`;
          // Completely broken JSON must be ignored without throwing.
          yield* sql`INSERT INTO director_items (id, title, spec, state, priority, origin, created_at, updated_at, ran_on_json)
            VALUES (${"item_dep_broken"}, ${"Broken"}, ${"Spec"}, ${"done"}, ${"normal"}, ${"director"}, ${time}, ${time}, ${"{not-valid-json"})`;

          const partialReview: KernelItem = {
            ...item,
            id: "item_review_partial" as DirectorItemId,
            jobKind: "review",
            dependsOn: ["item_dep_partial" as DirectorItemId, "item_dep_broken" as DirectorItemId],
            model: ModelGuide.resolveItemModel({
              guide: reviewGuide,
              jobKind: "review",
              pinned: null,
            }),
          };

          const partialStarted = yield* dispatch.start(partialReview, 1);
          assert.equal(partialStarted.ranOn?.selection.instanceId, "claude-2");
          assert.equal(partialStarted.ranOn?.selection.model, "claude-opus-5-5");
          assert.include(
            partialStarted.ranOn?.reason ?? "",
            "Moved Astra to last resort because it wrote the work being reviewed.",
          );

          // Two dependencies from different families (Astra + Claude) -> picks Neon (antigravity_rm).
          yield* seedDependency(sql, "item_dep_claude", "claude-2", "claude-opus-5-5");
          const multiFamilyReview: KernelItem = {
            ...item,
            id: "item_review_multi" as DirectorItemId,
            jobKind: "review",
            dependsOn: ["item_dep_partial" as DirectorItemId, "item_dep_claude" as DirectorItemId],
            model: ModelGuide.resolveItemModel({
              guide: reviewGuide,
              jobKind: "review",
              pinned: null,
            }),
          };

          const multiStarted = yield* dispatch.start(multiFamilyReview, 1);
          assert.equal(multiStarted.ranOn?.selection.instanceId, "antigravity_rm");
          assert.equal(multiStarted.ranOn?.selection.model, "gemini-4-neon");
          assert.include(
            multiStarted.ranOn?.reason ?? "",
            "Moved Astra and Claude to last resort because they wrote the work being reviewed.",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  /** A review of Astra's work; each reading is percent used with half the week gone, or null. */
  const reviewAfterAstra = (input: {
    readonly used: Record<string, number | null>;
    readonly held?: ReadonlyArray<string>;
    readonly floor?: number;
  }) =>
    Effect.gen(function* () {
      const now = Date.parse("2026-12-21T12:00:00.000Z");
      yield* TestClock.setTime(now);
      const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(now + ms));
      const metered = (instanceId: string, driver: string, model: string) => ({
        instanceId,
        driver,
        models: [{ slug: model, name: model }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        ...(input.used[instanceId] != null && {
          usageLimits: {
            checkedAt: at(0),
            windows: [
              {
                kind: "weekly",
                id: driver === "antigravity" ? "gemini-week" : "week",
                label: "Week",
                usedPercent: input.used[instanceId],
                resetsAt: at(3.5 * 86_400_000),
              },
            ],
          },
        }),
      });
      const h = yield* harness(agent());
      const flooredGuide: OrgModelGuide = {
        ...reviewGuide,
        accounts: {
          ...reviewGuide.accounts,
          "claude-2": { name: "Claude 2", agentFloorPercent: input.floor ?? 0 },
        },
      };
      const layer = h.withoutServices.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SqlitePersistenceMemory,
            Layer.succeed(
              ModelGuide.ModelGuide,
              ModelGuide.ModelGuide.of({
                current: Effect.succeed(input.floor === undefined ? reviewGuide : flooredGuide),
                set: () => Effect.void,
              }),
            ),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                metered("codex", "codex", "gpt-6.3-astra"),
                metered("claude-2", "claudeAgent", "claude-opus-5-5"),
                metered("antigravity_rm", "antigravity", "gemini-4-neon"),
              ] as never),
            }),
            Layer.mock(RoutingService.RoutingService)({
              scheduledRunAccount: () => Effect.succeed(null),
              admitTurn: ({ instanceId }) =>
                Effect.succeed(
                  input.held?.includes(instanceId)
                    ? {
                        title: "Held",
                        failureClass: "usage_limit" as const,
                        code: "provider_quota_exhausted",
                        message: "Held.",
                      }
                    : null,
                ),
            }),
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        yield* seedDependency(yield* SqlClient.SqlClient, "item_build", "codex", "gpt-6.3-astra");
        const run = yield* (yield* DirectorDispatch.DirectorDispatch).start(
          {
            ...item,
            id: "item_review_paced" as DirectorItemId,
            jobKind: "review",
            dependsOn: ["item_build" as DirectorItemId],
            model: ModelGuide.resolveItemModel({
              guide: reviewGuide,
              jobKind: "review",
              pinned: null,
            }),
          },
          1,
        );
        return run.ranOn?.selection.instanceId;
      }).pipe(Effect.provide(layer));
    });

  it.effect("pace orders the other families, and never puts the author's family first", () =>
    Effect.gen(function* () {
      // Half the week is gone: Claude 2 is 30 points over its pace, Neon 5 over, Astra 40 under.
      const used = { codex: 10, "claude-2": 80, antigravity_rm: 55 };
      assert.equal(yield* reviewAfterAstra({ used }), "antigravity_rm");
    }),
  );

  it.effect("another family with no fresh reading reviews before the author's own family", () =>
    Effect.gen(function* () {
      const used = { codex: 10, "claude-2": null, antigravity_rm: 20 };
      const floor = 40;
      assert.equal(yield* reviewAfterAstra({ used, floor }), "antigravity_rm");
      const held = ["antigravity_rm"];
      assert.equal(yield* reviewAfterAstra({ used, floor, held }), "claude-2");
    }),
  );
});

describe("DirectorDispatch private lane thinking model preference", () => {
  const finance = "org:finance-admin";
  const localThink = {
    instanceId: ProviderInstanceId.make("local"),
    model: "qwen4-35b-a3b-think",
  };
  const localPlain = {
    instanceId: ProviderInstanceId.make("local"),
    model: "qwen4-35b-a3b",
  };
  const cloudExceptSweepGuide: OrgModelGuide = {
    version: 1,
    accounts: {
      codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
      "claude-2": { name: "Claude 2", effortOption: "effort" },
      antigravity_rm: { name: "Antigravity RM" },
      local: { name: "Local" },
    },
    models: {
      "qwen4-35b-a3b-think": "Qwen 4 35B Thinking",
      "qwen4-35b-a3b": "Qwen 4 35B",
    },
    jobs: {
      planning: { instanceId: "claude-2", model: "claude-opus-5-5", why: "Plan." },
      build: { instanceId: "codex", model: "gpt-6.3-astra", why: "Build." },
      review: {
        instanceId: "codex",
        model: "gpt-6.3-astra",
        why: "Review.",
        fallbacks: [
          { instanceId: "claude-2", model: "claude-opus-5-5" },
          { instanceId: "antigravity_rm", model: "gemini-4-neon" },
        ],
      },
      copy: { instanceId: "claude-2", model: "claude-opus-5-5", why: "Copy." },
      research: { instanceId: "antigravity_rm", model: "gemini-4-neon", why: "Research." },
      sweep: { instanceId: "local", model: "qwen4-35b-a3b", why: "Sweep." },
    },
  };
  const allCloudGuide: OrgModelGuide = {
    ...cloudExceptSweepGuide,
    jobs: {
      ...cloudExceptSweepGuide.jobs,
      sweep: { instanceId: "claude-2", model: "claude-opus-5-5", why: "Cloud sweep." },
    },
  };
  const localAndCloudProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: "local",
        driver: "claudeAgent",
        models: [
          { slug: "qwen4-35b-a3b-think", name: "Qwen 4 35B Thinking" },
          { slug: "qwen4-35b-a3b", name: "Qwen 4 35B" },
        ],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
      {
        instanceId: "codex",
        driver: "codex",
        models: [{ slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
      {
        instanceId: "claude-2",
        driver: "claudeAgent",
        models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
      {
        instanceId: "antigravity_rm",
        driver: "antigravity",
        models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
    ] as never),
  });

  it.effect(
    "keeps non-sweep Finance items on modelSelection (qwen4-35b-a3b-think) even when helperModelSelection and sweep are plain local, and waits when no local option exists",
    () =>
      Effect.gen(function* () {
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () => Effect.succeed(null),
        });
        const financeAgent = agent({
          profile: {
            ...agent().profile,
            id: finance,
            modelSelection: localThink,
            helperModelSelection: localPlain,
          },
        });
        const h = yield* harness(financeAgent);
        const liveGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(cloudExceptSweepGuide),
            set: () => Effect.void,
          }),
        );
        const layer = h.withoutServices.pipe(
          Layer.provide(Layer.mergeAll(liveGuide, localAndCloudProviders, router)),
        );

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;

          // Non-sweep guide item (even with stale plain model stored on the item) uses localThink.
          for (const kind of ["planning", "build", "review"] as const) {
            const staleGuideModel = {
              selection: localPlain,
              fallback: null,
              source: "guide" as const,
              modelName: "Qwen 4 35B",
              reason: "Stale sweep pick.",
            };
            const started = yield* dispatch.start(
              { ...item, laneAgentId: finance, jobKind: kind, model: staleGuideModel },
              1,
            );
            assert.equal(started.ranOn?.selection.instanceId, "local");
            assert.equal(started.ranOn?.selection.model, "qwen4-35b-a3b-think");
          }

          // Sweep item keeps sweep's local plain model.
          const sweepStarted = yield* dispatch.start(
            {
              ...item,
              laneAgentId: finance,
              jobKind: "sweep",
              model: ModelGuide.resolveItemModel({
                guide: cloudExceptSweepGuide,
                jobKind: "sweep",
                pinned: null,
                laneAgentId: finance,
              }),
            },
            1,
          );
          assert.equal(sweepStarted.ranOn?.selection.instanceId, "local");
          assert.equal(sweepStarted.ranOn?.selection.model, "qwen4-35b-a3b");
        }).pipe(Effect.provide(layer));

        // When no local seat and no local guide entry exist, Finance waits (providerLimit) and never runs on cloud.
        const cloudOnlyFinance = agent({
          profile: {
            ...agent().profile,
            id: finance,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claude-2"),
              model: "claude-opus-5-5",
            },
          },
        });
        const h2 = yield* harness(cloudOnlyFinance);
        const allCloudLive = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(allCloudGuide),
            set: () => Effect.void,
          }),
        );
        const layer2 = h2.withoutServices.pipe(
          Layer.provide(Layer.mergeAll(allCloudLive, localAndCloudProviders, router)),
        );
        const refused = yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          return yield* dispatch
            .start({ ...item, laneAgentId: finance, jobKind: "review", model: null }, 1)
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layer2));
        assert.isTrue(refused.providerLimit);
        assert.isEmpty(yield* Ref.get(h2.sent));
      }),
  );

  it.effect(
    "forces non-private items depending directly or transitively on org:finance-admin to run on local Qwen only, or wait",
    () =>
      Effect.gen(function* () {
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () => Effect.succeed(null),
        });
        const cloudReviewer = agent({
          profile: {
            ...agent().profile,
            id: "org:platform-engineering",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.3-astra",
            },
          },
        });
        const seedChain = (sql: SqlClient.SqlClient) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO director_items (id, title, spec, state, priority, origin, lane_agent_id, depends_on_json, created_at, updated_at)
              VALUES (${"item_fin_root"}, ${"Finance work"}, ${"Private"}, ${"done"}, ${"normal"}, ${"director"}, ${finance}, ${"[]"}, ${time}, ${time})`;
            yield* sql`INSERT INTO director_items (id, title, spec, state, priority, origin, lane_agent_id, depends_on_json, created_at, updated_at)
              VALUES (${"item_mid_public"}, ${"Middle step"}, ${"Uses finance output"}, ${"done"}, ${"normal"}, ${"director"}, ${"org:platform-engineering"}, ${'["item_fin_root"]'}, ${time}, ${time})`;
          });

        // 1. With a local Qwen option available, both a direct dependency and a 2-hop chain run on local only (never cloud).
        const h1 = yield* harness(cloudReviewer);
        const liveGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(cloudExceptSweepGuide),
            set: () => Effect.void,
          }),
        );
        const layer1 = h1.withoutServices.pipe(
          Layer.provideMerge(
            Layer.mergeAll(SqlitePersistenceMemory, liveGuide, localAndCloudProviders, router),
          ),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          yield* seedChain(sql);

          const cloudReviewModel = ModelGuide.resolveItemModel({
            guide: cloudExceptSweepGuide,
            jobKind: "review",
            pinned: null,
          });
          const direct = yield* dispatch.start(
            {
              ...item,
              id: "item_review_fin_direct" as DirectorItemId,
              laneAgentId: "org:platform-engineering",
              jobKind: "review",
              dependsOn: ["item_fin_root" as DirectorItemId],
              model: cloudReviewModel,
            },
            1,
          );
          assert.equal(direct.ranOn?.selection.instanceId, "local");
          assert.equal(direct.ranOn?.selection.model, "qwen4-35b-a3b");

          const chain = yield* dispatch.start(
            {
              ...item,
              id: "item_review_fin_chain" as DirectorItemId,
              laneAgentId: "org:platform-engineering",
              jobKind: "review",
              dependsOn: ["item_mid_public" as DirectorItemId],
              model: cloudReviewModel,
            },
            1,
          );
          assert.equal(chain.ranOn?.selection.instanceId, "local");
          assert.equal(chain.ranOn?.selection.model, "qwen4-35b-a3b");
        }).pipe(Effect.provide(layer1));

        // 2. When no local option exists (all-cloud guide), both direct and 2-hop chain wait (providerLimit) and never launch on cloud.
        const h2 = yield* harness(cloudReviewer);
        const allCloudLive = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(allCloudGuide),
            set: () => Effect.void,
          }),
        );
        const layer2 = h2.withoutServices.pipe(
          Layer.provideMerge(
            Layer.mergeAll(SqlitePersistenceMemory, allCloudLive, localAndCloudProviders, router),
          ),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          yield* seedChain(sql);

          const cloudReviewModel = ModelGuide.resolveItemModel({
            guide: allCloudGuide,
            jobKind: "review",
            pinned: null,
          });
          const directRefused = yield* dispatch
            .start(
              {
                ...item,
                id: "item_review_fin_direct_wait" as DirectorItemId,
                laneAgentId: "org:platform-engineering",
                jobKind: "review",
                dependsOn: ["item_fin_root" as DirectorItemId],
                model: cloudReviewModel,
              },
              1,
            )
            .pipe(Effect.flip);
          assert.isTrue(directRefused.providerLimit);

          const chainRefused = yield* dispatch
            .start(
              {
                ...item,
                id: "item_review_fin_chain_wait" as DirectorItemId,
                laneAgentId: "org:platform-engineering",
                jobKind: "review",
                dependsOn: ["item_mid_public" as DirectorItemId],
                model: cloudReviewModel,
              },
              1,
            )
            .pipe(Effect.flip);
          assert.isTrue(chainRefused.providerLimit);
        }).pipe(Effect.provide(layer2));
        assert.isEmpty(yield* Ref.get(h2.sent));
      }),
  );
});

describe("DirectorDispatch per-provider circuit breaker routing", () => {
  const providerInfo = (instanceId: string, driver: "claudeAgent" | "codex", model: string) =>
    account(instanceId, driver, model);

  const circuitGuide: OrgModelGuide = {
    version: 1,
    models: {
      "claude-opus-5-5": "Claude Opus",
      "gpt-6.3-astra": "GPT Astra",
      "qwen4-35b-a3b": "Qwen Local",
    },
    accounts: {
      "claude-1": { name: "Claude 1" },
      codex: { name: "Codex" },
      local: { name: "Local" },
    },
    jobs: {
      build: {
        instanceId: "claude-1",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.3-astra" },
        why: "Build on Claude 1 with Codex fallback.",
      },
      review: {
        instanceId: "codex",
        model: "gpt-6.3-astra",
        why: "Review on Codex.",
      },
      research: {
        instanceId: "claude-1",
        model: "claude-opus-5-5",
        why: "Research on Claude 1.",
      },
      copy: {
        instanceId: "claude-1",
        model: "claude-opus-5-5",
        why: "Writing on Claude 1.",
      },
      planning: {
        instanceId: "claude-1",
        model: "claude-opus-5-5",
        why: "Planning on Claude 1.",
      },
      sweep: {
        instanceId: "local",
        model: "qwen4-35b-a3b",
        fallback: { instanceId: "codex", model: "gpt-6.3-astra" },
        why: "Private work stays local only.",
      },
    },
  };

  it.effect(
    "routes around openProviders to a healthy fallback via resolveProvider and start, and tags providerKey on providerLimit refusal",
    () =>
      Effect.gen(function* () {
        const providers = [
          providerInfo("claude-1", "claudeAgent", "claude-opus-5-5"),
          providerInfo("codex", "codex", "gpt-6.3-astra"),
        ];
        const admitted = yield* Ref.make<Array<string>>([]);
        const heldAccounts = yield* Ref.make(new Set<string>());
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ instanceId }) =>
            Effect.gen(function* () {
              yield* Ref.update(admitted, (list) => [...list, instanceId]);
              return (yield* Ref.get(heldAccounts)).has(instanceId)
                ? {
                    title: "Usage limit",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    resetAt: "2026-12-25T08:00:00.000Z",
                    message: `${instanceId} is exhausted.`,
                  }
                : null;
            }),
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const loadedGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(circuitGuide),
            set: () => Effect.void,
          }),
        );
        const h = yield* harness(agent());
        const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));

        const workItem: KernelItem = {
          ...item,
          jobKind: "build",
          model: ModelGuide.resolveItemModel({
            guide: circuitGuide,
            jobKind: "build",
            pinned: null,
          }),
        };

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;

          // 1. With no open providers, primary claude-1:claude-opus-5-5 resolves.
          assert.equal(yield* dispatch.resolveProvider!(workItem), "claude-1:claude-opus-5-5");

          // 2. When claude-1:claude-opus-5-5 is in openProviders, resolveProvider and start pick
          // healthy fallback codex:gpt-6.3-astra without probing claude-1 via admitTurn.
          yield* Ref.set(admitted, []);
          const openClaude = new Set(["claude-1:claude-opus-5-5"]);
          assert.equal(
            yield* dispatch.resolveProvider!(workItem, { openProviders: openClaude }),
            "codex:gpt-6.3-astra",
          );
          const started = yield* dispatch.start(workItem, 1, undefined, {
            openProviders: openClaude,
          });
          assert.equal(started.ranOn?.selection.instanceId, "codex");
          assert.deepEqual(yield* Ref.get(admitted), ["codex", "codex"]);

          // 3. When all eligible accounts refuse admission with usage_limit, DirectorDispatchError
          // carries providerLimit + usageLimit + composite providerKey.
          yield* Ref.set(heldAccounts, new Set(["claude-1", "codex"]));
          const failure = yield* dispatch.start(workItem, 1).pipe(Effect.flip);
          assert.isTrue(failure.providerLimit);
          assert.isTrue(failure.usageLimit);
          assert.equal(failure.providerKey, "claude-1:claude-opus-5-5");
          assert.equal(failure.resetAt, "2026-12-25T08:00:00.000Z");
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect(
    "preserves private lane isolation even when the local provider is in openProviders",
    () =>
      Effect.gen(function* () {
        const providers = [
          providerInfo("local", "claudeAgent", "qwen4-35b-a3b"),
          providerInfo("codex", "codex", "gpt-6.3-astra"),
        ];
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () =>
            Effect.succeed({
              title: "Local busy",
              failureClass: "usage_limit" as const,
              code: "provider_quota_exhausted",
              resetAt: "2026-12-25T08:00:00.000Z",
              message: "local held.",
            }),
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const loadedGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(circuitGuide),
            set: () => Effect.void,
          }),
        );
        const privateAgent = agent({
          profile: {
            ...agent().profile,
            id: "org:finance-admin",
            modelSelection: {
              instanceId: ProviderInstanceId.make("local"),
              model: "qwen4-35b-a3b",
            },
          },
        });
        const h = yield* harness(privateAgent);
        const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));

        const privateItem: KernelItem = {
          ...item,
          laneAgentId: "org:finance-admin",
          jobKind: "sweep",
          model: ModelGuide.resolveItemModel({
            guide: circuitGuide,
            jobKind: "sweep",
            pinned: null,
          }),
        };

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          const openLocal = new Set(["local:qwen4-35b-a3b"]);
          // Must stay on local (never fail over to cloud codex).
          assert.equal(
            yield* dispatch.resolveProvider!(privateItem, { openProviders: openLocal }),
            "local:qwen4-35b-a3b",
          );
          const failure = yield* dispatch
            .start(privateItem, 1, undefined, { openProviders: openLocal })
            .pipe(Effect.flip);
          assert.isTrue(failure.providerLimit);
          // Skipped because of openProviders cooldown, not a fresh usage_limit refusal.
          assert.isFalse(failure.usageLimit);
          assert.equal(failure.providerKey, "local:qwen4-35b-a3b");
        }).pipe(Effect.provide(env));
        assert.isEmpty(yield* Ref.get(h.sent));
      }),
  );

  it.effect(
    "B1: model-scoped openProviders key blocks only that model and leaves sibling models on the same account open",
    () =>
      Effect.gen(function* () {
        const providers = [
          {
            ...providerInfo("claude-1", "claudeAgent", "claude-opus-5-5"),
            models: [
              { slug: "claude-opus-5-5", name: "claude-opus-5-5" },
              { slug: "claude-fable-5-2", name: "claude-fable-5-2" },
            ],
          },
        ];
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ model }) =>
            Effect.succeed(
              model === "claude-fable-5-2"
                ? {
                    title: "Usage limit",
                    failureClass: "usage_limit" as const,
                    code: "provider_quota_exhausted",
                    resetAt: "2026-12-25T08:00:00.000Z",
                    message: "claude-1 / claude-fable-5-2 is exhausted.",
                  }
                : null,
            ),
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const loadedGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(circuitGuide),
            set: () => Effect.void,
          }),
        );
        const h = yield* harness(agent());
        const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));

        const siblingOpusItem: KernelItem = {
          ...item,
          model: {
            selection: {
              instanceId: ProviderInstanceId.make("claude-1"),
              model: "claude-opus-5-5",
            },
            fallback: null,
            modelName: "claude-opus-5-5",
            source: "pinned",
            reason: "sibling model",
          },
        };
        const heldFableItem: KernelItem = {
          ...item,
          id: "item-fable" as DirectorItemId,
          model: {
            selection: {
              instanceId: ProviderInstanceId.make("claude-1"),
              model: "claude-fable-5-2",
            },
            fallback: null,
            modelName: "claude-fable-5-2",
            source: "pinned",
            reason: "held model",
          },
        };

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          const openFableOnly = new Set(["claude-1:claude-fable-5-2"]);
          assert.equal(
            yield* dispatch.resolveProvider!(siblingOpusItem, { openProviders: openFableOnly }),
            "claude-1:claude-opus-5-5",
          );
          const started = yield* dispatch.start(siblingOpusItem, 1, undefined, {
            openProviders: openFableOnly,
          });
          assert.equal(started.ranOn?.selection.instanceId, "claude-1");
          assert.equal(started.ranOn?.selection.model, "claude-opus-5-5");

          const fableFailure = yield* dispatch.start(heldFableItem, 1).pipe(Effect.flip);
          assert.isTrue(fableFailure.providerLimit);
          assert.isTrue(fableFailure.usageLimit);
          assert.equal(fableFailure.providerKey, "claude-1:claude-fable-5-2");
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect(
    "B2: retired/unoffered model and non-usage_limit refusals set usageLimit=false while keeping providerLimit=true",
    () =>
      Effect.gen(function* () {
        const providers = [providerInfo("claude-1", "claudeAgent", "claude-opus-5-5")];
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: () =>
            Effect.succeed({
              title: "Spend cap",
              code: "spend_cap_reached",
              resetAt: null,
              message: "Daily paid spend limit reached.",
            }),
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const loadedGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(circuitGuide),
            set: () => Effect.void,
          }),
        );
        const h = yield* harness(agent());
        const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));

        const retiredItem: KernelItem = {
          ...item,
          model: {
            selection: {
              instanceId: ProviderInstanceId.make("claude-1"),
              model: "claude-retired-1-0",
            },
            fallback: null,
            modelName: "claude-retired-1-0",
            source: "pinned",
            reason: "retired",
          },
        };
        const spendRefusedItem: KernelItem = {
          ...item,
          id: "item-spend" as DirectorItemId,
          model: {
            selection: {
              instanceId: ProviderInstanceId.make("claude-1"),
              model: "claude-opus-5-5",
            },
            fallback: null,
            modelName: "claude-opus-5-5",
            source: "pinned",
            reason: "spend refusal",
          },
        };

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;

          const retiredErr = yield* dispatch.start(retiredItem, 1).pipe(Effect.flip);
          assert.isTrue(retiredErr.providerLimit);
          assert.isFalse(retiredErr.usageLimit);
          assert.equal(retiredErr.providerKey, "claude-1:claude-retired-1-0");

          const spendErr = yield* dispatch.start(spendRefusedItem, 1).pipe(Effect.flip);
          assert.isTrue(spendErr.providerLimit);
          assert.isFalse(spendErr.usageLimit);
          assert.equal(spendErr.providerKey, "claude-1:claude-opus-5-5");
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect(
    "B3: fallback usage_limit refusal is attributed to the refusing fallback, never the planned primary",
    () =>
      Effect.gen(function* () {
        // Primary claude-1 is NOT offered (e.g. disconnected/retired); fallback codex IS offered
        // and refuses with usage_limit. Error must point at codex:gpt-6.3-astra.
        const providers = [providerInfo("codex", "codex", "gpt-6.3-astra")];
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ instanceId, model }) =>
            Effect.succeed({
              title: "Usage limit",
              failureClass: "usage_limit" as const,
              code: "provider_quota_exhausted",
              resetAt: "2026-12-25T09:00:00.000Z",
              message: `${instanceId} / ${model} is exhausted.`,
            }),
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const loadedGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(circuitGuide),
            set: () => Effect.void,
          }),
        );
        const h = yield* harness(agent());
        const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));

        const workItem: KernelItem = {
          ...item,
          jobKind: "build",
          model: ModelGuide.resolveItemModel({
            guide: circuitGuide,
            jobKind: "build",
            pinned: null,
          }),
        };

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          const failure = yield* dispatch.start(workItem, 1).pipe(Effect.flip);
          assert.isTrue(failure.providerLimit);
          assert.isTrue(failure.usageLimit);
          assert.equal(failure.providerKey, "codex:gpt-6.3-astra");
          assert.equal(failure.resetAt, "2026-12-25T09:00:00.000Z");

          // Also when planned primary is skipped via openProviders and fallback refuses with usage_limit,
          // the genuine usage_limit refusal on codex wins over the earlier circuit_open skip on claude-1.
          const withBothProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              providerInfo("claude-1", "claudeAgent", "claude-opus-5-5"),
              providerInfo("codex", "codex", "gpt-6.3-astra"),
            ] as never),
          });
          const envBoth = h.withoutServices.pipe(
            Layer.provide([loadedGuide, withBothProviders, router]),
          );
          yield* Effect.gen(function* () {
            const dispatchBoth = yield* DirectorDispatch.DirectorDispatch;
            const err = yield* dispatchBoth
              .start(workItem, 1, undefined, {
                openProviders: new Set(["claude-1:claude-opus-5-5"]),
              })
              .pipe(Effect.flip);
            assert.isTrue(err.providerLimit);
            assert.isTrue(err.usageLimit);
            assert.equal(err.providerKey, "codex:gpt-6.3-astra");
          }).pipe(Effect.provide(envBoth));
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect(
    "S2: providerKeyHeld checks the exact (instanceId, model) quota even when an item has a healthy fallback",
    () =>
      Effect.gen(function* () {
        const providers = [
          providerInfo("claude-1", "claudeAgent", "claude-opus-5-5"),
          providerInfo("codex", "codex", "gpt-6.3-astra"),
        ];
        const heldKeys = yield* Ref.make(new Set<string>(["claude-1:claude-opus-5-5"]));
        const router = Layer.mock(RoutingService.RoutingService)({
          scheduledRunAccount: () => Effect.succeed(null),
          admitTurn: ({ instanceId, model }) =>
            Ref.get(heldKeys).pipe(
              Effect.map((held) =>
                held.has(`${instanceId}:${model}`)
                  ? {
                      title: "Usage limit",
                      failureClass: "usage_limit" as const,
                      code: "provider_quota_exhausted",
                      resetAt: "2026-12-25T08:00:00.000Z",
                      message: `${instanceId}:${model} held.`,
                    }
                  : null,
              ),
            ),
        });
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers as never),
        });
        const loadedGuide = Layer.succeed(
          ModelGuide.ModelGuide,
          ModelGuide.ModelGuide.of({
            current: Effect.succeed(circuitGuide),
            set: () => Effect.void,
          }),
        );
        const h = yield* harness(agent());
        const env = h.withoutServices.pipe(Layer.provide([loadedGuide, registry, router]));
        const workItem: KernelItem = {
          ...item,
          jobKind: "build",
          model: ModelGuide.resolveItemModel({
            guide: circuitGuide,
            jobKind: "build",
            pinned: null,
          }),
        };

        yield* Effect.gen(function* () {
          const dispatch = yield* DirectorDispatch.DirectorDispatch;
          // Item can fall back to codex so item-level providerHeld is false,
          // yet claude-1:claude-opus-5-5 itself is STILL held.
          assert.isFalse(yield* dispatch.providerHeld(workItem));
          assert.isTrue(yield* dispatch.providerKeyHeld!("claude-1:claude-opus-5-5"));

          // Once claude-1:claude-opus-5-5's hold lifts, providerKeyHeld flips to false.
          yield* Ref.set(heldKeys, new Set());
          assert.isFalse(yield* dispatch.providerKeyHeld!("claude-1:claude-opus-5-5"));
        }).pipe(Effect.provide(env));
      }),
  );
});
