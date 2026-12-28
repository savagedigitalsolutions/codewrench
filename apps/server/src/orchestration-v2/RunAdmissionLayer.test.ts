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
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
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
const GiB = 1024 * 1024 * 1024;

/** The real projection store and event sink over an in-memory database. */
const admissionLayer = (
  maxConcurrentRuns: number | null,
  memoryUsed = 0.4,
  swapUsed?: number,
  totalMemoryBytes = 1000,
  providerInstances?: Readonly<Record<string, ProviderInstanceConfig>>,
  memoryPressureSomeAvg60?: number,
) =>
  RunAdmission.layer.pipe(
    Layer.provideMerge(OrchestrationV2EventSinkLayerLive),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(
      ServerSettings.layerTest({
        maxConcurrentRuns,
        ...(providerInstances === undefined
          ? {}
          : { providerInstances: providerInstances as never }),
      }),
    ),
    Layer.provide(
      Layer.succeed(HostResources.HostResources)({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 4,
          availableMemoryBytes: Math.round((1 - memoryUsed) * totalMemoryBytes),
          totalMemoryBytes,
          ...(swapUsed === undefined
            ? {}
            : {
                availableSwapBytes: Math.round((1 - swapUsed) * 1000),
                totalSwapBytes: 1000,
              }),
          ...(memoryPressureSomeAvg60 === undefined ? {} : { memoryPressureSomeAvg60 }),
        }),
      }),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

const threadIdOf = (name: string) =>
  ThreadId.make(name.startsWith("director-planner:") ? name : `thread:${name}`);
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

it.effect("holds a second run on high host swap even when maxConcurrentRuns is null", () =>
  Effect.gen(function* () {
    yield* setup(["first", "second"]);
    yield* putRun("first", "running");
    yield* putRun("second", "starting");
    const decision = yield* check("second");
    assert.deepEqual(decision, {
      admit: false,
      kind: "memory",
      reason: "Waiting for swap to free up (88% in use)",
    });
    assert.equal(
      (yield* readRun("second")).admissionHoldReason,
      "Waiting for swap to free up (88% in use)",
    );
  }).pipe(Effect.provide(admissionLayer(null, 0.4, 0.88))),
);

it.effect(
  "admits a second run with stale high swap below 95% when host RAM headroom is healthy",
  () =>
    Effect.gen(function* () {
      yield* setup(["first", "second"]);
      yield* putRun("first", "running");
      yield* putRun("second", "starting");
      const decision = yield* check("second");
      assert.deepEqual(decision, { admit: true });
      assert.equal((yield* readRun("second")).admissionHoldReason, undefined);
    }).pipe(Effect.provide(admissionLayer(null, 0.4, 0.88, 128 * GiB))),
);

it.effect(
  "holds a second run at the 95% swap hard cap even when host RAM headroom is healthy",
  () =>
    Effect.gen(function* () {
      yield* setup(["first", "second"]);
      yield* putRun("first", "running");
      yield* putRun("second", "starting");
      const decision = yield* check("second");
      assert.deepEqual(decision, {
        admit: false,
        kind: "memory",
        reason: "Waiting for swap to free up (95% in use)",
      });
    }).pipe(Effect.provide(admissionLayer(null, 0.4, 0.95, 128 * GiB))),
);

it.effect(
  "admits a second run at 98% swap when 80 GiB RAM is available and memory pressure is low",
  () =>
    Effect.gen(function* () {
      yield* setup(["first", "second"]);
      yield* putRun("first", "running");
      yield* putRun("second", "starting");
      const decision = yield* check("second");
      assert.deepEqual(decision, { admit: true });
      assert.equal((yield* readRun("second")).admissionHoldReason, undefined);
    }).pipe(Effect.provide(admissionLayer(null, 0.56, 0.98, 184 * GiB, undefined, 1.2))),
);

it.effect(
  "holds a second run at 98% swap when available RAM is low even if memory pressure is low",
  () =>
    Effect.gen(function* () {
      yield* setup(["first", "second"]);
      yield* putRun("first", "running");
      yield* putRun("second", "starting");
      const decision = yield* check("second");
      assert.deepEqual(decision, {
        admit: false,
        kind: "memory",
        reason: "Waiting for swap to free up (98% in use)",
      });
    }).pipe(Effect.provide(admissionLayer(null, 0.5, 0.98, 16 * GiB, undefined, 1.2))),
);

