import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, assert, describe, it, vi } from "@effect/vitest";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  CommandId,
  ProviderInstanceId,
  ProjectId,
  RunId,
  TextGenerationError,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type OrgModelGuide,
  type ThreadId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ADMISSION_WAIT_TIMEOUT_MS, ITEM_HANDOFF_REASK_MS, LEASE_MS } from "./DirectorDecide.ts";
import * as DirectorDispatch from "./DirectorDispatch.ts";
import * as DirectorKernel from "./DirectorKernel.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as Evidence from "./Evidence.ts";
import * as ModelGuide from "./ModelGuide.ts";

// The second read ships off (`DIRECTOR_STOP_SECOND_READ`); these tests cover it switched on.
beforeEach(() => {
  vi.stubEnv("DIRECTOR_STOP_SECOND_READ", "on");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const decodeEventDetail = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const time = "2026-10-30T09:00:00.000Z";
const writer: WorkspaceAgent = {
  profile: {
    id: "writer",
    name: "Writer",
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
  primaryThreadId: null,
  archivedAt: null,
  updatedAt: time,
};

/** What the fake world saw, and what it answers next. */
const makeWorld = () =>
  Ref.make({
    started: [] as Array<string>,
    interrupted: [] as Array<string>,
    planner: [] as string[],
    escalations: [] as boolean[],
    failDispatch: null as string | null,
    verdict: { verdict: "pass", detail: "file exists" } as Evidence.EvidenceResult,
    runStatus: null as string | null,
    /** Whether the run has a command still in progress. */
    working: false,
    /** Why the cap on runs at once is holding the run, when it is. */
    holdReason: null as string | null,
    /** Whether the worker conversation has a background task or watcher pending. */
    background: false,
    /** Keep-waiting notes sent, by key. */
    notes: [] as Array<string>,
    /** Whether a provider usage hold still stops where a parked item would run now. */
    providerHeld: true,
    /** Items whose provider hold was read again, in order. */
    heldChecks: [] as Array<string>,
    /** Standing rules passed to dispatch.start, by item#attempt. */
    dispatchedRules: [] as Array<{ readonly key: string; readonly rules: ReadonlyArray<string> }>,
    /** What the worker conversation's shell says about its last error; null when unreadable. */
    shell: null as {
      readonly modelSelection: { readonly instanceId: string };
      readonly lastError?: string;
      readonly lastErrorClass?: string;
      readonly usageLimitResetAt?: string;
    } | null,
  });

const kernelLayer = (
  world: Effect.Success<ReturnType<typeof makeWorld>>,
  director2: { shadow?: boolean; enabled?: boolean; stopSecondRead?: boolean },
  memoryUsed = 0.4,
  reviewer?: TextGeneration.TextGeneration["Service"]["reviewStopCheck"],
  extras?: {
    readonly guide?: OrgModelGuide | null;
    readonly routing?: Partial<RoutingService.RoutingService["Service"]>;
    readonly textGenerationModelSelection?: ModelSelection;
  },
) =>
  DirectorKernel.layer.pipe(
    Layer.provideMerge(
      reviewer === undefined
        ? Layer.empty
        : Layer.mock(TextGeneration.TextGeneration)({ reviewStopCheck: reviewer }),
    ),
    Layer.provideMerge(
      extras?.guide === undefined
        ? Layer.empty
        : Layer.succeed(ModelGuide.ModelGuide, {
            current: Effect.succeed(extras.guide),
            set: () => Effect.void,
          }),
    ),
    Layer.provideMerge(
      extras?.routing === undefined
        ? Layer.empty
        : Layer.mock(RoutingService.RoutingService)(extras.routing),
    ),
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        director2,
        ...(extras?.textGenerationModelSelection === undefined
          ? {}
          : { textGenerationModelSelection: extras.textGenerationModelSelection }),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(HostResources.HostResources)({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 4,
          availableMemoryBytes: (1 - memoryUsed) * 1000,
          totalMemoryBytes: 1000,
        }),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(DirectorDispatch.DirectorDispatch)({
        start: (item, attempt, standingRules) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(world);
            if (current.failDispatch !== null)
              return yield* new DirectorDispatch.DirectorDispatchError({
                reason: current.failDispatch,
              });
            yield* Ref.update(world, (w) => ({
              ...w,
              started: [...w.started, `${item.id}#${attempt}`],
              dispatchedRules: [
                ...w.dispatchedRules,
                { key: `${item.id}#${attempt}`, rules: standingRules ?? [] },
              ],
            }));
            return {
              threadId: DirectorDispatch.directorItemThreadId(item.id),
              runId: RunId.make(`run-${attempt}`),
              projectId: ProjectId.make("project"),
            };
          }),
        note: (input) =>
          Ref.modify(world, (w) => [
            { runId: RunId.make(`wait-${w.notes.length + 1}`) },
            { ...w, notes: [...w.notes, input.key] },
          ]),
        interrupt: (input) =>
          Ref.update(world, (w) => ({ ...w, interrupted: [...w.interrupted, `${input.runId}`] })),
        providerHeld: (item) =>
          Ref.modify(world, (w) => [
            w.providerHeld,
            { ...w, heldChecks: [...w.heldChecks, `${item.id}`] },
          ]),
        askPlanner: ({ text, escalate }) =>
          Ref.update(world, (w) => ({
            ...w,
            escalations: [...w.escalations, escalate === true],
            planner: [...w.planner, text],
          })).pipe(Effect.as(true)),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(Evidence.Evidence)({
        check: () => Ref.get(world).pipe(Effect.map((w) => w.verdict)),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        streamDomainEvents: Stream.never,
        getThreadShell: () => Ref.get(world).pipe(Effect.map((w) => w.shell as never)),
        // The thread's own record of the run, for runs whose end event was missed.
        getThreadRecords: () =>
          Ref.get(world).pipe(
            Effect.map(
              (w) =>
                ({
                  runs:
                    w.runStatus === null
                      ? []
                      : ["run-1", "wait-1", "wait-2"].map((id) => ({
                          id,
                          status: w.runStatus,
                          ...(w.holdReason === null ? {} : { admissionHoldReason: w.holdReason }),
                        })),
                  attempts: [],
                  providerTurns: [],
                  turnItems: w.working ? [{ type: "command_execution", status: "running" }] : [],
                  providerThreads: [
                    { pendingBackgroundTasks: w.background ? [{ id: "watch" }] : [] },
                  ],
                }) as never,
            ),
          ),
      }),
    ),
  );

const seed = (title = "Draft replies", spec = "Never send.", expectedMinutes = 30) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(time));
    yield* (yield* AgentWorkspace.AgentWorkspace).save({ agent: writer, expectedRevision: 0 });
    const store = yield* DirectorStore.DirectorStore;
    const { itemId } = yield* store.command(
      {
        _tag: "item.create",
        title,
        spec,
        laneAgentId: "writer",
        acceptance: [{ kind: "file", target: "/tmp/drafts.md" }],
        expectedMinutes,
        maxAttempts: 2,
      },
      "owner",
    );
    return { store, itemId: itemId!, kernel: yield* DirectorKernel.DirectorKernel };
  });

const itemOf = (store: DirectorStore.DirectorStore["Service"], id: string) =>
  store.board.pipe(Effect.map((board) => board.items.find((item) => item.id === id)!));

const privateLane = "org:finance-admin";
const seedPrivate = (title: string, spec: string) =>
  Effect.gen(function* () {
    const seeded = yield* seed(title, spec);
    yield* (yield* AgentWorkspace.AgentWorkspace).save({
      agent: { ...writer, profile: { ...writer.profile, id: privateLane } },
      expectedRevision: 0,
    });
    yield* seeded.store.command(
      { _tag: "item.reassign", itemId: seeded.itemId, laneAgentId: privateLane },
      "owner",
    );
    yield* seeded.store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
    return seeded;
  });

it.effect("keeps private handoffs and lane rules out of unrelated planner prompts", () =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    yield* Effect.gen(function* () {
      const { store, itemId, kernel } = yield* seedPrivate("OnlyHere title", "OnlyHere spec");
      yield* store.command(
        { _tag: "rule.create", scope: "lane", laneAgentId: privateLane, ruleText: "OnlyHere rule" },
        "owner",
      );
      yield* store.command(
        { _tag: "initiative.create", title: "Public fixture", detail: "Plan the fixture." },
        "owner",
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE director_items SET handling_reason='director_triage',
        question_kind='run_again', question='OnlyHere question', last_error='OnlyHere error'
        WHERE id=${itemId}`;
      yield* kernel.step({ type: "changed" });
      yield* kernel.settle;
      const { planner, started } = yield* Ref.get(world);
      assert.lengthOf(planner, 1);
      assert.include(planner[0]!, "Outcome");
      assert.notInclude(planner[0]!, "OnlyHere");
      assert.notInclude(planner[0]!, privateLane);
      assert.isEmpty(started);
      const job = yield* itemOf(store, itemId);
      assert.equal(job.state, "needs_owner");
      assert.equal(job.question, "OnlyHere question");
      assert.isUndefined(job.handlingReason);
      const refused = yield* store
        .command(
          { _tag: "item.director_answer", itemId, decision: "approve", answer: "Fixture" },
          "director",
        )
        .pipe(Effect.flip);
      assert.equal(refused.reason, "invalid_state");
    }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
  }),
);

describe("DirectorKernel shadow mode", () => {
  it.effect("records a would-be dispatch once and changes nothing", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        const first = yield* kernel.step({ type: "changed" });
        assert.deepEqual(
          first.map((action) => action.type),
          ["dispatch"],
        );
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const shadow = yield* store.eventsPage({ kindPrefix: "shadow." });
        assert.deepEqual(
          shadow.events.map((event) => [event.kind, event.itemId]),
          [["shadow.dispatch", itemId]],
        );
        assert.include(shadow.events[0]!.summary, "Would: Started");
        const item = yield* itemOf(store, itemId);
        assert.equal(item.state, "queued");
        assert.equal(item.attempts, 0);
        assert.deepEqual((yield* Ref.get(world)).started, []);
      }).pipe(Effect.provide(kernelLayer(world, { shadow: true, enabled: true })));
    }),
  );

  it.effect("clears a persisted live hold before requesting proposals in suggest mode", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, kernel } = yield* seed();
        yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
        yield* store.command(
          { _tag: "initiative.create", title: "Check outstanding work" },
          "owner",
        );
        const state = yield* store.kernelState({ hostMemoryUsedPercent: 90 });
        yield* store.applyActions(
          state,
          [{ type: "board_hold", reason: "host_memory" }],
          Date.parse(time),
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.lengthOf((yield* Ref.get(world)).planner, 1);
        assert.isNull((yield* store.board).hold);
        assert.isEmpty((yield* Ref.get(world)).started);
      }).pipe(Effect.provide(kernelLayer(world, { shadow: true })));
    }),
  );

  it.effect("suggest mode: the planner's items wait for Do it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(time));
        const store = yield* DirectorStore.DirectorStore;
        const kernel = yield* DirectorKernel.DirectorKernel;
        yield* store.command({ _tag: "initiative.create", title: "Clear the backlog" }, "owner");
        yield* kernel.step({ type: "startup" });
        yield* kernel.settle;
        assert.equal(
          (yield* store.eventsPage({ kindPrefix: "planner.requested" })).events.length,
          1,
        );
        assert.deepEqual((yield* Ref.get(world)).started, []);
      }).pipe(Effect.provide(kernelLayer(world, { shadow: true, enabled: true })));
    }),
  );

  it.effect.each([
    // Suggest mode asks too: the planner only proposes, and nothing it adds starts by itself.
    { mode: "shadow", director2: { shadow: true }, kind: "planner.requested" },
    { mode: "live", director2: { enabled: true }, kind: "planner.requested" },
  ] as const)(
    "$mode: asks for an outcome's plan once across restarts and switching",
    ({ director2, kind }) =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(time));
          const store = yield* DirectorStore.DirectorStore;
          yield* store.command({ _tag: "initiative.create", title: "Clear the backlog" }, "owner");
          yield* store.command({ _tag: "initiative.create", title: "Ship the gallery" }, "owner");
          // Each fresh kernel is a restart, or the Director switched off and on again.
          for (let start = 0; start < 3; start++)
            yield* Effect.gen(function* () {
              const kernel = yield* DirectorKernel.DirectorKernel;
              yield* kernel.step({ type: "startup" });
              yield* kernel.step({ type: "changed" });
              yield* kernel.settle;
            }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
          const planner = yield* store.eventsPage({ kindPrefix: kind });
          assert.equal(planner.events.length, 2);
        }).pipe(Effect.provide(kernelLayer(world, director2)));
      }),
  );

  it.effect("does nothing while every switch is off", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, kernel } = yield* seed();
        assert.deepEqual(yield* kernel.step({ type: "changed" }), []);
        const shadow = yield* store.eventsPage({ kindPrefix: "shadow." });
        assert.equal(shadow.events.length, 0);
      }).pipe(Effect.provide(kernelLayer(world, {})));
    }),
  );

  it.effect("refuses new work above the host memory limit, and says so", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, kernel } = yield* seed();
        const actions = yield* kernel.step({ type: "changed" });
        assert.deepEqual(actions, [{ type: "board_hold", reason: "host_memory" }]);
        const page = yield* store.eventsPage({ kindPrefix: "shadow." });
        assert.include(page.events[0]!.summary, "low on memory");
      }).pipe(Effect.provide(kernelLayer(world, { shadow: true }, 0.9)));
    }),
  );
});

describe("DirectorKernel suggest mode", () => {
  it.effect("Do it starts exactly that suggestion through the live path", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        const { itemId: other } = yield* store.command(
          { _tag: "item.create", title: "Other", spec: "Summarize.", laneAgentId: "writer" },
          "owner",
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, []);

        // Refused for anything but a queued item.
        const refused = yield* store
          .command({ _tag: "item.dispatch", itemId: "item_none" as never }, "owner")
          .pipe(Effect.flip);
        assert.equal(refused.reason, "not_found");

        yield* store.command({ _tag: "item.dispatch", itemId: other! }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, [`${other}#1`]);
        const accepted = yield* itemOf(store, other!);
        assert.equal(accepted.state, "running");
        assert.isNotNull(accepted.dispatchAcceptedAt);
        // The suggestion Owner did not accept is still only a suggestion.
        assert.equal((yield* itemOf(store, itemId)).state, "queued");

        // Its whole run stays live: it finishes, is checked, and is done.
        yield* kernel.wake({
          type: "run_finished",
          itemId: other!,
          runId: "run-1",
          outcome: "completed",
        });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, other!)).state, "done");
      }).pipe(Effect.provide(kernelLayer(world, { shadow: true })));
    }),
  );

  it.effect("Do it on a hard stop still asks Owner before anything starts", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed(
          "Text the couple their gallery link",
          "Use Missive.",
        );
        yield* store.command({ _tag: "item.dispatch", itemId }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, []);
        const item = yield* itemOf(store, itemId);
        assert.equal(item.state, "needs_owner");
        assert.equal(item.questionKind, "allow");
      }).pipe(Effect.provide(kernelLayer(world, { shadow: true })));
    }),
  );
});

