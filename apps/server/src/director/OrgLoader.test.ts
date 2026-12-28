// @effect-diagnostics nodeBuiltinImport:off - the fixture is a real folder on disk, as the parent copies it in.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DirectorItemModel,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type WorkspaceAgent,
  agentGoalTaskId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";
import * as OrgLoader from "./OrgLoader.ts";

const time = "2026-11-17T09:00:00.000Z";
const fable = { instanceId: ProviderInstanceId.make("claude-2"), model: "claude-fable-5-2" };
const opus = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };
const opusOnClaude2 = { instanceId: ProviderInstanceId.make("claude-2"), model: "claude-opus-5-5" };
const astraOnCodex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-astra" };

const existing = (id: string, extra: Partial<WorkspaceAgent> = {}): WorkspaceAgent => ({
  profile: {
    id,
    name: id,
    description: "",
    instructions: "Old instructions.",
    color: "#ffffff",
    pinned: true,
    projectKey: "",
    runtimeMode: "full-access",
    modelSelection: null,
    blockedToolGroups: ["computer"],
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [{ id: "m1", text: "Prefers short notes.", origin: "user", sources: [] }],
  primaryThreadId: `agent:${id}`,
  updatedAt: time,
  ...extra,
});

const goal = {
  enabled: true,
  title: "Answer every inquiry inside an hour",
  outcome: "Median first reply under an hour in business hours.",
  schedule: { type: "fixed_time", timeOfDay: "11:00" },
  autonomy: "act_and_report",
};

interface OrgFixture {
  version: number;
  companies: unknown[];
  agents: Array<Record<string, unknown>>;
  retire: unknown[];
}

const orgFile = (): OrgFixture => ({
  version: 1,
  companies: [
    { id: "office", name: "Office" },
    { id: "acme-studios", name: "Acme Studio", brief: "org/briefs/acme-studios.md" },
  ],
  agents: [
    {
      key: "director",
      agentId: "director",
      managed: true,
      name: "Director",
      description: "Runs the board.",
      company: "office",
      department: "Office",
      reportsTo: null,
      charter: "org/charters/director.md",
      model: fable,
      helperModel: opus,
      goal: null,
      wave: 1,
      laneDailyCapUsd: 1,
    },
    {
      key: "acme-sales",
      agentId: null,
      managed: true,
      name: "Acme Studio Sales",
      description: "Answers inquiries.",
      company: "acme-studios",
      department: "Sales",
      reportsTo: "director",
      routes: ["source:leads"],
      charter: "org/charters/acme-sales.md",
      model: fable,
      helperModel: null,
      goal,
      laneDailyCapUsd: 7,
    },
    {
      key: "career-apply",
      agentId: "personal",
      managed: false,
      name: "Career Apply",
      description: "Not managed.",
      company: "office",
      department: "Personal",
      reportsTo: null,
      charter: null,
      model: null,
      helperModel: null,
      goal: null,
    },
  ],
  retire: [{ agentId: "director", name: "Ignored", mergedInto: "acme-sales" }],
});

/** A user-data folder holding `org/org.json` and its charters, as the parent copies it in. */
const writeOrg = (file: unknown, charters: Record<string, string> = {}) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "org-loader-"));
  NodeFS.mkdirSync(NodePath.join(root, "org", "charters"), { recursive: true });
  for (const [key, text] of Object.entries({
    director: "Run the board.",
    "acme-sales": "Answer every inquiry.",
    ...charters,
  }))
    NodeFS.writeFileSync(NodePath.join(root, "org", "charters", `${key}.md`), text);
  const path = NodePath.join(root, "org", "org.json");
  NodeFS.writeFileSync(path, typeof file === "string" ? file : JSON.stringify(file));
  return path;
};

const rewriteOrg = (stateDir: string, file: unknown) => {
  NodeFS.writeFileSync(NodePath.join(stateDir, "org", "org.json"), JSON.stringify(file));
};

interface MockShell {
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: "full-access";
  readonly interactionMode: "default";
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly activeRunId: RunId | null;
}

const defaultShell: MockShell = {
  projectId: ProjectId.make("scratch"),
  providerInstanceId: fable.instanceId,
  modelSelection: fable,
  runtimeMode: "full-access",
  interactionMode: "default",
  archivedAt: null,
  deletedAt: null,
  activeRunId: null,
};

const launched: string[] = [];
const dispatched: OrchestrationV2ServerCommand[] = [];
const dispatchedPairs = (): ReadonlyArray<readonly [string, string | null]> =>
  dispatched.map((cmd) => [cmd.type, "threadId" in cmd ? cmd.threadId : null] as const);
