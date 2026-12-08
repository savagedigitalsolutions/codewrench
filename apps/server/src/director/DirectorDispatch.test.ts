import { assert, describe, it } from "@effect/vitest";
import {
  AgentWorkspaceError,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type DirectorItemId,
  type OrgModelGuide,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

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

const harness = (
  target: WorkspaceAgent,
  /** Worker conversations that already exist, by thread id, with the instance each runs on. */
  existing: ReadonlyMap<string, ExistingWorkerSpec> = new Map(),
  refuse?: ThreadManagement.ThreadManagementServiceShape["sendToThread"],
  routingMode: "automatic" | "manual" = "automatic",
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
          attachWorker: (agentId, threadId) =>
            Ref.update(calls, (c) => [...c, `attach ${agentId} ${threadId}`]).pipe(Effect.as([])),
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
        ServerSettingsService.layerTest({ defaultRuntimeMode: "full-access", routingMode }),
      ),
    );
    return { calls, models, sent, archived, layer };
  });

describe("DirectorDispatch.start", () => {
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
      // Claude 1 holds Fable only, as the quota store records a Fable-only limit.
      const gate = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: () => Effect.succeed(null),
        admitTurn: (input) =>
          Ref.update(asked, (all) => [...all, `${input.instanceId}/${input.model}`]).pipe(
            Effect.as(
              input.instanceId === "claudeAgent" && input.model.includes("fable")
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
        "claudeAgent/claude-opus-5-5",
        "codex/gpt-6.2-sol",
      ]);
    }),
  );

  it.effect("with the router off, starts a held item on the fallback it names", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      // Claude 1 and Claude 2 both hold Fable; ChatGPT is free. The router, asked only because
      // the item is held, offers the item's own fallback.
      const router = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: (input) =>
          Ref.update(asked, (all) => [
            ...all,
            `route ${input.current.instanceId}/${input.current.model} fallback=${input.fallback?.model ?? "none"}${input.onlyWhenHeld ? " if held" : ""}`,
          ]).pipe(
            Effect.as(
              input.onlyWhenHeld && input.fallback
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
        "route claudeAgent/claude-fable-5-2 fallback=gpt-6.2-astra if held",
        "admit codex/gpt-6.2-astra",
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
      const { layer } = yield* harness(agent());
      const held = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).providerHeld(item);
      }).pipe(Effect.provide(layer));
      assert.isTrue(held);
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
        assert.deepEqual(yield* Ref.get(admitted), ["claudeAgent/claude-fable-5-2 user=false"]);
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
        assert.deepEqual(yield* Ref.get(admitted), ["codex/gpt-6.2-astra"]);
        assert.deepEqual(yield* Ref.get(models), []);
        assert.deepEqual(yield* Ref.get(sent), []);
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
  it.effect("moves the Director once when several outcomes ask at the same moment", () =>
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
        }),
      );
      const saves = yield* Ref.make(0);
      const launches = yield* Ref.make<Array<string>>([]);
      const sentTo = yield* Ref.make<Array<string>>([]);
      const shells = yield* Ref.make(
        new Map([["director-home", ProviderInstanceId.make("claudeAgent")]]),
      );
      const layer = DirectorDispatch.layer.pipe(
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
                Effect.as({ run: { id: RunId.make("run-1") } } as never),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.yieldNow.pipe(
                Effect.andThen(Ref.update(launches, (l) => [...l, input.threadId ?? "none"])),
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
        return yield* Effect.all(
          ["a", "b", "c", "d", "e", "f"].map((key) =>
            dispatch.askPlanner({ directorAgentId: "director", key, text: `Break down ${key}` }),
          ),
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.provide(layer));
      assert.deepEqual(asked, [true, true, true, true, true, true]);
      assert.equal(yield* Ref.get(saves), 1);
      const planner = "director-planner:director:claude-2";
      assert.deepEqual(yield* Ref.get(launches), [planner]);
      assert.deepEqual(
        yield* Ref.get(sentTo),
        Array.from({ length: 6 }, () => planner),
      );
      assert.equal((yield* Ref.get(stored)).primaryThreadId, "director-home");
      assert.isTrue(((yield* Ref.get(stored)).threadIds ?? []).includes(planner));
    }),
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