describe("DirectorKernel live", () => {
  it.effect("preserves a worker question through restart and watchdog termination", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const question = "May I send these replies?";
        yield* store.workerReport({ itemId, summary: "Need permission", needsOwner: question });
        yield* kernel.step({ type: "startup" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "running");
        yield* TestClock.adjust(LEASE_MS + 1);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, ["run-1"]);
        assert.equal((yield* itemOf(store, itemId)).question, question);
        assert.equal((yield* itemOf(store, itemId)).state, "running");
        yield* kernel.wake({
          type: "run_finished",
          itemId,
          runId: "run-1",
          outcome: "interrupted",
          costUsd: 0.5,
        });
        yield* kernel.settle;
        const item = yield* itemOf(store, itemId);
        assert.equal(item.state, "needs_owner");
        assert.equal(item.question, question);
        assert.equal(item.costUsd, 0.5);
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );
  it.effect.each([null, "May I send these replies?"])(
    "records the run's cost before handling worker report %s",
    (needsOwner) =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* store.workerReport({ itemId, summary: "Draft ready", needsOwner });
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, itemId)).state, "running");
          yield* kernel.wake({
            type: "run_finished",
            itemId,
            runId: "run-1",
            outcome: "completed",
            costUsd: 0.75,
          });
          yield* kernel.settle;
          const item = yield* itemOf(store, itemId);
          assert.equal(item.costUsd, 0.75);
          assert.equal(item.state, needsOwner === null ? "done" : "needs_owner");
          assert.equal(item.question, needsOwner);
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );
  it.effect("runs an item to done only after its evidence passes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const running = yield* itemOf(store, itemId);
        assert.equal(running.state, "running");
        assert.equal(running.runId, "run-1");
        assert.equal(running.threadId, `director-worker:item:${itemId}`);
        assert.equal(running.projectId, "project");
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);

        yield* kernel.wake({
          type: "run_finished",
          itemId,
          runId: "run-1",
          outcome: "completed",
          costUsd: 0.25,
        });
        yield* kernel.settle;
        const done = yield* itemOf(store, itemId);
        assert.equal(done.state, "done");
        assert.equal(done.costUsd, 0.25);
        const kinds = (yield* store.eventsPage({ itemId })).events.map((event) => event.kind);
        assert.includeMembers(kinds, [
          "item.dispatch",
          "item.verify",
          "item.complete",
          "item.charge",
        ]);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("refreshes a website hold even when the pending detail does not change", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const target = "https://github.com/example/marketing-site/pull/645";
      const pending = {
        verdict: "pending" as const,
        detail: `${target} is not merged yet.`,
        pullRequestOpen: true,
      };
      yield* Ref.update(world, (w) => ({ ...w, verdict: pending }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* store.command(
          { _tag: "item.update", itemId, acceptance: [{ kind: "pr_merged", target }] },
          "director",
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.wake({ type: "run_finished", itemId, runId: "run-1", outcome: "completed" });
        yield* kernel.settle;
        const checkedAt = Date.parse(time) + (24 * 60 - 1) * 60_000;
        yield* TestClock.setTime(checkedAt);
        yield* Ref.update(world, (w) => ({
          ...w,
          verdict: { ...pending, siteHold: { target, checkedAt, dueAt: checkedAt + 3_600_000 } },
        }));
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        yield* TestClock.adjust("5 minutes");
        yield* Ref.update(world, (w) => ({ ...w, verdict: pending }));
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "verifying");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).questionKind, "confirm_done");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("keeps checking a delayed site hold and records its next step until the merge", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const target = "https://github.com/example/studio-website/pull/42";
      const checkedAt = Date.parse(time);
      const dueAt = checkedAt + 3 * 86400000;
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: {
          verdict: "pending" as const,
          detail: "PR still open",
          pullRequestOpen: true,
          siteHold: { target, checkedAt, dueAt },
        },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* store.command(
          { _tag: "item.update", itemId, acceptance: [{ kind: "pr_merged", target }] },
          "director",
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.wake({ type: "worker_done", itemId, runId: "run-1" });
        yield* kernel.settle;
        const pending = (yield* store.eventsPage({ itemId, kindPrefix: "item.evidence_pending" }))
          .events[0]!;
        assert.include(pending.detail!, String(dueAt));
        assert.include(pending.detail!, "nextStep");
        const duplicate = yield* store.command(
          {
            _tag: "item.create",
            title: "Finish delayed review",
            spec: "Check the merge",
            acceptance: [{ kind: "pr_merged", target }],
          },
          "director",
        );
        assert.equal(duplicate.itemId, itemId);
        assert.equal(duplicate.board.items[0]?.state, "verifying");
        yield* TestClock.adjust("25 hours");
        yield* Ref.update(world, (w) => ({
          ...w,
          verdict: { verdict: "pass" as const, detail: "Merged with green checks" },
        }));
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "done");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect.each(["pass", "pending", "ambiguous"] as const)(
    "discards an in-flight %s verdict when evidence changes",
    (verdict) =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        const checking = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* kernel.step({ type: "worker_done", itemId, runId: "run-1" });
          yield* Deferred.await(checking);
          yield* store.command(
            {
              _tag: "item.update",
              itemId,
              acceptance: [{ kind: "pr_merged", target: "https://github.com/org/repo/pull/123" }],
            },
            "director",
          );
          yield* kernel.step({ type: "changed" });
          yield* Deferred.succeed(release, undefined);
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, itemId)).state, "verifying");
          const events = (yield* store.eventsPage({ itemId, kindPrefix: "item.evidence_" })).events;
          assert.deepEqual(
            events.map((event) => event.kind),
            ["item.evidence_pending"],
          );
          assert.include(events[0]!.summary, "PR is still open");
        }).pipe(
          Effect.provide(Layer.fresh(DirectorKernel.layer)),
          Effect.provideService(Evidence.Evidence, {
            check: ({ acceptance }) =>
              acceptance[0]?.kind === "file"
                ? Deferred.succeed(checking, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as({ verdict, detail: "Old file exists" }),
                  )
                : Effect.succeed({
                    verdict: "pending",
                    detail: "PR is still open",
                    pullRequestOpen: true,
                  }),
          }),
          Effect.provide(kernelLayer(world, { enabled: true })),
        );
      }),
  );

  it.effect("does not interrupt a previous thread while a retry has no attached run", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE director_items SET state='running',attempts=2,thread_id='previous',run_id=NULL,
          lease_expires_at=${DateTime.formatIso(DateTime.makeUnsafe(Date.parse(time) + LEASE_MS))} WHERE id=${itemId}`;
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "running");
        yield* store.command({ _tag: "item.cancel", itemId }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.isEmpty((yield* Ref.get(world)).interrupted);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect.each([false, true])(
    "interrupts only the cancelled run and ignores its late result (shadow %s)",
    (shadow) =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          if (shadow) yield* store.command({ _tag: "item.dispatch", itemId }, "owner");
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* store.command({ _tag: "item.cancel", itemId }, "owner");
          yield* kernel.step({ type: "changed" });
          yield* kernel.wake({ type: "run_finished", itemId, runId: "run-1", outcome: "failed" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(world)).interrupted, ["run-1"]);
          assert.equal((yield* itemOf(store, itemId)).state, "cancelled");
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true, shadow })));
      }),
  );

  it.effect.each(["backoff", "waiting_for_slot", null])(
    "parks two pre-upgrade failures before dispatch (hold %s)",
    (hold) =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          const sql = yield* SqlClient.SqlClient;
          yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
          yield* sql`UPDATE director_items SET attempts=2, max_attempts=4, hold_reason=${hold},
          next_attempt_at=${time}, last_error='Second failure', planner_requested_at=${time}
          WHERE id=${itemId}`;
          yield* kernel.step({ type: "startup" });
          yield* kernel.settle;
          assert.lengthOf((yield* Ref.get(world)).started, 0);
          assert.equal((yield* itemOf(store, itemId)).handlingReason, "final_failure");
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );

  it.effect("parks a worker question without using its triage pass while paused", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* (yield* AgentWorkspace.AgentWorkspace).save({
          agent: { ...writer, profile: { ...writer.profile, id: "planner" } },
          expectedRevision: 0,
        });
        yield* store.command({ _tag: "board.update", directorAgentId: "planner" }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* store.workerReport({
          itemId,
          summary: "Blocked",
          needsOwner: "Which folder should I use?",
        });
        yield* store.command({ _tag: "pause" }, "owner");
        yield* kernel.step({ type: "run_finished", itemId, runId: "run-1", outcome: "completed" });
        yield* kernel.settle;
        const read = store.kernelState({ hostMemoryUsedPercent: null });
        const parked = (yield* read).items[0]!;
        assert.equal(parked.handlingReason, "director_triage");
        assert.isNull(parked.plannerRequestedAt);
        assert.equal(parked.triageCount, 0);
        assert.isEmpty((yield* store.eventsPage({ kindPrefix: "planner.requested" })).events);
        yield* store.command({ _tag: "resume" }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.equal((yield* read).items[0]!.triageCount, 1);
        assert.lengthOf((yield* Ref.get(world)).planner, 1);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("asks about ambiguous evidence on resume without awaiting another heartbeat", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: { verdict: "ambiguous" as const, detail: "Unknown criterion" },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* store.command({ _tag: "pause" }, "owner");
        yield* kernel.step({ type: "worker_done", itemId, runId: "run-1" });
        yield* kernel.settle;
        assert.isEmpty((yield* store.eventsPage({ kindPrefix: "planner.requested" })).events);
        yield* store.command({ _tag: "resume" }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.lengthOf((yield* Ref.get(world)).planner, 1);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("parks a second real failure for fresh diagnosis even with attempts left", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
        yield* store.command({ _tag: "item.update", itemId, maxAttempts: 4 }, "director");
        for (const attempt of [1, 2]) {
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          yield* kernel.wake({
            type: "run_finished",
            itemId,
            runId: "run-" + attempt,
            outcome: "failed",
            detail: "Failed step " + attempt,
          });
          yield* kernel.settle;
          yield* TestClock.adjust("10 minutes");
        }
        yield* kernel.step({ type: "startup" });
        yield* kernel.settle;
        const { started, planner } = yield* Ref.get(world);
        assert.lengthOf(started, 2);
        assert.lengthOf(planner, 1);
        assert.include(planner[0]!, "Failed step 2");
        assert.include(planner[0]!, "fresh diagnosis");
        const inspected = yield* store.inspectItem(itemId);
        assert.equal(inspected.item.handlingReason, "final_failure");
        assert.equal(inspected.item.maxAttempts, 4);
        const event = inspected.recentEvents.find((e) => e.kind === "planner.requested");
        assert.include(event!.detail!, "nextStep");
        assert.include(event!.detail!, '"attempt":2');
        yield* store.command(
          { _tag: "item.update", itemId, spec: inspected.item.spec },
          "director",
        );
        assert.equal((yield* store.inspectItem(itemId)).item.handlingReason, "final_failure");
        yield* store.command(
          { _tag: "item.update", itemId, spec: "Check a different root cause" },
          "director",
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.lengthOf((yield* Ref.get(world)).started, 3);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("records a pending evidence read once per item, with its detail", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: {
          verdict: "pending" as const,
          detail: "https://github.com/o/r/pull/7 is not merged yet.",
          pullRequestOpen: true,
        },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.wake({
          type: "run_finished",
          itemId,
          runId: "run-1",
          outcome: "completed",
          costUsd: 0,
        });
        yield* kernel.settle;
        // Checked again on later heartbeats with the same answer: still one event.
        for (let beat = 0; beat < 3; beat++) {
          yield* TestClock.adjust("6 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
        }
        assert.equal((yield* itemOf(store, itemId)).state, "verifying");
        const pending = (yield* store.eventsPage({ itemId })).events.filter(
          (event) => event.kind === "item.evidence_pending",
        );
        assert.equal(pending.length, 1);
        assert.include(pending[0]!.summary, "is not merged yet");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect(
    "evidence that fails sends the item back, and the Director gets the last failure once",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Ref.update(world, (w) => ({
          ...w,
          verdict: { verdict: "fail" as const, detail: "/tmp/drafts.md does not exist." },
        }));
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* kernel.wake({ type: "worker_done", itemId, runId: "run-1" });
          yield* kernel.settle;
          const requeued = yield* itemOf(store, itemId);
          assert.equal(requeued.state, "queued");
          assert.equal(requeued.lastError, "/tmp/drafts.md does not exist.");
          yield* TestClock.adjust("2 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          yield* kernel.wake({ type: "worker_done", itemId, runId: "run-2" });
          yield* kernel.settle;
          const asked = yield* itemOf(store, itemId);
          assert.equal(asked.handlingReason, "final_failure");
          assert.isNull(asked.questionKind);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          const { planner, started } = yield* Ref.get(world);
          assert.lengthOf(started, 2);
          assert.deepEqual((yield* Ref.get(world)).escalations, [true]);
          assert.lengthOf(planner, 1);
          assert.include(planner[0]!, itemId);
          assert.include(planner[0]!, "Last problem: /tmp/drafts.md does not exist.");
          assert.include(planner[0]!, "item_close");
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );

  it.effect(
    "triages a migrated failure on the first sweep in suggest mode, even across restart",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, itemId } = yield* seed();
          const sql = yield* SqlClient.SqlClient;
          yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
          yield* sql`UPDATE director_items SET handling_reason='final_failure', attempts=2, planner_requested_at=NULL, last_error='Missing draft' WHERE id=${itemId}`;
          for (let start = 0; start < 2; start++) {
            yield* Effect.gen(function* () {
              const kernel = yield* DirectorKernel.DirectorKernel;
              yield* kernel.step({ type: "startup" });
              yield* kernel.step({ type: "heartbeat" });
              yield* kernel.settle;
            }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
          }
          const { planner, started } = yield* Ref.get(world);
          assert.lengthOf(planner, 1);
          assert.include(planner[0]!, "Missing draft");
          assert.isEmpty(started);
          assert.equal((yield* itemOf(store, itemId)).handlingReason, "final_failure");
        }).pipe(Effect.provide(kernelLayer(world, { shadow: true })));
      }),
  );

  it.effect(
    "re-notifies the Director for an orphaned final_failure item after ITEM_HANDOFF_REASK_MS across restarts without spamming inside the window",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, itemId } = yield* seed();
          const sql = yield* SqlClient.SqlClient;
          yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
          yield* sql`UPDATE director_items SET handling_reason='final_failure', attempts=3, max_attempts=3, planner_requested_at=NULL, last_error='Missed planner wake' WHERE id=${itemId}`;

          // First kernel instance hands the item to the Director once.
          yield* Effect.gen(function* () {
            const kernel = yield* DirectorKernel.DirectorKernel;
            yield* kernel.step({ type: "startup" });
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));

          const readPlannerRequestedAt = sql<{ readonly planner_requested_at: string | null }>`
            SELECT planner_requested_at FROM director_items WHERE id = ${itemId}
          `.pipe(Effect.map((rows) => rows[0]?.planner_requested_at ?? null));

          assert.lengthOf((yield* Ref.get(world)).planner, 1);
          const firstAskedAt = yield* readPlannerRequestedAt;
          assert.isNotNull(firstAskedAt);

          // Inside the re-ask cooldown window (even across a server restart): no duplicate wakes.
          yield* TestClock.adjust(`${ITEM_HANDOFF_REASK_MS - 60_000} millis`);
          yield* Effect.gen(function* () {
            const kernel = yield* DirectorKernel.DirectorKernel;
            yield* kernel.step({ type: "startup" });
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));

          assert.lengthOf((yield* Ref.get(world)).planner, 1);
          assert.equal(yield* readPlannerRequestedAt, firstAskedAt);

          // Once ITEM_HANDOFF_REASK_MS elapses, restart recovery cleanly re-notifies the Director once.
          yield* TestClock.adjust("1 minute");
          yield* Effect.gen(function* () {
            const kernel = yield* DirectorKernel.DirectorKernel;
            yield* kernel.step({ type: "startup" });
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));

          const afterRecovery = yield* Ref.get(world);
          assert.lengthOf(afterRecovery.planner, 2);
          assert.include(afterRecovery.planner[1]!, "Missed planner wake");
          assert.isEmpty(afterRecovery.started);
          const secondAskedAt = yield* readPlannerRequestedAt;
          assert.isNotNull(secondAskedAt);
          assert.notEqual(secondAskedAt, firstAskedAt);

          // Subsequent heartbeats inside the new cooldown window stay quiet.
          yield* TestClock.adjust("5 minutes");
          yield* Effect.gen(function* () {
            const kernel = yield* DirectorKernel.DirectorKernel;
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));

          assert.lengthOf((yield* Ref.get(world)).planner, 2);
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );

  /** Lets the run in flight end and the heartbeat read it back from its conversation. */
  const endRun = (kernel: DirectorKernel.DirectorKernel["Service"]) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("6 minutes");
      yield* kernel.step({ type: "heartbeat" });
      yield* kernel.settle;
    });

  it.effect(
    "a turn that ends with a watcher pending gets a note to keep waiting, not a failure",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Ref.update(world, (w) => ({
          ...w,
          background: true,
          verdict: { verdict: "fail" as const, detail: "/tmp/drafts.md does not exist." },
        }));
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* Ref.update(world, (w) => ({ ...w, runStatus: "completed" }));
          yield* endRun(kernel);
          const waiting = yield* itemOf(store, itemId);
          assert.equal(waiting.state, "running");
          assert.equal(waiting.attempts, 1);
          assert.equal(waiting.runId, "wait-1");
          assert.isNull(waiting.lastError);
          assert.deepEqual((yield* Ref.get(world)).notes, [`${itemId}:1:wait-1`]);
          const kinds = (yield* store.eventsPage({ itemId })).events.map((event) => event.kind);
          assert.include(kinds, "item.keep_waiting");
          assert.notInclude(kinds, "item.requeue");
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );

  it.effect("at most two keep-waiting notes per attempt, then a failing check fails it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        background: true,
        verdict: { verdict: "fail" as const, detail: "/tmp/drafts.md does not exist." },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* Ref.update(world, (w) => ({ ...w, runStatus: "completed" }));
        yield* endRun(kernel);
        yield* endRun(kernel);
        assert.equal((yield* itemOf(store, itemId)).runId, "wait-2");
        yield* endRun(kernel);
        const failed = yield* itemOf(store, itemId);
        assert.equal(failed.state, "queued");
        assert.equal(failed.attempts, 1);
        assert.equal(failed.lastError, "/tmp/drafts.md does not exist.");
        assert.equal((yield* Ref.get(world)).notes.length, 2);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("a worker that reported and left nothing pending still fails at once", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: { verdict: "fail" as const, detail: "/tmp/drafts.md does not exist." },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* store.workerReport({ itemId, summary: "Done.", needsOwner: null });
        yield* Ref.update(world, (w) => ({ ...w, runStatus: "completed" }));
        yield* endRun(kernel);
        const failed = yield* itemOf(store, itemId);
        assert.equal(failed.state, "queued");
        assert.equal(failed.lastError, "/tmp/drafts.md does not exist.");
        assert.deepEqual((yield* Ref.get(world)).notes, []);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("records an unclear evidence line once, and checks a corrected one again at once", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: { verdict: "ambiguous" as const, detail: "That is not a pull request link." },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.wake({ type: "run_finished", itemId, runId: "run-1", outcome: "completed" });
        yield* kernel.settle;
        for (let beat = 0; beat < 3; beat++) {
          yield* TestClock.adjust("6 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
        }
        const events = (yield* store.eventsPage({ itemId })).events;
        assert.equal(events.filter((event) => event.kind === "item.evidence_ambiguous").length, 1);
        assert.equal(
          events.filter((event) => event.summary === "Woke for evidence result.").length,
          1,
        );
        assert.equal((yield* itemOf(store, itemId)).state, "verifying");
        yield* Ref.update(world, (w) => ({
          ...w,
          verdict: { verdict: "pass" as const, detail: "merged" },
        }));
        yield* store.command(
          {
            _tag: "item.update",
            itemId,
            acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/3281" }],
          },
          "director",
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "done");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect(
    "runs refused by a usage hold twice in a row wait for the reset and never ask Owner",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        // Three days after `time`.
        const reset = "2026-11-02T09:00:00.000Z";
        yield* Ref.update(world, (w) => ({
          ...w,
          runStatus: "failed",
          shell: {
            modelSelection: { instanceId: "claude-2" },
            lastError: "You have hit your limit",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: reset,
          },
        }));
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          // First refusal, read back from the conversation.
          yield* endRun(kernel);
          const first = yield* itemOf(store, itemId);
          assert.equal(first.state, "queued");
          assert.equal(first.attempts, 0);
          assert.equal(first.holdReason, "provider_limit");
          assert.equal(first.nextAttemptAt, reset);
          assert.include(first.lastError ?? "", "usage hold");
          assert.isNull(first.question);
          // Nothing starts before the reset.
          yield* TestClock.adjust("2 days");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
          // After the reset it starts again as attempt 1, since the refused run was not counted.
          yield* TestClock.adjust("2 days");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`, `${itemId}#1`]);
          // Second refusal, the reset now past and the hold still on: an hour more.
          yield* endRun(kernel);
          const second = yield* itemOf(store, itemId);
          assert.equal(second.state, "queued");
          assert.isNull(second.question);
          assert.equal(second.attempts, 0);
          assert.equal(second.holdReason, "provider_limit");
          const kinds = (yield* store.eventsPage({ itemId })).events.map((event) => event.kind);
          assert.notInclude(kinds, "item.escalate");
          assert.notInclude(kinds, "item.planner");
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );

  it.effect.each([
    { case: "the hold is lifted or narrowed away from its model", edit: false },
    { case: "its model moves to an account without a hold", edit: true },
  ])("an item parked by a usage hold runs as soon as $case", ({ edit }) =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const reset = "2026-11-02T09:00:00.000Z";
      yield* Ref.update(world, (w) => ({
        ...w,
        runStatus: "failed",
        shell: {
          modelSelection: { instanceId: "claude-1" },
          lastError: "Claude / claude-opus-5-5 is exhausted.",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: reset,
        },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* endRun(kernel);
        assert.equal((yield* itemOf(store, itemId)).holdReason, "provider_limit");
        // While the hold still stops it, a wake reads the hold again and leaves it parked.
        yield* TestClock.adjust("10 minutes");
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
        assert.include((yield* Ref.get(world)).heldChecks, itemId);
        if (edit) {
          // Moving the model is an edit; the item keeps saying it waits on a usage hold.
          yield* store.command(
            {
              _tag: "item.update",
              itemId,
              model: { instanceId: "codex", model: "gpt-6.2-sol" } as never,
            },
            "director",
          );
          const edited = yield* itemOf(store, itemId);
          assert.equal(edited.holdReason, "provider_limit");
          assert.equal(edited.nextAttemptAt, reset);
        }
        yield* Ref.update(world, (w) => ({ ...w, providerHeld: false, runStatus: null }));
        yield* TestClock.adjust("10 minutes");
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        // Days before the reset, it starts again, still as attempt 1.
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`, `${itemId}#1`]);
        const kinds = (yield* store.eventsPage({ itemId })).events.map((event) => event.kind);
        assert.notInclude(kinds, "item.escalate");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("reads a parked item's usage hold at most once a minute however often it wakes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        runStatus: "failed",
        shell: {
          modelSelection: { instanceId: "claude-1" },
          lastError: "Claude / claude-fable-5-2 is exhausted.",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-11-02T09:00:00.000Z",
        },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* endRun(kernel);
        assert.equal((yield* itemOf(store, itemId)).holdReason, "provider_limit");
        const checks = () =>
          Ref.get(world).pipe(Effect.map((w) => w.heldChecks.filter((id) => id === itemId).length));
        const before = yield* checks();
        // A burst of board changes inside one minute reads the hold once.
        for (let wake = 0; wake < 5; wake += 1) {
          yield* TestClock.adjust("5 seconds");
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
        }
        assert.equal((yield* checks()) - before, 1);
        // A minute on, the next wake reads it again; it stays parked while the hold stands.
        yield* TestClock.adjust("1 minute");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.equal((yield* checks()) - before, 2);
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
        const parked = yield* itemOf(store, itemId);
        assert.equal(parked.state, "queued");
        assert.equal(parked.attempts, 0);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("a failed run whose conversation cannot be read keeps the status-only wake", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({ ...w, runStatus: "failed", shell: null }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* endRun(kernel);
        const item = yield* itemOf(store, itemId);
        assert.equal(item.state, "queued");
        assert.equal(item.attempts, 1);
        assert.equal(item.holdReason, "backoff");
        assert.equal(item.lastError, "The run failed.");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("a dispatch that cannot start counts as a failed attempt of that item only", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({ ...w, failDispatch: "Agent writer has no model." }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const item = yield* itemOf(store, itemId);
        assert.equal(item.state, "queued");
        assert.equal(item.attempts, 1);
        assert.equal(item.lastError, "Agent writer has no model.");
        assert.equal(item.holdReason, "backoff");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("the watchdog leaves a quiet run alone while its command is still running", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({ ...w, working: true }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* TestClock.adjust(LEASE_MS);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, []);
        assert.equal((yield* itemOf(store, itemId)).state, "running");

        const t0 = Date.parse(time);
        const renewed = yield* itemOf(store, itemId);
        assert.equal(Date.parse(renewed.leaseExpiresAt!), t0 + 2 * LEASE_MS);
        const interrupts = store.eventsPage({ itemId, kindPrefix: "item.interrupt" });
        assert.isEmpty((yield* interrupts).events);

        // Once the command ends and the run stays quiet, the usual stop applies.
        yield* Ref.update(world, (w) => ({ ...w, working: false }));
        yield* TestClock.adjust(LEASE_MS);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, ["run-1"]);
        assert.lengthOf((yield* interrupts).events, 1);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("the watchdog leaves a run alone while it is held for a free slot", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        runStatus: "starting",
        holdReason: "Waiting for a free slot (12 running)",
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* TestClock.adjust(LEASE_MS);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, []);
        assert.equal((yield* itemOf(store, itemId)).state, "running");

        // Let through and running, a stale reason on the run no longer protects it.
        yield* Ref.update(world, (w) => ({ ...w, runStatus: "running" }));
        yield* TestClock.adjust(LEASE_MS);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, ["run-1"]);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("the watchdog interrupts a stalled run", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* TestClock.adjust(LEASE_MS);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, ["run-1"]);
        const item = yield* itemOf(store, itemId);
        assert.equal(item.state, "queued");
        assert.include(item.lastError ?? "", "No activity for 15 minutes");
        const page = yield* store.eventsPage({ itemId, kindPrefix: "item.requeue" });
        assert.lengthOf(page.events, 1);
        assert.include(page.events[0]?.detail ?? "", '"reason":"stalled"');
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect("after a restart an in-flight item is re-checked while other work keeps going", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: { verdict: "pending" as const, detail: "checks still running" },
      }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        // The server stops mid-run; new work arrives while it is down.
        const { itemId: next } = yield* store.command(
          { _tag: "item.create", title: "Next", spec: "Summarize.", laneAgentId: "writer" },
          "owner",
        );
        yield* kernel.step({ type: "startup" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "verifying");
        assert.equal((yield* itemOf(store, next!)).state, "running");
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect(
    "a run whose end event was missed is read back on the heartbeat, not taken for a stall",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* Ref.update(world, (w) => ({ ...w, runStatus: "completed" }));
          yield* TestClock.adjust("5 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, itemId)).state, "done");
          assert.deepEqual((yield* Ref.get(world)).interrupted, []);
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
      }),
  );

  it.effect("a hard stop waits for the owner's go-ahead, then runs", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed(
          "Text the couple their gallery link",
          "Use Missive.",
        );
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const stopped = yield* itemOf(store, itemId);
        assert.equal(stopped.state, "needs_owner");
        assert.equal(stopped.questionKind, "allow");
        assert.deepEqual((yield* Ref.get(world)).started, []);
        const refused = yield* store
          .command({ _tag: "item.answer", itemId, decision: "retry" }, "owner")
          .pipe(Effect.flip);
        assert.equal(refused.reason, "invalid_state");
        yield* store.command({ _tag: "item.answer", itemId, decision: "approve" }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );
});

describe("DirectorKernel second read of a stop-check flag", () => {
  const reply = [
    "Message the editors",
    "Send the editors a note in CRM Team Chat about the audio.",
  ] as const;
  /** A reviewer that counts its calls and answers `answer`. */
  const reviewerOf =
    (
      calls: Ref.Ref<number>,
      answer: Effect.Effect<TextGeneration.StopCheckReviewResult, TextGenerationError>,
    ): NonNullable<TextGeneration.TextGeneration["Service"]["reviewStopCheck"]> =>
    () =>
      Ref.update(calls, (n) => n + 1).pipe(Effect.andThen(answer));

  it.effect(
    "sends every match, reads at most two jobs at once, and an urgent job never waits",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        const calls = yield* Ref.make(0);
        const inputs = yield* Ref.make<ReadonlyArray<TextGeneration.StopCheckReviewInput>>([]);
        const gate = yield* Deferred.make<void>();
        const reviewer: NonNullable<TextGeneration.TextGeneration["Service"]["reviewStopCheck"]> = (
          input,
        ) =>
          Ref.update(calls, (n) => n + 1).pipe(
            Effect.andThen(Ref.update(inputs, (all) => [...all, input])),
            Effect.andThen(Deferred.await(gate)),
            Effect.as({ verdict: "stop" as const, reason: "Unsure." }),
          );
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* seed(...reply);
          for (const title of ["Message the editors again", "Message the team"])
            yield* store.command(
              {
                _tag: "item.create",
                title,
                spec: "Send the editors a note in CRM Team Chat about the checkout page.",
                laneAgentId: "writer",
              },
              "owner",
            );
          yield* kernel.step({ type: "changed" });
          for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(calls), 2);
          // Both slots are busy: an urgent flagged job stops for Owner at once, with no call.
          const { itemId: urgentId } = yield* store.command(
            {
              _tag: "item.create",
              title: "Message the crew",
              spec: "Send the editors a note in CRM Team Chat about the audio.",
              laneAgentId: "writer",
              priority: "urgent",
            },
            "owner",
          );
          yield* kernel.step({ type: "changed" });
          for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(calls), 2);
          const urgent = yield* itemOf(store, urgentId!);
          assert.equal(urgent.stopSecondRead?.verdict, "stop");
          yield* Deferred.succeed(gate, undefined);
          yield* kernel.settle;
          assert.equal(yield* Ref.get(calls), 3);
          const matched = (yield* Ref.get(inputs)).map((input) =>
            input.matches.map((match) => match.rule),
          );
          assert.isTrue(matched.some((rules) => rules.length >= 2));
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true }, 0.4, reviewer)));
      }),
  );

  it.effect("records one private stop without routing or reviewing, then waits for the owner", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const calls = yield* Ref.make(0);
      const routes = yield* Ref.make(0);
      const reviewer = reviewerOf(calls, Effect.succeed({ verdict: "clear", reason: "Fixture" }));
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seedPrivate(...reply);
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.equal(yield* Ref.get(routes), 0);
        assert.equal(yield* Ref.get(calls), 0);
        const job = yield* itemOf(store, itemId);
        assert.equal(job.stopSecondRead?.verdict, "stop");
        assert.equal(job.stopSecondRead?.model, "none");
        assert.equal(job.state, "needs_owner");
        assert.equal(job.questionKind, "allow");
        assert.lengthOf(
          (yield* store.eventsPage({ kindPrefix: "item.stop_second_read" })).events,
          1,
        );
        assert.isEmpty((yield* Ref.get(world)).started);
        assert.isEmpty((yield* Ref.get(world)).planner);
        yield* store.command({ _tag: "item.answer", itemId, decision: "approve" }, "owner");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
      }).pipe(
        Effect.provide(
          kernelLayer(world, { enabled: true }, 0.4, reviewer, {
            routing: {
              scheduledRunAccount: () => Ref.update(routes, (n) => n + 1).pipe(Effect.as(null)),
            },
          }),
        ),
      );
    }),
  );

  it.effect("a clear read is recorded once and the job runs, with no second call on retry", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const calls = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed(...reply);
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.equal(yield* Ref.get(calls), 1);
        const item = yield* itemOf(store, itemId);
        assert.equal(item.stopSecondRead?.verdict, "clear");
        assert.equal(item.stopSecondRead?.model, DEFAULT_TEXT_GENERATION_MODEL);
        assert.equal(item.stopSecondRead?.reason, "It only writes notes for the team.");
        assert.deepEqual((yield* Ref.get(world)).started, [`${itemId}#1`]);
        const sql = yield* SqlClient.SqlClient;
        const events = yield* sql<{ readonly kind: string }>`
          SELECT kind FROM director_events WHERE item_id = ${itemId}`;
        assert.include(
          events.map((e) => e.kind),
          "item.stop_second_read",
        );
      }).pipe(
        Effect.provide(
          kernelLayer(
            world,
            { enabled: true },
            0.4,
            reviewerOf(
              calls,
              Effect.succeed({ verdict: "clear", reason: "It only writes notes for the team." }),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("a failing review model stops the job for Owner, read once", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const calls = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed(...reply);
        for (let wake = 0; wake < 3; wake++) {
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
        }
        assert.equal(yield* Ref.get(calls), 1);
        const item = yield* itemOf(store, itemId);
        assert.equal(item.stopSecondRead?.verdict, "stop");
        assert.equal(item.state, "needs_owner");
        assert.equal(item.questionKind, "allow");
        assert.deepEqual((yield* Ref.get(world)).started, []);
      }).pipe(
        Effect.provide(
          kernelLayer(
            world,
            { enabled: true },
            0.4,
            reviewerOf(
              calls,
              Effect.fail(
                new TextGenerationError({
                  operation: "reviewStopCheck",
                  detail: "model down",
                }),
              ),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("prefers ModelGuide.jobs.review and fails over when primary is held or errors", () =>
    Effect.gen(function* () {
      const reviewGuide: OrgModelGuide = {
        version: 1,
        accounts: {
          antigravity: { name: "Antigravity", effortOption: "effort" },
          codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
        },
        models: { "gemini-4-neon": "Gemini 4 Neon", "gpt-6.2-astra": "GPT-6.2 Astra" },
        jobs: {
          planning: { instanceId: "antigravity", model: "gemini-4-neon", why: "fast" },
          build: { instanceId: "antigravity", model: "gemini-4-neon", why: "fast" },
          review: {
            instanceId: "antigravity",
            model: "gemini-4-neon",
            effort: "high",
            why: "review",
            fallback: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high" },
          },
          copy: { instanceId: "antigravity", model: "gemini-4-neon", why: "fast" },
          research: { instanceId: "antigravity", model: "gemini-4-neon", why: "fast" },
          sweep: { instanceId: "codex", model: "gpt-6.2-astra", why: "fast" },
        },
      };

      // 1) ModelGuide.jobs.review wins over ServerSettings.textGenerationModelSelection.
      {
        const world = yield* makeWorld();
        const seen = yield* Ref.make<Array<ModelSelection>>([]);
        const reviewer: TextGeneration.TextGeneration["Service"]["reviewStopCheck"] = (input) =>
          Ref.update(seen, (list) => [...list, input.modelSelection]).pipe(
            Effect.as({ verdict: "clear" as const, reason: "Internal only." }),
          );
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const item = yield* itemOf(store, itemId);
          assert.equal(item.stopSecondRead?.verdict, "clear");
          assert.equal(item.stopSecondRead?.model, "gemini-4-neon");
          const calls = yield* Ref.get(seen);
          assert.equal(calls.length, 1);
          assert.equal(calls[0]?.instanceId, "antigravity");
          assert.equal(calls[0]?.model, "gemini-4-neon");
        }).pipe(
          Effect.provide(
            kernelLayer(world, { enabled: true }, 0.4, reviewer, { guide: reviewGuide }),
          ),
        );
      }

      // 2) Held primary account fails over via RoutingService.scheduledRunAccount.
      {
        const world = yield* makeWorld();
        const seen = yield* Ref.make<Array<ModelSelection>>([]);
        const reviewer: TextGeneration.TextGeneration["Service"]["reviewStopCheck"] = (input) =>
          Ref.update(seen, (list) => [...list, input.modelSelection]).pipe(
            Effect.as({ verdict: "clear" as const, reason: "Clear on failover account." }),
          );
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const item = yield* itemOf(store, itemId);
          assert.equal(item.stopSecondRead?.verdict, "clear");
          assert.equal(item.stopSecondRead?.model, "gpt-6.2-astra");
          const calls = yield* Ref.get(seen);
          assert.equal(calls.length, 1);
          assert.equal(calls[0]?.instanceId, "codex");
        }).pipe(
          Effect.provide(
            kernelLayer(world, { enabled: true }, 0.4, reviewer, {
              guide: reviewGuide,
              routing: {
                scheduledRunAccount: (input) =>
                  Effect.succeed({
                    selection: input.fallback ?? {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6.2-astra",
                    },
                    reason: "primary account held",
                  }),
              },
            }),
          ),
        );
      }

      // 3) Error on primary review model retries once with ModelGuide.jobs.review.fallback.
      {
        const world = yield* makeWorld();
        const seen = yield* Ref.make<Array<string>>([]);
        const reviewer: TextGeneration.TextGeneration["Service"]["reviewStopCheck"] = (input) =>
          Ref.update(seen, (list) => [...list, input.modelSelection.model]).pipe(
            Effect.andThen(
              input.modelSelection.model === "gemini-4-neon"
                ? Effect.fail(
                    new TextGenerationError({
                      operation: "reviewStopCheck",
                      detail: "Antigravity helper unavailable",
                    }),
                  )
                : Effect.succeed({ verdict: "clear" as const, reason: "Cleared by fallback." }),
            ),
          );
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const item = yield* itemOf(store, itemId);
          assert.equal(item.stopSecondRead?.verdict, "clear");
          assert.equal(item.stopSecondRead?.model, "gpt-6.2-astra");
          assert.deepEqual(yield* Ref.get(seen), ["gemini-4-neon", "gpt-6.2-astra"]);
        }).pipe(
          Effect.provide(
            kernelLayer(world, { enabled: true }, 0.4, reviewer, { guide: reviewGuide }),
          ),
        );
      }
    }),
  );

  it.effect(
    "refuses stop second read for a private lane even when the review guide points at cloud models",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        const calls = yield* Ref.make(0);
        const cloudReviewGuide: OrgModelGuide = {
          version: 1,
          accounts: {
            codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
            "claude-2": { name: "Claude 2", effortOption: "effort" },
            antigravity: { name: "Antigravity" },
          },
          models: {
            "gpt-6.3-astra": "GPT-6.3 Astra",
            "claude-opus-5-5": "Claude Opus 5.5",
            "gemini-4-neon": "Gemini 4 Neon",
          },
          jobs: {
            planning: { instanceId: "claude-2", model: "claude-opus-5-5", why: "Plan." },
            build: { instanceId: "codex", model: "gpt-6.3-astra", why: "Build." },
            review: {
              instanceId: "codex",
              model: "gpt-6.3-astra",
              effort: "high",
              why: "Cloud review.",
              fallbacks: [
                { instanceId: "claude-2", model: "claude-opus-5-5", effort: "high" },
                { instanceId: "antigravity", model: "gemini-4-neon" },
              ],
            },
            copy: { instanceId: "claude-2", model: "claude-opus-5-5", why: "Copy." },
            research: { instanceId: "antigravity", model: "gemini-4-neon", why: "Research." },
            sweep: { instanceId: "claude-2", model: "claude-opus-5-5", why: "Sweep." },
          },
        };
        const reviewer = reviewerOf(
          calls,
          Effect.succeed({
            verdict: "clear",
            reason: "Should never be called for a private lane.",
          }),
        );
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedPrivate(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const item = yield* itemOf(store, itemId);
          assert.equal(yield* Ref.get(calls), 0);
          assert.equal(item.stopSecondRead?.verdict, "stop");
          assert.equal(item.stopSecondRead?.model, "none");
          assert.equal(item.stopSecondRead?.reason, "Private lane. Owner must review this stop.");
          assert.equal(item.state, "needs_owner");
          assert.deepEqual((yield* Ref.get(world)).started, []);
        }).pipe(
          Effect.provide(
            kernelLayer(world, { enabled: true }, 0.4, reviewer, { guide: cloudReviewGuide }),
          ),
        );
      }),
  );

  it.effect("with no review model on the server the job stops for Owner", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed(...reply);
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const item = yield* itemOf(store, itemId);
        assert.equal(item.stopSecondRead?.verdict, "stop");
        assert.equal(item.state, "needs_owner");
        assert.deepEqual((yield* Ref.get(world)).started, []);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    }),
  );

  it.effect(
    "runs the second read by default without any env var, and respects setting off or env off kill-switch",
    () =>
      Effect.gen(function* () {
        // 1. Default-on with no env var set
        vi.stubEnv("DIRECTOR_STOP_SECOND_READ", "");
        const worldOn = yield* makeWorld();
        const callsOn = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal(yield* Ref.get(callsOn), 1);
          const item = yield* itemOf(store, itemId);
          assert.equal(item.stopSecondRead?.verdict, "clear");
          assert.deepEqual((yield* Ref.get(worldOn)).started, [`${itemId}#1`]);
        }).pipe(
          Effect.provide(
            kernelLayer(
              worldOn,
              { enabled: true },
              0.4,
              reviewerOf(
                callsOn,
                Effect.succeed({ verdict: "clear", reason: "Internal team chat." }),
              ),
            ),
          ),
        );

        // 2. Setting stopSecondRead: false asks Owner directly without calling the model
        const worldSettingOff = yield* makeWorld();
        const callsSettingOff = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal(yield* Ref.get(callsSettingOff), 0);
          const item = yield* itemOf(store, itemId);
          assert.equal(item.state, "needs_owner");
          assert.isUndefined(item.stopSecondRead ?? undefined);
        }).pipe(
          Effect.provide(
            kernelLayer(
              worldSettingOff,
              { enabled: true, stopSecondRead: false },
              0.4,
              reviewerOf(
                callsSettingOff,
                Effect.succeed({ verdict: "clear", reason: "Harmless." }),
              ),
            ),
          ),
        );

        // 3. Env kill-switch DIRECTOR_STOP_SECOND_READ=off overrides persisted stopSecondRead: true
        vi.stubEnv("DIRECTOR_STOP_SECOND_READ", "off");
        const worldEnvOff = yield* makeWorld();
        const callsEnvOff = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal(yield* Ref.get(callsEnvOff), 0);
          const item = yield* itemOf(store, itemId);
          assert.equal(item.state, "needs_owner");
        }).pipe(
          Effect.provide(
            kernelLayer(
              worldEnvOff,
              { enabled: true, stopSecondRead: true },
              0.4,
              reviewerOf(callsEnvOff, Effect.succeed({ verdict: "clear", reason: "Harmless." })),
            ),
          ),
        );
      }),
  );

  it.effect(
    "injects active board + lane standing rules into second read, worker dispatch, and planner",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("DIRECTOR_STOP_SECOND_READ", "");
        const world = yield* makeWorld();
        const seenReviewInputs = yield* Ref.make<
          ReadonlyArray<TextGeneration.StopCheckReviewInput>
        >([]);
        const reviewer: NonNullable<TextGeneration.TextGeneration["Service"]["reviewStopCheck"]> = (
          input,
        ) =>
          Ref.update(seenReviewInputs, (all) => [...all, input]).pipe(
            Effect.as({ verdict: "clear" as const, reason: "Internal team chat only." }),
          );
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(...reply);
          yield* (yield* AgentWorkspace.AgentWorkspace).save({
            agent: { ...writer, profile: { ...writer.profile, id: "other", name: "Other" } },
            expectedRevision: 0,
          });
          yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
          // Active board rule + active writer rule + inactive writer rule + other lane rule
          yield* store.command(
            { _tag: "rule.create", scope: "board", ruleText: "Board rule: prefer dry-run first." },
            "owner",
          );
          yield* store.command(
            {
              _tag: "rule.create",
              scope: "lane",
              laneAgentId: "writer",
              ruleText: "Writer rule: CRM Team Chat to editors is internal.",
            },
            "owner",
          );
          const inactive = yield* store.command(
            {
              _tag: "rule.create",
              scope: "lane",
              laneAgentId: "writer",
              ruleText: "Inactive writer rule should be excluded.",
            },
            "owner",
          );
          yield* store.command(
            { _tag: "rule.update", ruleId: inactive.ruleId!, active: false },
            "owner",
          );
          yield* store.command(
            {
              _tag: "rule.create",
              scope: "lane",
              laneAgentId: "other",
              ruleText: "Other lane rule should be excluded.",
            },
            "owner",
          );
          // Also seed an empty initiative so the planner runs and receives standing rules
          yield* store.command(
            { _tag: "initiative.create", title: "Weekly audit", detail: "Plan the audit." },
            "owner",
          );

          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const reviewInputs = yield* Ref.get(seenReviewInputs);
          assert.lengthOf(reviewInputs, 1);
          assert.deepEqual(reviewInputs[0]!.standingRules, [
            "Board rule: prefer dry-run first.",
            "Writer rule: CRM Team Chat to editors is internal.",
          ]);

          const stateAfter = yield* Ref.get(world);
          assert.deepEqual(stateAfter.started, [`${itemId}#1`]);
          assert.deepEqual(stateAfter.dispatchedRules, [
            {
              key: `${itemId}#1`,
              rules: [
                "Board rule: prefer dry-run first.",
                "Writer rule: CRM Team Chat to editors is internal.",
              ],
            },
          ]);
          assert.isAtLeast(stateAfter.planner.length, 1);
          assert.isTrue(stateAfter.escalations[0]);
          assert.include(stateAfter.planner[0]!, "Standing rules approved by Owner");
          assert.include(stateAfter.planner[0]!, "Board rule: prefer dry-run first.");
          assert.include(
            stateAfter.planner[0]!,
            "Writer rule: CRM Team Chat to editors is internal.",
          );
          assert.notInclude(stateAfter.planner[0]!, "Inactive writer rule should be excluded.");
        }).pipe(Effect.provide(kernelLayer(world, { enabled: true }, 0.4, reviewer)));
      }),
  );
});

