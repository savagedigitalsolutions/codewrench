import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DateTime from "effect/DateTime";
import { ThreadId, ProviderInstanceId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DirectorSessions from "./DirectorSessions.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, type WorkspaceAgent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { itemHardStop } from "./DirectorPolicy.ts";
import * as DirectorDispatch from "./DirectorDispatch.ts";
import * as DirectorScout from "./DirectorScout.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as Evidence from "./Evidence.ts";
import type { ScoutScheduleView, ScoutThreadView } from "./ScoutSources.ts";
import * as ScoutWorld from "./ScoutWorld.ts";
import { iso } from "./DirectorDecide.ts";

const T0 = Date.parse("2026-11-03T09:00:00.000Z");
const MINUTE = 60_000;

const director: WorkspaceAgent = {
  profile: {
    id: "director",
    name: "Director",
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
  updatedAt: "2026-11-03T00:00:00.000Z",
};

const failedTask = (id: string): ScoutScheduleView => ({
  id,
  title: `Nightly job ${id}`,
  enabled: true,
  lastRunStatus: "failed",
  lastRunAt: T0 - 60 * MINUTE,
  lastRunError: "exit 1",
  projectId: ProjectId.make("project-1"),
  threadId: null,
});

const stopped = (id: string): ScoutThreadView => ({
  id,
  projectId: ProjectId.make("project-1"),
  title: `Build page ${id}`,
  createdBy: "agent",
  subagent: false,
  directorWorker: false,
  putAway: false,
  status: "failed",
  stoppedByRestart: false,
  activeRun: false,
  latestRunId: `run-${id}`,
  latestRunCompletedAt: T0 - 60 * MINUTE,
  latestUserMessageAt: null,
  lastError: "stream closed",
  lastErrorClass: "provider_error",
  autoResumes: false,
  lastActivityAt: T0 - 60 * MINUTE,
  pullRequests: [],
});

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(T0 - 86400000),
    updatedAt: DateTime.makeUnsafe(T0 - 3600000),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

interface FakeWorld {
  leadProbes?: ScoutWorld.ScoutProbeResult[];
  sessionCommands?: string[];
  shells?: OrchestrationV2ThreadShell[];
  tasks: ScoutScheduleView[] | "unreadable";
  threads: ScoutThreadView[];
  planned: string[];
}

const testLayer = (
  world: Ref.Ref<FakeWorld>,
  director2: {
    scoutDryRun: boolean;
    scoutLeads?: boolean;
    scoutHealth?: boolean;
    scoutThreads?: boolean;
    sessionSweep?: { mode: "act" | "dry_run" };
  },
  extra?: Layer.Layer<any>,
) =>
  DirectorScout.layer.pipe(
    Layer.provide(extra ?? Layer.empty),
    Layer.provide(DirectorSessions.layer),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: (cmd) =>
          Ref.update(world, (w) => ({
            ...w,
            sessionCommands: [...(w.sessionCommands ?? []), cmd.type],
          })).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
        getShellSnapshot: () =>
          Ref.get(world).pipe(
            Effect.map((w) => ({
              schemaVersion: 1 as const,
              snapshotSequence: 0,
              threads: w.shells ?? [],
              archivedThreads: [],
            })),
          ),
      }),
    ),
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        director2: { enabled: true, scoutHealth: true, ...director2 },
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(ScoutWorld.ScoutWorld)({
        threads: Ref.get(world).pipe(Effect.map((w) => w.threads)),
        pullRequests: () => Effect.succeed({ views: [], unreadable: [] }),
        agentState: Effect.succeed({ seat: "agent-box", entries: [] }),
        schedules: Ref.get(world).pipe(
          Effect.flatMap((w) =>
            w.tasks === "unreadable"
              ? Effect.fail(new ScoutWorld.ScoutReadError({ reason: "scheduler down" }))
              : Effect.succeed(w.tasks),
          ),
        ),
        providers: Effect.succeed([]),
        goals: Effect.succeed([]),
        probes: (kind) =>
          Ref.get(world).pipe(Effect.map((w) => (kind === "leads" ? (w.leadProbes ?? []) : []))),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(DirectorDispatch.DirectorDispatch)({
        askPlanner: (input) =>
          Ref.update(world, (w) => ({ ...w, planned: [...w.planned, input.key] })).pipe(
            Effect.as(true),
          ),
      }),
    ),
  );

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(T0);
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: director, expectedRevision: 0 });
  const store = yield* DirectorStore.DirectorStore;
  yield* store.command({ _tag: "board.update", directorAgentId: "director" }, "owner");
  return {
    store,
    scout: yield* DirectorScout.DirectorScout,
    sql: yield* SqlClient.SqlClient,
  };
});

