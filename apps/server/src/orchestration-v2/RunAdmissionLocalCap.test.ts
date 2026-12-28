import { assert, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunAdmission from "./RunAdmission.ts";
import { OrchestrationV2EventSinkLayerLive } from "./runtimeLayer.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW + offsetMs);
const localId = ProviderInstanceId.make("local");
const cloudId = ProviderInstanceId.make("claude-2");

const defaultLocalProviders: Readonly<Record<string, ProviderInstanceConfig>> = {
  [localId]: {
    driver: "claudeAgent" as never,
    displayName: "Local (Qwen4)",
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
};

const admissionLayer = (
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> = defaultLocalProviders,
  maxConcurrentRuns = 24,
) =>
  RunAdmission.layer.pipe(
    Layer.provideMerge(OrchestrationV2EventSinkLayerLive),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(
      ServerSettings.layerTest({
        maxConcurrentRuns,
        providerInstances: providerInstances as never,
      }),
    ),
    Layer.provide(
      Layer.succeed(HostResources.HostResources)({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 8,
          availableMemoryBytes: 600,
          totalMemoryBytes: 1000,
        }),
      }),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

const threadIdOf = (name: string) =>
  ThreadId.make(name.startsWith("agent:") ? name : `thread:${name}`);
const runIdOf = (name: string) => RunId.make(`run:${name}`);

const putThread = (
  name: string,
  options: {
    readonly createdBy?: OrchestrationV2AppThread["createdBy"];
    readonly parentThreadId?: ThreadId | null;
    readonly relationshipToParent?: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
    readonly providerInstanceId?: ProviderInstanceId;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const id = threadIdOf(name);
    const parentThreadId = options.parentThreadId ?? null;
    yield* store.apply({
      id: EventId.make(`event:thread:${name}`),
      type: "thread.created",
      threadId: id,
      occurredAt: at(),
      payload: {
        id,
        projectId: ProjectId.make("project:local-cap"),
        title: name,
        providerInstanceId: options.providerInstanceId ?? localId,
        modelSelection: {
          instanceId: options.providerInstanceId ?? localId,
          model: "qwen4-35b-a3b",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId,
          relationshipToParent:
            options.relationshipToParent ?? (parentThreadId ? "subagent" : null),
          rootThreadId: parentThreadId ?? id,
        },
        forkedFrom: null,
        createdBy: options.createdBy ?? "agent",
        creationSource: options.createdBy === "user" ? "web" : "server",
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
const putRun = (
  name: string,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const instance = overrides.providerInstanceId ?? localId;
    const run: OrchestrationV2Run = {
      id: runIdOf(name),
      threadId: threadIdOf(name),
      ordinal: 1,
      providerInstanceId: instance,
      modelSelection: { instanceId: instance, model: "qwen4-35b-a3b" },
      providerThreadId: null,
      userMessageId: MessageId.make(`scheduled-task-message:${name}`),
      rootNodeId: null,
      activeAttemptId: RunAttemptId.make(`attempt:${name}`),
      status,
      requestedAt: at(),
      startedAt: at(),
      completedAt: status === "completed" || status === "failed" ? at() : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    };
    yield* store.apply({
      id: EventId.make(`event:run:${name}:${++eventCounter}`),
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

const putUserMessage = (name: string) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const id = MessageId.make(`message:${name}`);
    yield* store.apply({
      id: EventId.make(`event:msg:${name}:${++eventCounter}`),
      type: "message.updated",
      threadId: threadIdOf(name),
      runId: runIdOf(name),
      occurredAt: at(),
      payload: {
        id,
        threadId: threadIdOf(name),
        runId: runIdOf(name),
        nodeId: null,
        role: "user",
        text: "hello",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(),
        updatedAt: at(),
      },
    });
    return id;
  });

const delegate = (parent: string, child: string, status = "running") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
      VALUES (${child}, ${threadIdOf(parent)}, ${runIdOf(parent)},
        'root', 'claudeAgent', ${threadIdOf(child)}, 'app_owned', ${status}, ${DateTime.formatIso(at())}, '{}')`;
  });

const check = (name: string) =>
  Effect.gen(function* () {
    const admission = yield* RunAdmission.RunAdmission;
    return yield* admission.check({ threadId: threadIdOf(name), runId: runIdOf(name) });
  });

it("defaults local provider concurrent turn cap to 4", () => {
  expect(RunAdmission.DEFAULT_LOCAL_PROVIDER_MAX_CONCURRENT_RUNS).toBe(4);
  expect(RunAdmission.resolveProviderMaxConcurrentRuns(localId, defaultLocalProviders)).toBe(4);
  expect(RunAdmission.resolveProviderMaxConcurrentRuns(cloudId, defaultLocalProviders)).toBeNull();
});

it.effect(
  "admits 3 background + 1 owner local turns (4/4), holds the 5th waiter with a clear reason, and starts it when one ends",
  () =>
    Effect.gen(function* () {
      for (const name of ["r1", "r2", "r3", "r5"]) {
        yield* putThread(name);
      }
      yield* putThread("r4", { createdBy: "user" });
      for (const name of ["r1", "r2", "r3"]) {
        yield* putRun(name, "running");
      }
      // Owner claims the 4th (reserved) local slot.
      const ownerMsg = yield* putUserMessage("r4");
      yield* putRun("r4", "starting", { userMessageId: ownerMsg });
      assert.isTrue((yield* check("r4")).admit);
      yield* putRun("r4", "running", { userMessageId: ownerMsg });

      // 5th local turn waits with a clear reason; it does not fail.
      yield* putRun("r5", "starting");
      const held = yield* check("r5");
      assert.isFalse(held.admit);
      if (!held.admit) {
        assert.isTrue(held.reason.includes("Local (Qwen4)"));
        assert.isTrue(held.reason.includes("4/4"));
      }

      // Once one background run finishes while the owner occupies slot 4, the 5th waiter starts.
      yield* putRun("r1", "completed");
      assert.isTrue((yield* check("r5")).admit);
    }).pipe(Effect.provide(admissionLayer())),
);

it.effect(
  "puts owner runs first, then Finance and Admin ahead of other background runs, and keeps Finance local-only",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const name of ["bg1", "bg2", "bg3", "bg4", "bg5", "ownerWait", "finItem"]) {
        yield* putThread(name, { createdBy: name === "ownerWait" ? "user" : "agent" });
      }
      // Link finItem to the Finance and Admin lane via director_items.
      yield* sql`
        INSERT INTO director_items (id, title, spec, state, priority, origin, lane_agent_id, thread_id, created_at, updated_at)
        VALUES ('item:fin-1', 'Monthly close check', 'Verify books', 'running', 'normal', 'owner', 'org:finance-admin', ${threadIdOf("finItem")}, '2026-12-21T12:00:00.000Z', '2026-12-21T12:00:00.000Z')
      `;

      for (const name of ["bg1", "bg2", "bg3", "bg4"]) {
        yield* putRun(name, "running");
      }

      // Earlier background and owner runs are waiting, then Finance arrives last.
      yield* putRun("bg5", "starting", { requestedAt: at(-3000) });
      assert.isFalse((yield* check("bg5")).admit);
      const ownerMsgId = yield* putUserMessage("ownerWait");
      yield* putRun("ownerWait", "starting", {
        userMessageId: ownerMsgId,
        requestedAt: at(-2000),
      });
      assert.isFalse((yield* check("ownerWait")).admit);
      yield* putRun("finItem", "starting", { requestedAt: at(-1000) });

      // All three wait at 4/4, and Finance remains on local (never moved to cloud).
      const finHeld = yield* check("finItem");
      assert.isFalse(finHeld.admit);
      const finRunBefore = yield* readRun("finItem");
      assert.equal(finRunBefore.providerInstanceId, localId);
      assert.equal(finRunBefore.modelSelection.instanceId, localId);
      assert.notEqual(finRunBefore.status, "failed");

      // First freed slot (3/4): owner goes ahead of both Finance and background.
      yield* putRun("bg1", "completed");
      assert.isFalse((yield* check("finItem")).admit);
      assert.isFalse((yield* check("bg5")).admit);
      assert.isTrue((yield* check("ownerWait")).admit);
      yield* putRun("ownerWait", "running", { userMessageId: ownerMsgId });

      // Next freed slot (owner holds slot 4, 2 bg running -> 3/4): Finance goes ahead of bg5!
      yield* putRun("bg2", "completed");
      const bgDecision = yield* check("bg5");
      assert.isFalse(bgDecision.admit);
      if (!bgDecision.admit) {
        assert.isTrue(bgDecision.reason.includes("Finance and Admin"));
      }
      assert.isTrue((yield* check("finItem")).admit);

      // Finance run still points strictly at local.
      const finRunAfter = yield* readRun("finItem");
      assert.equal(finRunAfter.providerInstanceId, localId);
      assert.equal(finRunAfter.modelSelection.instanceId, localId);
    }).pipe(Effect.provide(admissionLayer())),
);

it.effect(
  "does not deadlock when a local parent turn waits on its active subagent child at 4/4, while requiring an active subagent row",
  () =>
    Effect.gen(function* () {
      for (const name of [
        "parentSub",
        "parentLineage",
        "other1",
        "other2",
        "bgWait",
        "agent:org:finance-admin",
      ]) {
        yield* putThread(name);
      }
      yield* putThread("childSub", {
        parentThreadId: threadIdOf("parentSub"),
        relationshipToParent: "subagent",
      });
      yield* putThread("childLineage", {
        parentThreadId: threadIdOf("parentLineage"),
        relationshipToParent: "subagent",
      });

      // Record active subagent link for parentSub -> childSub only; parentLineage -> childLineage has no active subagent row.
      yield* delegate("parentSub", "childSub");

      // All 4 local slots are occupied, plus waiting background and Finance runs.
      for (const name of ["parentSub", "parentLineage", "other1", "other2"]) {
        yield* putRun(name, "running");
      }
      yield* putRun("bgWait", "starting", { requestedAt: at(-5000) });
      assert.isFalse((yield* check("bgWait")).admit);
      yield* putRun("agent:org:finance-admin", "starting", { requestedAt: at(-4000) });
      assert.isFalse((yield* check("agent:org:finance-admin")).admit);

      // Thread lineage alone without an active subagent row does NOT borrow a slot.
      yield* putRun("childLineage", "starting");
      assert.isFalse((yield* check("childLineage")).admit);

      // Child spawned via an active subagent row borrows the single extra provider slot (5/4).
      yield* putRun("childSub", "starting");
      assert.isTrue((yield* check("childSub")).admit);
      yield* putRun("childSub", "running");

      // A 2nd parallel child of parentSub cannot bypass the cap while childSub is already active.
      yield* putThread("childSub2", {
        parentThreadId: threadIdOf("parentSub"),
        relationshipToParent: "subagent",
      });
      yield* delegate("parentSub", "childSub2");
      yield* putRun("childSub2", "starting");
      assert.isFalse((yield* check("childSub2")).admit);

      // Unrelated 5th run is still held while all 4 slots are busy.
      assert.isFalse((yield* check("bgWait")).admit);
    }).pipe(Effect.provide(admissionLayer())),
);

it.effect(
  "Item 2: admits owner Qwen run when global cap is nearly full and four Finance runs are waiting",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Global cap 5 (1 slot reserved for owner), 4 cloud runs occupy global slots.
      for (const name of ["cloud1", "cloud2", "cloud3", "cloud4"]) {
        yield* putThread(name, { providerInstanceId: cloudId });
        yield* putRun(name, "running", { providerInstanceId: cloudId });
      }
      for (const name of ["fin1", "fin2", "fin3", "fin4"]) {
        yield* putThread(name);
        yield* sql`
          INSERT INTO director_items (id, title, spec, state, priority, origin, lane_agent_id, thread_id, created_at, updated_at)
          VALUES (${`item:${name}`}, 'Finance job', 'Check ledger', 'running', 'normal', 'owner', 'org:finance-admin', ${threadIdOf(name)}, '2026-12-21T12:00:00.000Z', '2026-12-21T12:00:00.000Z')
        `;
        yield* putRun(name, "starting");
        assert.isFalse((yield* check(name)).admit);
      }

      // Owner's Qwen run must start immediately, never starved by waiting Finance runs.
      yield* putThread("ownerQwen", { createdBy: "user" });
      const ownerMsgId = yield* putUserMessage("ownerQwen");
      yield* putRun("ownerQwen", "starting", { userMessageId: ownerMsgId });
      assert.isTrue((yield* check("ownerQwen")).admit);
    }).pipe(Effect.provide(admissionLayer(defaultLocalProviders, 5))),
);

it.effect(
  "Item 3: never deadlocks nested local children — three parents waiting on children with two grandchildren all finish",
  () =>
    Effect.gen(function* () {
      const childOf: Record<string, string | undefined> = {
        p1: "c1",
        p2: "c2",
        p3: "c3",
        c1: "gc1",
        c2: "gc2",
      };
      const allRuns = ["p1", "p2", "p3", "c1", "c2", "c3", "gc1", "gc2"] as const;
      const status = new Map<string, "starting" | "running" | "completed">();

      for (const parent of ["p1", "p2", "p3"]) {
        yield* putThread(parent);
        yield* putRun(parent, "running");
        status.set(parent, "running");
        const child = childOf[parent]!;
        yield* putThread(child, {
          parentThreadId: threadIdOf(parent),
          relationshipToParent: "subagent",
        });
        yield* delegate(parent, child);
        yield* putRun(child, "starting");
        assert.isTrue((yield* check(child)).admit, `${child} should be admitted`);
        yield* putRun(child, "running");
        status.set(child, "running");
      }

      for (const parent of ["c1", "c2"]) {
        const grandchild = childOf[parent]!;
        yield* putThread(grandchild, {
          parentThreadId: threadIdOf(parent),
          relationshipToParent: "subagent",
        });
        yield* delegate(parent, grandchild);
        yield* putRun(grandchild, "starting");
        status.set(grandchild, "starting");
      }

      // With cap 4 and three parents waiting on children, at least one grandchild is admitted immediately.
      const gc1Decision = yield* check("gc1");
      const gc2Decision = yield* check("gc2");
      assert.isTrue(
        gc1Decision.admit || gc2Decision.admit,
        "at least one grandchild must be admitted",
      );

      // Admit the grandchild that cleared admission; the other now sees 5 non-ancestor running runs (>= providerCap + 1) and waits.
      const admittedGc = gc1Decision.admit ? "gc1" : "gc2";
      const waitingGc = gc1Decision.admit ? "gc2" : "gc1";
      yield* putRun(admittedGc, "running");
      status.set(admittedGc, "running");
      assert.isFalse(
        (yield* check(waitingGc)).admit,
        `${waitingGc} should wait at 5 non-ancestor runs`,
      );

      // Completing the admitted grandchild frees a slot so the waiting grandchild is admitted without needing c3 to finish first.
      yield* putRun(admittedGc, "completed");
      status.set(admittedGc, "completed");
      assert.isTrue(
        (yield* check(waitingGc)).admit,
        `${waitingGc} should be admitted once ${admittedGc} finishes`,
      );

      // Simulate remaining progress where a run only finishes after its own child has finished.
      for (let step = 0; step < 32; step++) {
        if (allRuns.every((name) => status.get(name) === "completed")) break;
        let progressed = false;

        for (const name of allRuns) {
          if (status.get(name) !== "starting") continue;
          if ((yield* check(name)).admit) {
            yield* putRun(name, "running");
            status.set(name, "running");
            progressed = true;
          }
        }

        // Complete one leaf (a running run whose child, if any, is already completed).
        for (const name of allRuns) {
          if (status.get(name) !== "running") continue;
          const child = childOf[name];
          if (child === undefined || status.get(child) === "completed") {
            yield* putRun(name, "completed");
            status.set(name, "completed");
            progressed = true;
            break;
          }
        }

        assert.isTrue(progressed, `deadlock at step ${step}`);
      }

      for (const name of allRuns) {
        assert.equal(status.get(name), "completed", `${name} should finish`);
      }
    }).pipe(Effect.provide(admissionLayer())),
);

it.effect(
  "Item 4: does not let a thread waking on a schedule borrow its lineage parent slot during unrelated work",
  () =>
    Effect.gen(function* () {
      for (const name of ["parentUnrelated", "busy1", "busy2", "busy3"]) {
        yield* putThread(name);
        yield* putRun(name, "running");
      }
      yield* putThread("scheduledChild", {
        parentThreadId: threadIdOf("parentUnrelated"),
        relationshipToParent: "subagent",
      });
      // Previously completed subagent row (no active delegation), now waking on a schedule.
      yield* delegate("parentUnrelated", "scheduledChild", "completed");
      yield* putRun("scheduledChild", "starting");

      assert.isFalse((yield* check("scheduledChild")).admit);
    }).pipe(Effect.provide(admissionLayer())),
);

it.effect("Item 6: reserves one of four local slots for the owner", () =>
  Effect.gen(function* () {
    for (const name of ["bg1", "bg2", "bg3", "bg4"]) {
      yield* putThread(name);
    }
    for (const name of ["bg1", "bg2", "bg3"]) {
      yield* putRun(name, "running");
    }

    // 4th background run waits because 1 of 4 local slots is reserved for the owner.
    yield* putRun("bg4", "starting");
    const bgHeld = yield* check("bg4");
    assert.isFalse(bgHeld.admit);

    // Owner run claims the reserved 4th local slot.
    yield* putThread("ownerSlot4", { createdBy: "user" });
    const msgId = yield* putUserMessage("ownerSlot4");
    yield* putRun("ownerSlot4", "starting", { userMessageId: msgId });
    assert.isTrue((yield* check("ownerSlot4")).admit);
  }).pipe(Effect.provide(admissionLayer())),
);

it.effect("Item 9: does not give held Finance runs the 2-second interactive fast retry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const name of ["b1", "b2", "b3", "b4", "finSlowRetry"]) {
      yield* putThread(name);
    }
    yield* sql`
      INSERT INTO director_items (id, title, spec, state, priority, origin, lane_agent_id, thread_id, created_at, updated_at)
      VALUES ('item:fin-retry', 'Books', 'Check books', 'running', 'normal', 'owner', 'org:finance-admin', ${threadIdOf("finSlowRetry")}, '2026-12-21T12:00:00.000Z', '2026-12-21T12:00:00.000Z')
    `;
    for (const name of ["b1", "b2", "b3", "b4"]) {
      yield* putRun(name, "running");
    }

    yield* putRun("finSlowRetry", "starting");
    const held = yield* check("finSlowRetry");
    assert.isFalse(held.admit);
    if (!held.admit) {
      assert.isUndefined(held.retryMs);
    }
  }).pipe(Effect.provide(admissionLayer())),
);