describe("DirectorKernel.failedRunInfo", () => {
  it("carries the failure class and reset time with the text", () => {
    assert.deepEqual(
      DirectorKernel.failedRunInfo(
        {
          modelSelection: { instanceId: "claude-2" },
          lastError: "You have hit your limit",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-11-20T05:00:00.000Z",
        },
        0,
      ).failureClass,
      "usage_limit",
    );
    const info = DirectorKernel.failedRunInfo(
      {
        modelSelection: { instanceId: "claude-2" },
        lastError: "Transport closed",
        lastErrorClass: "transport_error",
      },
      0,
    );
    assert.equal(info.detail, "The run failed: Transport closed");
    assert.equal(info.failureClass, "transport_error");
    assert.isUndefined(info.resetAt);
    assert.deepEqual(DirectorKernel.failedRunInfo(null, 0), {});
  });
});

describe("DirectorKernel.failedRunDetail", () => {
  it("says plainly when the run's account is on a usage hold", () => {
    const detail = DirectorKernel.failedRunDetail(
      {
        modelSelection: { instanceId: "claudeAgent" },
        lastError: "You have hit your limit",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: "2026-11-20T05:00:00.000Z",
      },
      0,
    );
    assert.include(detail ?? "", "usage hold until 2026-11-20T05:00:00.000Z");
    assert.include(detail ?? "", "(claudeAgent)");
    assert.include(detail ?? "", "without doing any work");
  });

  it("keeps the provider's error when a usage limit stopped a run that spent", () => {
    assert.equal(
      DirectorKernel.failedRunInfo(
        {
          modelSelection: { instanceId: "claudeAgent" },
          lastError: "The provider reached its usage limit while processing the request.",
          lastErrorClass: "usage_limit",
        },
        0.4,
      ).detail,
      "The run failed: The provider reached its usage limit while processing the request.",
    );
  });

  it("passes on the provider's own error, and keeps the default when there is none", () => {
    assert.equal(
      DirectorKernel.failedRunDetail(
        {
          modelSelection: { instanceId: "claude-2" },
          lastError: "Transport closed",
          lastErrorClass: "transport_error",
        },
        0,
      ),
      "The run failed: Transport closed",
    );
    assert.equal(DirectorKernel.failedRunDetail({ modelSelection: { instanceId: "x" } }, 0), null);
    assert.equal(DirectorKernel.failedRunDetail(null, 0), null);
  });
});

