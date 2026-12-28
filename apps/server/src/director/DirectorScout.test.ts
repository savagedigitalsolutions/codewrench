import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DateTime from "effect/DateTime";
import {
  ThreadId,
  ProviderInstanceId,
  type DirectorInitiativeId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DirectorSessions from "./DirectorSessions.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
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
import * as ModelGuide from "./ModelGuide.ts";

const decodeDigestDetail = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      dailySplit: Schema.optional(
        Schema.Struct({
          day: Schema.optional(Schema.String),
          total: Schema.Number,
          actualPct: Schema.Record(Schema.String, Schema.Number),
        }),
      ),
    }),
  ),
);
import * as Evidence from "./Evidence.ts";
import {
  GOAL_REPLAN_COOLDOWN_MS,
  type ScoutGoalView,
  type ScoutPullRequestView,
  type ScoutScheduleView,
  type ScoutThreadView,
} from "./ScoutSources.ts";
import * as ScoutWorld from "./ScoutWorld.ts";
import { iso } from "./DirectorDecide.ts";

const T0 = Date.parse("2026-11-03T09:00:00.000Z");
const MINUTE = 60_000;
const encodeDigestFixture = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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
  healthProbes?: ScoutWorld.ScoutProbeResult[];
  leadProbes?: ScoutWorld.ScoutProbeResult[];
  pullRequests?: ScoutPullRequestView[];
  sessionCommands?: string[];
  shells?: OrchestrationV2ThreadShell[];
  goals?: ScoutGoalView[];
  tasks: ScoutScheduleView[] | "unreadable";
  threads: ScoutThreadView[];
  planned: string[];
}