it.effect("holds a second run on high host memory even when maxConcurrentRuns is null", () =>
  Effect.gen(function* () {
    yield* setup(["first", "second"]);
    yield* putRun("first", "running");
    yield* putRun("second", "starting");
    const decision = yield* check("second");
    assert.deepEqual(decision, {
      admit: false,
      kind: "memory",
      reason: "Waiting for memory to free up (92% in use)",
    });
  }).pipe(Effect.provide(admissionLayer(null, 0.92, 0.2))),
);

it.effect(
  "at 16 slots a schedule in a user thread cannot consume planning, audit or owner reserves",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      for (let n = 0; n < 12; n++) {
        yield* putThread("scheduled" + n);
        yield* putRun("scheduled" + n, "running", {
          userMessageId: MessageId.make("scheduled-task-message:batch:" + n),
        });
      }
      yield* putThread("extra");
      yield* putRun("extra", "starting", {
        userMessageId: MessageId.make("scheduled-task-message:extra:1"),
      });
      assert.isFalse((yield* check("extra")).admit);
      for (const name of ["director-planner:test", "audit", "owner1", "owner2", "owner3"]) {
        yield* putThread(name, name.startsWith("director-") ? "agent" : "user");
        yield* putRun(
          name,
          "starting",
          name === "audit"
            ? {
                userMessageId: MessageId.make(
                  "scheduled-task-message:agent-goal:org:system-auditor:1:wake",
                ),
              }
            : {},
        );
        assert.equal((yield* check(name)).admit, name !== "owner3");
      }
    }).pipe(Effect.provide(admissionLayer(16))),
);