describe("DirectorKernel startup restart reconciliation", () => {
  const mkRun = (
    id: string,
    threadId: ThreadId,
    overrides: Partial<OrchestrationV2Run> = {},
  ): OrchestrationV2Run =>
    ({
      id: RunId.make(id),
      threadId,
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: DEFAULT_TEXT_GENERATION_MODEL,
      providerThreadId: null,
      userMessageId: "msg-1",
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: DateTime.makeUnsafe(time),
      startedAt: DateTime.makeUnsafe(time),
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    }) as OrchestrationV2Run;

  const makeRestartEnv = (options?: { readonly continueThreadsAfterServerUpdate?: boolean }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make({
        started: [] as Array<string>,
        interrupted: [] as Array<{ readonly runId: string | null; readonly reason: string }>,
        planner: [] as Array<string>,
        evidenceChecks: 0,
        verdict: { verdict: "pass", detail: "file exists" } as Evidence.EvidenceResult,
        runs: [] as Array<OrchestrationV2Run>,
        turnItems: [] as Array<OrchestrationV2TurnItem>,
        providerTurns: [] as Array<OrchestrationV2ProviderTurn>,
        staleRead: null as Array<OrchestrationV2Run> | null,
        dispatchGate: null as Deferred.Deferred<void> | null,
        shell: null as {
          readonly modelSelection: { readonly instanceId: string };
          readonly lastError?: string;
          readonly lastErrorClass?: string;
          readonly usageLimitResetAt?: string;
        } | null,
      });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const baseLayer = DirectorStore.layer.pipe(
        Layer.provideMerge(AgentWorkspace.layer),
        Layer.provideMerge(EffectOutbox.layer),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(
          ServerSettingsService.layerTest({
            director2: { enabled: true },
            ...(options?.continueThreadsAfterServerUpdate === undefined
              ? {}
              : { continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate }),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(HostResources.HostResources)({
            read: Effect.succeed({
              sampledAt: 0,
              cpuUtilization: null,
              cpuCount: 4,
              availableMemoryBytes: 600,
              totalMemoryBytes: 1000,
            }),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(DirectorDispatch.DirectorDispatch)({
            start: (item, attempt) =>
              Effect.gen(function* () {
                const gate = (yield* Ref.get(state)).dispatchGate;
                if (gate !== null) yield* Deferred.await(gate);
                const runIndex = yield* Ref.modify(state, (s) => {
                  const next = s.started.length + 1;
                  return [
                    next,
                    {
                      ...s,
                      started: [...s.started, `${item.id}#${attempt}`],
                    },
                  ];
                });
                const threadId = DirectorDispatch.directorItemThreadId(item.id);
                const runId = RunId.make(`run-${runIndex}`);
                yield* Ref.update(state, (s) => ({
                  ...s,
                  runs: [
                    ...s.runs,
                    mkRun(runId, threadId, {
                      ordinal: s.runs.length + 1,
                      status: "running",
                      startedAt: DateTime.makeUnsafe(time),
                    }),
                  ],
                }));
                return {
                  threadId,
                  runId,
                  projectId: ProjectId.make("project"),
                };
              }),
            note: () => Effect.succeed({ runId: RunId.make("wait-1") }),
            interrupt: (input) =>
              Ref.update(state, (s) => ({
                ...s,
                interrupted: [...s.interrupted, { runId: input.runId, reason: input.reason }],
              })),
            providerHeld: () => Effect.succeed(false),
            askPlanner: ({ text }) =>
              Ref.update(state, (s) => ({ ...s, planner: [...s.planner, text] })).pipe(
                Effect.as(true),
              ),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(Evidence.Evidence)({
            check: () =>
              Ref.modify(state, (s) => [s.verdict, { ...s, evidenceChecks: s.evidenceChecks + 1 }]),
          }),
        ),
        Layer.provideMerge(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            streamDomainEvents: Stream.fromQueue(events),
            getThreadShell: () => Ref.get(state).pipe(Effect.map((s) => s.shell as never)),
            getThreadRecords: () =>
              Ref.getAndUpdate(state, (s) =>
                s.staleRead === null ? s : { ...s, staleRead: null },
              ).pipe(
                Effect.map(
                  (s) =>
                    ({
                      thread: { projectId: ProjectId.make("project") },
                      runs: s.staleRead ?? s.runs,
                      attempts: [],
                      providerTurns: s.providerTurns,
                      turnItems: s.turnItems,
                      providerThreads: [{ pendingBackgroundTasks: [] }],
                    }) as never,
                ),
              ),
          }),
        ),
      );
      const layer = DirectorKernel.layer.pipe(Layer.provideMerge(baseLayer));
      return { state, events, layer };
    });

  const enqueueContinuationEffect = (
    outbox: EffectOutbox.EffectOutboxV2["Service"],
    threadId: ThreadId,
    sourceRunId: string,
  ) =>
    outbox.enqueue([
      {
        id: `effect:restart-continuation:${sourceRunId}`,
        commandId: CommandId.make(`cmd:recover:${sourceRunId}`),
        threadId,
        request: {
          type: "provider-runtime.continue",
          sourceRunId: RunId.make(sourceRunId),
        } as never,
      },
    ]);

  it.effect(
    "Race 1: attaches an already-active continuation run on startup and repeated startup without duplicating dispatch or early verification",
    () =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          assert.equal((yield* itemOf(store, itemId)).runId, "run-1");

          // Server crashed while run-1 was active; orchestration-v2 already created continuation r2.
          yield* Ref.update(state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: DateTime.makeUnsafe(time),
                completedAt: DateTime.makeUnsafe(time),
              }),
              mkRun("run-cont-2", threadId, {
                ordinal: 2,
                status: "running",
                restartContinuationOfRunId: RunId.make("run-1"),
                startedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));

          // Fresh kernel after restart + repeated startup wakes: still 1 dispatch, 0 early checks.
          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const running = yield* itemOf(store, itemId);
            assert.equal(running.state, "running");
            assert.equal(running.runId, "run-cont-2");
            assert.equal(running.attempts, 1);
            assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);
            assert.equal((yield* Ref.get(state)).evidenceChecks, 0);

            // When continuation finishes, heartbeat reconcileRun verifies acceptance and finishes done.
            yield* Ref.update(state, (s) => ({
              ...s,
              runs: s.runs.map((r) =>
                r.id === "run-cont-2"
                  ? { ...r, status: "completed" as const, completedAt: DateTime.makeUnsafe(time) }
                  : r,
              ),
            }));
            yield* TestClock.adjust("6 minutes");
            yield* restarted.step({ type: "heartbeat" });
            yield* restarted.settle;
            const done = yield* itemOf(store, itemId);
            assert.equal(done.state, "done");
            assert.equal((yield* Ref.get(state)).evidenceChecks, 1);
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "Race 1b: verifies a continuation that already completed before startup and enforces acceptance controls",
    () =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Ref.update(state, (s) => ({
          ...s,
          verdict: { verdict: "fail" as const, detail: "/tmp/drafts.md is missing." },
        }));
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          yield* Ref.update(state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
              }),
              mkRun("run-cont-2", threadId, {
                ordinal: 2,
                status: "completed",
                restartContinuationOfRunId: RunId.make("run-1"),
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            // Acceptance failed -> must NOT mark done; requeues for attempt 2.
            const item = yield* itemOf(store, itemId);
            assert.equal(item.state, "queued");
            assert.equal(item.attempts, 1);
            assert.equal(item.lastError, "/tmp/drafts.md is missing.");
            assert.equal((yield* Ref.get(state)).evidenceChecks, 1);
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "Race 2: startup runs before continuation r2 is created (outbox pending, then r2 arrives via domain event)",
    () =>
      Effect.gen(function* () {
        const { state, events, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          // Recovery marked run-1 stoppedByRestart and enqueued effect:restart-continuation:run-1,
          // but EffectWorker has NOT created r2 yet when DirectorKernel starts.
          yield* Ref.update(state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: DateTime.makeUnsafe(time),
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));
          yield* enqueueContinuationEffect(outbox, threadId, "run-1");

          yield* Effect.scoped(
            Effect.gen(function* () {
              const restarted = yield* DirectorKernel.DirectorKernel;
              yield* restarted.start;
              // Initial startup + repeated startup + heartbeat while continuation is pending:
              yield* restarted.step({ type: "startup" });
              yield* restarted.settle;
              yield* restarted.step({ type: "startup" });
              yield* restarted.settle;
              yield* TestClock.adjust("6 minutes");
              yield* restarted.step({ type: "heartbeat" });
              yield* restarted.settle;

              const waiting = yield* itemOf(store, itemId);
              assert.equal(waiting.state, "running");
              assert.equal(waiting.runId, "run-1");
              assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);
              assert.equal((yield* Ref.get(state)).evidenceChecks, 0);

              // Now EffectWorker creates continuation r2 and emits run.updated events.
              const contRunning = mkRun("run-cont-2", threadId, {
                ordinal: 2,
                status: "running",
                restartContinuationOfRunId: RunId.make("run-1"),
              });
              yield* Ref.update(state, (s) => ({ ...s, runs: [...s.runs, contRunning] }));
              yield* Queue.offer(events, {
                type: "run.updated",
                threadId,
                payload: contRunning,
              } as unknown as OrchestrationV2DomainEvent);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              yield* restarted.settle;
              assert.equal((yield* itemOf(store, itemId)).runId, "run-cont-2");

              // Continuation completes -> Director verifies and finishes done.
              const contDone = {
                ...contRunning,
                status: "completed" as const,
                completedAt: DateTime.makeUnsafe(time),
              };
              yield* Ref.update(state, (s) => ({
                ...s,
                runs: s.runs.map((r) => (r.id === "run-cont-2" ? contDone : r)),
              }));
              yield* Queue.offer(events, {
                type: "run.updated",
                threadId,
                payload: contDone,
              } as unknown as OrchestrationV2DomainEvent);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              yield* restarted.settle;

              const done = yield* itemOf(store, itemId);
              assert.equal(done.state, "done");
              assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);
              assert.equal((yield* Ref.get(state)).evidenceChecks, 1);
            }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer))),
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "Race 2b: startup runs before ProviderRuntimeRecoveryService marks run-1 stoppedByRestart",
    () =>
      Effect.gen(function* () {
        const { state, events, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          yield* Effect.scoped(
            Effect.gen(function* () {
              const restarted = yield* DirectorKernel.DirectorKernel;
              yield* restarted.start;
              // Startup sees run-1 still "running" (before recover runs).
              yield* restarted.step({ type: "startup" });
              yield* restarted.settle;
              assert.equal((yield* itemOf(store, itemId)).state, "running");
              assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);

              // Now recover marks run-1 stoppedByRestart, enqueues outbox, and emits run.updated.
              const cancelled = mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: DateTime.makeUnsafe(time),
                completedAt: DateTime.makeUnsafe(time),
              });
              yield* Ref.update(state, (s) => ({ ...s, runs: [cancelled] }));
              yield* enqueueContinuationEffect(outbox, threadId, "run-1");
              yield* Queue.offer(events, {
                type: "run.updated",
                threadId,
                payload: cancelled,
              } as unknown as OrchestrationV2DomainEvent);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              yield* restarted.settle;

              // Must NOT have treated stoppedByRestart as a failure or duplicated dispatch!
              const stillRunning = yield* itemOf(store, itemId);
              assert.equal(stillRunning.state, "running");
              assert.equal(stillRunning.attempts, 1);
              assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);
            }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer))),
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "safely resumes a never-started stoppedByRestart run ONCE without consuming an evidence retry, and stops on a second crash",
    () =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          // Server crashed before run-1 ever started (startedAt: null, no outbox row).
          yield* Ref.update(state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: null,
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));

          // Hold dispatch.start behind a Deferred to verify repeated startup mid-dispatch does not duplicate!
          const gate = yield* Deferred.make<void>();
          yield* Ref.update(state, (s) => ({ ...s, dispatchGate: gate }));

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            // Second startup while dispatch.start is still in flight:
            yield* restarted.step({ type: "startup" });
            yield* Deferred.succeed(gate, undefined);
            yield* restarted.settle;
            // Third startup after resumed run-2 is active:
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;

            const resumed = yield* itemOf(store, itemId);
            assert.equal(resumed.state, "running");
            assert.equal(resumed.runId, "run-2");
            assert.equal(resumed.attempts, 1);
            // Started exactly once for attempt #1 originally, and once for the refunded attempt #1!
            assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`, `${itemId}#1`]);

            // Now suppose run-2 fails evidence: the item STILL has its full retry budget (attempt 2)!
            yield* Ref.update(state, (s) => ({
              ...s,
              verdict: { verdict: "fail" as const, detail: "/tmp/drafts.md missing." },
              dispatchGate: null,
            }));
            yield* restarted.wake({
              type: "run_finished",
              itemId,
              runId: "run-2",
              outcome: "completed",
            });
            yield* restarted.settle;
            const afterFail = yield* itemOf(store, itemId);
            assert.equal(afterFail.state, "queued");
            assert.equal(afterFail.attempts, 1);
            assert.equal(afterFail.holdReason, "backoff");

            // Advance past backoff -> attempt #2 dispatches cleanly.
            yield* TestClock.adjust("2 minutes");
            yield* restarted.step({ type: "heartbeat" });
            yield* restarted.settle;
            const attempt2 = yield* itemOf(store, itemId);
            assert.equal(attempt2.state, "running");
            assert.equal(attempt2.attempts, 2);
            assert.equal(attempt2.runId, "run-3");

            // A second crash after run history has been trimmed: only the persisted
            // requeue receipt proves this item's free restart was already used.
            yield* Ref.update(state, (s) => ({
              ...s,
              runs: s.runs
                .filter((r) => r.id !== "run-1")
                .map((r) =>
                  r.id === "run-3"
                    ? {
                        ...r,
                        status: "cancelled" as const,
                        stoppedByRestart: true,
                        startedAt: null,
                        completedAt: DateTime.makeUnsafe(time),
                      }
                    : r,
                ),
            }));
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const afterSecondUnstarted = yield* itemOf(store, itemId);
            assert.equal(afterSecondUnstarted.state, "queued");
            assert.equal(afterSecondUnstarted.handlingReason, "final_failure");
            assert.equal(afterSecondUnstarted.attempts, 2);
            assert.deepEqual((yield* Ref.get(state)).started, [
              `${itemId}#1`,
              `${itemId}#1`,
              `${itemId}#2`,
            ]);
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "treats a genuine failed run on startup as a failure (consumes retry, applies backoff)",
    () =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          yield* Ref.update(state, (s) => ({
            ...s,
            shell: {
              modelSelection: { instanceId: "codex" },
              lastError: "Worker exited with status 1",
              lastErrorClass: "runtime_error",
            },
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "failed",
                startedAt: DateTime.makeUnsafe(time),
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const failed = yield* itemOf(store, itemId);
            assert.equal(failed.state, "queued");
            assert.equal(failed.attempts, 1);
            assert.equal(failed.holdReason, "backoff");
            assert.include(failed.lastError ?? "", "Worker exited with status 1");
            assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { minutes: 45, age: 13_181_893, stopped: 5_922_795, pending: true },
    { minutes: 30, age: 9_797_084, stopped: 2_536_612, pending: false },
  ])(
    "replays the $minutes minute restart gap without a premature retry",
    ({ minutes, age, stopped, pending }) =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed(
            "Restart replay",
            "Run the check.",
            minutes,
          );
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          const t0 = Date.parse(time);
          const root = mkRun("run-1", threadId, {
            status: "cancelled",
            stoppedByRestart: true,
            completedAt: DateTime.makeUnsafe(t0 + stopped),
          });
          const child = mkRun("resume", threadId, {
            ordinal: 2,
            status: "starting",
            startedAt: null,
            requestedAt: DateTime.makeUnsafe(t0 + age + (pending ? 2662 : -776)),
            restartContinuationOfRunId: root.id,
          });
          yield* Ref.update(state, (s) => ({ ...s, runs: pending ? [root] : [root, child] }));
          if (pending)
            yield* enqueueContinuationEffect(yield* EffectOutbox.EffectOutboxV2, threadId, root.id);
          yield* TestClock.setTime(t0 + age);
          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            assert.deepEqual((yield* Ref.get(state)).interrupted, []);
            yield* restarted.step({ type: "changed" });
            yield* restarted.settle;
            const resumed = t0 + age + 5459;
            yield* Ref.update(state, (s) => ({
              ...s,
              runs: [
                root,
                { ...child, status: "running" as const, startedAt: DateTime.makeUnsafe(resumed) },
              ],
            }));
            yield* TestClock.setTime(resumed + 200_000);
            yield* restarted.step({ type: "heartbeat" });
            yield* restarted.settle;
            assert.equal((yield* itemOf(store, itemId)).runId, child.id);
            assert.deepEqual((yield* Ref.get(state)).started, [`${itemId}#1`]);
            const cap = resumed + 4 * minutes * 60_000 - stopped;
            for (const at of [cap - 1, cap]) {
              yield* TestClock.setTime(at);
              yield* restarted.step({ type: "run_progress", itemId, runId: child.id });
              yield* restarted.settle;
              assert.deepEqual(
                (yield* Ref.get(state)).interrupted,
                at === cap ? [{ runId: child.id, reason: "Director watchdog: overtime" }] : [],
              );
            }
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("charges the same budget across two restart gaps and an ordinary sibling gap", () =>
    Effect.gen(function* () {
      const { state, layer } = yield* makeRestartEnv();
      yield* Effect.gen(function* () {
        const { store, itemId, kernel } = yield* seed();
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const threadId = DirectorDispatch.directorItemThreadId(itemId);
        const at = (minute: number) => DateTime.makeUnsafe(Date.parse(time) + minute * 60_000);
        const root = mkRun("run-1", threadId, {
          status: "cancelled",
          stoppedByRestart: true,
          completedAt: at(20),
        });
        const first = mkRun("first", threadId, {
          ordinal: 2,
          requestedAt: at(170),
          startedAt: at(170),
          completedAt: at(190),
          restartContinuationOfRunId: root.id,
          status: "completed",
        });
        const sibling = mkRun("sibling", threadId, {
          ordinal: 3,
          requestedAt: at(200),
          startedAt: at(200),
          completedAt: at(220),
          status: "interrupted",
        });
        const tip = mkRun("second", threadId, {
          ordinal: 4,
          requestedAt: at(350),
          startedAt: at(350),
          restartContinuationOfRunId: sibling.id,
        });
        yield* store.attachRun({ itemId, threadId, runId: sibling.id });
        yield* Ref.update(state, (s) => ({
          ...s,
          runs: [root, first, sibling],
          turnItems: [
            {
              type: "run_interrupt_request",
              runId: sibling.id,
              forServerRestart: true,
            } as OrchestrationV2TurnItem,
          ],
        }));
        yield* TestClock.setTime(DateTime.toEpochMillis(at(349)));
        yield* kernel.step({ type: "startup" });
        yield* kernel.settle;
        assert.equal((yield* itemOf(store, itemId)).state, "running");
        yield* Ref.update(state, (s) => ({ ...s, runs: [root, first, sibling, tip] }));
        yield* TestClock.setTime(DateTime.toEpochMillis(at(350)));
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        // 400 wall minutes less 150 + 130 explicitly stopped. The ordinary 10m counts.
        const limit = DateTime.toEpochMillis(at(400));
        yield* TestClock.setTime(limit - 1);
        yield* kernel.step({ type: "run_progress", itemId, runId: tip.id });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(state)).interrupted, []);
        yield* TestClock.setTime(limit);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(state)).interrupted, [
          { runId: tip.id, reason: "Director watchdog: overtime" },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["running", "completed", "missing", "racing"] as const)(
    "rechecks a %s continuation after restart backoff before dispatch",
    (outcome) =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          const root = mkRun("run-1", threadId, {
            status: "cancelled",
            stoppedByRestart: true,
            completedAt: DateTime.makeUnsafe(time),
          });
          yield* Ref.update(state, (s) => ({ ...s, runs: [root] }));
          yield* enqueueContinuationEffect(yield* EffectOutbox.EffectOutboxV2, threadId, root.id);
          yield* kernel.step({ type: "startup" });
          yield* kernel.settle;
          yield* TestClock.adjust("16 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          const queued = yield* itemOf(store, itemId);
          assert.equal(queued.state, "queued");
          const due = Date.parse(queued.nextAttemptAt!);
          yield* TestClock.setTime(due + 1000);
          if (outcome !== "missing") {
            const child = mkRun("late", threadId, {
              ordinal: 2,
              status: outcome === "racing" ? "running" : outcome,
              restartContinuationOfRunId: root.id,
              requestedAt: DateTime.makeUnsafe(due),
              startedAt: DateTime.makeUnsafe(due),
              completedAt: outcome === "completed" ? DateTime.makeUnsafe(due + 500) : null,
            });
            yield* Ref.update(state, (s) => ({
              ...s,
              runs: [root, child],
              staleRead: outcome === "racing" ? [root] : null,
            }));
          }
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          const result = yield* itemOf(store, itemId);
          const world = yield* Ref.get(state);
          assert.deepEqual(
            world.started,
            outcome === "missing" ? [`${itemId}#1`, `${itemId}#2`] : [`${itemId}#1`],
          );
          assert.equal(result.attempts, outcome === "missing" ? 2 : 1);
          assert.equal(result.runId, outcome === "missing" ? "run-2" : "late");
          assert.equal(world.evidenceChecks, outcome === "completed" ? 1 : 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "preserves lease stall timeout when a pending continuation never arrives, and overtime timeout across restart",
    () =>
      Effect.gen(function* () {
        const { state, layer } = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          // Pending continuation that never arrives -> lease expires after LEASE_MS -> watchdog interrupts!
          yield* Ref.update(state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: DateTime.makeUnsafe(time),
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));
          yield* enqueueContinuationEffect(outbox, threadId, "run-1");

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            assert.equal((yield* itemOf(store, itemId)).state, "running");

            yield* TestClock.adjust(`${LEASE_MS + 60_000} millis`);
            yield* restarted.step({ type: "heartbeat" });
            yield* restarted.settle;
            const stalled = yield* itemOf(store, itemId);
            assert.equal(stalled.state, "queued");
            assert.equal(stalled.attempts, 1);
            assert.isTrue(
              (yield* Ref.get(state)).interrupted.some((entry) => entry.reason.includes("stalled")),
            );
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(layer));

        // Overtime across restart: active continuation past 2x expectedMinutes is interrupted immediately.
        const env2 = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);

          yield* Ref.update(env2.state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
              }),
              mkRun("run-cont-2", threadId, {
                ordinal: 2,
                status: "running",
                restartContinuationOfRunId: RunId.make("run-1"),
              }),
            ],
          }));

          // Default expectedMinutes is 30 -> active continuation survives 2x (65m) and stops at 4x (125m).
          yield* TestClock.adjust("125 minutes");
          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const overtime = yield* itemOf(store, itemId);
            assert.equal(overtime.state, "queued");
            assert.isTrue(
              (yield* Ref.get(env2.state)).interrupted.some(
                (entry) => entry.runId === "run-cont-2" && entry.reason.includes("overtime"),
              ),
            );
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(env2.layer));
      }),
  );

  it.effect(
    "respects owner holds (board paused, lane paused) and hard-stop approval on unstarted stoppedByRestart resume",
    () =>
      Effect.gen(function* () {
        // 1. Board paused during restart -> refunds attempt without dispatching; unpausing dispatches attempt 1.
        const envPaused = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          yield* store.command({ _tag: "pause" }, "owner");

          yield* Ref.update(envPaused.state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: null,
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const parked = yield* itemOf(store, itemId);
            assert.equal(parked.state, "queued");
            assert.equal(parked.attempts, 0);
            assert.deepEqual((yield* Ref.get(envPaused.state)).started, [`${itemId}#1`]);

            // Unpausing board while lane is paused still holds the item.
            yield* store.command({ _tag: "lane.update", agentId: "writer", paused: true }, "owner");
            yield* store.command({ _tag: "resume" }, "owner");
            yield* restarted.step({ type: "changed" });
            yield* restarted.settle;
            const laneHeld = yield* itemOf(store, itemId);
            assert.equal(laneHeld.state, "queued");
            assert.equal(laneHeld.holdReason, "lane_paused");
            assert.equal(laneHeld.attempts, 0);
            assert.deepEqual((yield* Ref.get(envPaused.state)).started, [`${itemId}#1`]);

            // Unpausing the lane dispatches attempt #1 (refunded attempt, 0 retries burned).
            yield* store.command(
              { _tag: "lane.update", agentId: "writer", paused: false },
              "owner",
            );
            yield* restarted.step({ type: "changed" });
            yield* restarted.settle;
            const running = yield* itemOf(store, itemId);
            assert.equal(running.state, "running");
            assert.equal(running.attempts, 1);
            assert.deepEqual((yield* Ref.get(envPaused.state)).started, [
              `${itemId}#1`,
              `${itemId}#1`,
            ]);
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(envPaused.layer));

        // 2. Unapproved hard-stop item -> refunds attempt and escalates to Owner instead of dispatching.
        const envApproval = yield* makeRestartEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seed();
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          // Simulate a server restart whose updated stop-check rules flag this item without approval.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE director_items SET spec = ${"Change the pricing for the gold package to $4,000."} WHERE id = ${itemId}`;
          yield* Ref.update(envApproval.state, (s) => ({
            ...s,
            runs: [
              mkRun("run-1", threadId, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: null,
                completedAt: DateTime.makeUnsafe(time),
              }),
            ],
          }));

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const escalated = yield* itemOf(store, itemId);
            assert.equal(escalated.state, "needs_owner");
            assert.equal(escalated.questionKind, "allow");
            assert.equal(escalated.attempts, 0);
            assert.deepEqual((yield* Ref.get(envApproval.state)).started, [`${itemId}#1`]);
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(envApproval.layer));
      }),
  );
});

