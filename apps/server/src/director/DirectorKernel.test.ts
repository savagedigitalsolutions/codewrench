import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, assert, describe, it, vi } from "@effect/vitest";
import {
  DEFAULT_TEXT_GENERATION_MODEL,
  ProviderInstanceId,
  ProjectId,
  RunId,
  TextGenerationError,
  type ModelSelection,
  type OrgModelGuide,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { LEASE_MS } from "./DirectorDecide.ts";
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
        askPlanner: ({ text }) =>
          Ref.update(world, (w) => ({ ...w, planner: [...w.planner, text] })).pipe(Effect.as(true)),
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

const seed = (title = "Draft replies", spec = "Never send.") =>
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
        maxAttempts: 2,
      },
      "owner",
    );
    return { store, itemId: itemId!, kernel: yield* DirectorKernel.DirectorKernel };
  });

const itemOf = (store: DirectorStore.DirectorStore["Service"], id: string) =>
  store.board.pipe(Effect.map((board) => board.items.find((item) => item.id === id)!));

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

        // Once the command ends and the run stays quiet, the usual stop applies.
        yield* Ref.update(world, (w) => ({ ...w, working: false }));
        yield* TestClock.adjust(LEASE_MS);
        yield* kernel.step({ type: "heartbeat" });
        yield* kernel.settle;
        assert.deepEqual((yield* Ref.get(world)).interrupted, ["run-1"]);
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