const testLayer = (
  world: Ref.Ref<FakeWorld>,
  director2: {
    scoutDryRun: boolean;
    scoutGoals?: boolean;
    scoutLeads?: boolean;
    scoutHealth?: boolean;
    scoutThreads?: boolean;
    sessionSweep?: { mode: "act" | "dry_run" };
  },
  extra?: Layer.Layer<any>,
  reconcilePlannerRuns?: (
    input: { readonly directorAgentId: string },
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<number>,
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
    Layer.provideMerge(
      reconcilePlannerRuns === undefined
        ? Layer.mock(DirectorDispatch.DirectorDispatch)({
            askPlanner: (input) =>
              Ref.update(world, (w) => ({ ...w, planned: [...w.planned, input.key] })).pipe(
                Effect.as(true),
              ),
          })
        : Layer.effect(
            DirectorDispatch.DirectorDispatch,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return {
                askPlanner: (input: { readonly key: string }) =>
                  Ref.update(world, (w) => ({ ...w, planned: [...w.planned, input.key] })).pipe(
                    Effect.as(true),
                  ),
                reconcileSupersededPlannerRuns: (input: { readonly directorAgentId: string }) =>
                  reconcilePlannerRuns(input, sql),
              } as unknown as DirectorDispatch.DirectorDispatch["Service"];
            }),
          ),
    ),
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
        pullRequests: () =>
          Ref.get(world).pipe(Effect.map((w) => ({ views: w.pullRequests ?? [], unreadable: [] }))),
        agentState: Effect.succeed({ seat: "agent-box", entries: [] }),
        schedules: Ref.get(world).pipe(
          Effect.flatMap((w) =>
            w.tasks === "unreadable"
              ? Effect.fail(new ScoutWorld.ScoutReadError({ reason: "scheduler down" }))
              : Effect.succeed(w.tasks),
          ),
        ),
        providers: Effect.succeed([]),
        goals: Ref.get(world).pipe(Effect.map((w) => w.goals ?? [])),
        probes: (kind) =>
          Ref.get(world).pipe(
            Effect.map((w) => (kind === "leads" ? (w.leadProbes ?? []) : (w.healthProbes ?? []))),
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
  it.effect("defers confirmed findings across scans and files once after an owner answer", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [failedTask("a")],
        threads: [],
        planned: [],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        const ids = [];
        for (let i = 0; i < 11; i++) {
          const { itemId } = yield* store.command(
            { _tag: "item.create", title: "Question", spec: "Check" },
            "owner",
          );
          ids.push(itemId!);
          yield* store.escalate({
            itemId: itemId!,
            actor: "director",
            kind: "run_again",
            question: "Proceed?",
          });
        }
        yield* tick(scout);
        for (let i = 0; i < 2; i++) {
          const report = yield* tick(scout);
          assert.deepEqual(report.deferred, ["schedule:a"]);
          assert.deepEqual(report.created, []);
        }
        yield* store.command({ _tag: "item.answer", itemId: ids[0]!, decision: "retry" }, "owner");
        assert.lengthOf((yield* tick(scout)).created, 1);
        assert.deepEqual((yield* tick(scout)).created, []);
        assert.lengthOf(yield* scoutItems(store), 1);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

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

  it.effect("does not adopt another filer's PR or count it against Scout's slots", () =>
    Effect.gen(function* () {
      const pr: ScoutPullRequestView = {
        url: "https://github.com/org/repo/pull/42",
        repository: "org/repo",
        number: 42,
        title: "Fix",
        state: "open",
        isDraft: false,
        checks: "passing",
        mergeable: "mergeable",
        labels: [],
        updatedAt: T0 - 5 * 60 * MINUTE,
        threads: [],
      };
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        pullRequests: [pr],
      });
      yield* Effect.gen(function* () {
        const { store, scout, sql } = yield* setup;
        const { itemId } = yield* store.command(
          {
            _tag: "item.create",
            title: "Merge it",
            spec: "Check first",
            acceptance: [{ kind: "pr_merged", target: pr.url }],
          },
          "director",
        );
        yield* tick(scout);
        assert.deepEqual((yield* tick(scout)).created, []);
        assert.lengthOf((yield* store.board).items, 1);
        assert.deepEqual(
          yield* sql`SELECT item_id FROM director_scout_findings WHERE item_id IS NOT NULL`,
          [],
        );
        yield* Ref.update(world, (w) => ({ ...w, pullRequests: [] }));
        yield* tick(scout);
        yield* tick(scout);
        assert.equal((yield* store.inspectItem(itemId!)).item.state, "queued");
        yield* Ref.update(world, (w) => ({
          ...w,
          pullRequests: [
            {
              ...pr,
              number: 43,
              url: "https://github.com/org/repo/pull/43",
              labels: ["held:impact-hold"],
            },
          ],
        }));
        yield* store.command({ _tag: "item.cancel", itemId: itemId! }, "owner");
        yield* tick(scout);
        assert.deepEqual((yield* tick(scout)).created, []);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutThreads: true })));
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

  it.effect("uses 7 AM Eastern on both DST transition days and ignores UTC midnight", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
      yield* Effect.gen(function* () {
        const { scout } = yield* setup;
        for (const [at, expected] of [
          ["2027-03-14T06:59:59-04:00", false],
          ["2027-03-14T07:00:00-04:00", true],
          ["2027-03-14T20:00:00-04:00", false],
          ["2027-11-07T06:59:59-05:00", false],
          ["2027-11-07T07:00:00-05:00", true],
          ["2027-11-07T19:00:00-05:00", false],
        ] as const) {
          yield* TestClock.setTime(Date.parse(at));
          assert.equal((yield* scout.scan()).digest, expected, at);
        }
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect("a late first wake belongs to the Eastern day and leaves tomorrow eligible", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
      yield* Effect.gen(function* () {
        const { scout, store } = yield* setup;
        yield* TestClock.setTime(Date.parse("2026-12-31T23:58:00-05:00"));
        assert.isTrue((yield* scout.scan()).digest);
        assert.include((yield* store.board).digest?.detail, '"day":"2026-12-31"');
        yield* TestClock.adjust(2 * MINUTE);
        assert.isFalse((yield* scout.scan()).digest);
        yield* TestClock.adjust(7 * 60 * MINUTE);
        assert.isTrue((yield* scout.scan()).digest);
        assert.isFalse((yield* scout.scan({ force: true })).digest);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect.skipIf(process.getuid === undefined)(
    "only adds fresh Director-5 counts from a bounded owner file to the normal digest",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        vi.stubEnv("HOME", home);
        const dir = home + "/.config/director5";
        const file = dir + "/digest.json";
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
        const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
        yield* Effect.gen(function* () {
          const { scout, store } = yield* setup;
          const counts = { open: 4, due: 0, experiments: null, released: 2, recovered: 1 };
          const scan = (day: string) =>
            Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse(day + "T07:00:00-05:00"));
              assert.isTrue((yield* scout.scan()).digest, day);
              return (yield* store.board).digest!.summary;
            });
          const payload = (day: string, extra: Record<string, unknown> = {}) =>
            encodeDigestFixture({ day, checkedAt: day + "T05:30:00-05:00", ...counts, ...extra });
          const write = (body: string) => fs.writeFileString(file, body, { mode: 0o600 });
          const baseline = yield* scan("2026-12-01");
          yield* write(payload("2026-12-02").padEnd(2048));
          const summary = yield* scan("2026-12-02");
          assert.include(summary, "Open Proposals 4");
          assert.include(summary, "Reviews Due 0");
          assert.notInclude(summary, "Experiments");
          assert.include(summary, "Production-Verified Shipments 2");
          assert.include(summary, "Recovered Items Yesterday 1");
          assert.include(summary, "Acme Ops & Marketing / Director-5/Briefing.md");
          yield* write(
            payload("2026-12-03", { checkedAt: "2026-12-03T12:00:00Z", experiments: 3 }),
          );
          assert.include(yield* scan("2026-12-03"), "Experiments 3");
          for (const [day, body] of [
            ["2026-12-04", "{"],
            ["2026-12-05", payload("2026-12-05", { note: "private text" })],
            ["2026-12-06", payload("2026-12-06", { open: "4" })],
            ["2026-12-07", payload("2026-12-07", { day: "2026-12-06" })],
            ["2026-12-08", payload("2026-12-08", { checkedAt: "2026-12-08T10:29:59Z" })],
            ["2026-12-09", payload("2026-12-09", { checkedAt: "2026-12-09T12:00:01Z" })],
            ["2026-12-10", payload("2026-12-10", { checkedAt: "2026-12-10T12:00:00" })],
            ["2026-12-11", payload("2026-12-11", { due: 0.5 })],
            ["2026-12-12", payload("2026-12-12", { recovered: undefined })],
            ["2026-12-13", payload("2026-12-13").padEnd(2049)],
          ] as const) {
            yield* write(body);
            assert.equal(yield* scan(day), baseline, day);
          }
          yield* write(payload("2026-12-14", { open: -1 }));
          assert.equal(yield* scan("2026-12-14"), baseline);
          yield* write(payload("2026-12-15"));
          yield* fs.chmod(file, 0o666);
          assert.equal(yield* scan("2026-12-15"), baseline);
          yield* fs.chmod(file, 0o600);
          yield* write(payload("2026-12-16"));
          yield* fs.rename(file, file + ".target");
          yield* fs.symlink(file + ".target", file);
          assert.equal(yield* scan("2026-12-16"), baseline);
          yield* fs.remove(file);
          yield* write(payload("2026-12-17"));
          yield* fs.rename(dir, dir + ".target");
          yield* fs.symlink(dir + ".target", dir);
          assert.equal(yield* scan("2026-12-17"), baseline);
        }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
        Effect.provide(NodeFileSystem.layer),
      ),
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
          /needs you 7\. Open questions \(7\): (Question \d; ){5}and 2 more\.$/m,
        );
        const detail = digest?.detail ?? "";
        assert.include(detail, '"needsYouCount":7');
        assert.equal(detail.match(/"title":"Question \d"/g)?.length, 7);
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false })));
    }),
  );

  it.effect(
    "reports the previous Eastern calendar day split by completion time, sums to 100%, excludes finance, and ignores late runs or later updated_at touches",
    () =>
      Effect.gen(function* () {
        const world = yield* Ref.make<FakeWorld>({ tasks: [], threads: [], planned: [] });
        yield* Effect.gen(function* () {
          const { store, scout } = yield* setup;
          const sql = yield* SqlClient.SqlClient;
          const agents = yield* AgentWorkspace.AgentWorkspace;
          const saveOrg = (id: string, key: string, department: string) =>
            agents.save({
              agent: {
                ...director,
                profile: {
                  ...director.profile,
                  id,
                  name: key,
                  org: {
                    department,
                    company: "Northwind Labs",
                    reportsTo: "director",
                    routes: [],
                  },
                },
              },
              expectedRevision: 0,
            });
          yield* saveOrg("org:growth-sales", "growth-sales", "Sales");
          yield* saveOrg(
            "org:platform-engineering",
            "platform-engineering",
            "Platform Engineering",
          );
          yield* saveOrg("org:client-services", "client-services", "Client Services");
          yield* saveOrg("org:system-auditor", "system-auditor", "System Auditing");
          yield* saveOrg(
            "org:research-improvement",
            "research-improvement",
            "Research and Improvement",
          );
          yield* saveOrg("org:finance-admin", "finance-admin", "Finance");

          // Digest runs on 2026-11-03 Eastern (even LATE at 22:30 EST = 2026-11-04T03:30:00Z).
          // Previous Eastern calendar day is 2026-11-02: [2026-11-02T05:00:00.000Z, 2026-11-03T05:00:00.000Z).
          const doneSpecs = [
            // 3 non-finance items completed on 2026-11-02 Eastern (1/3 each -> Hamilton must sum to 100%, not 99%).
            {
              title: "Draft follow-up proposal",
              laneAgentId: "org:growth-sales",
              jobKind: "copy" as const,
              doneAt: Date.parse("2026-11-02T14:00:00.000Z"), // 9:00 AM EST Nov 2
            },
            {
              title: "Ship retry fix",
              laneAgentId: "org:platform-engineering",
              jobKind: "build" as const,
              doneAt: Date.parse("2026-11-02T20:00:00.000Z"), // 3:00 PM EST Nov 2
            },
            {
              title: "Review retry fix PR #12",
              laneAgentId: "org:platform-engineering",
              jobKind: "review" as const,
              doneAt: Date.parse("2026-11-03T04:30:00.000Z"), // 11:30 PM EST Nov 2 (still Nov 2 Eastern!)
            },
            // Finance item completed on 2026-11-02 Eastern -> MUST be excluded.
            {
              title: "Private finance ledger check",
              laneAgentId: "org:finance-admin",
              jobKind: "review" as const,
              doneAt: Date.parse("2026-11-02T18:00:00.000Z"),
            },
            // Item completed on 2026-11-01 Eastern (11:59 PM EST Nov 1) -> MUST NOT count for Nov 2 even if updated_at is touched on Nov 2!
            {
              title: "Two-days-ago onboarding update",
              laneAgentId: "org:client-services",
              jobKind: "build" as const,
              doneAt: Date.parse("2026-11-02T04:59:00.000Z"),
              touchUpdatedAt: "2026-11-02T19:00:00.000Z",
            },
            // Item completed on 2026-11-03 Eastern (10:00 AM EST Nov 3) -> MUST NOT count for Nov 2 even on a late Nov 3 run!
            {
              title: "Current-day discovery experiment",
              laneAgentId: "org:research-improvement",
              jobKind: "research" as const,
              doneAt: Date.parse("2026-11-03T15:00:00.000Z"),
            },
          ];

          const createdIds: Array<string> = [];
          for (const spec of doneSpecs) {
            const { itemId } = yield* store.command(
              {
                _tag: "item.create",
                title: spec.title,
                spec: "Done work.",
                laneAgentId: spec.laneAgentId,
                jobKind: spec.jobKind,
              },
              "owner",
            );
            createdIds.push(itemId!);
            const state = yield* store.kernelState({ hostMemoryUsedPercent: null });
            yield* store.applyActions(
              state,
              [{ type: "complete", itemId: itemId!, detail: "ok" }],
              spec.doneAt,
            );
            if (spec.touchUpdatedAt) {
              yield* sql`UPDATE director_items SET updated_at = ${spec.touchUpdatedAt} WHERE id = ${itemId!}`;
            }
          }

          // Also touch one of the Nov 2 items again on Nov 3 (updated_at bumped) -> must still count once for Nov 2.
          yield* sql`UPDATE director_items SET updated_at = ${"2026-11-03T20:00:00.000Z"} WHERE id = ${createdIds[0]!}`;

          // Advance to a LATE run on 2026-11-03 Eastern (10:30 PM EST = 2026-11-04T03:30:00.000Z).
          yield* TestClock.setTime(Date.parse("2026-11-04T03:30:00.000Z"));
          const beforeCount = (yield* store.board).items.length;
          assert.isTrue((yield* scout.scan({ force: true })).digest);
          const board = yield* store.board;
          assert.equal(board.items.length, beforeCount);
          const summary = board.digest?.summary ?? "";
          // Exactly 3 non-finance items became done during 2026-11-02 Eastern:
          // 1 revenue, 1 engineering, 1 quality -> Hamilton allocation sums to 100% (34 + 33 + 33).
          assert.include(
            summary,
            "Daily split (3 done): revenue 34%/30%, engineering 33%/25%, operations 0%/20%, quality 33%/15%, discovery 0%/10%; checks 33%",
          );
          const detail = yield* decodeDigestDetail(board.digest?.detail ?? "{}");
          assert.equal(detail.dailySplit?.day, "2026-11-02");
          assert.equal(detail.dailySplit?.total, 3);
          const pctSum = Object.values(detail.dailySplit?.actualPct ?? {}).reduce(
            (acc, n) => acc + n,
            0,
          );
          assert.equal(pctSum, 100);

          // Next morning (2026-11-04 08:00 EST = 2026-11-04T13:00:00.000Z):
          // Only the 1 item that became done on 2026-11-03 Eastern counts; the Nov 2 item whose updated_at was bumped on Nov 3 is NOT recounted.
          yield* TestClock.setTime(Date.parse("2026-11-04T13:00:00.000Z"));
          assert.isTrue((yield* scout.scan({ force: true })).digest);
          const nextSummary = (yield* store.board).digest?.summary ?? "";
          assert.include(
            nextSummary,
            "Daily split (1 done): revenue 0%/30%, engineering 0%/25%, operations 0%/20%, quality 0%/15%, discovery 100%/10%; checks 0%",
          );

          // Nothing finished on 2026-11-04 Eastern: no split line, and the detail says zero.
          yield* TestClock.setTime(Date.parse("2026-11-05T13:00:00.000Z"));
          assert.isTrue((yield* scout.scan({ force: true })).digest);
          const quiet = (yield* store.board).digest;
          assert.notInclude(quiet?.summary ?? "", "Daily split");
          const quietDetail = yield* decodeDigestDetail(quiet?.detail ?? "{}");
          assert.equal(quietDetail.dailySplit?.total, 0);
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
        let checkIns: Array<{ id: string; agentId?: string; needsFromOwner: string | null }> = [];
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
          const held = yield* store.command(
            {
              _tag: "item.create",
              title: "Hold for approval",
              spec: "Wait for approval",
              acceptance: [{ kind: "pr_merged", target: "https://github.com/org/other/pull/42" }],
            },
            "director",
          );
          yield* store.escalate({
            itemId: held.itemId!,
            actor: "owner",
            kind: "allow",
            question: "Proceed?",
          });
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
              id: "ci-private",
              agentId: "org:finance-admin",
              needsFromOwner: `Waiting on ${prItem.itemId!}.`,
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
          assert.equal(after.items.find((i) => i.id === held.itemId)?.state, "needs_owner");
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

  it.effect.each([false, true])(
    "keeps private goals out of planner requests, events and digests without retiring them (dry run %s)",
    (dryRun) =>
      Effect.gen(function* () {
        const shared: ScoutGoalView = {
          id: "shared",
          agentId: "director",
          agentName: "Director",
          title: "Shared goal",
          outcome: "Shared outcome",
          status: "active",
          pausedReason: null,
          lastRunAt: null,
          lastCheckIn: { at: T0, summary: "Shared progress" },
        };
        const hidden = {
          ...shared,
          agentId: "org:finance-admin",
          title: "Private goal",
          outcome: "Private outcome",
          lastCheckIn: { at: T0, summary: "Private progress" },
        };
        const world = yield* Ref.make<FakeWorld>({
          goals: [shared, { ...hidden, id: "opaque" }, { ...hidden, id: "new" }],
          tasks: [],
          threads: [],
          planned: [],
        });
        yield* Effect.gen(function* () {
          const { store, scout } = yield* setup;
          const agents = yield* AgentWorkspace.AgentWorkspace;
          yield* agents.saveGoals({
            expectedRevision: 0,
            agent: {
              ...director,
              profile: { ...director.profile, id: hidden.agentId },
              goals: [
                {
                  id: "excluded",
                  title: hidden.title,
                  outcome: hidden.outcome,
                  status: "active",
                  schedule: { type: "interval", everyMs: 60_000 },
                  scheduledTaskId: null,
                  autonomy: "propose",
                  createdAt: iso(T0),
                  updatedAt: iso(T0),
                },
              ],
            },
          });
          for (const goalId of ["shared", "opaque", "excluded", hidden.agentId, "deleted"]) {
            const { initiativeId } = yield* store.command(
              {
                _tag: "initiative.create",
                title: goalId,
                detail: `Existing ${goalId}`,
                goalId,
              },
              "system",
            );
            if (goalId === "excluded")
              yield* store.command(
                {
                  _tag: "item.create",
                  title: "Private item",
                  spec: "Existing",
                  initiativeId: initiativeId!,
                },
                "director",
              );
          }
          yield* TestClock.adjust(5 * 60 * MINUTE);
          assert.isTrue((yield* tick(scout)).digest);
          const board = yield* store.board;
          assert.lengthOf(board.initiatives, 5);
          for (const initiative of board.initiatives)
            assert.equal(
              initiative.status,
              initiative.goalId === "deleted" && !dryRun ? "done" : "active",
            );
          const planned = (yield* Ref.get(world)).planned;
          assert.lengthOf(planned, dryRun ? 0 : 1);
          if (!dryRun) assert.match(planned[0]!, /^scout-goal:shared:/);
          const events = (yield* store.eventsPage({ kindPrefix: "scout." })).events;
          assert.lengthOf(events, 1);
          assert.include(events[0]!.summary, shared.title);
          assert.include(board.digest!.detail!, "Shared progress");
          assert.notInclude(board.digest!.detail!, "Private");
        }).pipe(Effect.provide(testLayer(world, { scoutDryRun: dryRun, scoutGoals: true })));
      }),
  );

  it.effect(
    "skips private schedules, stopped threads and sweep actions even with opaque thread IDs",
    () =>
      Effect.gen(function* () {
        const world = yield* Ref.make<FakeWorld>({
          tasks: [failedTask("normal"), { ...failedTask("private"), threadId: "secondary" }],
          threads: ["home", "old-run"].map((id) => ({ ...stopped(id), createdBy: "system" })),
          planned: [],
          shells: [
            shell({
              id: ThreadId.make("secondary"),
              title: "Private session",
              status: "failed",
              createdBy: "agent",
            }),
            shell({
              title: "Private child",
              status: "failed",
              createdBy: "agent",
              id: ThreadId.make("child"),
              lineage: {
                rootThreadId: ThreadId.make("old-run"),
                parentThreadId: ThreadId.make("old-run"),
                relationshipToParent: "subagent",
              },
            }),
            shell({ title: "Shared session", status: "failed", createdBy: "agent" }),
          ],
        });
        yield* Effect.gen(function* () {
          const { store, scout, sql } = yield* setup;
          const agents = yield* AgentWorkspace.AgentWorkspace;
          yield* agents.save({
            expectedRevision: 0,
            agent: {
              ...director,
              profile: { ...director.profile, id: "org:finance-admin" },
              primaryThreadId: "home",
              threadIds: ["secondary"],
              archivedAt: iso(T0),
            },
          });
          // Even an undecodable, disabled goal task still identifies its earlier run.
          yield* sql`INSERT INTO scheduled_tasks
            (task_id,title,prompt,enabled,schedule_json,project_id,run_thread_id,workspace_strategy_json,
             model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,updated_at,last_run_status,run_count)
            VALUES ('agent-goal:org:finance-admin','Private task','test',0,'broken','project','old-run','{}',
              '{}','full-access','default','system','server',${iso(T0)},${iso(T0)},'failed',1)`;
          for (const [id, title] of [
            ["home", "Private question"],
            ["other", "Shared question"],
          ] as const) {
            yield* sql`INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES (${id},'project',${title},'test','full-access','default',${iso(T0)},${iso(T0)}, json_object('title', ${title}))`;
            yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
            (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
            VALUES (${id},${id},'test','test','closed',${iso(T0)},${iso(T0)},json_object('closedReason','Closed: No Answer'))`;
          }
          yield* tick(scout);
          const report = yield* tick(scout);
          assert.deepEqual(
            report.created.map((c) => c.key),
            ["schedule:normal"],
          );
          // A legacy finding on an ordinary lane may trace back to a private schedule.
          yield* sql`UPDATE director_scout_findings SET source_key = 'schedule:agent-goal:org:finance-admin'
            WHERE source_key = 'schedule:normal'`;
          yield* TestClock.adjust(3 * 60 * MINUTE);
          assert.isTrue((yield* tick(scout)).digest);
          const digest = (yield* store.board).digest!;
          assert.notInclude(digest.detail!, "Nightly job normal");
          assert.include(digest.summary, "Shared session");
          assert.include(digest.summary, "Shared question");
          assert.notInclude(digest.summary, "Private");
          assert.notInclude(digest.detail!, "Private");
          assert.deepEqual((yield* Ref.get(world)).sessionCommands, ["message.dispatch"]);
          assert.deepEqual((yield* tick(scout)).closed, []);
          assert.equal(
            (yield* store.board).items.find((i) => i.id === report.created[0]!.itemId)?.state,
            "queued",
          );
        }).pipe(
          Effect.provide(
            testLayer(world, {
              scoutDryRun: false,
              scoutThreads: true,
              sessionSweep: { mode: "act" },
            }),
          ),
        );
      }),
  );

  it.effect(
    "replenishes active goals on a 4-hour rolling cooldown even when an older item is parked in needs_owner, while skipping queued/running work",
    () =>
      Effect.gen(function* () {
        const goal: ScoutGoalView = {
          id: "goal:books",
          agentId: "director",
          agentName: "Director",
          title: "Keep books clean",
          outcome: "Read-only classification stays >= 95% auto precision",
          status: "active",
          pausedReason: null,
          lastRunAt: T0 - 6 * 60 * MINUTE,
          lastCheckIn: null,
        };
        const world = yield* Ref.make<FakeWorld>({
          goals: [goal],
          tasks: [],
          threads: [],
          planned: [],
        });

        yield* Effect.gen(function* () {
          const { store, scout, sql } = yield* setup;
          // Create the goal initiative more than 4 hours ago so initial creation doesn't hold it.
          const initRes = yield* store.command(
            {
              _tag: "initiative.create",
              title: goal.title,
              detail: goal.outcome,
              goalId: goal.id,
            },
            "system",
          );
          const initId = initRes.initiativeId!;
          const oldCreatedAt = DateTime.formatIso(DateTime.makeUnsafe(T0 - 5 * 60 * MINUTE));
          yield* sql`UPDATE director_initiatives SET created_at = ${oldCreatedAt} WHERE id = ${initId}`;

          // Park an item in needs_owner on this goal's initiative: must NOT block replenishment.
          const parked = yield* store.command(
            {
              _tag: "item.create",
              initiativeId: initId,
              title: "Parked question",
              spec: "Needs Owner",
            },
            "director",
          );
          yield* sql`UPDATE director_items SET state = 'needs_owner', question = 'Confirm?' WHERE id = ${parked.itemId!}`;

          yield* store.command({ _tag: "pause" }, "owner");
          yield* scout.scan({ force: true });
          assert.deepEqual((yield* Ref.get(world)).planned, []);
          yield* store.command({ _tag: "resume" }, "owner");
          // Tick 1 at T0: triggers first replenishment ask with 4-hour bucket key.
          yield* tick(scout);
          assert.deepEqual((yield* Ref.get(world)).planned, [
            `scout-goal:${goal.id}:${Math.floor(T0 / GOAL_REPLAN_COOLDOWN_MS)}`,
          ]);

          // Tick 2 at T0 + 2h (inside 4-hour cooldown): does NOT re-ask.
          yield* TestClock.adjust(`${2 * 60} minutes`);
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);

          // A previous ask is still waiting on the old planner thread past its cooldown.
          const messageId = `director-planner:scout-goal:${goal.id}:${Math.floor((T0 - 5 * 60 * MINUTE) / GOAL_REPLAN_COOLDOWN_MS)}`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('pending-plan', 'director-planner:director:codex', 1, 'codex', 'queued', ${oldCreatedAt}, json_object('userMessageId', ${messageId}))`;
          yield* TestClock.adjust(`${2 * 60 + 1} minutes`);
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);
          // Only a newer successful request for this exact goal supersedes the old queue entry.
          const newer = DateTime.formatIso(DateTime.makeUnsafe(T0));
          const background = "director-planner:director:codex:background";
          const nextMessage = "director-planner:" + (yield* Ref.get(world)).planned[0];
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
            VALUES ('replacement', ${background}, 1, 'codex', 'completed', ${newer}, ${newer},
              json_object('userMessageId', ${nextMessage.replace(goal.id, goal.id + ":extra")}))`;
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='failed',
            payload_json=json_object('userMessageId', ${nextMessage}) WHERE run_id='replacement'`;
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='replacement'`;
          // A second ask requested at or after the replacement still blocks duplication.
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('fresh', ${background}, 2, 'codex', 'queued', ${newer}, json_object('userMessageId', ${nextMessage}))`;
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed', completed_at=${newer} WHERE run_id='fresh'`;
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='starting',
            payload_json=json_set(payload_json, '$.admissionHoldReason', 'Waiting for a free slot')
            WHERE run_id='pending-plan'`;
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='queued',
            payload_json=json_object('userMessageId', ${messageId}) WHERE run_id='pending-plan'`;
          yield* tick(scout);
          const plannedAfterCooldown = (yield* Ref.get(world)).planned;
          assert.equal(plannedAfterCooldown.length, 2);
          assert.notEqual(plannedAfterCooldown[0], plannedAfterCooldown[1]);

          // A legacy daily-bucket (YYYY-MM-DD) unheld queued run with no completion must not
          // newly deadlock replanning even if reconciliation did not cancel it.
          const legacyMessageId = `director-planner:scout-goal:${goal.id}:2026-11-26`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('legacy-date-queued', 'director-planner:director:claude-2', 32, 'claudeAgent', 'queued', ${oldCreatedAt}, json_object('userMessageId', ${legacyMessageId}))`;
          yield* TestClock.adjust(`${4 * 60 + 1} minutes`);
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 3);
          // A live running legacy-date run still blocks replanning until it finishes.
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='legacy-date-queued'`;
          yield* TestClock.adjust(`${4 * 60 + 1} minutes`);
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 3);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='legacy-date-queued'`;

          // Queue an active item on the initiative and advance past another 4h cooldown -> blocked.
          yield* store.command(
            {
              _tag: "item.create",
              initiativeId: initId,
              title: "Active queued step",
              spec: "Run read-only audit",
            },
            "director",
          );
          yield* TestClock.adjust(`${4 * 60 + 1} minutes`);
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 3);
        }).pipe(
          Effect.provide(
            testLayer(world, { scoutDryRun: false, scoutGoals: true, scoutHealth: true }),
          ),
        );
      }),
  );

  it.effect(
    "a goal gets new steps when its only open work has been held for a day or sits under a paused outcome",
    () =>
      Effect.gen(function* () {
        const goal: ScoutGoalView = {
          id: "goal:leads",
          agentId: "director",
          agentName: "Director",
          title: "Answer every lead",
          outcome: "Every inquiry gets a first reply within a day",
          status: "active",
          pausedReason: null,
          lastRunAt: T0 - 6 * 60 * MINUTE,
          lastCheckIn: null,
        };
        const world = yield* Ref.make<FakeWorld>({
          goals: [goal],
          tasks: [],
          threads: [],
          planned: [],
        });

        yield* Effect.gen(function* () {
          const { store, scout, sql } = yield* setup;
          const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
          const outcome = (yield* store.command(
            {
              _tag: "initiative.create",
              title: goal.title,
              detail: goal.outcome,
              goalId: goal.id,
            },
            "system",
          )).initiativeId!;
          const longAgo = at(T0 - 5 * 60 * MINUTE);
          yield* sql`UPDATE director_initiatives SET created_at = ${longAgo}, updated_at = ${longAgo} WHERE id = ${outcome}`;
          const held = (yield* store.command(
            {
              _tag: "item.create",
              initiativeId: outcome,
              title: "Held step",
              spec: "Wait for the lane's budget.",
            },
            "director",
          )).itemId!;

          // Held for two hours: still the goal's open work.
          yield* sql`UPDATE director_items SET hold_reason = 'lane_budget', updated_at = ${at(T0 - 2 * 60 * MINUTE)} WHERE id = ${held}`;
          yield* tick(scout);
          assert.deepEqual((yield* Ref.get(world)).planned, []);

          // Held unchanged for over a day: the goal gets new steps, and the item stays queued.
          yield* sql`UPDATE director_items SET updated_at = ${at(T0 - 25 * 60 * MINUTE)} WHERE id = ${held}`;
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 1);
          assert.equal(
            (yield* store.board).items.find((item) => item.id === held)?.state,
            "queued",
          );

          // Queued work under a paused second outcome of the same goal does not count either.
          yield* sql`UPDATE director_items SET state = 'cancelled' WHERE id = ${held}`;
          const paused = (yield* store.command(
            {
              _tag: "initiative.create",
              title: "Second outcome for the same goal",
              detail: "Paused while the first outcome runs.",
              goalId: goal.id,
            },
            "system",
          )).initiativeId!;
          assert.notEqual(paused, outcome);
          yield* store.command(
            {
              _tag: "item.create",
              initiativeId: paused,
              title: "Step on the paused outcome",
              spec: "Waits until the outcome resumes.",
            },
            "director",
          );
          yield* sql`UPDATE director_initiatives SET status = 'paused' WHERE id = ${paused}`;
          yield* TestClock.adjust(`${4 * 60 + 1} minutes`);
          yield* tick(scout);
          assert.equal((yield* Ref.get(world)).planned.length, 2);
        }).pipe(
          Effect.provide(
            testLayer(world, { scoutDryRun: false, scoutGoals: true, scoutHealth: true }),
          ),
        );
      }),
  );

  it.effect(
    "calls reconcileSupersededPlannerRuns before checking pending plans so retired-thread stranded asks unblock replanning",
    () =>
      Effect.gen(function* () {
        const goal: ScoutGoalView = {
          id: "org:retired-stranded",
          agentId: "director",
          agentName: "Director",
          title: "Retired Stranded Goal",
          outcome: "Scout reconciles retired-thread queued run and replans",
          status: "active",
          pausedReason: null,
          lastRunAt: T0 - 6 * 60 * MINUTE,
          lastCheckIn: null,
        };
        const world = yield* Ref.make<FakeWorld>({
          tasks: [],
          threads: [],
          planned: [],
          goals: [goal],
        });
        const reconcileCalls: string[] = [];

        const layerWithReconcile = testLayer(
          world,
          {
            scoutDryRun: false,
            scoutGoals: true,
            scoutHealth: true,
          },
          undefined,
          (input, sql) =>
            Effect.gen(function* () {
              reconcileCalls.push(input.directorAgentId);
              yield* sql`
                UPDATE orchestration_v2_projection_runs
                SET status = 'cancelled'
                WHERE status = 'queued'
                  AND thread_id <> 'director-planner:director:codex:background'
                  AND json_extract(payload_json, '$.admissionHoldReason') IS NULL
                  AND json_extract(payload_json, '$.userMessageId') GLOB 'director-planner:scout-goal:*'
              `;
              return 1;
            }).pipe(Effect.orDie),
        );

        yield* Effect.gen(function* () {
          const { scout, store, sql } = yield* setup;
          const oldCreatedAt = DateTime.formatIso(DateTime.makeUnsafe(T0 - 5 * 60 * MINUTE));
          const initId = (yield* store.command(
            {
              _tag: "initiative.create",
              goalId: goal.id,
              title: "Unblock retired queue",
              detail: goal.outcome,
            },
            "system",
          )).initiativeId!;
          yield* sql`UPDATE director_initiatives SET created_at = ${oldCreatedAt} WHERE id = ${initId}`;

          // Seed an uncompleted numeric-bucket queued run stranded on retired :codex.
          const strandedMsg = `director-planner:scout-goal:${goal.id}:${Math.floor((T0 - 5 * 60 * MINUTE) / GOAL_REPLAN_COOLDOWN_MS)}`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('retired-uncompleted', 'director-planner:director:codex', 161, 'codex', 'queued', ${oldCreatedAt}, json_object('userMessageId', ${strandedMsg}))`;

          yield* tick(scout);
          assert.deepEqual(reconcileCalls, ["director"]);
          assert.deepEqual((yield* Ref.get(world)).planned, [
            `scout-goal:${goal.id}:${Math.floor(T0 / GOAL_REPLAN_COOLDOWN_MS)}`,
          ]);
        }).pipe(Effect.provide(layerWithReconcile));
      }),
  );

  it.effect("asks each open sales department for its next revenue item once a day", () =>
    Effect.gen(function* () {
      const goal = (key: string, extra: Partial<ScoutGoalView> = {}): ScoutGoalView => ({
        id: `org:${key}`,
        agentId: `org:${key}`,
        agentName: key,
        title: `${key} goal`,
        outcome: "More bookings",
        status: "active",
        pausedReason: null,
        // Its own check-in just ran, so the ordinary next-step ask stays quiet.
        lastRunAt: T0 + 30 * 60 * MINUTE,
        scheduleEnabled: true,
        lastCheckIn: null,
        ...extra,
      });
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        goals: [
          goal("growth-sales"),
          goal("acme-sales", { status: "paused", pausedReason: "owner" }),
          goal("other-sales", { scheduleEnabled: false }),
          goal("growth-marketing"),
          // Its standing goal's outcome was cancelled; the department's other goal is live.
          goal("third-sales"),
          goal("third-sales-renewals", { agentId: "org:third-sales" }),
        ],
      });
      yield* Effect.gen(function* () {
        const { scout, store, sql } = yield* setup;
        const old = DateTime.formatIso(DateTime.makeUnsafe(T0 - 5 * 60 * MINUTE));
        const outcomes = new Map<string, DirectorInitiativeId>();
        for (const key of [
          "growth-sales",
          "acme-sales",
          "other-sales",
          "growth-marketing",
          "third-sales",
          "third-sales-renewals",
        ]) {
          const created = yield* store.command(
            {
              _tag: "initiative.create",
              goalId: `org:${key}`,
              title: `Outcome number ${outcomes.size}`,
              detail: key,
            },
            "system",
          );
          outcomes.set(key, created.initiativeId!);
        }
        yield* sql`UPDATE director_initiatives SET created_at = ${old}`;
        yield* sql`UPDATE director_initiatives SET status = 'cancelled' WHERE goal_id = 'org:third-sales'`;
        const asked = Ref.get(world).pipe(
          Effect.map((w) => w.planned.map((key) => key.replace(/:\d+$/, "")).toSorted()),
        );

        // A ready item under a sales outcome counts, whoever does it.
        const ready = yield* store.command(
          {
            _tag: "item.create",
            initiativeId: outcomes.get("growth-sales")!,
            title: "Compare the open estimates",
            spec: "Read the export",
            laneAgentId: "director",
            jobKind: "research",
          },
          "director",
        );
        yield* tick(scout);
        assert.deepEqual(yield* asked, []);
        // Waiting for a free slot is still ready.
        yield* sql`UPDATE director_items SET hold_reason = 'waiting_for_lane' WHERE id = ${ready.itemId!}`;
        yield* tick(scout);
        assert.deepEqual(yield* asked, []);

        // Behind a hold it is not ready, but its department is not asked to pile up another one.
        const later = DateTime.formatIso(DateTime.makeUnsafe(T0 + 90 * 60 * MINUTE));
        yield* sql`UPDATE director_items SET hold_reason = 'provider_limit', next_attempt_at = ${later}
          WHERE id = ${ready.itemId!}`;
        yield* tick(scout);
        assert.deepEqual(yield* asked, ["scout-goal:org:third-sales-renewals"]);

        // Once it has started, nothing waits there: the department is asked for the next one.
        yield* sql`UPDATE director_items SET state = 'running', hold_reason = NULL, next_attempt_at = NULL
          WHERE id = ${ready.itemId!}`;
        yield* tick(scout);
        const once = ["scout-goal:org:growth-sales", "scout-goal:org:third-sales-renewals"];
        assert.deepEqual(yield* asked, once);
        yield* TestClock.adjust(20 * 60 * MINUTE);
        yield* tick(scout);
        assert.deepEqual(yield* asked, once);
        yield* TestClock.adjust(4 * 60 * MINUTE);
        yield* tick(scout);
        assert.deepEqual(yield* asked, [...once, ...once].toSorted());
      }).pipe(
        Effect.provide(
          testLayer(world, { scoutDryRun: false, scoutGoals: true, scoutHealth: false }),
        ),
      );
    }),
  );

  it.effect("asks a sales goal with no open work for its next steps, not only a revenue item", () =>
    Effect.gen(function* () {
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        goals: [
          {
            id: "org:growth-sales",
            agentId: "org:growth-sales",
            agentName: "Northwind Sales",
            title: "First paying clients",
            outcome: "More bookings",
            status: "active",
            pausedReason: null,
            lastRunAt: T0 - 6 * 60 * MINUTE,
            lastCheckIn: null,
          },
        ],
      });
      yield* Effect.gen(function* () {
        const { scout, store, sql } = yield* setup;
        yield* store.command(
          {
            _tag: "initiative.create",
            goalId: "org:growth-sales",
            title: "First paying clients",
            detail: "Sales",
          },
          "system",
        );
        const old = DateTime.formatIso(DateTime.makeUnsafe(T0 - 5 * 60 * MINUTE));
        yield* sql`UPDATE director_initiatives SET created_at = ${old}`;
        yield* tick(scout);
        yield* tick(scout);
        const events = yield* sql<{ summary: string; detail_json: string }>`
          SELECT summary, detail_json FROM director_events WHERE kind = 'scout.goal_planned'`;
        assert.equal(events.length, 1);
        assert.include(events[0]!.summary, "next steps");
        assert.notInclude(events[0]!.detail_json, "supplyFor");
      }).pipe(
        Effect.provide(
          testLayer(world, { scoutDryRun: false, scoutGoals: true, scoutHealth: false }),
        ),
      );
    }),
  );

  it.effect("does not call reconcileSupersededPlannerRuns during dryRun", () =>
    Effect.gen(function* () {
      const goal: ScoutGoalView = {
        id: "org:retired-stranded-dryrun",
        agentId: "director",
        agentName: "Director",
        title: "Retired Stranded DryRun Goal",
        outcome: "Dry-run scout must not mutate planner queues",
        status: "active",
        pausedReason: null,
        lastRunAt: T0 - 6 * 60 * MINUTE,
        lastCheckIn: null,
      };
      const world = yield* Ref.make<FakeWorld>({
        tasks: [],
        threads: [],
        planned: [],
        goals: [goal],
      });
      const reconcileCalls: string[] = [];

      const layerWithReconcile = testLayer(
        world,
        {
          scoutDryRun: true,
          scoutGoals: true,
          scoutHealth: true,
        },
        undefined,
        (input) =>
          Effect.sync(() => {
            reconcileCalls.push(input.directorAgentId);
            return 1;
          }),
      );

      yield* Effect.gen(function* () {
        const { scout, store, sql } = yield* setup;
        const oldCreatedAt = DateTime.formatIso(DateTime.makeUnsafe(T0 - 5 * 60 * MINUTE));
        const initId = (yield* store.command(
          {
            _tag: "initiative.create",
            goalId: goal.id,
            title: "Dry-run guard",
            detail: goal.outcome,
          },
          "system",
        )).initiativeId!;
        yield* sql`UPDATE director_initiatives SET created_at = ${oldCreatedAt} WHERE id = ${initId}`;

        yield* tick(scout);
        assert.deepEqual(reconcileCalls, []);
        assert.deepEqual((yield* Ref.get(world)).planned, []);
      }).pipe(Effect.provide(layerWithReconcile));
    }),
  );

  it.effect(
    "assigns jobKind build and resolves a ModelGuide model for threads and health items",
    () =>
      Effect.gen(function* () {
        const world = yield* Ref.make<FakeWorld>({
          tasks: [failedTask("nightly")],
          threads: [],
          planned: [],
          pullRequests: [
            {
              url: "https://github.com/savagedigitalsolutions/codewrench/pull/432",
              repository: "savagedigitalsolutions/codewrench",
              number: 432,
              title: "Fix flaky director test",
              state: "open",
              isDraft: false,
              checks: "failing",
              mergeable: "mergeable",
              labels: [],
              updatedAt: T0 - 5 * 60 * MINUTE,
              threads: [
                {
                  id: "thread-pr",
                  projectId: ProjectId.make("project-1"),
                  activeRun: false,
                  lastActivityAt: T0 - 5 * 60 * MINUTE,
                },
              ],
            },
          ],
          healthProbes: [
            {
              name: "audit-platform",
              result: {
                ok: true,
                lines: [{ id: "ci-runner", title: "CI runner offline" }],
              },
            },
          ],
        });
        const guideLayer = Layer.effect(
          ModelGuide.ModelGuide,
          Effect.gen(function* () {
            const service = yield* ModelGuide.ModelGuide;
            yield* service.set({
              version: 1,
              accounts: {
                antigravity_rm_2: { name: "Antigravity CS", effortOption: "effort" },
                antigravity_rm: { name: "Antigravity RM", effortOption: "effort" },
                local: { name: "Local" },
              },
              models: {
                "gemini-4-neon": "Gemini 4 Neon",
                "qwen4-35b-a3b": "Qwen4 35B-A3B",
              },
              jobs: {
                planning: {
                  instanceId: "antigravity_rm_2",
                  model: "gemini-4-neon",
                  effort: "high",
                  why: "Plan",
                },
                build: {
                  instanceId: "antigravity_rm_2",
                  model: "gemini-4-neon",
                  effort: "high",
                  why: "Build",
                },
                review: {
                  instanceId: "antigravity_rm",
                  model: "gemini-4-neon",
                  effort: "high",
                  why: "Review",
                },
                copy: {
                  instanceId: "antigravity_rm",
                  model: "gemini-4-neon",
                  effort: "medium",
                  why: "Copy",
                },
                research: {
                  instanceId: "antigravity_rm",
                  model: "gemini-4-neon",
                  effort: "medium",
                  why: "Research",
                },
                sweep: { instanceId: "local", model: "qwen4-35b-a3b", why: "Sweep" },
              },
            });
            return service;
          }),
        ).pipe(Layer.provide(ModelGuide.layer));

        yield* Effect.gen(function* () {
          const { store, scout } = yield* setup;
          const agents = yield* AgentWorkspace.AgentWorkspace;
          yield* agents.save({
            agent: {
              ...director,
              profile: {
                ...director.profile,
                id: "org:platform-engineering",
                name: "Platform Engineering",
                helperModelSelection: {
                  instanceId: ProviderInstanceId.make("local"),
                  model: "qwen4-35b-a3b",
                },
                org: {
                  company: "shared",
                  department: "Platform Engineering",
                  reportsTo: "director",
                  routes: ["source:health", "scope:threads:pull-requests"],
                },
              },
            },
            expectedRevision: 0,
          });
          // Two sightings confirm findings; cap is 2 per scan, so 4 ticks file all 3 items.
          for (let i = 0; i < 4; i++) yield* tick(scout);
          const items = yield* scoutItems(store);
          assert.lengthOf(items, 3);
          const byTitle = (substring: string) =>
            items.find((item) => item.title.includes(substring));

          const prItem = byTitle("savagedigitalsolutions/codewrench#432");
          const scheduleItem = byTitle("Scheduled task failed: Nightly job nightly");
          const probeItem = byTitle("CI runner offline");

          for (const filed of [prItem, scheduleItem, probeItem]) {
            assert.isDefined(filed);
            assert.equal(filed?.jobKind, "build");
            assert.equal(filed?.laneAgentId, "org:platform-engineering");
            assert.equal(filed?.model?.source, "guide");
            assert.equal(filed?.model?.selection.instanceId, "antigravity_rm_2");
            assert.equal(filed?.model?.selection.model, "gemini-4-neon");
          }
        }).pipe(
          Effect.provide(
            testLayer(world, {
              scoutDryRun: false,
              scoutHealth: true,
              scoutThreads: true,
            }).pipe(Layer.provide(guideLayer)),
          ),
        );
      }),
  );

  it.effect("preserves jobKind copy and dependent review for Scout-filed leads", () =>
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
              lines: [
                { id: "lead-plain", title: "Pricing inquiry" },
                { id: "lead-reviewed", title: "Disputed balance", review: true },
              ],
            },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const { store, scout } = yield* setup;
        for (let i = 0; i < 4; i++) yield* tick(scout);
        const items = yield* scoutItems(store);
        assert.lengthOf(items, 3);
        const byTitle = (substring: string) => items.find((item) => item.title.includes(substring));
        assert.equal(byTitle("Draft a reply for Pricing inquiry")?.jobKind, "copy");
        assert.equal(byTitle("Draft a reply for Disputed balance")?.jobKind, "copy");
        assert.equal(byTitle("Review the reply draft for Disputed balance")?.jobKind, "review");
      }).pipe(Effect.provide(testLayer(world, { scoutDryRun: false, scoutLeads: true })));
    }),
  );
});