describe("DirectorKernel authoritative run start and bounded admission", () => {
  const mkRunAt = (
    id: string,
    threadId: ThreadId,
    requestedAtMs: number,
    overrides: Partial<OrchestrationV2Run> = {},
  ): OrchestrationV2Run =>
    ({
      id: RunId.make(id),
      threadId,
      ordinal: 1,
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: DEFAULT_TEXT_GENERATION_MODEL,
      providerThreadId: null,
      userMessageId: "msg-1",
      rootNodeId: null,
      activeAttemptId: null,
      status: "starting",
      requestedAt: DateTime.makeUnsafe(requestedAtMs),
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    }) as OrchestrationV2Run;

  const makeAdmissionEnv = (
    initialHoldReason: string | null = "Waiting for a free slot (16 running)",
    noteGate?: Deferred.Deferred<void>,
  ) =>
    Effect.gen(function* () {
      const state = yield* Ref.make({
        started: [] as Array<string>,
        notes: [] as Array<string>,
        interrupted: [] as Array<{ readonly runId: string | null; readonly reason: string }>,
        planner: [] as Array<string>,
        verdict: { verdict: "pass", detail: "file exists" } as Evidence.EvidenceResult,
        runs: [] as Array<OrchestrationV2Run>,
        turnItems: [] as Array<OrchestrationV2TurnItem>,
        pendingBackgroundTasks: [] as Array<{ readonly id: string }>,
        initialHoldReason,
      });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const baseLayer = DirectorStore.layer.pipe(
        Layer.provideMerge(AgentWorkspace.layer),
        Layer.provideMerge(EffectOutbox.layer),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(ServerSettingsService.layerTest({ director2: { enabled: true } })),
        Layer.provideMerge(
          Layer.succeed(HostResources.HostResources)({
            read: Effect.succeed({
              sampledAt: 0,
              cpuUtilization: null,
              cpuCount: 4,
              availableMemoryBytes: 600,
              totalMemoryBytes: 1000,
            }),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(DirectorDispatch.DirectorDispatch)({
            start: (item, attempt) =>
              Effect.gen(function* () {
                const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                const runIndex = yield* Ref.modify(state, (s) => {
                  const next = s.started.length + 1;
                  return [next, { ...s, started: [...s.started, `${item.id}#${attempt}`] }];
                });
                const threadId = DirectorDispatch.directorItemThreadId(item.id);
                const runId = RunId.make(`run-${runIndex}`);
                yield* Ref.update(state, (s) => ({
                  ...s,
                  runs: [
                    ...s.runs,
                    mkRunAt(runId, threadId, nowMs, {
                      ordinal: s.runs.length + 1,
                      status: "starting",
                      startedAt: null,
                      ...(s.initialHoldReason === null
                        ? {}
                        : { admissionHoldReason: s.initialHoldReason }),
                    }),
                  ],
                }));
                return { threadId, runId, projectId: ProjectId.make("project") };
              }),
            note: (input) =>
              Effect.gen(function* () {
                if (noteGate !== undefined) yield* Deferred.await(noteGate);
                const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                const noteIndex = yield* Ref.modify(state, (s) => {
                  const next = s.notes.length + 1;
                  return [next, { ...s, notes: [...s.notes, `wait-${next}`] }];
                });
                const threadId = input.threadId;
                const runId = RunId.make(`wait-${noteIndex}`);
                yield* Ref.update(state, (s) => ({
                  ...s,
                  runs: [
                    ...s.runs,
                    mkRunAt(runId, threadId, nowMs, {
                      ordinal: s.runs.length + 1,
                      status: "running",
                      startedAt: DateTime.makeUnsafe(nowMs),
                    }),
                  ],
                }));
                return { runId };
              }),
            interrupt: (input) =>
              Ref.update(state, (s) => ({
                ...s,
                interrupted: [...s.interrupted, { runId: input.runId, reason: input.reason }],
              })),
            providerHeld: () => Effect.succeed(false),
            askPlanner: ({ text }) =>
              Ref.update(state, (s) => ({ ...s, planner: [...s.planner, text] })).pipe(
                Effect.as(true),
              ),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(Evidence.Evidence)({
            check: () => Ref.get(state).pipe(Effect.map((s) => s.verdict)),
          }),
        ),
        Layer.provideMerge(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            streamDomainEvents: Stream.fromQueue(events),
            getThreadShell: () => Effect.succeed(null as never),
            getThreadRecords: () =>
              Ref.get(state).pipe(
                Effect.map(
                  (s) =>
                    ({
                      thread: { projectId: ProjectId.make("project") },
                      runs: s.runs,
                      attempts: [],
                      providerTurns: [],
                      turnItems: s.turnItems,
                      providerThreads: [{ pendingBackgroundTasks: s.pendingBackgroundTasks }],
                    }) as never,
                ),
              ),
          }),
        ),
      );
      const layer = DirectorKernel.layer.pipe(Layer.provideMerge(baseLayer));
      return { state, events, layer };
    });

  const seedWithBudget = (expectedMinutes: number, maxAttempts = 2) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(time));
      yield* (yield* AgentWorkspace.AgentWorkspace).save({ agent: writer, expectedRevision: 0 });
      const store = yield* DirectorStore.DirectorStore;
      yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
      const { itemId } = yield* store.command(
        {
          _tag: "item.create",
          title: "Queued work",
          spec: "Complete the task.",
          laneAgentId: "writer",
          acceptance: [{ kind: "file", target: "/tmp/out.md" }],
          expectedMinutes,
          maxAttempts,
        },
        "owner",
      );
      const kernel = yield* DirectorKernel.DirectorKernel;
      return { store, itemId: itemId!, kernel };
    });

  it.effect(
    "replays W51 incident 1 (29m28s wait, expectedMinutes=20) with 0 premature interrupts and preserves keep_waiting active ceiling",
    () =>
      Effect.gen(function* () {
        const env = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(20);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          // Renews while held in admission at 15m without interrupting.
          yield* TestClock.adjust("15 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          // Admitted and starts executing at T0 + 29m28s.
          const activeStartMs = t0 + (29 * 60 + 28) * 1_000;
          yield* TestClock.setTime(activeStartMs);
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: s.runs.map((run) => ({
              ...run,
              status: "running" as const,
              startedAt: DateTime.makeUnsafe(activeStartMs),
              admissionHoldReason: undefined,
            })),
          }));

          // At T0 + 40m03s (past 2x expectedMinutes from dispatch, only 10m35s active): 0 interrupts.
          yield* TestClock.setTime(t0 + (40 * 60 + 3) * 1_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);
          assert.equal((yield* itemOf(store, itemId)).state, "running");
          assert.deepEqual((yield* Ref.get(env.state)).started, [`${itemId}#1`]);

          // At T0 + 46m (16m32s active): run ends with pending background task & failing evidence -> keep_waiting.
          yield* TestClock.setTime(t0 + 46 * 60_000);
          yield* Ref.update(env.state, (s) => ({
            ...s,
            verdict: { verdict: "fail" as const, detail: "still waiting on task" },
            pendingBackgroundTasks: [{ id: "bg-1" }],
            runs: s.runs.map((run) => ({
              ...run,
              status: "completed" as const,
              completedAt: DateTime.makeUnsafe(t0 + 46 * 60_000),
            })),
          }));
          // Heartbeat reads the completed run back, records workerWaiting from pendingBackgroundTasks,
          // verifies evidence, and issues keep_waiting instead of failing prematurely.
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, itemId)).state, "running");
          assert.equal((yield* itemOf(store, itemId)).runId, "wait-1");
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          // Active progress at 2x (activeStart + 40m) keeps wait-1 alive; continuing progress up to
          // 4x (activeStart + 80m) hits the hard cap: keep_waiting does NOT reset the active execution timeout.
          yield* TestClock.setTime(t0 + 55 * 60_000);
          yield* kernel.step({ type: "run_progress", itemId, runId: "wait-1" });
          yield* kernel.settle;
          yield* TestClock.setTime(activeStartMs + 40 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          for (const mins of [50, 60, 70]) {
            yield* TestClock.setTime(activeStartMs + mins * 60_000);
            yield* kernel.step({ type: "run_progress", itemId, runId: "wait-1" });
            yield* kernel.settle;
          }
          yield* TestClock.setTime(activeStartMs + 80 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(env.state)).interrupted, [
            { runId: "wait-1", reason: "Director watchdog: overtime" },
          ]);
          const afterOvertime = yield* itemOf(store, itemId);
          assert.equal(afterOvertime.state, "queued");
          assert.equal(afterOvertime.holdReason, "backoff");
          assert.deepEqual((yield* Ref.get(env.state)).started, [`${itemId}#1`]);
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "replays W51 incident 2 (57m33s wait, expectedMinutes=30) with 0 premature interrupts, then enforces lease stall and active overtime",
    () =>
      Effect.gen(function* () {
        // Part A: 57m33s wait -> survives 60m13s (155s active) -> stalls cleanly after 15m quiet.
        const envStall = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(30);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          for (const mins of [15, 30, 45]) {
            yield* TestClock.setTime(t0 + mins * 60_000);
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }
          assert.equal((yield* Ref.get(envStall.state)).interrupted.length, 0);

          // Admitted at T0 + 57m33s.
          const activeStartMs = t0 + (57 * 60 + 33) * 1_000;
          yield* Ref.update(envStall.state, (s) => ({
            ...s,
            runs: s.runs.map((run) => ({
              ...run,
              status: "running" as const,
              startedAt: DateTime.makeUnsafe(activeStartMs),
              admissionHoldReason: undefined,
            })),
          }));

          // At T0 + 60m13s (155s active, past 60m lease from last renewal): renews to activeStart + 15m, 0 interrupts.
          yield* TestClock.setTime(activeStartMs + 155 * 1_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(envStall.state)).interrupted.length, 0);
          assert.equal((yield* itemOf(store, itemId)).state, "running");

          const renewed = yield* itemOf(store, itemId);
          assert.equal(Date.parse(renewed.leaseExpiresAt!), activeStartMs + LEASE_MS);
          const interrupts = store.eventsPage({ itemId, kindPrefix: "item.interrupt" });
          assert.isEmpty((yield* interrupts).events);

          // Quiet for a full 15m after authoritative start -> stalls cleanly.
          yield* TestClock.setTime(activeStartMs + LEASE_MS);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(envStall.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: stalled" },
          ]);
          const { events } = yield* interrupts;
          assert.lengthOf(events, 1);
          assert.deepEqual(decodeEventDetail(events[0]!.detail!), {
            runId: "run-1",
            reason: "stalled",
            evaluatedAtMs: activeStartMs + LEASE_MS,
            lastProgressAtMs: activeStartMs + 155_000,
            leaseExpiresAtMs: activeStartMs + LEASE_MS,
            activeStartedAtMs: activeStartMs,
            hasRunTiming: true,
            admissionWaitStartedAtMs: t0,
            admittedAtMs: null,
            busy: false,
            admissionWaiting: false,
            expectedMinutes: 30,
            threshold: "lease",
            thresholdMs: LEASE_MS,
          });
        }).pipe(Effect.provide(envStall.layer));

        // Part B: 57m33s wait -> active progress continues -> stops at activeStart + 60m for overtime.
        const envOvertime = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(30);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const activeStartMs = t0 + (57 * 60 + 33) * 1_000;
          yield* Ref.update(envOvertime.state, (s) => ({
            ...s,
            runs: s.runs.map((run) => ({
              ...run,
              status: "running" as const,
              startedAt: DateTime.makeUnsafe(activeStartMs),
              admissionHoldReason: undefined,
            })),
          }));

          // Keep lease alive with progress during active execution.
          for (const mins of [10, 20, 30, 40, 50]) {
            yield* TestClock.setTime(activeStartMs + mins * 60_000);
            yield* kernel.step({ type: "run_progress", itemId, runId: "run-1" });
            yield* kernel.settle;
          }
          assert.equal((yield* Ref.get(envOvertime.state)).interrupted.length, 0);

          // At activeStart + 60m (2x) while still progressing: survives instead of interrupting.
          yield* TestClock.setTime(activeStartMs + 60 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(envOvertime.state)).interrupted.length, 0);

          // Continue active progress up to activeStart + 120m (4x hard cap): interrupts for overtime.
          for (const mins of [70, 80, 90, 100, 110]) {
            yield* TestClock.setTime(activeStartMs + mins * 60_000);
            yield* kernel.step({ type: "run_progress", itemId, runId: "run-1" });
            yield* kernel.settle;
          }
          yield* TestClock.setTime(activeStartMs + 120 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(envOvertime.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: overtime" },
          ]);
          const page = yield* store.eventsPage({ itemId, kindPrefix: "item.interrupt" });
          assert.lengthOf(page.events, 1);
          assert.deepEqual(decodeEventDetail(page.events[0]!.detail!), {
            runId: "run-1",
            reason: "overtime",
            evaluatedAtMs: activeStartMs + 120 * 60_000,
            lastProgressAtMs: activeStartMs + 110 * 60_000,
            leaseExpiresAtMs: activeStartMs + 110 * 60_000 + LEASE_MS,
            activeStartedAtMs: activeStartMs,
            hasRunTiming: true,
            admissionWaitStartedAtMs: t0,
            admittedAtMs: null,
            busy: false,
            admissionWaiting: false,
            expectedMinutes: 30,
            threshold: "hard_cap",
            thresholdMs: 120 * 60_000,
          });
          assert.equal((yield* itemOf(store, itemId)).state, "queued");
          assert.equal((yield* itemOf(store, itemId)).holdReason, "backoff");
        }).pipe(Effect.provide(envOvertime.layer));
      }),
  );

  it.effect(
    "bounds admission-held never-started runs at ADMISSION_WAIT_TIMEOUT_MS and stops unheld never-started runs at LEASE_MS",
    () =>
      Effect.gen(function* () {
        // Case 1: Admission-held run survives 60m, stops at 2h, and exhausts maxAttempts without looping.
        const envHeld = yield* makeAdmissionEnv("Waiting for a free slot (16 running)");
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(30, 2);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          // Survives past 2x expectedMinutes (60m) while still held in admission.
          for (const mins of [15, 30, 45, 60, 90, 105]) {
            yield* TestClock.setTime(t0 + mins * 60_000);
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }
          assert.equal((yield* Ref.get(envHeld.state)).interrupted.length, 0);
          assert.deepEqual((yield* Ref.get(envHeld.state)).started, [`${itemId}#1`]);

          // Hits ADMISSION_WAIT_TIMEOUT_MS (2h): interrupted cleanly and requeued in backoff.
          yield* TestClock.setTime(t0 + ADMISSION_WAIT_TIMEOUT_MS);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(envHeld.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: admission_timeout" },
          ]);
          const page = yield* store.eventsPage({ itemId, kindPrefix: "item.interrupt" });
          assert.lengthOf(page.events, 1);
          assert.deepEqual(decodeEventDetail(page.events[0]!.detail!), {
            runId: "run-1",
            reason: "admission_timeout",
            evaluatedAtMs: t0 + ADMISSION_WAIT_TIMEOUT_MS,
            lastProgressAtMs: t0 + 105 * 60_000,
            leaseExpiresAtMs: t0 + ADMISSION_WAIT_TIMEOUT_MS,
            activeStartedAtMs: null,
            hasRunTiming: true,
            admissionWaitStartedAtMs: t0,
            admittedAtMs: null,
            busy: true,
            admissionWaiting: true,
            expectedMinutes: 30,
            threshold: "admission",
            thresholdMs: ADMISSION_WAIT_TIMEOUT_MS,
          });
          const afterFirst = yield* itemOf(store, itemId);
          assert.equal(afterFirst.state, "queued");
          assert.equal(afterFirst.holdReason, "backoff");
          assert.deepEqual((yield* Ref.get(envHeld.state)).started, [`${itemId}#1`]);

          // After backoff expires, dispatches attempt 2; waiting 2h again hits maxAttempts -> final_failure.
          const tAttempt2 = Date.parse(afterFirst.nextAttemptAt!);
          yield* TestClock.setTime(tAttempt2);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(envHeld.state)).started, [`${itemId}#1`, `${itemId}#2`]);

          yield* TestClock.setTime(tAttempt2 + ADMISSION_WAIT_TIMEOUT_MS);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(envHeld.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: admission_timeout" },
            { runId: "run-2", reason: "Director watchdog: admission_timeout" },
          ]);
          const final = yield* itemOf(store, itemId);
          assert.equal(final.handlingReason, "final_failure");
          assert.equal((yield* Ref.get(envHeld.state)).planner.length, 1);
        }).pipe(Effect.provide(envHeld.layer));

        // Case 2: Unheld never-started run (provider startup hung without admissionHoldReason) stops at LEASE_MS.
        const envUnheld = yield* makeAdmissionEnv(null);
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(30, 2);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          yield* TestClock.setTime(t0 + LEASE_MS);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(envUnheld.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: stalled" },
          ]);
          assert.equal((yield* itemOf(store, itemId)).state, "queued");
        }).pipe(Effect.provide(envUnheld.layer));
      }),
  );

  it.effect(
    "preserves cumulative active execution start across a server restart continuation after a late start",
    () =>
      Effect.gen(function* () {
        const env = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(30);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          // run-1 waited 30m in admission, started at T0 + 30m, then was interrupted by restart at T0 + 40m
          // and continued by run-cont-2 at T0 + 41m.
          const activeStartMs = t0 + 30 * 60_000;
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: [
              mkRunAt("run-1", threadId, t0, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: DateTime.makeUnsafe(activeStartMs),
                completedAt: DateTime.makeUnsafe(t0 + 40 * 60_000),
              }),
              mkRunAt("run-cont-2", threadId, t0 + 41 * 60_000, {
                ordinal: 2,
                status: "running",
                startedAt: DateTime.makeUnsafe(t0 + 41 * 60_000),
                restartContinuationOfRunId: RunId.make("run-1"),
              }),
            ],
          }));

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            // At T0 + 65m (65m since dispatch, only 35m since run-1.startedAt vs 60m active limit):
            // attaches run-cont-2 with 0 premature interrupts and no duplicate worker.
            yield* TestClock.setTime(t0 + 65 * 60_000);
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            const attached = yield* itemOf(store, itemId);
            assert.equal(attached.state, "running");
            assert.equal(attached.runId, "run-cont-2");
            assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);
            assert.deepEqual((yield* Ref.get(env.state)).started, [`${itemId}#1`]);

            // Keep lease alive with progress during active continuation.
            yield* TestClock.setTime(t0 + 79 * 60_000);
            yield* restarted.step({ type: "run_progress", itemId, runId: "run-cont-2" });
            yield* restarted.settle;
            assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

            // At T0 + 90m (60m since run-1.startedAt = 2x): still progressing, survives.
            yield* TestClock.setTime(t0 + 90 * 60_000);
            yield* restarted.step({ type: "heartbeat" });
            yield* restarted.settle;
            assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

            // Continue active progress up to T0 + 151m (120m active, excluding one minute stopped):
            // interrupts run-cont-2 for overtime.
            for (const mins of [100, 110, 120, 130, 140]) {
              yield* TestClock.setTime(t0 + mins * 60_000);
              yield* restarted.step({ type: "run_progress", itemId, runId: "run-cont-2" });
              yield* restarted.settle;
            }
            yield* TestClock.setTime(t0 + 151 * 60_000);
            yield* restarted.step({ type: "heartbeat" });
            yield* restarted.settle;
            assert.deepEqual((yield* Ref.get(env.state)).interrupted, [
              { runId: "run-cont-2", reason: "Director watchdog: overtime" },
            ]);
            assert.equal((yield* itemOf(store, itemId)).state, "queued");
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "does not kill an item for overtime during the keep_waiting in-flight window before attachRun",
    () =>
      Effect.gen(function* () {
        const noteGate = yield* Deferred.make<void>();
        const env = yield* makeAdmissionEnv("Waiting for a free slot (16 running)", noteGate);
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(20);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          // Same as W51 incident 1: waited 29m28s in admission, started at T0 + 29m28s,
          // completed run-1 at T0 + 45m while waiting on a background task.
          const activeStartMs = t0 + 29 * 60_000 + 28_000;
          yield* Ref.update(env.state, (s) => ({
            ...s,
            verdict: { verdict: "fail" as const, detail: "waiting on background check" },
            pendingBackgroundTasks: [{ id: "bg-1" }],
            runs: [
              mkRunAt("run-1", threadId, t0, {
                ordinal: 1,
                status: "completed",
                startedAt: DateTime.makeUnsafe(activeStartMs),
                completedAt: DateTime.makeUnsafe(t0 + 45 * 60_000),
              }),
            ],
          }));

          // At T0 + 46m (46m after dispatch >= 40m, but only 16m32s active): run_finished moves to
          // verifying, and evidence_result triggers keep_waiting (state = "running", runId = null)
          // while dispatch.note blocks on noteGate.
          yield* TestClock.setTime(t0 + 46 * 60_000);
          yield* kernel.step({
            type: "run_finished",
            itemId,
            runId: "run-1",
            outcome: "completed",
            costUsd: 0,
          });
          yield* kernel.step({
            type: "evidence_result",
            itemId,
            verdict: "fail",
            detail: "waiting on background check",
            workerWaiting: true,
            notesSent: 0,
          });
          const midFlight = yield* itemOf(store, itemId);
          assert.equal(midFlight.state, "running");
          assert.equal(midFlight.runId, null);

          // Simulate store.changes -> changed wake racing ahead of dispatch.note / attachRun!
          yield* kernel.step({ type: "changed" });
          const afterRace = yield* itemOf(store, itemId);
          assert.equal(afterRace.state, "running");
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          // Release dispatch.note so wait-1 attaches cleanly with 0 orphaned duplicate workers.
          yield* Deferred.succeed(noteGate, undefined);
          yield* kernel.settle;
          const attached = yield* itemOf(store, itemId);
          assert.equal(attached.state, "running");
          assert.equal(attached.runId, "wait-1");
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);
          assert.deepEqual((yield* Ref.get(env.state)).started, [`${itemId}#1`]);
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "grants startup grace when admission hold clears before startedAt, then stalls if CLI hangs",
    () =>
      Effect.gen(function* () {
        const env = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(20);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: [
              mkRunAt("run-1", threadId, t0, {
                status: "starting",
                startedAt: null,
                admissionHoldReason: "Waiting for a free slot (16 running)",
              }),
            ],
          }));

          // Heartbeat at T0 + 15m observes admission hold and renews lease to T0 + 30m.
          yield* TestClock.setTime(t0 + 15 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          // At T0 + 29m59s, RunAdmission clears admissionHoldReason while ProviderTurnStartService
          // is still launching the CLI (status === "starting", startedAt === null).
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: [
              mkRunAt("run-1", threadId, t0, {
                status: "starting",
                startedAt: null,
              }),
            ],
          }));

          // At T0 + 30m00s (lease boundary): gets one LEASE_MS startup grace, NOT a false stall.
          yield* TestClock.setTime(t0 + 30 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, itemId)).state, "running");
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          // If CLI still hangs and never populates startedAt for a full 15m -> stalls cleanly.
          yield* TestClock.setTime(t0 + 45 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(env.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: stalled" },
          ]);
          assert.equal((yield* itemOf(store, itemId)).state, "queued");
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "treats status === queued runs as admission wait and excludes secondary-run admission wait from overtime",
    () =>
      Effect.gen(function* () {
        const env = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          const { store, itemId, kernel } = yield* seedWithBudget(20);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const threadId = DirectorDispatch.directorItemThreadId(itemId);
          // Phase 1: run-1 is queued on a busy thread (status === "queued", startedAt === null)
          // for 45m (> 2x expectedMinutes of 40m) -> must not be interrupted prematurely.
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: [
              mkRunAt("run-1", threadId, t0, { ordinal: 1, status: "queued", startedAt: null }),
            ],
          }));
          for (const min of [15, 30, 45]) {
            yield* TestClock.setTime(t0 + min * 60_000);
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
            assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);
          }

          // Phase 2: run-1 started at T0 + 45m, was interrupted by restart at T0 + 60m, and
          // continuation run-cont-2 is held in admission at T0 + 61m.
          const activeStartMs = t0 + 45 * 60_000;
          const contRequestedMs = t0 + 61 * 60_000;
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: [
              mkRunAt("run-1", threadId, t0, {
                ordinal: 1,
                status: "cancelled",
                stoppedByRestart: true,
                startedAt: DateTime.makeUnsafe(activeStartMs),
                completedAt: DateTime.makeUnsafe(t0 + 60 * 60_000),
              }),
              mkRunAt("run-cont-2", threadId, contRequestedMs, {
                ordinal: 2,
                status: "starting",
                startedAt: null,
                admissionHoldReason: "Waiting for a free slot (16 running)",
                restartContinuationOfRunId: RunId.make("run-1"),
              }),
            ],
          }));
          yield* store.attachRun({ itemId, threadId, runId: "run-cont-2" });

          // At T0 + 90m (45m after run-1.startedAt >= 40m), run-cont-2 is still held in admission:
          // must not be prematurely killed for overtime while queued.
          yield* TestClock.setTime(t0 + 90 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, itemId)).state, "running");
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);

          // At contRequestedMs + 2h: bounded admission wait stops run-cont-2 as admission_timeout.
          yield* TestClock.setTime(contRequestedMs + ADMISSION_WAIT_TIMEOUT_MS);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(env.state)).interrupted, [
            { runId: "run-cont-2", reason: "Director watchdog: admission_timeout" },
          ]);
          assert.equal((yield* itemOf(store, itemId)).state, "queued");
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "inspects active tool work past 2x expectedMinutes even when lease is unexpired, keeping busy runs alive until idle or 4x",
    () =>
      Effect.gen(function* () {
        const env = yield* makeAdmissionEnv();
        yield* Effect.gen(function* () {
          // expectedMinutes = 5 -> 2x = 10m (shorter than LEASE_MS = 15m), 4x = 20m.
          const { store, itemId, kernel } = yield* seedWithBudget(5);
          const t0 = Date.parse(time);
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          // Mark run as admitted at t0 with an active in-progress command_execution turnItem.
          yield* Ref.update(env.state, (s) => ({
            ...s,
            runs: s.runs.map((run) => ({
              ...run,
              status: "running" as const,
              startedAt: DateTime.makeUnsafe(t0),
              admissionHoldReason: undefined,
            })),
            turnItems: [{ type: "command_execution", status: "running" } as never],
          }));

          // At t0 + 10m (2x expectedMinutes, lease still unexpired at t0 + 15m, zero run_progress events):
          // kernel inspects turnItems because pastBaseOvertime is true -> busy -> NOT interrupted.
          yield* TestClock.setTime(t0 + 10 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).interrupted.length, 0);
          assert.equal((yield* itemOf(store, itemId)).state, "running");

          // Once the active command finishes (no longer busy) while still past 2x -> interrupts for overtime.
          yield* Ref.update(env.state, (s) => ({ ...s, turnItems: [] }));
          yield* TestClock.setTime(t0 + 11 * 60_000);
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual((yield* Ref.get(env.state)).interrupted, [
            { runId: "run-1", reason: "Director watchdog: overtime" },
          ]);
          assert.equal((yield* itemOf(store, itemId)).state, "queued");
        }).pipe(Effect.provide(env.layer));
      }),
  );
});