const delegate = (parent: string, child: string, parentRun: string | null = parent) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
      VALUES (${child}, ${threadIdOf(parent)}, ${parentRun === null ? null : runIdOf(parentRun)},
        'root', 'codex', ${threadIdOf(child)}, 'app_owned', 'running', ${DateTime.formatIso(at())}, '{}')`;
  });

it.effect("only the current parent's child can borrow its slot and siblings still wait", () =>
  Effect.gen(function* () {
    yield* setup(["parent", "first", "second"]);
    yield* putRun("parent", "running");
    yield* putRun("first", "starting");
    yield* delegate("parent", "first");
    assert.isTrue((yield* check("first")).admit);
    yield* putRun("first", "running");
    yield* putRun("second", "starting");
    yield* delegate("parent", "second");
    assert.isFalse((yield* check("second")).admit);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect.each(["previous", "unknown", null])(
  "a delegation with parent run %s cannot borrow the next run's slot",
  (parentRun) =>
    Effect.gen(function* () {
      yield* setup(["parent", "child"]);
      yield* putRun("previous", "completed", { threadId: threadIdOf("parent") });
      yield* putRun("parent", "running", { ordinal: 2 });
      yield* putRun("child", "starting");
      yield* delegate("parent", "child", parentRun);
      assert.isFalse((yield* check("child")).admit);
    }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect(
  "a surviving child and the next run in the parent thread both count for unrelated work",
  () =>
    Effect.gen(function* () {
      yield* setup(["parent", "child", "extra"]);
      yield* putRun("previous", "completed", { threadId: threadIdOf("parent") });
      yield* putRun("parent", "running", { ordinal: 2 });
      yield* putRun("child", "running");
      yield* delegate("parent", "child", "previous");
      yield* putRun("extra", "starting");
      assert.isFalse((yield* check("extra")).admit);
    }).pipe(Effect.provide(admissionLayer(2))),
);

it.effect.each([true, false])(
  "nested delegation respects owner reservations at saturation (scheduled = %s)",
  (scheduled) =>
    Effect.gen(function* () {
      yield* setup(["parent"]);
      for (let n = 0; n < 12; n++) {
        yield* putThread("busy" + n, "agent");
        yield* putRun("busy" + n, "running");
      }
      yield* putRun(
        "parent",
        "running",
        scheduled ? { userMessageId: MessageId.make("scheduled-task-message:batch:1") } : {},
      );
      yield* putThread("child", "agent");
      yield* putRun("child", "running");
      yield* delegate("parent", "child");
      yield* putThread("grandchild", "agent");
      yield* putRun("grandchild", "starting");
      yield* delegate("child", "grandchild");
      assert.equal((yield* check("grandchild")).admit, !scheduled);
    }).pipe(Effect.provide(admissionLayer(16))),
);

it.effect("native, finished and cyclic delegations cannot release capacity", () =>
  Effect.gen(function* () {
    yield* setup(["parent", "middle", "child"]);
    yield* putRun("parent", "running");
    yield* putRun("middle", "running");
    yield* putRun("child", "starting");
    yield* delegate("parent", "middle");
    yield* delegate("middle", "child");
    yield* delegate("middle", "parent");
    assert.isFalse((yield* check("child")).admit);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET origin = 'provider_native' WHERE subagent_id = 'child'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = 'parent'`;
    assert.isFalse((yield* check("child")).admit);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET origin = 'app_owned', status = 'completed' WHERE subagent_id = 'child'`;
    assert.isFalse((yield* check("child")).admit);
  }).pipe(Effect.provide(admissionLayer(2))),
);

it.effect(
  "a delegated background job can start at 16 occupied slots with all reservations in use",
  () =>
    Effect.gen(function* () {
      yield* setup(["owner1", "owner2", "audit", "director-planner:test"]);
      for (const name of ["owner1", "owner2", "director-planner:test"])
        yield* putRun(name, "running");
      yield* putRun("audit", "running", {
        userMessageId: MessageId.make(
          "scheduled-task-message:agent-goal:org:system-auditor:1:wake",
        ),
      });
      for (let n = 0; n < 12; n++) {
        yield* putThread("busy" + n, "agent");
        yield* putRun("busy" + n, "running");
      }
      yield* putThread("child", "agent");
      yield* putRun("child", "starting");
      yield* delegate("busy0", "child");
      assert.isTrue((yield* check("child")).admit);
    }).pipe(Effect.provide(admissionLayer(16))),
);

it.effect.each([
  { cap: 1, memory: 0.95, swap: 0, resource: "memory" },
  { cap: null, memory: 0.95, swap: 0, resource: "memory" },
  { cap: 1, memory: 0.4, swap: 0.95, resource: "swap" },
  { cap: null, memory: 0.4, swap: 0.95, resource: "swap" },
])("delegation preserves $resource backpressure with cap $cap", ({ cap, memory, swap, resource }) =>
  Effect.gen(function* () {
    yield* setup(["parent", "child"]);
    yield* putRun("parent", "running");
    yield* putRun("child", "starting");
    yield* delegate("parent", "child");
    const decision = yield* check("child");
    assert.isFalse(decision.admit);
    if (!decision.admit) {
      assert.equal(decision.kind, "memory");
      assert.include(decision.reason, resource);
    }
  }).pipe(Effect.provide(admissionLayer(cap, memory, swap, 128 * GiB))),
);

const putMessage = (
  name: string,
  source: "web" | "mobile" | "mcp" | "server",
  actor: "agent" | "user" = "user",
  id = MessageId.make("message:" + name),
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply({
      id: EventId.make("event:message:" + name),
      type: "message.updated",
      threadId: threadIdOf(name),
      occurredAt: at(),
      payload: {
        id,
        threadId: threadIdOf(name),
        runId: runIdOf(name),
        nodeId: null,
        role: "user",
        createdBy: actor,
        creationSource: source,
        text: "Check the result.",
        attachments: [],
        streaming: false,
        createdAt: at(),
        updatedAt: at(),
      },
    });
  });

it.effect.each(["mobile", "server"] as const)(
  "a delegated child inherits the priority of its parent's %s request",
  (source) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      for (const name of ["one", "two", "three"]) {
        yield* putThread(name, "agent");
        yield* putRun(name, "running");
      }
      yield* putThread("parent", "agent");
      yield* putMessage("parent", source);
      yield* putRun("parent", "running");
      yield* putThread("child", "agent");
      yield* putRun("child", "starting");
      yield* delegate("parent", "child");
      assert.equal((yield* check("child")).admit, source === "mobile");
    }).pipe(Effect.provide(admissionLayer(4))),
);

it.effect.each(["mobile", "web"] as const)(
  "prioritizes a direct %s correction to an agent session without raising the cap",
  (source) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      for (const name of ["one", "two", "three"]) {
        yield* putThread(name, "agent");
        yield* putRun(name, "running");
      }
      for (const name of ["wake", "automation", "manual", "next"]) {
        const manual = name === "manual" || name === "next";
        yield* putThread(name, manual ? "agent" : "user");
        yield* putMessage(
          name,
          manual ? source : name === "wake" ? "mcp" : "server",
          name === "wake" ? "agent" : "user",
        );
        yield* putRun(name, "starting");
        const decision = yield* check(name);
        assert.equal(decision.admit, name === "manual");
        if (!decision.admit) assert.equal(decision.retryMs, name === "next" ? 2000 : undefined);
      }
      yield* putRun("one", "completed", { completedAt: at() });
      yield* TestClock.adjust(2000);
      assert.isTrue((yield* check("next")).admit);
    }).pipe(Effect.provide(admissionLayer(4))),
);

it.effect("treats a user's answer routed by the server as interactive", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* putThread("busy", "agent");
    yield* putRun("busy", "running");
    yield* putThread("question", "agent");
    const userMessageId = MessageId.make("async-answer:pending");
    yield* putMessage("question", "server", "user", userMessageId);
    yield* putRun("question", "starting", { userMessageId });
    const decision = yield* check("question");
    assert.isFalse(decision.admit);
    if (!decision.admit) assert.equal(decision.retryMs, 2000);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect("a newer retry cannot take an older direct request's last slot", () =>
  Effect.gen(function* () {
    yield* setup(["busy", "older", "newer"]);
    yield* putRun("busy", "running");
    for (const name of ["newer", "older"]) {
      yield* putMessage(name, name === "older" ? "mobile" : "web");
      yield* putRun(name, "starting", { requestedAt: at(name === "older" ? -1000 : 0) });
      assert.isFalse((yield* check(name)).admit);
    }
    yield* putRun("busy", "completed");
    const retry = yield* check("newer");
    assert.isFalse(retry.admit);
    if (!retry.admit) assert.equal(retry.retryMs, 2000);
    assert.isTrue((yield* check("older")).admit);
    assert.isFalse((yield* check("newer")).admit);
    yield* putRun("older", "completed");
    assert.isTrue((yield* check("newer")).admit);
  }).pipe(Effect.provide(admissionLayer(1))),
);

it.effect.each(["cancelled", "expired", "spare"] as const)(
  "an older wait does not block available capacity (%s)",
  (scenario) =>
    Effect.gen(function* () {
      yield* setup(["busy", "older", "newer", "extra"]);
      yield* putRun("busy", "running");
      yield* putRun("extra", "running");
      yield* putMessage("older", "web");
      yield* putRun("older", "starting", { requestedAt: at(-1000) });
      assert.isFalse((yield* check("older")).admit);
      yield* putRun("busy", "completed");
      if (scenario === "cancelled") yield* putRun("older", "cancelled");
      if (scenario === "expired") yield* TestClock.adjust(46_000);
      if (scenario === "spare") yield* putRun("extra", "completed");
      yield* putMessage("newer", "mobile");
      yield* putRun("newer", "starting");
      assert.isTrue((yield* check("newer")).admit);
    }).pipe(Effect.provide(admissionLayer(2))),
);

it.effect(
  "caps concurrent runs on a local provider instance without blocking cloud providers",
  () => {
    const localId = ProviderInstanceId.make("local");
    const cloudId = ProviderInstanceId.make("claude-2");
    return Effect.gen(function* () {
      yield* setup(["bg1", "bg2", "bg3", "bg4", "bg5", "owner1", "cloud1"]);
      for (const name of ["bg1", "bg2", "bg3", "bg4"]) {
        yield* putRun(name, "running", {
          providerInstanceId: localId,
          modelSelection: { instanceId: localId, model: "qwen4-35b-a3b" },
          userMessageId: MessageId.make(`scheduled-task-message:${name}`),
        });
      }
      // 5th background run on local is held (4/6 running, 2 reserved for interactive work).
      yield* putRun("bg5", "starting", {
        providerInstanceId: localId,
        modelSelection: { instanceId: localId, model: "qwen4-35b-a3b" },
        userMessageId: MessageId.make("scheduled-task-message:bg5"),
      });
      const bgDecision = yield* check("bg5");
      assert.isFalse(bgDecision.admit);

      // Interactive owner run on local is admitted into the reserved slot.
      yield* putMessage("owner1", "web");
      yield* putRun("owner1", "starting", {
        providerInstanceId: localId,
        modelSelection: { instanceId: localId, model: "qwen4-35b-a3b" },
      });
      assert.isTrue((yield* check("owner1")).admit);

      // Cloud provider run is completely unaffected by the local provider cap.
      yield* putRun("cloud1", "starting", {
        providerInstanceId: cloudId,
        modelSelection: { instanceId: cloudId, model: "claude-opus-4-7" },
        userMessageId: MessageId.make("scheduled-task-message:cloud1"),
      });
      assert.isTrue((yield* check("cloud1")).admit);
    }).pipe(
      Effect.provide(
        admissionLayer(24, 0.4, undefined, 1000, {
          [localId]: {
            driver: "claudeAgent" as never,
            displayName: "Local (Qwen4)",
            maxConcurrentRuns: 6,
            environment: [
              {
                name: "ANTHROPIC_BASE_URL" as never,
                value: "http://127.0.0.1:4017",
                sensitive: false,
              },
            ],
          },
          [cloudId]: {
            driver: "claudeAgent" as never,
            displayName: "Claude 2",
          },
        }),
      ),
    );
  },
);