let shells = new Map<string, MockShell | null>();
/** What the provider registry reports; empty unless a test sets it. */
let providers: ServerProvider[] = [];
const layer = OrgLoader.layer.pipe(
  Layer.provideMerge(AgentGoals.layer),
  Layer.provideMerge(ScheduledTaskService.layer),
  Layer.provideMerge(DirectorStore.layer),
  Layer.provideMerge(ModelGuide.layer),
  Layer.provideMerge(AgentWorkspace.layer),
  Layer.provide(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.sync(() => (shells.has(threadId) ? shells.get(threadId)! : defaultShell) as never),
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          if (
            (command.type === "thread.model-selection.set" || command.type === "provider.switch") &&
            shells.get(command.threadId) !== null
          ) {
            const prev = shells.get(command.threadId) ?? defaultShell;
            shells.set(command.threadId, {
              ...prev,
              providerInstanceId: command.modelSelection.instanceId,
              modelSelection: command.modelSelection,
            });
          }
          return { sequence: dispatched.length } as never;
        }),
      streamDomainEvents: Stream.empty,
    }),
  ),
  Layer.provide(
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.sync(() => {
          launched.push(input.threadId!);
          if (input.modelSelection) {
            shells.set(input.threadId!, {
              ...defaultShell,
              providerInstanceId: input.modelSelection.instanceId,
              modelSelection: input.modelSelection,
            });
          }
        }).pipe(Effect.as({} as never)),
    }),
  ),
  Layer.provide(
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") } as never),
    }),
  ),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.sync(() => providers),
    }),
  ),
  Layer.provide(ServerSettingsService.layerTest({ defaultRuntimeMode: "full-access" })),
  Layer.provideMerge(Scheduler.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
);

const seed = Effect.gen(function* () {
  launched.length = 0;
  dispatched.length = 0;
  shells = new Map();
  providers = [];
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: existing("director"), expectedRevision: 0 });
  yield* agents.save({ agent: existing("personal"), expectedRevision: 0 });
  const store = yield* DirectorStore.DirectorStore;
  yield* store.command({ _tag: "board.update", directorAgentId: "director" }, "owner");
  yield* store.command({ _tag: "lane.update", agentId: "director", dailyCapUsd: 3 }, "owner");
  return { agents, store, loader: yield* OrgLoader.OrgLoader };
});

const orgEvents = (store: DirectorStore.DirectorStore["Service"]) =>
  store
    .eventsPage({})
    .pipe(Effect.map((page) => page.events.filter((event) => event.kind.startsWith("org."))));