/** One scan, then fifteen minutes later. */
const tick = (scout: DirectorScout.DirectorScout["Service"]) =>
  Effect.gen(function* () {
    const report = yield* scout.scan({ force: true });
    yield* TestClock.adjust(15 * MINUTE);
    return report;
  });

const scoutItems = (store: DirectorStore.DirectorStore["Service"]) =>
  store.board.pipe(Effect.map((board) => board.items.filter((item) => item.origin === "director")));

describe("DirectorScout", () => {
  it.effect("in its dry run only writes what it would add, once per problem", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a")],
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        for (let i = 0; i < 5; i++) yield* tick(scout);
        assert.deepEqual(yield* scoutItems(store), []);
        const page = yield* store.eventsPage({ kindPrefix: "scout." });
        assert.deepEqual(
          page.events.map((event) => event.kind),
          ["scout.would_create"],
        );
        // Gone for two scans: it would close.
        yield* Ref.update(world, (w) => ({ ...w, tasks: [] }));
        yield* tick(scout);
        yield* tick(scout);
        const after = yield* store.eventsPage({ kindPrefix: "scout." });
        assert.deepEqual(
          after.events.map((event) => event.kind),
          ["scout.would_close", "scout.would_create"],
        );
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: true })));
    }),
  );

  it.effect("adds exactly one item per problem, closes it when the problem clears", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a"), failedTask("b")],
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout, sql } = yield* setup;
        const first = yield* tick(scout);
        assert.deepEqual(first.created, []);
        yield* tick(scout);
        for (let i = 0; i < 6; i++) yield* tick(scout);
        const items = yield* scoutItems(store);
        assert.deepEqual(items.map((item) => item.title).toSorted(), [
          "Scheduled task failed: Nightly job a",
          "Scheduled task failed: Nightly job b",
        ]);
        for (const item of items) {
          assert.equal(item.laneAgentId, "director");
          assert.equal(item.budgetCapUsd, 5);
          assert.equal(item.maxAttempts, 2);
          assert.equal(item.acceptance[0]?.kind, "source_cleared");
          assert.isNull(itemHardStop(`${item.title}. ${item.spec}`));
        }

        // a clears; its item has not started, so it closes. b stays.
        yield* Ref.update(world, (w) => ({ ...w, tasks: [failedTask("b")] }));
        yield* tick(scout);
        yield* tick(scout);
        const board = yield* store.board;
        const a = board.items.find((item) => item.title.endsWith("job a"));
        const b = board.items.find((item) => item.title.endsWith("job b"));
        assert.equal(a?.state, "cancelled");
        assert.equal(b?.state, "queued");
        const ledger = yield* sql<{ source_key: string; cleared_at: string | null }>`
          SELECT source_key, cleared_at FROM director_scout_findings ORDER BY source_key`;
        assert.deepEqual(
          ledger.map((row) => [row.source_key, row.cleared_at !== null]),
          [
            ["schedule:a", true],
            ["schedule:b", false],
          ],
        );
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect("files a single copy item with no review for routine lead drafts", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        leadProbes: [
          {
            name: "portal",
            result: {
              ok: true,
              lines: [{ id: "lead_routine", title: "Asked about availability" }],
            },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        yield* tick(scout);
        yield* tick(scout);
        const items = yield* scoutItems(store);
        assert.lengthOf(items, 1);
        assert.equal(items[0]!.jobKind, "copy");
        assert.deepEqual(items[0]!.dependsOn, []);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutLeads: true })));
    }),
  );

  it.effect(
    "files one dependent review per opted-in lead draft, even across concurrent polls",
    () =>
      Effect.gen(function* () {
        const world = yield* Ref.make<FakeWorld>({
          tasks: [],
          threads: [],
          planned: [],
          leadProbes: [
            {
              name: "portal",
              result: {
                ok: true,
                lines: [{ id: "lead1", title: "Asked about availability", review: true }],
              },
            },
          ],
        });
        yield* Effect.gen(function* () {
          const { store, scout, sql } = yield* setup;
          yield* tick(scout);
          yield* Effect.all([scout.scan({ force: true }), scout.scan({ force: true })], {
            concurrency: "unbounded",
          });
          const items = yield* scoutItems(store);
          assert.lengthOf(items, 2);
          const writer = items.find((item) => item.jobKind === "copy")!;
          const review = items.find((item) => item.jobKind === "review")!;
          assert.deepEqual(writer.dependsOn, []);
          assert.deepEqual(review.dependsOn, [writer.id]);
          assert.equal(writer.laneAgentId, "director");
          assert.equal(review.laneAgentId, writer.laneAgentId);
          assert.isNull(itemHardStop(`${review.title}. ${review.spec}`));

          // Finishing the writer alone must not reopen a draft while its review is queued.
          yield* sql`UPDATE director_items SET state = 'done' WHERE id = ${writer.id}`;
          yield* TestClock.adjust("7 hours");
          yield* tick(scout);
          assert.lengthOf(yield* scoutItems(store), 2);
        }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutLeads: true })));
      }),
  );

  it.effect("retries the whole pair when the review cannot be filed", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        leadProbes: [
          {
            name: "portal",
            result: { ok: true, lines: [{ id: "a", title: "Question", review: true }] },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const { store, scout, sql } = yield* setup;
        yield* sql`CREATE TEMP TRIGGER refuse_review BEFORE INSERT ON director_items
          WHEN NEW.job_kind = 'review' BEGIN SELECT RAISE(ABORT, 'review write failed'); END`;
        yield* tick(scout);
        yield* tick(scout);
        assert.isEmpty(yield* scoutItems(store));
        yield* sql`DROP TRIGGER refuse_review`;
        yield* tick(scout);
        const items = yield* scoutItems(store);
        assert.lengthOf(items, 2);
        assert.deepEqual(items.find((i) => i.jobKind === "review")?.dependsOn, [
          items.find((i) => i.jobKind === "copy")!.id,
        ]);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutLeads: true })));
    }),
  );

  it.effect("reserves two slots for a lead and withdraws both queued items when it clears", () =>
    Effect.gen(function* () {
      const lines = ["a", "b", "c"].map((id) => ({ id, title: id, review: true }));
      const leadProbe = (remaining: typeof lines) => ({
        name: "portal",
        result: { ok: true as const, lines: remaining },
      });
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        leadProbes: [leadProbe(lines)],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        yield* tick(scout);
        yield* tick(scout);
        const first = yield* scoutItems(store);
        assert.lengthOf(first, 2);
        yield* tick(scout);
        yield* tick(scout);
        assert.lengthOf(yield* scoutItems(store), 4);
        yield* Ref.update(world, (w) => ({ ...w, leadProbes: [leadProbe(lines.slice(1))] }));
        yield* tick(scout);
        yield* tick(scout);
        const items = yield* scoutItems(store);
        for (const item of first) {
          assert.equal(items.find((i) => i.id === item.id)?.state, "cancelled");
        }
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutLeads: true })));
    }),
  );

  it.effect("files a routed problem in its department's lane, never an archived one's", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a")],
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        const agents = yield* AgentWorkspace.AgentWorkspace;
        const org = (routes: ReadonlyArray<string>) => ({
          company: "office",
          department: "Platform Engineering",
          reportsTo: "director",
          routes,
        });
        yield* agents.save({
          agent: {
            ...director,
            profile: {
              ...director.profile,
              id: "ops",
              name: "Ops",
              org: org(["scope:health:sched*"]),
            },
          },
          expectedRevision: 0,
        });
        // More specific, but archived: it never gets work.
        yield* agents.save({
          agent: {
            ...director,
            profile: {
              ...director.profile,
              id: "old",
              name: "Old",
              org: org(["project:project-1"]),
            },
            archivedAt: "2026-11-02T00:00:00.000Z",
          },
          expectedRevision: 0,
        });
        for (let i = 0; i < 3; i++) yield* tick(scout);
        const items = yield* scoutItems(store);
        assert.deepEqual(
          items.map((item) => [item.title, item.laneAgentId]),
          [["Scheduled task failed: Nightly job a", "ops"]],
        );
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect(
    "closes a question whose source cleared, leaves running work, and ends the backlog",
    () =>
      Effect.gen(function* () {
        const world = yield* Ref.make<FakeWorld>({
          tasks: [failedTask("a"), failedTask("b")],
          threads: [],
          planned: [],
        });
        yield* Effect.gen(function* () {
          const { store, scout, sql } = yield* setup;
          for (let i = 0; i < 3; i++) yield* tick(scout);
          const [a, b] = (yield* scoutItems(store)).toSorted((x, y) =>
            x.title.localeCompare(y.title),
          );
          yield* sql`UPDATE director_items SET attempts = 1 WHERE id = ${a!.id}`;
          yield* store.escalate({
            itemId: a!.id,
            question: "It failed. Run it again, or cancel it?",
            kind: "run_again",
            actor: "kernel",
          });
          yield* sql`UPDATE director_items SET state = 'running' WHERE id = ${b!.id}`;
          // A question an older server kept after its source cleared, with no ledger row now.
          const { itemId: old } = yield* store.command(
            { _tag: "item.create", title: "Old question", spec: "x", laneAgentId: "director" },
            "director",
          );
          yield* store.escalate({
            itemId: old!,
            question: "Still?",
            kind: "run_again",
            actor: "kernel",
          });
          yield* sql`UPDATE director_items SET source_cleared_at = ${iso(T0)} WHERE id = ${old!}`;

          yield* Ref.update(world, (w) => ({ ...w, tasks: [] }));
          yield* tick(scout);
          yield* tick(scout);
          const state = (id: string) =>
            store.board.pipe(Effect.map((board) => board.items.find((item) => item.id === id)));
          const closed = yield* state(a!.id);
          assert.equal(closed?.state, "done");
          assert.isNull(closed?.question);
          assert.equal((yield* state(b!.id))?.state, "running");
          assert.equal((yield* state(old!))?.state, "cancelled");

          // The running item comes to wait on Owner after its source cleared: the next scan ends it.
          yield* sql`UPDATE director_items SET state = 'verifying' WHERE id = ${b!.id}`;
          yield* store.escalate({
            itemId: b!.id,
            question: "Done?",
            kind: "confirm_done",
            actor: "kernel",
          });
          yield* tick(scout);
          assert.equal((yield* state(b!.id))?.state, "cancelled");
          // Closing is idempotent: one event per item.
          yield* tick(scout);
          const events = yield* sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM director_events WHERE kind = 'item.source_cleared'`;
          assert.equal(events[0]?.n, 3);
        }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
      }),
  );

  it.effect("closes nothing while a source cannot be read", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a")],
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        yield* tick(scout);
        yield* tick(scout);
        yield* Ref.update(world, (w) => ({ ...w, tasks: "unreadable" as const }));
        for (let i = 0; i < 4; i++) {
          const report = yield* tick(scout);
          assert.equal(report.scopes.find((s) => s.scope === "health:schedules")?.ok, false);
        }
        const items = yield* scoutItems(store);
        assert.deepEqual(
          items.map((item) => item.state),
          ["queued"],
        );
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect("caps what it adds and keeps the rest for later", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: ["a", "b", "c", "d", "e", "f"].map(failedTask),
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        yield* tick(scout);
        const second = yield* tick(scout);
        assert.equal(second.created.length, 2);
        assert.equal(second.deferred.length, 4);
        for (let i = 0; i < 5; i++) yield* tick(scout);
        // Four open at most across sources.
        assert.equal((yield* scoutItems(store)).length, 4);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect("runs only the sources that are on", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a")],
        threads: [stopped("t1")],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        yield* tick(scout);
        yield* tick(scout);
        const items = yield* scoutItems(store);
        assert.deepEqual(items, []);
      }).pipe(
        Effect.provide(
          testLayer(world, { scoutDryRun: false, scoutHealth: false, scoutThreads: true }),
        ),
      );
    }),
  );

  it.effect.each([false, true])(
    "the sweep scopes and reports session actions with act set to %s",
    (act) =>
      Effect.gen(function* () {
        const base = { status: "failed", createdBy: "agent" } as const;
        const world = yield* Ref.make<FakeWorld>({
          tasks: [],
          planned: [],
          threads: [],
          shells: [
            shell({ ...base, title: "Agent task" }),
            shell({ ...base, title: "Personal", createdBy: "user" }),
            shell({ ...base, title: "Pinned", pinnedAt: DateTime.makeUnsafe(T0) }),
            shell({ ...base, title: "Live", activityRunStatus: "running" }),
            shell({
              ...base,
              title: "Done child",
              status: "completed",
              lineage: {
                rootThreadId: ThreadId.make("root"),
                parentThreadId: ThreadId.make("parent"),
                relationshipToParent: "subagent",
              },
            }),
          ],
        });
        yield* Effect.gen(function* () {
          const { store, scout } = yield* setup;
          yield* TestClock.adjust(3 * 60 * MINUTE);
          assert.isTrue((yield* tick(scout)).digest);
          const board = yield* store.board;
          assert.include(board.digest!.summary, "resume — Agent task");
          assert.include(board.digest!.summary, "settle the finished child — Done child");
          assert.notMatch(board.digest!.summary, /Personal|Pinned|Live/);
          assert.lengthOf(board.items, 0);
          assert.equal(board.digest!.summary.includes("Would resume"), !act);
          assert.deepEqual(
            (yield* Ref.get(world)).sessionCommands ?? [],
            act ? ["message.dispatch", "thread.auto-settle"] : [],
          );
          assert.isFalse((yield* tick(scout)).digest);
        }).pipe(
          Effect.provide(
            testLayer(world, {
              scoutDryRun: false,
              scoutThreads: true,
              ...(act ? { sessionSweep: { mode: "act" as const } } : {}),
            }),
          ),
        );
      }),
  );

  it.effect("writes one digest a day, after the morning hour", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        const { itemId } = yield* store.command(
          { _tag: "item.create", title: "Review the draft", spec: "Read", laneAgentId: null },
          "director",
        );
        const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
        yield* store.applyActions(
          state,
          [
            {
              type: "planner",
              reason: "dependency_failed",
              handoff: { reason: "dependency_failed", error: "Dependency x is missing." },
              itemId,
              initiativeId: null,
            },
          ],
          T0,
        );
        // 09:00Z: too early.
        assert.isFalse((yield* scout.scan({ force: true })).digest);
        yield* TestClock.adjust(3 * 60 * MINUTE);
        assert.isTrue((yield* scout.scan({ force: true })).digest);
        yield* TestClock.adjust(60 * MINUTE);
        assert.isFalse((yield* scout.scan({ force: true })).digest);
        const board = yield* store.board;
        assert.equal(board.digest?.kind, "digest.daily");
        assert.match(board.digest?.summary ?? "", /^Done 0, doing 0, needs you 0\./);
        assert.include(board.digest?.summary, "\nReview the draft — Earlier work did not finish.");
        assert.notInclude(board.digest?.summary, "Dependency x");
        // No open questions: the summary names none.
        assert.notInclude(board.digest?.summary ?? "", "Open questions");
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect("the digest lists the open questions with their count", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        for (let i = 1; i <= 7; i++) {
          const { itemId } = yield* store.command(
            { _tag: "item.create", title: `Question ${i}`, spec: "x", laneAgentId: "director" },
            "director",
          );
          yield* store.escalate({
            itemId: itemId!,
            question: "Done?",
            kind: "confirm_done",
            actor: "kernel",
          });
        }
        yield* TestClock.adjust(3 * 60 * MINUTE);
        assert.isTrue((yield* scout.scan({ force: true })).digest);
        const digest = (yield* store.board).digest;
        // Five named, the rest counted.
        assert.match(
          digest?.summary ?? "",
          /needs you 7\. Open questions \(7\): (Question \d; ){5}and 2 more\.$/,
        );
        const detail = digest?.detail ?? "";
        assert.include(detail, '"needsYouCount":7');
        assert.equal(detail.match(/"title":"Question \d"/g)?.length, 7);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect("does nothing while every scout switch is off", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a")],
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { scout } = yield* setup;
        const report = yield* scout.scan({ force: true });
        assert.equal(report.mode, "off");
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutHealth: false })));
    }),
  );

  it.effect(
    "auto-closes waiting PR items once evidence passes and dismisses check-ins pointing solely at done items",
    () =>
      Effect.gen(function* () {
        const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
        const dismissed: Array<{ id: string; action: string; note?: string }> = [];
        const evidenceLayer = Layer.succeed(Evidence.Evidence, {
          check: ({ acceptance }) =>
            Effect.succeed(
              acceptance.some(
                (spec) => spec.kind === "pr_merged" && spec.target.endsWith("/pull/42"),
              )
                ? { verdict: "pass" as const, detail: "Pull request #42 is merged." }
                : { verdict: "pending" as const, detail: "Still open." },
            ),
        });
        let checkIns: Array<{ id: string; needsFromOwner: string | null }> = [];
        const goalsLayer = Layer.succeed(AgentGoals.AgentGoals, {
          listCheckIns: () => Effect.succeed({ checkIns } as never),
          reviewCheckIn: (input: { id: string; action: string; note?: string }) => {
            dismissed.push(input);
            return Effect.succeed({} as never);
          },
        } as unknown as AgentGoals.AgentGoals["Service"]);

        yield* Effect.gen(function* () {
          const { store, scout } = yield* setup;
          const sql = yield* SqlClient.SqlClient;
          const prItem = yield* store.command(
            {
              _tag: "item.create",
              title: "Fix 429 blocker",
              spec: "Merge PR #42",
              acceptance: [{ kind: "pr_merged", target: "https://github.com/org/repo/pull/42" }],
            },
            "director",
          );
          const approvalItem = yield* store.command(
            {
              _tag: "item.create",
              title: "Send client email",
              spec: "Needs Owner approval",
              acceptance: [
                { kind: "pr_merged", target: "https://github.com/org/repo/pull/42" },
                { kind: "owner_approval", target: "Owner" },
              ],
            },
            "director",
          );
          yield* sql`UPDATE director_items SET state = 'needs_owner', attempts = 1, question = 'Merge PR #42?', question_kind = 'confirm_done' WHERE id = ${prItem.itemId!}`;
          yield* sql`UPDATE director_items SET state = 'needs_owner', attempts = 1, question = 'Approve sending?', question_kind = 'allow' WHERE id = ${approvalItem.itemId!}`;

          checkIns = [
            {
              id: "ci-done-only",
              needsFromOwner: `Waiting on ${prItem.itemId!}. This was already asked on Dec 2 and is unchanged.`,
            },
            {
              id: "ci-has-extra",
              needsFromOwner: `Waiting on ${prItem.itemId!}. Also please approve the birthday slideshow pricing.`,
            },
            {
              id: "ci-still-open",
              needsFromOwner: `Waiting on ${approvalItem.itemId!}.`,
            },
          ];

          yield* tick(scout);
          const after = yield* store.board;
          assert.equal(after.items.find((i) => i.id === prItem.itemId)?.state, "done");
          assert.equal(after.items.find((i) => i.id === approvalItem.itemId)?.state, "needs_owner");
          assert.deepEqual(
            dismissed.map((d) => [d.id, d.action]),
            [["ci-done-only", "dismiss"]],
          );
        }).pipe(
          Effect.provide(
            testLayer(
              world,
              { scoutDryRun: false, scoutHealth: true },
              Layer.mergeAll(evidenceLayer, goalsLayer),
            ),
          ),
        );
      }),
  );
});