const CircuitDetailJson = Schema.fromJsonString(
  Schema.Struct({
    from: Schema.optional(Schema.String),
    to: Schema.optional(Schema.String),
    consecutiveTrips: Schema.optional(Schema.Number),
  }),
);
const decodeCircuitDetail = Schema.decodeUnknownEffect(CircuitDetailJson);

describe("DirectorKernel per-provider circuit breaker & canary probe", () => {
  const makeCircuitEnv = () =>
    Effect.gen(function* () {
      const state = yield* Ref.make({
        started: [] as Array<{
          readonly itemId: string;
          readonly attempt: number;
          readonly openProviders: ReadonlyArray<string>;
        }>,
        heldChecks: [] as Array<string>,
        providerKeyHeldChecks: [] as Array<string>,
        resolveCalls: [] as Array<{
          readonly itemId: string;
          readonly openProviders: ReadonlyArray<string>;
        }>,
        refuseByItem: new Map<string, string>(),
        providerByItem: new Map<string, string>(),
        fallbackByItem: new Map<string, string>(),
        actualStartSelectionByItem: new Map<
          string,
          { readonly instanceId: string; readonly model: string }
        >(),
        heldProviders: new Set<string>(),
        itemHeldOverride: new Map<string, boolean>(),
        useProviderKeyHeld: false,
        failLimitProviders: new Map<string, string | null>(),
        runStatusByThread: new Map<string, "running" | "completed" | "failed">(),
        shellByThread: new Map<
          string,
          {
            readonly modelSelection: { readonly instanceId: string };
            readonly lastError?: string;
            readonly lastErrorClass?: string;
            readonly usageLimitResetAt?: string;
          }
        >(),
        verdict: { verdict: "pass", detail: "file exists" } as Evidence.EvidenceResult,
      });

      const storeDeps = DirectorStore.layer.pipe(
        Layer.provideMerge(AgentWorkspace.layer),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(SqlitePersistenceMemory),
      );
      const baseDeps = Layer.mergeAll(
        storeDeps,
        ServerSettingsService.layerTest({ director2: { enabled: true } }),
        Layer.succeed(HostResources.HostResources)({
          read: Effect.succeed({
            sampledAt: 0,
            cpuUtilization: null,
            cpuCount: 4,
            availableMemoryBytes: 600,
            totalMemoryBytes: 1000,
          }),
        }),
        Layer.succeed(DirectorDispatch.DirectorDispatch)({
          start: (item, attempt, _standingRules, options) =>
            Effect.gen(function* () {
              const current = yield* Ref.get(state);
              const providerKey = current.providerByItem.get(item.id) ?? "claude-1";
              const openList = [...(options?.openProviders ?? [])].sort();
              yield* Ref.update(state, (s) => ({
                ...s,
                started: [...s.started, { itemId: item.id, attempt, openProviders: openList }],
              }));
              const refused = current.refuseByItem.get(item.id);
              if (refused !== undefined) {
                return yield* new DirectorDispatch.DirectorDispatchError({
                  reason: refused,
                  providerLimit: true,
                  usageLimit: false,
                  providerKey,
                  resetAt: null,
                });
              }
              if (current.failLimitProviders.has(providerKey)) {
                const resetAt = current.failLimitProviders.get(providerKey) ?? null;
                return yield* new DirectorDispatch.DirectorDispatchError({
                  reason: `${providerKey} hit usage limit.`,
                  providerLimit: true,
                  usageLimit: true,
                  providerKey,
                  ...(resetAt !== null ? { resetAt } : {}),
                });
              }
              const threadId = DirectorDispatch.directorItemThreadId(item.id);
              yield* Ref.update(state, (s) => {
                const runStatusByThread = new Map(s.runStatusByThread);
                runStatusByThread.set(threadId, "running");
                return { ...s, runStatusByThread };
              });
              const actualSelection = current.actualStartSelectionByItem.get(item.id);
              return {
                threadId,
                runId: RunId.make(`run-${item.id}-${attempt}`),
                projectId: ProjectId.make("project"),
                ...(actualSelection !== undefined
                  ? {
                      ranOn: {
                        selection: {
                          instanceId: ProviderInstanceId.make(actualSelection.instanceId),
                          model: actualSelection.model,
                        },
                        accountName: actualSelection.instanceId,
                        modelName: actualSelection.model,
                        reason: "test",
                        runId: RunId.make(`run-${item.id}-${attempt}`),
                        at: time,
                      },
                    }
                  : {}),
              };
            }),
          note: () => Effect.succeed({ runId: RunId.make("wait-1") }),
          interrupt: () => Effect.void,
          providerHeld: (item) =>
            Ref.modify(state, (s) => {
              const providerKey = s.providerByItem.get(item.id) ?? "claude-1";
              const held = s.itemHeldOverride.has(item.id)
                ? s.itemHeldOverride.get(item.id)!
                : s.heldProviders.has(providerKey);
              return [held, { ...s, heldChecks: [...s.heldChecks, item.id] }];
            }),
          providerKeyHeld: (providerKey) =>
            Ref.modify(state, (s) => [
              s.heldProviders.has(providerKey),
              { ...s, providerKeyHeldChecks: [...s.providerKeyHeldChecks, providerKey] },
            ]),
          resolveProvider: (item, options) =>
            Ref.modify(state, (s) => {
              const openList = [...(options?.openProviders ?? [])].sort();
              const primary = s.providerByItem.get(item.id) ?? "claude-1";
              const fallback = s.fallbackByItem.get(item.id);
              const resolved =
                fallback !== undefined && options?.openProviders?.has(primary) ? fallback : primary;
              return [
                resolved,
                {
                  ...s,
                  resolveCalls: [...s.resolveCalls, { itemId: item.id, openProviders: openList }],
                },
              ];
            }),
          askPlanner: () => Effect.succeed(true),
        }),
        Layer.succeed(Evidence.Evidence)({
          check: () => Ref.get(state).pipe(Effect.map((s) => s.verdict)),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          streamDomainEvents: Stream.never,
          getThreadShell: (threadId) =>
            Ref.get(state).pipe(
              Effect.map((s) => (s.shellByThread.get(threadId) ?? null) as never),
            ),
          getThreadRecords: (threadId) =>
            Ref.get(state).pipe(
              Effect.map((s) => {
                const status = s.runStatusByThread.get(threadId);
                return {
                  runs: status === undefined ? [] : [{ id: "run-1", status }],
                  attempts: [],
                  providerTurns: [],
                  turnItems: [],
                  providerThreads: [{ pendingBackgroundTasks: [] }],
                } as never;
              }),
            ),
        }),
      );

      const layer = DirectorKernel.layer.pipe(Layer.provideMerge(baseDeps));
      return { state, layer };
    });

  const createItem = (
    store: DirectorStore.DirectorStore["Service"],
    title: string,
    priority: "urgent" | "high" | "normal" = "normal",
    laneAgentId = "writer",
  ) =>
    store
      .command(
        {
          _tag: "item.create",
          title,
          spec: `Complete ${title}.`,
          laneAgentId,
          priority,
          acceptance: [{ kind: "file", target: "/tmp/out.md" }],
          expectedMinutes: 30,
          maxAttempts: 2,
        },
        "owner",
      )
      .pipe(Effect.map((res) => res.itemId!));

  const setupLanes = (maxConcurrent = 4) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(time));
      const workspace = yield* AgentWorkspace.AgentWorkspace;
      yield* workspace.save({ agent: writer, expectedRevision: 0 });
      yield* workspace.save({
        agent: { ...writer, profile: { ...writer.profile, id: "codex-worker" } },
        expectedRevision: 0,
      });
      const store = yield* DirectorStore.DirectorStore;
      yield* store.command({ _tag: "lane.update", agentId: "writer", maxConcurrent }, "owner");
      yield* store.command(
        { _tag: "lane.update", agentId: "codex-worker", maxConcurrent },
        "owner",
      );
      return { store, kernel: yield* DirectorKernel.DirectorKernel };
    });

  it.effect.each([
    "Local inference is busy. Waiting for the next capacity check.",
    "No eligible subscription or configured local model is available.",
    "Could not verify provider quota or spending controls. The run was stopped; retry after refreshing provider availability.",
  ])("non-usage refusal must not hold a sibling: %s", (message) =>
    Effect.gen(function* () {
      const env = yield* makeCircuitEnv();
      yield* Effect.gen(function* () {
        const { store, kernel } = yield* setupLanes(4);
        const a = yield* createItem(store, "Refused", "urgent");
        yield* Ref.update(env.state, (s) => ({
          ...s,
          refuseByItem: new Map([[a, message]]),
          itemHeldOverride: new Map([[a, true]]),
        }));
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const b = yield* createItem(store, "Healthy sibling", "normal");
        const c = yield* createItem(store, "Healthy sibling two", "normal");
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        const one = yield* itemOf(store, b);
        const two = yield* itemOf(store, c);
        assert.deepEqual([one.state, two.state], ["running", "running"]);
      }).pipe(Effect.provide(env.layer));
    }),
  );

  it.effect(
    "prevents thundering herd: holds siblings while open, admits 1 canary on lift, releases siblings after canary completes, and avoids heartbeat spam",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const resetAt = "2026-11-02T09:00:00.000Z";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const normalId = yield* createItem(store, "Normal task", "normal");
          const urgentId = yield* createItem(store, "Urgent task", "urgent");
          const highId = yield* createItem(store, "High task", "high");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [normalId, "claude-1"],
              [urgentId, "claude-1"],
              [highId, "claude-1"],
            ]),
            heldProviders: new Set(["claude-1"]),
            failLimitProviders: new Map([["claude-1", resetAt]]),
          }));

          // Step 1: First sweep picks urgentId, dispatch refuses with providerLimit -> circuit opens!
          // Note: all 3 items are queued on a 4-slot lane, so on the initial sweep urgentId trips
          // the circuit when its dispatch_failed wake arrives; siblings must NOT keep hammering dispatch.
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          // After settling, urgentId was refused (attempts refunded to 0), circuit is open, and
          // repeated heartbeats while open do NOT dispatch anything or spam provider.circuit events.
          const afterOpenStarted = (yield* Ref.get(env.state)).started.length;
          const circuitEventsAfterOpen = (yield* store.eventsPage({})).events.filter(
            (e) => e.kind === "provider.circuit",
          );
          assert.isAtLeast(circuitEventsAfterOpen.length, 1);
          const firstDetail = yield* decodeCircuitDetail(circuitEventsAfterOpen[0]?.detail ?? "{}");
          assert.equal(firstDetail.to, "open");
          for (const itemId of [normalId, urgentId, highId]) {
            const job = yield* itemOf(store, itemId);
            assert.equal(job.state, "queued");
            assert.equal(job.holdReason, "provider_limit");
            assert.equal(job.attempts, 0);
          }

          // Multiple heartbeats while open emit ZERO extra dispatches and ZERO extra provider.circuit events.
          for (let i = 0; i < 3; i += 1) {
            yield* TestClock.adjust("5 minutes");
            yield* kernel.step({ type: "heartbeat" });
            yield* kernel.settle;
          }
          assert.equal((yield* Ref.get(env.state)).started.length, afterOpenStarted);
          assert.equal(
            (yield* store.eventsPage({})).events.filter((e) => e.kind === "provider.circuit")
              .length,
            circuitEventsAfterOpen.length,
          );

          // Step 2: Quota hold lifts -> circuit transitions open -> half_open -> ONLY 1 canary (urgentId) dispatches!
          yield* Ref.update(env.state, (s) => ({
            ...s,
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
          }));
          yield* TestClock.adjust("2 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;

          const afterProbe = (yield* Ref.get(env.state)).started.slice(afterOpenStarted);
          assert.deepEqual(
            afterProbe.map((s) => `${s.itemId}#${s.attempt}`),
            [`${urgentId}#1`],
          );
          assert.equal((yield* itemOf(store, urgentId)).state, "running");
          assert.equal((yield* itemOf(store, highId)).state, "queued");
          assert.equal((yield* itemOf(store, highId)).holdReason, "provider_limit");
          assert.equal((yield* itemOf(store, normalId)).state, "queued");
          assert.equal((yield* itemOf(store, normalId)).holdReason, "provider_limit");

          // Another heartbeat while canary is still in flight keeps both siblings parked.
          yield* TestClock.adjust("1 minute");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).started.length, afterOpenStarted + 1);

          // Step 3: Canary completes cleanly -> circuit closes -> both siblings dispatch immediately!
          const canaryRunId = (yield* itemOf(store, urgentId)).runId!;
          yield* kernel.step({
            type: "run_finished",
            itemId: urgentId,
            runId: canaryRunId,
            outcome: "completed",
            providerKey: "claude-1",
          });
          yield* kernel.settle;

          const afterClose = (yield* Ref.get(env.state)).started.slice(afterOpenStarted + 1);
          assert.deepEqual(
            afterClose.map((s) => `${s.itemId}#${s.attempt}`),
            [`${highId}#1`, `${normalId}#1`],
          );
          assert.equal((yield* itemOf(store, urgentId)).state, "done");
          assert.equal((yield* itemOf(store, highId)).state, "running");
          assert.equal((yield* itemOf(store, normalId)).state, "running");

          const rawEvents1 = (yield* store.eventsPage({})).events
            .filter((e) => e.kind === "provider.circuit")
            .reverse();
          const transitions = yield* Effect.forEach(rawEvents1, (e) =>
            decodeCircuitDetail(e.detail ?? "{}").pipe(Effect.map((d) => `${d.from}->${d.to}`)),
          );
          assert.deepEqual(transitions, ["closed->open", "open->half_open", "half_open->closed"]);
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "re-opens circuit with backoff when canary hits provider_limit and leaves siblings untouched",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const resetAt = "2026-11-02T09:00:00.000Z";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const item1 = yield* createItem(store, "Task 1", "urgent");
          const item2 = yield* createItem(store, "Task 2", "high");
          const item3 = yield* createItem(store, "Task 3", "normal");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, "claude-1"],
              [item2, "claude-1"],
              [item3, "claude-1"],
            ]),
            heldProviders: new Set(["claude-1"]),
            failLimitProviders: new Map([["claude-1", resetAt]]),
          }));

          // Trip circuit open.
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const afterFirstTrip = (yield* Ref.get(env.state)).started.length;

          // Hold appears lifted, so kernel admits ONLY item1 as canary, but dispatch still hits providerLimit!
          yield* Ref.update(env.state, (s) => ({
            ...s,
            heldProviders: new Set<string>(),
            failLimitProviders: new Map([["claude-1", null]]),
          }));
          yield* TestClock.adjust("2 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;

          // Exactly ONE dispatch attempted (the canary item1); siblings NEVER attempted dispatch!
          const probeStarts = (yield* Ref.get(env.state)).started.slice(afterFirstTrip);
          assert.deepEqual(
            probeStarts.map((s) => s.itemId),
            [item1],
          );
          assert.equal((yield* itemOf(store, item1)).attempts, 0);
          assert.equal((yield* itemOf(store, item1)).holdReason, "provider_limit");
          assert.equal((yield* itemOf(store, item2)).attempts, 0);
          assert.equal((yield* itemOf(store, item3)).attempts, 0);

          const rawEvents2 = (yield* store.eventsPage({})).events
            .filter((e) => e.kind === "provider.circuit")
            .reverse();
          const transitions = yield* Effect.forEach(rawEvents2, (e) =>
            decodeCircuitDetail(e.detail ?? "{}").pipe(
              Effect.map((d) => `${d.from}->${d.to}#${d.consecutiveTrips}`),
            ),
          );
          assert.deepEqual(transitions, [
            "closed->open#1",
            "open->half_open#1",
            "half_open->open#2",
          ]);
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "isolates open circuit per provider so items on healthy providers dispatch unimpeded",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const resetAt = "2026-11-02T09:00:00.000Z";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const claudeA = yield* createItem(store, "Claude A", "urgent", "writer");
          const claudeB = yield* createItem(store, "Claude B", "normal", "writer");
          const codexA = yield* createItem(store, "Codex A", "normal", "codex-worker");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [claudeA, "claude-1"],
              [claudeB, "claude-1"],
              [codexA, "codex"],
            ]),
            heldProviders: new Set(["claude-1"]),
            failLimitProviders: new Map([["claude-1", resetAt]]),
          }));

          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          // Claude items stay parked; Codex item is running immediately!
          assert.equal((yield* itemOf(store, claudeA)).holdReason, "provider_limit");
          assert.equal((yield* itemOf(store, claudeB)).holdReason, "provider_limit");
          assert.equal((yield* itemOf(store, codexA)).state, "running");

          // Complete Codex item and verify it finishes cleanly while claude-1 stays open.
          const codexRunId = (yield* itemOf(store, codexA)).runId!;
          yield* kernel.step({
            type: "run_finished",
            itemId: codexA,
            runId: codexRunId,
            outcome: "completed",
            providerKey: "codex",
          });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, codexA)).state, "done");

          // A second Codex item dispatches with openProviders containing "claude-1".
          const codexB = yield* createItem(store, "Codex B", "normal", "codex-worker");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map(s.providerByItem).set(codexB, "codex"),
          }));
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          const codexBStart = (yield* Ref.get(env.state)).started.find((s) => s.itemId === codexB);
          assert.isDefined(codexBStart);
          assert.include(codexBStart!.openProviders, "claude-1");
          assert.equal((yield* itemOf(store, claudeA)).state, "queued");
          assert.equal((yield* itemOf(store, claudeB)).state, "queued");
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "does not wedge half_open when a canary is cancelled or fails for a non-provider-limit reason",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const resetAt = "2026-11-02T09:00:00.000Z";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const item1 = yield* createItem(store, "Canary 1", "urgent");
          const item2 = yield* createItem(store, "Canary 2", "high");
          const item3 = yield* createItem(store, "Sibling 3", "normal");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, "claude-1"],
              [item2, "claude-1"],
              [item3, "claude-1"],
            ]),
            heldProviders: new Set(["claude-1"]),
            failLimitProviders: new Map([["claude-1", resetAt]]),
          }));

          // Trip open, then lift hold -> item1 runs as canary.
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* Ref.update(env.state, (s) => ({
            ...s,
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
          }));
          yield* TestClock.adjust("2 minutes");
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, item1)).state, "running");

          // Cancel canary item1 -> next wake reconciles stale canary slot and promotes item2 as canary.
          yield* store.command({ _tag: "item.cancel", itemId: item1 }, "owner");
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, item2)).state, "running");
          assert.equal((yield* itemOf(store, item3)).state, "queued");

          // Canary item2 fails for a normal non-usage-limit reason -> provider accepted the run,
          // so circuit closes and sibling item3 dispatches right away!
          const item2RunId = (yield* itemOf(store, item2)).runId!;
          yield* kernel.step({
            type: "run_finished",
            itemId: item2,
            runId: item2RunId,
            outcome: "failed",
            detail: "TypeScript compile error",
            providerKey: "claude-1",
          });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, item3)).state, "running");
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "seeds per-provider circuits on kernel restart so pre-parked items still probe with a single canary",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const resetAt = "2026-11-02T09:00:00.000Z";
        yield* Effect.gen(function* () {
          const { store } = yield* setupLanes(4);
          const item1 = yield* createItem(store, "Parked 1", "normal");
          const item2 = yield* createItem(store, "Parked 2", "urgent");
          const item3 = yield* createItem(store, "Parked 3", "high");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, "claude-1"],
              [item2, "claude-1"],
              [item3, "claude-1"],
            ]),
            // Hold has already lifted by the time the new kernel boots!
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
          }));

          // Pre-park all 3 items on structured usage_limit_hold in SQLite as if they were parked before a server restart.
          const sql = yield* SqlClient.SqlClient;
          for (const itemId of [item1, item2, item3]) {
            yield* sql`UPDATE director_items SET hold_reason='provider_limit', usage_limit_hold=1, next_attempt_at=${resetAt} WHERE id=${itemId}`;
          }

          // Boot a fresh kernel instance -> startup seeds claude-1 circuit from parked items,
          // sees hold lifted -> transitions open -> half_open -> dispatches ONLY urgent item2!
          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            assert.deepEqual(
              (yield* Ref.get(env.state)).started.map((s) => s.itemId),
              [item2],
            );
            assert.equal((yield* itemOf(store, item2)).state, "running");
            assert.equal((yield* itemOf(store, item1)).state, "queued");
            assert.equal((yield* itemOf(store, item3)).state, "queued");
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "B2: does not seed a circuit on restart from a provider_limit row whose usage_limit_hold is 0, regardless of last_error prose",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const resetAt = "2026-11-02T09:15:00.000Z";
        yield* Effect.gen(function* () {
          const { store } = yield* setupLanes(4);
          const parked = yield* createItem(store, "Non-quota parked", "urgent");
          const sibling1 = yield* createItem(store, "Healthy sibling 1", "normal");
          const sibling2 = yield* createItem(store, "Healthy sibling 2", "normal");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [parked, "claude-1"],
              [sibling1, "claude-1"],
              [sibling2, "claude-1"],
            ]),
            itemHeldOverride: new Map([[parked, true]]),
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
          }));

          // Park `parked` with usage_limit_hold=0 and quota-sounding prose to prove seeding uses the
          // structured column exclusively, never error text.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE director_items
            SET hold_reason = 'provider_limit',
                usage_limit_hold = 0,
                next_attempt_at = ${resetAt},
                last_error = 'Usage limit reached. It runs again at 2026-11-02T09:15:00.000Z.'
            WHERE id = ${parked}
          `;

          yield* Effect.gen(function* () {
            const restarted = yield* DirectorKernel.DirectorKernel;
            yield* restarted.step({ type: "startup" });
            yield* restarted.settle;
            assert.equal((yield* itemOf(store, parked)).state, "queued");
            assert.equal((yield* itemOf(store, sibling1)).state, "running");
            assert.equal((yield* itemOf(store, sibling2)).state, "running");
          }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "B4: refreshes itemProviders on open -> half_open so fallback-capable items re-resolve onto primary for canary selection",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const primaryKey = "claude-1:claude-opus-5-5";
        const fallbackKey = "codex:gpt-6.3-astra";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const item1 = yield* createItem(store, "Tripper", "normal");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([[item1, primaryKey]]),
            heldProviders: new Set([primaryKey]),
            failLimitProviders: new Map([[primaryKey, "2026-11-02T09:10:00.000Z"]]),
          }));

          // Trip primaryKey -> circuit opens until 09:10.
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal((yield* itemOf(store, item1)).holdReason, "provider_limit");

          // Now add a fallback-capable item2 (pinned to primary with fallback) while primary is open,
          // and advance past cooldown (09:11) with primary healthy again.
          const item2 = yield* createItem(store, "Fallback capable", "urgent");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, primaryKey],
              [item2, primaryKey],
            ]),
            fallbackByItem: new Map([[item2, fallbackKey]]),
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
            started: [],
          }));

          // Before advanceCircuits runs on this wake, primaryKey is still open (so initial
          // resolveItemProviders routes item2 to fallbackKey). Once advanceCircuits transitions
          // primaryKey open -> half_open, B4 refreshes itemProviders so item2 re-resolves to
          // primaryKey and is picked as the SINGLE canary (leaving item1 held on provider_limit!).
          yield* TestClock.setTime(Date.parse("2026-11-02T09:11:00.000Z"));
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;

          const started = (yield* Ref.get(env.state)).started;
          assert.deepEqual(
            started.map((s) => s.itemId),
            [item2],
          );
          assert.deepEqual(started[0]!.openProviders, []);
          assert.equal((yield* itemOf(store, item1)).state, "queued");
          assert.equal((yield* itemOf(store, item1)).holdReason, "provider_limit");
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "S1: guards start() against unappointed half_open probes and releases canary slot if start() lands on a fallback",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const primaryKey = "claude-1:claude-opus-5-5";
        const fallbackKey = "codex:gpt-6.3-astra";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const item1 = yield* createItem(store, "Canary candidate", "urgent");
          const item2 = yield* createItem(store, "Waiting sibling", "high");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, primaryKey],
              [item2, primaryKey],
            ]),
            heldProviders: new Set([primaryKey]),
            failLimitProviders: new Map([[primaryKey, "2026-11-02T09:10:00.000Z"]]),
          }));

          // Trip primaryKey -> open until 09:10.
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          // Add an unrelated item3 on codex; when cooldown expires at 09:11:
          // - item1 claims half_open canary for primaryKey, BUT start() actually lands on fallbackKey!
          // - item3 starts concurrently on fallbackKey and MUST see primaryKey in options.openProviders!
          // - Because item1 actually started on fallbackKey, S1 immediately releases primaryKey's
          //   canary slot and wakes so item2 probes primaryKey instead of wedging half_open!
          const item3 = yield* createItem(store, "Codex sibling", "normal", "codex-worker");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, primaryKey],
              [item2, primaryKey],
              [item3, fallbackKey],
            ]),
            actualStartSelectionByItem: new Map([
              [item1, { instanceId: "codex", model: "gpt-6.3-astra" }],
              [item2, { instanceId: "claude-1", model: "claude-opus-5-5" }],
              [item3, { instanceId: "codex", model: "gpt-6.3-astra" }],
            ]),
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
            started: [],
          }));

          yield* TestClock.setTime(Date.parse("2026-11-02T09:11:00.000Z"));
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;

          const started = (yield* Ref.get(env.state)).started;
          const item1Start = started.find((s) => s.itemId === item1);
          const item3Start = started.find((s) => s.itemId === item3);
          const item2Start = started.find((s) => s.itemId === item2);
          assert.isDefined(item1Start);
          assert.isDefined(item3Start);
          assert.isDefined(item2Start);
          // Canary item1 did NOT have primaryKey blocked; concurrent non-canary item3 DID!
          assert.isFalse(item1Start!.openProviders.includes(primaryKey));
          assert.isTrue(item3Start!.openProviders.includes(primaryKey));
          // After item1 fell back to codex, canary slot was released and item2 probed primaryKey!
          assert.isFalse(item2Start!.openProviders.includes(primaryKey));
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "S2: open circuit uses providerKeyHeld directly so a fallback-capable item's providerHeld=false cannot lift it",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const primaryKey = "claude-1:claude-opus-5-5";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(4);
          const item1 = yield* createItem(store, "Parked primary", "urgent");
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([[item1, primaryKey]]),
            heldProviders: new Set([primaryKey]),
            // Simulate item-level providerHeld returning false (as if a fallback existed)
            // while providerKeyHeld(primaryKey) is STILL true!
            itemHeldOverride: new Map([[item1, false]]),
            failLimitProviders: new Map([[primaryKey, "2026-11-02T09:30:00.000Z"]]),
          }));

          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          yield* Ref.update(env.state, (s) => ({ ...s, started: [] }));
          yield* TestClock.setTime(Date.parse("2026-11-02T09:05:00.000Z"));
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          // Circuit must stay OPEN (item1 NOT dispatched) because providerKeyHeld(primaryKey) is true.
          assert.deepEqual((yield* Ref.get(env.state)).started, []);

          // Once primaryKey's own quota hold lifts, providerKeyHeld flips false -> half_open -> dispatches canary!
          yield* Ref.update(env.state, (s) => ({
            ...s,
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
          }));
          yield* TestClock.setTime(Date.parse("2026-11-02T09:07:00.000Z"));
          yield* kernel.step({ type: "heartbeat" });
          yield* kernel.settle;
          assert.deepEqual(
            (yield* Ref.get(env.state)).started.map((s) => s.itemId),
            [item1],
          );
        }).pipe(Effect.provide(env.layer));
      }),
  );

  it.effect(
    "S3: skips resolveProvider in steady state, caches during active circuits, skips statically blocked items, and throttles open-circuit hold probes per provider",
    () =>
      Effect.gen(function* () {
        const env = yield* makeCircuitEnv();
        const primaryKey = "claude-1:claude-opus-5-5";
        yield* Effect.gen(function* () {
          const { store, kernel } = yield* setupLanes(1);
          const item1 = yield* createItem(store, "Active 1", "urgent");
          const item2 = yield* createItem(store, "Queued 2", "high");
          const item3 = yield* createItem(store, "Queued 3", "normal");

          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, primaryKey],
              [item2, primaryKey],
              [item3, primaryKey],
            ]),
            heldProviders: new Set<string>(),
            failLimitProviders: new Map(),
            resolveCalls: [],
          }));

          // 1. Steady state (no active circuits, no provider_limit items): 0 resolveProvider calls!
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).resolveCalls.length, 0);

          // 2. Trip primaryKey with 3 queued items + 1 dependency-blocked item.
          const blockedDep = yield* store
            .command(
              {
                _tag: "item.create",
                title: "Blocked by dep",
                spec: "Wait for item1",
                laneAgentId: "writer",
                priority: "normal",
                dependsOn: [item1],
                acceptance: [{ kind: "file", target: "/tmp/dep.md" }],
                expectedMinutes: 30,
                maxAttempts: 2,
              },
              "owner",
            )
            .pipe(Effect.map((res) => res.itemId!));

          // Pause item1 isn't needed — simulate a usage_limit run failure on item1 to open primaryKey.
          yield* Ref.update(env.state, (s) => ({
            ...s,
            providerByItem: new Map([
              [item1, primaryKey],
              [item2, primaryKey],
              [item3, primaryKey],
              [blockedDep, primaryKey],
            ]),
            heldProviders: new Set([primaryKey]),
            failLimitProviders: new Map([[primaryKey, "2026-11-02T09:30:00.000Z"]]),
            resolveCalls: [],
            providerKeyHeldChecks: [],
          }));
          yield* kernel.step({
            type: "run_finished",
            itemId: item1,
            runId: `run-${item1}-1`,
            outcome: "failed",
            failureClass: "usage_limit",
            resetAt: "2026-11-02T09:30:00.000Z",
            providerKey: primaryKey,
          });
          yield* kernel.settle;

          // Clear counters and fire 3 rapid `changed` wakes within 30 seconds while circuit is open.
          // Wake 1 populates the cache for the 3 eligible queued items (post-hold revision);
          // wakes 2 & 3 must hit cache (0 additional calls), and blockedDep is skipped on ALL wakes!
          yield* Ref.update(env.state, (s) => ({
            ...s,
            resolveCalls: [],
            providerKeyHeldChecks: [],
          }));
          yield* TestClock.setTime(Date.parse("2026-11-02T09:00:10.000Z"));
          yield* kernel.step({ type: "changed" });
          const afterWake1 = (yield* Ref.get(env.state)).resolveCalls.length;
          assert.equal(afterWake1, 3);

          yield* TestClock.setTime(Date.parse("2026-11-02T09:00:20.000Z"));
          yield* kernel.step({ type: "changed" });
          yield* TestClock.setTime(Date.parse("2026-11-02T09:00:30.000Z"));
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;

          const snap = yield* Ref.get(env.state);
          // Statically blocked dependency item never triggers resolveProvider, and wakes 2 & 3 hit cache!
          assert.isFalse(snap.resolveCalls.some((c) => c.itemId === blockedDep));
          assert.equal(snap.resolveCalls.length, afterWake1);
          // Per-provider throttle: across 3 wakes x 3 queued items within 30s, at most ONE
          // providerKeyHeld probe fires for primaryKey (never once per item or per wake)!
          assert.equal(snap.providerKeyHeldChecks.length, 1);

          // After 1 minute, 3 more wakes within 10s trigger at most ONE additional probe (total 2)!
          yield* TestClock.setTime(Date.parse("2026-11-02T09:01:30.000Z"));
          yield* kernel.step({ type: "changed" });
          yield* TestClock.setTime(Date.parse("2026-11-02T09:01:35.000Z"));
          yield* kernel.step({ type: "changed" });
          yield* TestClock.setTime(Date.parse("2026-11-02T09:01:40.000Z"));
          yield* kernel.step({ type: "changed" });
          yield* kernel.settle;
          assert.equal((yield* Ref.get(env.state)).providerKeyHeldChecks.length, 2);
        }).pipe(Effect.provide(env.layer));
      }),
  );
});

describe("a draft message asked for on a call", () => {
  const LINK = "https://mail.example.com/drafts/42";
  const drafted = Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(time));
    yield* (yield* AgentWorkspace.AgentWorkspace).save({ agent: writer, expectedRevision: 0 });
    const store = yield* DirectorStore.DirectorStore;
    const id = yield* store.createDraft(
      { kind: "email", who: "Jessica", what: "her timeline" },
      "writer",
    );
    const approve = store.command(
      { _tag: "item.answer", itemId: id, decision: "approve" },
      "owner",
    );
    return { store, id, approve };
  });
  /** One server lifetime: a new kernel over the same board. */
  const lifetime = Effect.gen(function* () {
    const kernel = yield* DirectorKernel.DirectorKernel;
    yield* kernel.step({ type: "startup" });
    yield* kernel.step({ type: "changed" });
    yield* kernel.settle;
  }).pipe(Effect.provide(Layer.fresh(DirectorKernel.layer)));

  it.effect.each([{ enabled: true }, { shadow: true }])(
    "starts one task on approval and not before, across restarts, with %o",
    (director2) =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* Effect.gen(function* () {
          const { store, id, approve } = yield* drafted;
          yield* lifetime;
          yield* TestClock.adjust("2 hours");
          yield* lifetime;
          assert.isEmpty((yield* Ref.get(world)).started);
          assert.equal((yield* itemOf(store, id)).state, "needs_owner");

          // Approved while no kernel runs, as when the server stops right after the tap.
          yield* approve;
          yield* approve.pipe(Effect.flip);
          yield* Ref.update(world, (w) => ({ ...w, runStatus: "running" }));
          yield* lifetime;
          yield* lifetime;
          assert.deepEqual((yield* Ref.get(world)).started, [`${id}#1`]);
          assert.equal((yield* itemOf(store, id)).state, "running");
        }).pipe(Effect.provide(kernelLayer(world, director2)));
      }),
  );

  const finish = (report: { summary: string; needsOwner: string | null } | null) =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* Ref.update(world, (w) => ({
        ...w,
        verdict: { verdict: "needs_owner", detail: "Needs the owner." } as Evidence.EvidenceResult,
      }));
      return yield* Effect.gen(function* () {
        const { store, id, approve } = yield* drafted;
        yield* store.command({ _tag: "board.update", directorAgentId: "writer" }, "owner");
        const kernel = yield* DirectorKernel.DirectorKernel;
        yield* approve;
        yield* kernel.step({ type: "changed" });
        yield* kernel.settle;
        if (report) yield* store.workerReport({ itemId: id, ...report });
        yield* kernel.wake({
          type: "run_finished",
          itemId: id,
          runId: "run-1",
          outcome: "completed",
          costUsd: 0,
        });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).started, [`${id}#1`]);
        return yield* itemOf(store, id);
      }).pipe(Effect.provide(kernelLayer(world, { enabled: true })));
    });

  it.effect("puts the draft's link on the card when the agent is done", () =>
    Effect.gen(function* () {
      const card = yield* finish({ summary: `The draft is saved: ${LINK}`, needsOwner: null });
      assert.equal(card.state, "needs_owner");
      assert.equal(card.questionKind, "confirm_done");
      assert.equal(
        card.question,
        `The draft is ready. It is saved and not sent.\nThe draft is saved: ${LINK}`,
      );
    }),
  );

  it.effect("puts the plain reason on the card when a hold forbids it", () =>
    Effect.gen(function* () {
      const reason = "Messages to Jessica are on hold, so I wrote nothing.";
      const card = yield* finish({ summary: "Nothing was written.", needsOwner: reason });
      assert.equal(card.state, "needs_owner");
      assert.equal(card.questionKind, "run_again");
      assert.include(card.question!, reason);
    }),
  );

  it.effect("does not call a draft ready when the report has no link or path", () =>
    Effect.gen(function* () {
      const card = yield* finish({ summary: "I saved the draft.", needsOwner: null });
      assert.equal(card.state, "needs_owner");
      assert.equal(card.questionKind, "run_again");
      assert.include(card.question!, "I saved the draft.");
      assert.notInclude(card.question!, "is ready");
    }),
  );

  it.effect("does not call a draft ready when the agent never said where it is", () =>
    Effect.gen(function* () {
      const card = yield* finish(null);
      assert.equal(card.state, "needs_owner");
      assert.equal(card.questionKind, "run_again");
      assert.include(card.question!, "stopped without saying where the draft is");
    }),
  );
});