describe("OrgLoader", () => {
  it.live("creates and updates the listed agents, and a second load changes nothing", () =>
    Effect.gen(function* () {
      const { agents, store, loader } = yield* seed;
      const path = writeOrg(orgFile());
      const first = yield* loader.load(path);
      assert.equal(first.status, "loaded");
      if (first.status !== "loaded") return;
      assert.deepEqual(first.created, ["org:acme-sales"]);
      assert.deepEqual(first.goalsCreated, ["org:acme-sales"]);
      assert.deepEqual(first.refused, []);
      assert.isFalse(first.noDirector);

      const sales = yield* agents.read("org:acme-sales");
      assert.equal(sales.profile.instructions, "Answer every inquiry.");
      assert.equal(sales.profile.runtimeMode, "inherit");
      assert.deepEqual(sales.profile.modelSelection, fable);
      assert.isNull(sales.profile.helperModelSelection);
      assert.deepEqual(sales.profile.org, {
        company: "Acme Studio",
        department: "Sales",
        reportsTo: "director",
        routes: ["source:leads"],
      });
      assert.equal(sales.primaryThreadId, "agent:org:acme-sales");
      assert.deepEqual(launched, ["agent:org:acme-sales"]);
      assert.deepEqual(
        sales.goals?.map((g) => [g.id, g.status]),
        [["org:acme-sales", "active"]],
      );

      // The Director is updated in place; what the file does not own stays as it was.
      const director = yield* agents.read("director");
      assert.equal(director.profile.instructions, "Run the board.");
      assert.deepEqual(director.profile.helperModelSelection, opus);
      assert.equal(director.profile.runtimeMode, "full-access");
      assert.isTrue(director.profile.pinned);
      assert.deepEqual(director.profile.blockedToolGroups, ["computer"]);
      assert.equal(director.memories.length, 1);
      assert.isNull(director.archivedAt ?? null);

      // An unmanaged entry only gets its place in the organisation.
      const personal = yield* agents.read("personal");
      assert.equal(personal.profile.instructions, "Old instructions.");
      assert.equal(personal.profile.name, "personal");
      assert.equal(personal.profile.org?.department, "Personal");

      // Declarative lane limits in org.json sync to the board, while board-level settings stay untouched.
      const board = yield* store.board;
      assert.equal(board.lanes.find((lane) => lane.agentId === "director")?.dailyCapUsd, 1);
      assert.equal(board.lanes.find((lane) => lane.agentId === "org:acme-sales")?.dailyCapUsd, 7);
      assert.equal(board.directorAgentId, "director");

      const second = yield* loader.load(path);
      assert.equal(second.status, "loaded");
      if (second.status !== "loaded") return;
      assert.deepEqual(
        [second.created, second.updated, second.goalsCreated, second.goalsUpdated],
        [[], [], [], []],
      );
      assert.equal((yield* agents.read("org:acme-sales")).goals?.length, 1);
      // One event for the load that changed something, none for the one that did not.
      assert.deepEqual(
        (yield* orgEvents(store)).map((event) => event.kind),
        ["org.loaded"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.live("updates the organisation goal by its id, never resumes it, and names other goals", () =>
    Effect.gen(function* () {
      const { agents, loader } = yield* seed;
      yield* loader.load(writeOrg(orgFile()));
      const goals = yield* AgentGoals.AgentGoals;
      yield* goals.setStatus({
        agentId: "org:acme-sales",
        goalId: "org:acme-sales",
        status: "paused",
      });
      const own = yield* goals.upsertGoal({
        agentId: "org:acme-sales",
        title: "My own goal",
        outcome: "Kept as it is.",
        schedule: { type: "interval", everyMs: 86_400_000 },
        autonomy: "propose",
      });

      const file = orgFile();
      file.agents[1] = {
        ...file.agents[1]!,
        goal: { ...goal, title: "Answer inside 30 minutes" },
      };
      const next = yield* loader.load(writeOrg(file));
      assert.equal(next.status, "loaded");
      if (next.status !== "loaded") return;
      assert.deepEqual(next.goalsUpdated, ["org:acme-sales"]);
      assert.deepEqual(next.otherGoals, [{ agentId: "org:acme-sales", goalIds: [own.goal.id] }]);
      const saved = yield* agents.read("org:acme-sales");
      const org = saved.goals?.find((g) => g.id === "org:acme-sales");
      assert.equal(org?.title, "Answer inside 30 minutes");
      assert.equal(org?.status, "paused");
      assert.equal(saved.goals?.find((g) => g.id === own.goal.id)?.title, "My own goal");

      // Switching the goal off in the file leaves it as it is.
      file.agents[1] = { ...file.agents[1]!, goal: { ...goal, enabled: false } };
      yield* loader.load(writeOrg(file));
      assert.equal((yield* agents.read("org:acme-sales")).goals?.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.live("carries a goal's job kind to its task and keeps a task tagged by hand", () =>
    Effect.gen(function* () {
      const { agents, loader } = yield* seed;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const goals = yield* AgentGoals.AgentGoals;
      const goalTask = Effect.map(tasks.list(), ({ tasks: all }) =>
        all.find((task) => task.id === agentGoalTaskId("org:acme-sales")),
      );
      const typed = orgFile();
      typed.agents[1] = { ...typed.agents[1]!, goal: { ...goal, jobKind: "copy" } };
      const first = yield* loader.load(writeOrg(typed));
      assert.equal(first.status, "loaded");
      assert.equal((yield* goalTask)?.jobKind, "copy");
      const saved = (yield* agents.read("org:acme-sales")).goals?.[0];
      assert.equal(saved?.jobKind, "copy");

      // Unchanged on a second load, and kept when a status change rebuilds the task.
      const second = yield* loader.load(writeOrg(typed));
      assert.equal(second.status, "loaded");
      if (second.status !== "loaded") return;
      assert.deepEqual(second.goalsUpdated, []);
      yield* goals.setStatus({
        agentId: "org:acme-sales",
        goalId: "org:acme-sales",
        status: "paused",
      });
      assert.equal((yield* goalTask)?.jobKind, "copy");

      // Removing it from the file clears it.
      const third = yield* loader.load(writeOrg(orgFile()));
      assert.equal(third.status, "loaded");
      if (third.status !== "loaded") return;
      assert.deepEqual(third.goalsUpdated, ["org:acme-sales"]);
      assert.isNull((yield* goalTask)?.jobKind ?? null);
      assert.isUndefined((yield* agents.read("org:acme-sales")).goals?.[0]?.jobKind);

      // A task tagged by hand, for a goal with no kind in the file, keeps its tag.
      const task = (yield* goalTask)!;
      yield* tasks.upsert({ ...task, jobKind: "build" });
      const retitled = orgFile();
      retitled.agents[1] = { ...retitled.agents[1]!, goal: { ...goal, title: "Retitled" } };
      yield* loader.load(writeOrg(retitled));
      assert.equal((yield* goalTask)?.jobKind, "build");
    }).pipe(Effect.provide(layer)),
  );

  it.live("reopens a standing organisation goal mistakenly marked done on load and check", () =>
    Effect.gen(function* () {
      const filePath = writeOrg(orgFile());
      const stateDir = NodePath.dirname(NodePath.dirname(filePath));
      const withConfig = layer.pipe(
        Layer.provide(Layer.succeed(ServerConfig, { stateDir } as ServerConfig["Service"])),
      );
      yield* Effect.gen(function* () {
        const { agents, loader } = yield* seed;
        const first = yield* loader.check;
        assert.equal(first.status, "loaded");
        const goals = yield* AgentGoals.AgentGoals;

        // Marking an enabled standing org goal done is healed on load.
        yield* goals.setStatus(
          { agentId: "org:acme-sales", goalId: "org:acme-sales", status: "done" },
          { byAgent: true },
        );
        assert.equal(
          (yield* agents.read("org:acme-sales")).goals?.find((g) => g.id === "org:acme-sales")
            ?.status,
          "done",
        );
        const reloaded = yield* loader.load(filePath);
        assert.equal(reloaded.status, "loaded");
        if (reloaded.status !== "loaded") return;
        assert.deepEqual(reloaded.goalsUpdated, ["org:acme-sales"]);
        assert.equal(
          (yield* agents.read("org:acme-sales")).goals?.find((g) => g.id === "org:acme-sales")
            ?.status,
          "active",
        );

        // Marking it done again is also healed on check() even when org.json is unchanged.
        yield* goals.setStatus(
          { agentId: "org:acme-sales", goalId: "org:acme-sales", status: "done" },
          { byAgent: true },
        );
        const checked = yield* loader.check;
        assert.equal(checked.status, "unchanged");
        assert.equal(
          (yield* agents.read("org:acme-sales")).goals?.find((g) => g.id === "org:acme-sales")
            ?.status,
          "active",
        );
      }).pipe(Effect.provide(withConfig));
    }),
  );

  it.live("refuses an invalid file without changing anything, and records why once", () =>
    Effect.gen(function* () {
      const { agents, store, loader } = yield* seed;
      const before = yield* agents.list;
      const badReport = orgFile();
      badReport.agents[1] = { ...badReport.agents[1]!, reportsTo: "nobody" };
      for (const file of ["{ not json", { ...orgFile(), version: 2 }, badReport]) {
        const result = yield* loader.load(writeOrg(file));
        assert.equal(result.status, "invalid");
      }
      const result = yield* loader.load(writeOrg(badReport));
      assert.include(result.status === "invalid" ? result.reason : "", "nobody");
      assert.deepEqual(yield* agents.list, before);
      assert.isTrue((yield* orgEvents(store)).every((event) => event.kind === "org.invalid"));
    }).pipe(Effect.provide(layer)),
  );

  it.live("refuses one entry whose charter is too long or whose agent is gone or archived", () =>
    Effect.gen(function* () {
      const { agents, loader } = yield* seed;
      const director = yield* agents.read("director");
      yield* agents.save({
        agent: { ...director, archivedAt: time },
        expectedRevision: director.revision,
      });
      const file = orgFile();
      file.agents[2] = { ...file.agents[2]!, agentId: "gone" };
      const result = yield* loader.load(
        writeOrg(file, { "acme-sales": "x".repeat(OrgLoader.ORG_CHARTER_MAX_CHARS + 1) }),
      );
      assert.equal(result.status, "loaded");
      if (result.status !== "loaded") return;
      assert.deepEqual(
        result.refused.map((entry) => entry.key),
        ["director", "acme-sales", "career-apply"],
      );
      assert.deepEqual(result.created, []);
      // The archived agent stays archived and untouched.
      const after = yield* agents.read("director");
      assert.equal(after.archivedAt, time);
      assert.equal(after.profile.instructions, "Old instructions.");
    }).pipe(Effect.provide(layer)),
  );

  it.live("says so when the board has no Director, and does not set one", () =>
    Effect.gen(function* () {
      const { store, loader } = yield* seed;
      yield* store.command({ _tag: "board.update", directorAgentId: null }, "owner");
      const result = yield* loader.load(writeOrg(orgFile()));
      assert.isTrue(result.status === "loaded" && result.noDirector);
      assert.isNull((yield* store.board).directorAgentId);
      const [event] = yield* orgEvents(store);
      assert.include(event?.summary ?? "", "no Director");
    }).pipe(Effect.provide(layer)),
  );

  it.live("does nothing while the file is absent", () =>
    Effect.gen(function* () {
      const { store, loader } = yield* seed;
      const result = yield* loader.load(NodePath.join(NodeOS.tmpdir(), "no-such-org", "org.json"));
      assert.equal(result.status, "absent");
      assert.deepEqual(yield* orgEvents(store), []);
    }).pipe(Effect.provide(layer)),
  );

  it.live("moving an agent to another model moves its goal task and primary thread with it", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      yield* loader.load(writeOrg(orgFile()));
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const goalTask = Effect.map(tasks.list(), ({ tasks: all }) =>
        all.find((task) => task.id === agentGoalTaskId("org:acme-sales")),
      );
      assert.deepEqual((yield* goalTask)?.modelSelection, fable);
      assert.deepEqual(dispatched, []);

      // Same provider instance (`claude-2`), different model -> `thread.model-selection.set`.
      const sameProvider = orgFile();
      sameProvider.agents[1] = { ...sameProvider.agents[1]!, model: opusOnClaude2 };
      yield* loader.load(writeOrg(sameProvider));
      assert.deepEqual((yield* goalTask)?.modelSelection, opusOnClaude2);
      assert.deepEqual(dispatchedPairs(), [["thread.model-selection.set", "agent:org:acme-sales"]]);
      assert.deepEqual(shells.get("agent:org:acme-sales")?.modelSelection, opusOnClaude2);

      // Different provider instance (`claude-2` -> `codex`) -> `provider.switch`.
      dispatched.length = 0;
      const crossProvider = orgFile();
      crossProvider.agents[1] = { ...crossProvider.agents[1]!, model: astraOnCodex };
      const next = yield* loader.load(writeOrg(crossProvider));
      assert.equal(next.status, "loaded");
      if (next.status !== "loaded") return;
      assert.deepEqual(next.goalsUpdated, []);
      assert.deepEqual((yield* goalTask)?.modelSelection, astraOnCodex);
      assert.deepEqual(dispatchedPairs(), [["provider.switch", "agent:org:acme-sales"]]);
      assert.deepEqual(shells.get("agent:org:acme-sales")?.modelSelection, astraOnCodex);
    }).pipe(Effect.provide(layer)),
  );

  it.live(
    "self-heals an already-drifted primary thread without interrupting active runs or touching archived/missing/unmanaged threads",
    () =>
      Effect.gen(function* () {
        const stateDir = NodePath.dirname(NodePath.dirname(writeOrg(orgFile())));
        const withConfig = layer.pipe(
          Layer.provide(Layer.succeed(ServerConfig, { stateDir } as ServerConfig["Service"])),
        );
        yield* Effect.gen(function* () {
          const { agents, loader } = yield* seed;
          // Unmanaged `personal` entry has a primary thread on a different model: never touched.
          const personal = yield* agents.read("personal");
          yield* agents.save({
            agent: { ...personal, profile: { ...personal.profile, modelSelection: astraOnCodex } },
            expectedRevision: personal.revision,
          });
          shells.set("agent:personal", {
            ...defaultShell,
            providerInstanceId: fable.instanceId,
            modelSelection: fable,
          });

          const first = yield* loader.check;
          assert.equal(first.status, "loaded");
          dispatched.length = 0;

          // `org:acme-sales` already has `profile.modelSelection === astraOnCodex` in the store,
          // matching the updated org.json (`updated` will be empty), while its primary thread is
          // still drifted on `fable` AND currently running an active turn.
          const sales = yield* agents.read("org:acme-sales");
          yield* agents.save({
            agent: { ...sales, profile: { ...sales.profile, modelSelection: astraOnCodex } },
            expectedRevision: sales.revision,
          });
          const file = orgFile();
          file.agents[1] = { ...file.agents[1]!, model: astraOnCodex };
          rewriteOrg(stateDir, file);

          shells.set("agent:org:acme-sales", {
            ...defaultShell,
            providerInstanceId: fable.instanceId,
            modelSelection: fable,
            activeRunId: RunId.make("run-busy"),
          });

          const whileBusy = yield* loader.check;
          assert.equal(whileBusy.status, "loaded");
          if (whileBusy.status !== "loaded") return;
          assert.deepEqual(whileBusy.updated, []);
          // Active run is not interrupted, and unmanaged `personal` is ignored.
          assert.deepEqual(dispatched, []);

          // Archived and missing primary threads are left untouched as well.
          shells.set("agent:org:acme-sales", {
            ...defaultShell,
            providerInstanceId: fable.instanceId,
            modelSelection: fable,
            archivedAt: time,
          });
          assert.equal((yield* loader.check).status, "unchanged");
          assert.deepEqual(dispatched, []);

          shells.set("agent:org:acme-sales", null);
          assert.equal((yield* loader.check).status, "unchanged");
          assert.deepEqual(dispatched, []);

          // Once the primary thread is live and idle again, the next `check` self-heals it even
          // though `org.json` has not changed (`status === "unchanged"`).
          shells.set("agent:org:acme-sales", {
            ...defaultShell,
            providerInstanceId: fable.instanceId,
            modelSelection: fable,
            activeRunId: null,
          });
          const healed = yield* loader.check;
          assert.equal(healed.status, "unchanged");
          assert.deepEqual(dispatchedPairs(), [["provider.switch", "agent:org:acme-sales"]]);
          assert.deepEqual(shells.get("agent:org:acme-sales")?.modelSelection, astraOnCodex);

          // A subsequent check when aligned dispatches nothing.
          dispatched.length = 0;
          assert.equal((yield* loader.check).status, "unchanged");
          assert.deepEqual(dispatched, []);
        }).pipe(Effect.provide(withConfig));
      }),
  );
});

const guideFile = {
  version: 1,
  accounts: { claudeAgent: { name: "Claude 1", effortOption: "effort" } },
  models: { "claude-fable-5-2": "Fable 5.2" },
  jobs: Object.fromEntries(
    ["planning", "build", "review", "copy", "research", "sweep"].map((kind) => [
      kind,
      { instanceId: "claudeAgent", model: "claude-fable-5-2", effort: "high", why: "Judgement." },
    ]),
  ),
};
const writeModels = (guide: unknown) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "org-models-"));
  const file = NodePath.join(root, "models.json");
  NodeFS.writeFileSync(file, JSON.stringify(guide));
  return file;
};

describe("OrgLoader model guide", () => {
  it.live("round trips ordered fallback lists through the guide loader and stored item codec", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const guide = yield* ModelGuide.ModelGuide;
      const codec = Schema.fromJsonString(DirectorItemModel);
      for (const name of ["fallback", "fallbacks"]) {
        const planning = {
          ...guideFile.jobs.planning,
          [name]: [{ instanceId: "agy", model: "gemini-4-neon" }, astraOnCodex],
        };
        const result = yield* loader.loadModels(
          writeModels({ ...guideFile, jobs: { ...guideFile.jobs, planning } }),
        );
        assert.equal(result.status, "loaded");
        const model = ModelGuide.resolveItemModel({
          guide: yield* guide.current,
          jobKind: "planning",
          pinned: null,
        });
        assert.isNotNull(model);
        const stored = yield* Schema.encodeEffect(codec)(model!);
        const recovered = yield* Schema.decodeEffect(codec)(stored);
        assert.deepEqual(
          recovered.fallbacks?.map((f) => f.instanceId),
          ["agy", "codex"],
        );
        assert.deepEqual(recovered.fallback, recovered.fallbacks?.[0]);
      }
    }).pipe(Effect.provide(layer)),
  );
  it.live("refuses aliases that would change a private lane's dispatch identity", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      for (const [key, agentId] of [
        ["finance-admin", "alias"],
        ["alias", "org:finance-admin"],
      ] as const) {
        const file = orgFile();
        file.agents[1] = { ...file.agents[1]!, key, agentId };
        const result = yield* loader.load(writeOrg(file));
        assert.equal(result.status, "invalid");
        assert.include(result.status === "invalid" ? result.reason : "", "private");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.live("refuses a Finance seat with a nonlocal owner or helper model", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const local = { instanceId: "local", model: "qwen4-35b-a3b-think" };
      for (const field of ["model", "helperModel"]) {
        const file = orgFile();
        file.agents[1] = {
          ...file.agents[1]!,
          key: "finance-admin",
          charter: null,
          model: local,
          helperModel: local,
          [field]: opus,
        };
        const result = yield* loader.load(writeOrg(file));
        assert.equal(result.status, "loaded");
        if (result.status === "loaded")
          assert.isTrue(
            result.refused.some((r) => r.key === "finance-admin" && r.reason.includes("local")),
          );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.live("puts a valid guide in use and records it on the timeline", () =>
    Effect.gen(function* () {
      const { store, loader } = yield* seed;
      const guide = yield* ModelGuide.ModelGuide;
      const result = yield* loader.loadModels(writeModels(guideFile));
      assert.deepEqual(result, { status: "loaded", warnings: [] });
      assert.equal((yield* guide.current)?.jobs.planning.model, "claude-fable-5-2");
      const [event] = yield* orgEvents(store);
      assert.equal(event?.kind, "org.models");
    }).pipe(Effect.provide(layer)),
  );

  it.live("a missing or invalid guide leaves items on their agents' own models", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const guide = yield* ModelGuide.ModelGuide;
      yield* loader.loadModels(writeModels(guideFile));
      assert.isNotNull(yield* guide.current);

      // A job kind left out is refused whole: half a guide is not used.
      const { review: _review, ...fewer } = guideFile.jobs;
      const invalid = yield* loader.loadModels(writeModels({ ...guideFile, jobs: fewer }));
      assert.equal(invalid.status, "invalid");
      assert.isNull(yield* guide.current);

      yield* loader.loadModels(writeModels(guideFile));
      const missing = yield* loader.loadModels(
        NodePath.join(NodeOS.tmpdir(), "no-such-org", "models.json"),
      );
      assert.equal(missing.status, "absent");
      assert.isNull(yield* guide.current);
    }).pipe(Effect.provide(layer)),
  );
});

/** A Claude subscription account; `usedPercent` null means no usage reading has landed yet. */
const claudeAccount = (instanceId: string, usedPercent: number | null) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: "claudeAgent",
    displayName: instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "claude-fable-5-2" }, { slug: "claude-opus-5-5" }],
    ...(usedPercent === null
      ? {}
      : {
          usageLimits: {
            checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
            windows: [{ id: "seven_day", kind: "weekly", label: "Week", usedPercent }],
          },
        }),
  }) as unknown as ServerProvider;

