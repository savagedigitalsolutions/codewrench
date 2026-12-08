import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import { OrchestrationV2EventSinkLayerLive } from "./runtimeLayer.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW + offsetMs);
const instanceId = ProviderInstanceId.make("codex");

/** The real projection store and event sink over an in-memory database. */
const admissionLayer = (maxConcurrentRuns: number | null, memoryUsed = 0.4) =>
  RunAdmission.layer.pipe(
    Layer.provideMerge(OrchestrationV2EventSinkLayerLive),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(ServerSettings.layerTest({ maxConcurrentRuns })),
    Layer.provide(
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
    Layer.provideMerge(SqlitePersistenceMemory),
  );

const threadIdOf = (name: string) => ThreadId.make(`thread:${name}`);
const runIdOf = (name: string) => RunId.make(`run:${name}`);

const putThread = (name: string, createdBy: OrchestrationV2AppThread["createdBy"] = "user") =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const id = threadIdOf(name);
    yield* store.apply({
      id: EventId.make(`event:thread:${name}`),
      type: "thread.created",
      threadId: id,
      occurredAt: at(),
      payload: {
        id,
        projectId: ProjectId.make("project:admission"),
        title: name,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: null,
        createdBy,
        creationSource: "web",
        createdAt: at(),
        updatedAt: at(),
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
  });

let eventCounter = 0;
/** One thread with one run in the given status. */
const putRun = (
  name: string,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const run: OrchestrationV2Run = {
      id: runIdOf(name),
      threadId: threadIdOf(name),
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${name}`),
      rootNodeId: null,
      activeAttemptId: RunAttemptId.make(`attempt:${name}`),
      status,
      requestedAt: at(),
      startedAt: at(),
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    };
    yield* store.apply({
      id: EventId.make(`event:run:${name}:${eventCounter++}`),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: at(),
      payload: run,
    });
    return run;
  });

const readRun = (name: string) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const records = yield* store.getThreadRecords(threadIdOf(name), ["runs"]);
    return records.runs[0]!;
  });

/** The hold reason as both ways of building a thread's sidebar row report it. */
const shownReasons = (name: string) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const single = yield* store.getThreadShell(threadIdOf(name));
    const snapshot = yield* store.getShellSnapshot();
    const listed = snapshot.threads.find((thread) => thread.id === threadIdOf(name));
    return [single?.activityRunHoldReason ?? null, listed?.activityRunHoldReason ?? null];
  });

const check = (name: string) =>
  Effect.gen(function* () {
    const admission = yield* RunAdmission.RunAdmission;
    return yield* admission.check({ threadId: threadIdOf(name), runId: runIdOf(name) });
  });

const setup = (names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    for (const name of names) yield* putThread(name);
  });

it.effect("a held run shows why it waits, and stops showing it once it is let through", () =>
  Effect.gen(function* () {
    yield* setup(["busy", "held"]);
    yield* putRun("busy", "running");
    yield* putRun("held", "starting");

    const first = yield* check("held");
    assert.deepEqual(first, {
      admit: false,
      kind: "slots",
      reason: "Waiting for a free slot (1 running)",
    });
    assert.equal(
      (yield* readRun("held")).admissionHoldReason,
      "Waiting for a free slot (1 running)",
    );
    assert.deepEqual(yield* shownReasons("held"), [
      "Waiting for a free slot (1 running)",
      "Waiting for a free slot (1 running)",
    ]);
    // The run that is working shows nothing.
    assert.deepEqual(yield* shownReasons("busy"), [null, null]);

    yield* putRun("busy", "completed", { completedAt: at() });
    yield* TestClock.adjust(RunAdmission.RUN_ADMISSION_RETRY_MS);
    assert.deepEqual(yield* check("held"), { admit: true });
    const admitted = yield* readRun("held");
    assert.equal(admitted.status, "starting");
    assert.equal(admitted.admissionHoldReason, undefined);
    assert.deepEqual(yield* shownReasons("held"), [null, null]);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("a run cancelled while held, as a restart or the owner does, shows no reason", () =>
  Effect.gen(function* () {
    yield* setup(["busy", "held"]);
    yield* putRun("busy", "running");
    yield* putRun("held", "starting");
    yield* check("held");
    const held = yield* readRun("held");
    assert.isString(held.admissionHoldReason);

    // Restart recovery and a cancel both rewrite the run as it stands, reason included.
    yield* putRun("held", "cancelled", { ...held, status: "cancelled", completedAt: at() });
    assert.deepEqual(yield* shownReasons("held"), [null, null]);

    // The next run in the same thread starts clean.
    yield* putRun("busy", "completed", { completedAt: at() });
    yield* putRun("held", "starting", {
      id: RunId.make("run:held:2"),
      ordinal: 2,
      userMessageId: MessageId.make("message:held:2"),
      activeAttemptId: RunAttemptId.make("attempt:held:2"),
    });
    assert.deepEqual(yield* shownReasons("held"), [null, null]);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("a reason is never written onto a run that is no longer starting", () =>
  Effect.gen(function* () {
    yield* setup(["busy", "gone"]);
    yield* putRun("busy", "running");
    yield* putRun("gone", "cancelled", { completedAt: at() });
    // A stray late check for a cancelled run is told to wait but leaves the run alone.
    assert.isFalse((yield* check("gone")).admit);
    const run = yield* readRun("gone");
    assert.equal(run.status, "cancelled");
    assert.equal(run.admissionHoldReason, undefined);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("held runs do not take slots from each other", () =>
  Effect.gen(function* () {
    yield* setup(["busy", "first", "second"]);
    yield* putRun("busy", "running");
    yield* putRun("first", "starting");
    yield* putRun("second", "starting");
    assert.isFalse((yield* check("first")).admit);
    const second = yield* check("second");
    // Still one running, not two: the held run is not counted.
    assert.deepEqual(second, {
      admit: false,
      kind: "slots",
      reason: "Waiting for a free slot (1 running)",
    });
    yield* putRun("busy", "completed", { completedAt: at() });
    assert.deepEqual(yield* check("first"), { admit: true });
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("a run waiting for the owner's answer does not take a slot", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* setup(["asking", "next"]);
    yield* putRun("asking", "running");
    yield* putRun("next", "starting");
    assert.isFalse((yield* check("next")).admit);

    yield* store.apply({
      id: EventId.make("event:request:asking"),
      type: "runtime-request.updated",
      threadId: threadIdOf("asking"),
      occurredAt: at(),
      payload: {
        id: RuntimeRequestId.make("request:asking"),
        nodeId: NodeId.make("node:asking"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at(),
        resolvedAt: null,
      },
    });
    assert.deepEqual(yield* check("next"), { admit: true });
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("a run quiet for longer than the limit stops taking a slot; a busy one keeps it", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* setup(["old", "next"]);
    const longAgo = at(-RunAdmission.STUCK_RUN_QUIET_MS - 60_000);
    yield* putRun("old", "running", { requestedAt: longAgo, startedAt: longAgo });
    yield* putRun("next", "starting");
    // Started long ago, but its conversation changed ten minutes ago: still working.
    yield* store.apply({
      id: EventId.make("event:item:old"),
      type: "turn-item.updated",
      threadId: threadIdOf("old"),
      occurredAt: at(-600_000),
      payload: {
        id: TurnItemId.make("item:old"),
        threadId: threadIdOf("old"),
        runId: runIdOf("old"),
        nodeId: NodeId.make("node:old"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: at(-600_000),
        completedAt: null,
        updatedAt: at(-600_000),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("request:old"),
        questions: [],
      },
    });
    assert.isFalse((yield* check("next")).admit);

    // Two more hours of nothing: the slot is given up. The old run itself is left alone.
    yield* TestClock.adjust(RunAdmission.STUCK_RUN_QUIET_MS);
    assert.deepEqual(yield* check("next"), { admit: true });
    assert.equal((yield* readRun("old")).status, "running");
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("a run held for hours and then let through is not mistaken for a stuck one", () =>
  Effect.gen(function* () {
    yield* setup(["busy", "patient", "next"]);
    yield* putRun("busy", "running");
    yield* putRun("patient", "starting");
    assert.isFalse((yield* check("patient")).admit);
    yield* TestClock.adjust(RunAdmission.STUCK_RUN_QUIET_MS + 60_000);
    yield* putRun("busy", "completed", { completedAt: at() });
    assert.deepEqual(yield* check("patient"), { admit: true });
    // It begins running with its original, hours-old start time.
    yield* putRun("patient", "running", yield* readRun("patient"));
    yield* putRun("next", "starting", { requestedAt: at(RunAdmission.STUCK_RUN_QUIET_MS) });
    assert.isFalse((yield* check("next")).admit);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("switching the cap off lets a held run through and takes its reason down", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* setup(["busy", "held"]);
    yield* putRun("busy", "running");
    yield* putRun("held", "starting");
    assert.isFalse((yield* check("held")).admit);
    yield* settings.updateSettings({ maxConcurrentRuns: null });
    assert.deepEqual(yield* check("held"), { admit: true });
    assert.equal((yield* readRun("held")).admissionHoldReason, undefined);
    assert.deepEqual(yield* shownReasons("held"), [null, null]);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("the shown reason follows a change of kind at once and of numbers once a minute", () =>
  Effect.gen(function* () {
    yield* setup(["a", "b", "held"]);
    yield* putRun("a", "running");
    yield* putRun("held", "starting");
    yield* check("held");
    yield* putRun("b", "running");
    yield* TestClock.adjust(RunAdmission.RUN_ADMISSION_RETRY_MS);
    assert.equal((yield* check("held")).admit, false);
    // Only the number changed, 15 seconds on: what is shown stays as it was.
    assert.equal(
      (yield* readRun("held")).admissionHoldReason,
      "Waiting for a free slot (1 running)",
    );
    yield* TestClock.adjust(60_000);
    yield* check("held");
    assert.equal(
      (yield* readRun("held")).admissionHoldReason,
      "Waiting for a free slot (2 running)",
    );
  }).pipe(Effect.provide(admissionLayer(1))),
);