describe("DirectorDispatch.start in a Claude-only lane", () => {
  const finance = "org:finance-admin";
  const live: OrgModelGuide = {
    ...guide,
    jobs: {
      ...guide.jobs,
      build: {
        instanceId: "claudeAgent",
        model: "claude-opus-5-5",
        fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
        why: "Writes code.",
      },
    },
  };
  const withLive = Layer.effect(
    ModelGuide.ModelGuide,
    Effect.gen(function* () {
      const service = yield* ModelGuide.ModelGuide;
      yield* service.set(live);
      return service;
    }),
  ).pipe(Layer.provide(ModelGuide.layer));
  const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([
      { instanceId: "claudeAgent", models: [] },
      { instanceId: "claude-2", models: [] },
      { instanceId: "codex", models: [] },
    ] as never),
  });
  /** A router that keeps every planned account, records what it was offered, and reads `full`. */
  const routing = (asked: Ref.Ref<Array<string>>, full: ReadonlyArray<string>) =>
    Layer.mock(RoutingService.RoutingService)({
      scheduledRunAccount: (input) =>
        Ref.update(asked, (all) => [
          ...all,
          `route ${input.current.instanceId} fallback=${input.fallback?.instanceId ?? "none"}`,
        ]).pipe(Effect.as(null)),
      admitTurn: (input) =>
        Ref.update(asked, (all) => [...all, `admit ${input.instanceId}`]).pipe(
          Effect.as(
            full.includes(input.instanceId)
              ? ({
                  title: "Provider usage limit reached",
                  failureClass: "usage_limit",
                  code: "provider_quota_exhausted",
                  resetAt: "2026-11-25T00:00:00.000Z",
                  message: `${input.instanceId} / ${input.model} is exhausted.`,
                } as never)
              : null,
          ),
        ),
    });
  const review = (stored: boolean): KernelItem => ({
    ...item,
    laneAgentId: finance,
    jobKind: "review",
    // An item filed before the rule kept the guide's ChatGPT pick on the row.
    model: stored
      ? ModelGuide.resolveItemModel({ guide: live, jobKind: "review", pinned: null })
      : null,
  });
  const financeAgent = agent({
    profile: { ...agent().profile, id: finance, name: "Finance and Admin" },
  });
  const run = (target: KernelItem, full: ReadonlyArray<string>, who = financeAgent) =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      const h = yield* harness(who);
      const result = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).start(target, 1);
      }).pipe(
        Effect.provide(h.layer.pipe(Layer.provide([withLive, providers, routing(asked, full)]))),
        Effect.result,
      );
      return {
        result,
        asked: yield* Ref.get(asked),
        sent: yield* Ref.get(h.sent),
        models: yield* Ref.get(h.models),
      };
    });

  it.effect("runs a review item on a Claude account, even one stored on ChatGPT before", () =>
    Effect.gen(function* () {
      for (const stored of [false, true]) {
        const { result, asked, models } = yield* run(review(stored), []);
        assert.isTrue(result._tag === "Success");
        if (result._tag !== "Success") return;
        assert.equal(result.success.ranOn?.selection.instanceId, "claudeAgent");
        assert.equal(result.success.ranOn?.selection.model, "claude-opus-5-5");
        // With no model of its own it runs on its agent's Claude model; a stored ChatGPT pick
        // gives way to the guide's Claude build pick and says why.
        assert.include(
          result.success.ranOn?.reason ?? "",
          stored
            ? "runs only on on-prem Local (local) or the Claude accounts"
            : "The agent's own model.",
        );
        assert.deepEqual(models, ["claude-opus-5-5"]);
        // The ChatGPT fallback is never offered to the router.
        assert.deepEqual(asked, ["route claudeAgent fallback=none", "admit claudeAgent"]);
      }
    }),
  );

  it.effect("moves the item to Claude 2 when Claude 1 is full", () =>
    Effect.gen(function* () {
      const { result, asked, sent } = yield* run(review(false), ["claudeAgent"]);
      assert.isTrue(result._tag === "Success");
      if (result._tag !== "Success") return;
      assert.equal(result.success.ranOn?.selection.instanceId, "claude-2");
      assert.equal(result.success.ranOn?.accountName, "Claude 2");
      assert.include(result.success.ranOn?.reason ?? "", "Claude 1 is on a usage limit");
      assert.deepEqual(asked.slice(1), ["admit claudeAgent", "admit claude-2"]);
      assert.equal(sent.length, 1);
    }),
  );

  it.effect("runs a Finance and Admin item on on-prem local Qwen4 without crossing to Claude", () =>
    Effect.gen(function* () {
      const localFinanceAgent = agent({
        profile: {
          ...agent().profile,
          id: finance,
          name: "Finance and Admin",
          modelSelection: {
            instanceId: ProviderInstanceId.make("local"),
            model: "qwen4-35b-a3b-think",
          },
        },
      });
      const { result, asked, models } = yield* run(
        review(false),
        ["claudeAgent", "claude-2"],
        localFinanceAgent,
      );
      assert.isTrue(result._tag === "Success");
      if (result._tag !== "Success") return;
      assert.equal(result.success.ranOn?.selection.instanceId, "local");
      assert.equal(result.success.ranOn?.selection.model, "qwen4-35b-a3b-think");
      assert.deepEqual(models, ["qwen4-35b-a3b-think"]);
      assert.deepEqual(asked, ["route local fallback=none", "admit local"]);
    }),
  );

  it.effect("holds the item, sending nothing, when both Claude accounts are full", () =>
    Effect.gen(function* () {
      const { result, asked, sent, models } = yield* run(review(true), ["claudeAgent", "claude-2"]);
      assert.isTrue(result._tag === "Failure");
      if (result._tag !== "Failure") return;
      assert.equal(result.failure._tag, "DirectorDispatchError");
      if (result.failure._tag !== "DirectorDispatchError") return;
      assert.isTrue(result.failure.providerLimit);
      assert.equal(result.failure.resetAt, "2026-11-25T00:00:00.000Z");
      assert.deepEqual(asked.slice(1), ["admit claudeAgent", "admit claude-2"]);
      // ChatGPT is never tried, and nothing is launched or sent.
      assert.notInclude(asked.join(" "), "codex");
      assert.deepEqual(sent, []);
      assert.deepEqual(models, []);
    }),
  );

  it.effect("runs an agent whose own model is on ChatGPT on the Claude pick instead", () =>
    Effect.gen(function* () {
      const onChatGpt = agent({
        profile: {
          ...financeAgent.profile,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" },
        },
      });
      const { result } = yield* run({ ...review(false), jobKind: null }, [], onChatGpt);
      assert.isTrue(result._tag === "Success");
      if (result._tag !== "Success") return;
      assert.equal(result.success.ranOn?.selection.instanceId, "claudeAgent");
    }),
  );

  it.effect("keeps a parked Finance and Admin item held while ChatGPT is free", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      // A router that would hand anything to ChatGPT, and only ChatGPT has room.
      const eager = Layer.mock(RoutingService.RoutingService)({
        scheduledRunAccount: (input) =>
          Ref.update(asked, (all) => [...all, `route ${input.current.instanceId}`]).pipe(
            Effect.as({
              selection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-astra",
              },
              reason: "ChatGPT has room.",
            }),
          ),
        admitTurn: (input) =>
          Ref.update(asked, (all) => [...all, `admit ${input.instanceId}`]).pipe(
            Effect.as(
              input.instanceId === "codex"
                ? null
                : ({
                    failureClass: "usage_limit",
                    code: "provider_quota_exhausted",
                    message: `${input.instanceId} is exhausted.`,
                  } as never),
            ),
          ),
      });
      for (const routingMode of ["manual", "automatic"] as const) {
        yield* Ref.set(asked, []);
        const h = yield* harness(financeAgent, new Map(), undefined, routingMode);
        const held = yield* Effect.gen(function* () {
          return yield* (yield* DirectorDispatch.DirectorDispatch).providerHeld(review(true));
        }).pipe(Effect.provide(h.layer.pipe(Layer.provide([withLive, providers, eager]))));
        assert.isTrue(held);
        // Both Claude accounts are read; ChatGPT is never asked to take it.
        assert.deepEqual((yield* Ref.get(asked)).slice(1), ["admit claudeAgent", "admit claude-2"]);
      }
    }),
  );

  it.effect("releases a parked Finance and Admin item when Claude 2 has room", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<Array<string>>([]);
      const h = yield* harness(financeAgent, new Map(), undefined, "manual");
      const held = yield* Effect.gen(function* () {
        return yield* (yield* DirectorDispatch.DirectorDispatch).providerHeld(review(false));
      }).pipe(
        Effect.provide(
          h.layer.pipe(Layer.provide([withLive, providers, routing(asked, ["claudeAgent"])])),
        ),
      );
      assert.isFalse(held);
    }),
  );

  it.effect("leaves a review item in another lane on the guide's ChatGPT pick", () =>
    Effect.gen(function* () {
      const other: KernelItem = { ...review(true), laneAgentId: "writer" };
      const { result, asked } = yield* run(other, ["claudeAgent", "claude-2"], agent());
      assert.isTrue(result._tag === "Success");
      if (result._tag !== "Success") return;
      assert.equal(result.success.ranOn?.selection.instanceId, "codex");
      assert.deepEqual(asked, ["route codex fallback=none", "admit codex"]);
    }),
  );
});