describe("OrgLoader and the account rebalance", () => {
  const onClaude1 = { ...fable, instanceId: ProviderInstanceId.make("claudeAgent") };
  const onClaude2 = fable;
  const onClaude3 = { ...fable, instanceId: ProviderInstanceId.make("claude-3") };
  const directorOn = (model: unknown) => {
    const file = orgFile();
    file.agents[0] = { ...file.agents[0]!, model };
    return file;
  };

  /** The Director as the rebalance leaves it: moved from Claude 1 to Claude 2, and recorded. */
  const moveDirector = Effect.gen(function* () {
    const agents = yield* AgentWorkspace.AgentWorkspace;
    const store = yield* DirectorStore.DirectorStore;
    const director = yield* agents.read("director");
    yield* agents.save({
      agent: { ...director, profile: { ...director.profile, modelSelection: onClaude2 } },
      expectedRevision: director.revision,
    });
    yield* store.appendEvent({
      kind: "rebalance.moved",
      actor: "system",
      laneAgentId: "director",
      summary: "Moved Director from Claude 1 to Claude 2.",
      detail: { field: "modelSelection", from: onClaude1, to: onClaude2, reason: "test" },
    });
  });
  const directorModel = Effect.map(
    Effect.flatMap(AgentWorkspace.AgentWorkspace, (agents) => agents.read("director")),
    (agent) => agent.profile.modelSelection,
  );

  it.live("a load after a start leaves a moved owner where it is until a reading shows room", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const path = writeOrg(directorOn(onClaude1));
      yield* loader.load(path);
      assert.deepEqual(yield* directorModel, onClaude1);
      assert.deepEqual(shells.get("agent:director")?.modelSelection, onClaude1);
      yield* moveDirector;
      dispatched.length = 0;

      // Just after a start: no usage reading for Claude 1 yet, or no catalog at all.
      // `moveDirector` changed `profile.modelSelection` to `onClaude2` while `agent:director`'s
      // shell was still on `onClaude1`; the load keeps `profile.modelSelection` on `onClaude2`
      // and brings the drifted primary thread onto `onClaude2` (`provider.switch`).
      for (const listed of [[], [claudeAccount("claudeAgent", null)]]) {
        providers = listed;
        const again = yield* loader.load(path);
        assert.equal(again.status, "loaded");
        if (again.status !== "loaded") return;
        assert.deepEqual(again.updated, []);
        assert.deepEqual(yield* directorModel, onClaude2);
        assert.deepEqual(shells.get("agent:director")?.modelSelection, onClaude2);
      }
      assert.deepEqual(dispatchedPairs(), [["provider.switch", "agent:director"]]);

      // A reading that Claude 1 is still full keeps both profile and primary thread on Claude 2.
      providers = [claudeAccount("claudeAgent", 91), claudeAccount("claude-2", 57)];
      yield* loader.load(path);
      assert.deepEqual(yield* directorModel, onClaude2);
      assert.deepEqual(shells.get("agent:director")?.modelSelection, onClaude2);

      // Once Claude 1 has room, org.json's account applies to both profile and primary thread.
      dispatched.length = 0;
      providers = [claudeAccount("claudeAgent", 30), claudeAccount("claude-2", 57)];
      yield* loader.load(path);
      assert.deepEqual(yield* directorModel, onClaude1);
      assert.deepEqual(shells.get("agent:director")?.modelSelection, onClaude1);
      assert.deepEqual(dispatchedPairs(), [["provider.switch", "agent:director"]]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("does not restore a moved seat to an unavailable or metered endpoint", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const path = writeOrg(directorOn(onClaude1));
      yield* loader.load(path);
      yield* moveDirector;
      for (const override of [
        { enabled: false },
        { installed: false },
        { availability: "unavailable" },
        { auth: { status: "unauthenticated" } },
        { auth: { status: "authenticated", type: "apiKey" } },
        { models: [] },
      ] as const) {
        providers = [
          { ...claudeAccount("claudeAgent", 3), ...override },
          claudeAccount("claude-2", 40),
        ];
        yield* loader.load(path);
        assert.deepEqual(yield* directorModel, onClaude2);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.live("an edit naming another account takes effect when that account has room", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      yield* loader.load(writeOrg(directorOn(onClaude1)));
      yield* moveDirector;
      const edited = writeOrg(directorOn(onClaude3));

      providers = [claudeAccount("claudeAgent", 91), claudeAccount("claude-3", null)];
      yield* loader.load(edited);
      assert.deepEqual(yield* directorModel, onClaude2);

      providers = [claudeAccount("claudeAgent", 91), claudeAccount("claude-3", 12)];
      const applied = yield* loader.load(edited);
      assert.isTrue(
        applied.status === "loaded" &&
          applied.updated.some(
            (change) => change.agentId === "director" && change.fields.includes("modelSelection"),
          ),
      );
      assert.deepEqual(yield* directorModel, onClaude3);
      assert.deepEqual(shells.get("agent:director")?.modelSelection, onClaude3);
    }).pipe(Effect.provide(layer)),
  );

  it.live("keeps a moved owner off its own account while that account is at its agent floor", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const path = writeOrg(directorOn(onClaude1));
      const withFloor = {
        ...guideFile,
        accounts: {
          ...guideFile.accounts,
          claudeAgent: { ...guideFile.accounts.claudeAgent, agentFloorPercent: 40 },
        },
      };
      assert.equal((yield* loader.loadModels(writeModels(withFloor))).status, "loaded");
      yield* loader.load(path);
      yield* moveDirector;

      providers = [claudeAccount("claudeAgent", 60), claudeAccount("claude-2", 57)];
      yield* loader.load(path);
      assert.deepEqual(yield* directorModel, onClaude2);

      providers = [claudeAccount("claudeAgent", 59), claudeAccount("claude-2", 57)];
      yield* loader.load(path);
      assert.deepEqual(yield* directorModel, onClaude1);
    }).pipe(Effect.provide(layer)),
  );

  it.live("an edit to another model applies at once, whatever the accounts report", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      yield* loader.load(writeOrg(directorOn(onClaude1)));
      yield* moveDirector;
      yield* loader.load(writeOrg(directorOn(opus)));
      assert.deepEqual(yield* directorModel, opus);
      assert.deepEqual(shells.get("agent:director")?.modelSelection, opus);
    }).pipe(Effect.provide(layer)),
  );
});

describe("OrgLoader declarative lane sync", () => {
  const laneEvents = (store: DirectorStore.DirectorStore["Service"]) =>
    store
      .eventsPage({})
      .pipe(Effect.map((page) => page.events.filter((event) => event.kind === "lane.updated")));

  it.live(
    "syncs laneMaxConcurrent and laneDailyCapUsd from org.json, stays idempotent on reload, and preserves omitted fields",
    () =>
      Effect.gen(function* () {
        const { store, loader } = yield* seed;
        const file = orgFile();
        file.agents[0] = {
          ...file.agents[0]!,
          laneMaxConcurrent: 4,
          laneDailyCapUsd: null,
        };
        file.agents[1] = {
          ...file.agents[1]!,
          laneMaxConcurrent: 6,
          laneDailyCapUsd: 15,
        };
        const path = writeOrg(file);

        const first = yield* loader.load(path);
        assert.equal(first.status, "loaded");
        let board = yield* store.board;
        const directorLane = board.lanes.find((lane) => lane.agentId === "director");
        const salesLane = board.lanes.find((lane) => lane.agentId === "org:acme-sales");
        assert.equal(directorLane?.maxConcurrent, 4);
        assert.isNull(directorLane?.dailyCapUsd);
        assert.equal(salesLane?.maxConcurrent, 6);
        assert.equal(salesLane?.dailyCapUsd, 15);

        const eventsAfterFirst = yield* laneEvents(store);
        const second = yield* loader.load(path);
        assert.equal(second.status, "loaded");
        const eventsAfterSecond = yield* laneEvents(store);
        assert.equal(eventsAfterSecond.length, eventsAfterFirst.length);

        // Omitting lane fields leaves existing lane values untouched.
        const omitted = orgFile();
        const { laneDailyCapUsd: _d, ...directorWithoutLane } = omitted.agents[0]!;
        const { laneDailyCapUsd: _s, ...salesWithoutLane } = omitted.agents[1]!;
        omitted.agents[0] = directorWithoutLane;
        omitted.agents[1] = salesWithoutLane;
        yield* loader.load(writeOrg(omitted));
        board = yield* store.board;
        assert.equal(board.lanes.find((lane) => lane.agentId === "director")?.maxConcurrent, 4);
        assert.isNull(board.lanes.find((lane) => lane.agentId === "director")?.dailyCapUsd);
        assert.equal(
          board.lanes.find((lane) => lane.agentId === "org:acme-sales")?.maxConcurrent,
          6,
        );
        assert.equal(
          board.lanes.find((lane) => lane.agentId === "org:acme-sales")?.dailyCapUsd,
          15,
        );
      }).pipe(Effect.provide(layer)),
  );

  it.live("rejects laneMaxConcurrent above the ceiling or negative laneDailyCapUsd", () =>
    Effect.gen(function* () {
      const { loader } = yield* seed;
      const tooHigh = orgFile();
      tooHigh.agents[1] = { ...tooHigh.agents[1]!, laneMaxConcurrent: 7 } as never;
      assert.equal((yield* loader.load(writeOrg(tooHigh))).status, "invalid");

      const negativeCap = orgFile();
      negativeCap.agents[1] = { ...negativeCap.agents[1]!, laneDailyCapUsd: -1 };
      assert.equal((yield* loader.load(writeOrg(negativeCap))).status, "invalid");
    }).pipe(Effect.provide(layer)),
  );
});
