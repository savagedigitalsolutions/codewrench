import * as NodeCrypto from "node:crypto";

import {
  AgentGoalAutonomy,
  AgentGoalJobKind,
  AgentGoalOutcome,
  AgentGoalTitle,
  CommandId,
  DIRECTOR_LANE_CONCURRENCY_MAX,
  ModelSelection,
  OrgModelGuide,
  ProjectId,
  ScheduledTaskUpsertSchedule,
  ThreadId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { hasRoom } from "@t3tools/shared/accountMeters";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Quota from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { agentFloor, floorState } from "./AccountPacing.ts";
import {
  isRebalanced,
  placeFromOrg,
  readLastMoves,
  placementCapacity,
} from "./AccountPlacement.ts";
import { claudeOnlyRule, isClaudeAccount, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";

/** The longest charter the loader accepts; an agent's instructions hold at most this much. */
export const ORG_CHARTER_MAX_CHARS = 16_000;
const CHECK_EVERY_MS = 60_000;

const name = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

const OrgEntry = Schema.Struct({
  key: name(80),
  agentId: Schema.NullOr(name(240)),
  managed: Schema.optional(Schema.Boolean),
  name: name(80),
  description: Schema.String.check(Schema.isMaxLength(240)),
  company: name(80),
  department: name(80),
  reportsTo: Schema.NullOr(name(80)),
  routes: Schema.optional(Schema.Array(name(200)).check(Schema.isMaxLength(50))),
  projectKey: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_000)))),
  charter: Schema.optional(Schema.NullOr(name(500))),
  model: Schema.optional(Schema.NullOr(ModelSelection)),
  helperModel: Schema.optional(Schema.NullOr(ModelSelection)),
  laneMaxConcurrent: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: DIRECTOR_LANE_CONCURRENCY_MAX })),
  ),
  laneDailyCapUsd: Schema.optional(
    Schema.NullOr(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  goal: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        enabled: Schema.Boolean,
        title: AgentGoalTitle,
        outcome: AgentGoalOutcome,
        schedule: ScheduledTaskUpsertSchedule,
        autonomy: AgentGoalAutonomy,
        /** The Model Guide job the goal's wakes run as, which opts them into `wakeFallbacks`. */
        jobKind: Schema.optional(AgentGoalJobKind),
      }),
    ),
  ),
});
type OrgEntry = typeof OrgEntry.Type;

/** `<userdata>/org/org.json`. Fields the loader does not use (`retire`, `wave`) are ignored; lane limits sync when specified. */
export const OrgFile = Schema.Struct({
  version: Schema.Literal(1),
  companies: Schema.Array(Schema.Struct({ id: name(80), name: name(80) })),
  agents: Schema.Array(OrgEntry).check(Schema.isMaxLength(200)),
});
const decodeOrgFile = Schema.decodeUnknownEffect(Schema.fromJsonString(OrgFile));
const decodeModelGuide = Schema.decodeUnknownEffect(Schema.fromJsonString(OrgModelGuide));

/** What reading `<userdata>/org/models.json` found; the guide in use is null unless `loaded`. */
export type ModelGuideLoadResult =
  | { readonly status: "absent" }
  | { readonly status: "unchanged" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "loaded"; readonly warnings: ReadonlyArray<string> };

const decodeProjectKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

/** The id the loader gives an agent and its organisation goal when the file names none. */
const orgAgentId = (key: string) => `org:${key}`;
const orgGoalId = (key: string) => `org:${key}`;

export interface OrgLoadChanges {
  readonly created: ReadonlyArray<string>;
  /** Agent id to the fields the load changed on it. */
  readonly updated: ReadonlyArray<{ readonly agentId: string; readonly fields: string[] }>;
  readonly goalsCreated: ReadonlyArray<string>;
  readonly goalsUpdated: ReadonlyArray<string>;
  /** Goals agents hold under other ids; left as they are for the owner to decide on. */
  readonly otherGoals: ReadonlyArray<{ readonly agentId: string; readonly goalIds: string[] }>;
  readonly refused: ReadonlyArray<{ readonly key: string; readonly reason: string }>;
  readonly noDirector: boolean;
}

export type OrgLoadResult =
  | { readonly status: "absent" }
  | { readonly status: "unchanged" }
  | { readonly status: "invalid"; readonly reason: string }
  /** Reading or applying failed part-way; the next check tries again. */
  | { readonly status: "failed" }
  | ({ readonly status: "loaded" } & OrgLoadChanges);

export class OrgLoader extends Context.Service<
  OrgLoader,
  {
    /** Reads `<userdata>/org/org.json` and applies it when its content changed since the last check. */
    readonly check: Effect.Effect<OrgLoadResult>;
    /** Applies the file at `path` now, whether or not it changed. */
    readonly load: (path: string) => Effect.Effect<OrgLoadResult>;
    /**
     * Reads `<userdata>/org/models.json` and puts it in use when its content changed. A missing
     * or invalid file takes the guide out of use, so items run on their agents' own models.
     */
    readonly checkModels: Effect.Effect<ModelGuideLoadResult>;
    /** Reads the model guide at `path` and puts it in use (or out of use) now. */
    readonly loadModels: (path: string) => Effect.Effect<ModelGuideLoadResult>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/director/OrgLoader") {}

const sameJson = (left: unknown, right: unknown) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const goals = yield* AgentGoals.AgentGoals;
  const store = yield* DirectorStore.DirectorStore;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const settings = yield* ServerSettingsService;
  const config = yield* Effect.serviceOption(ServerConfig);
  const guide = yield* ModelGuide.ModelGuide;
  const quota = yield* Effect.serviceOption(Quota.ProviderQuotaStore);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const sql = yield* SqlClient.SqlClient;
  let lastHash: string | null = null;
  let managedAgentIds = new Set<string>();
  let managedStandingGoals = new Map<string, string>();
  // Undefined until the first check, so a guide missing from the start is logged once.
  let lastModelsHash: string | null | undefined = undefined;

  const record = (
    kind: "org.loaded" | "org.invalid" | "org.models",
    summary: string,
    detail: object,
  ) =>
    store
      .appendEvent({ kind, actor: "kernel", summary, detail: { ...detail } })
      .pipe(Effect.ignore);

  /** The file's problems that make the whole load unsafe; an empty list when it can be applied. */
  const fileProblems = (file: typeof OrgFile.Type) => {
    const keys = new Set<string>();
    const problems: string[] = [];
    const companies = new Set(file.companies.map((company) => company.id));
    const ids = new Set<string>();
    for (const entry of file.agents) {
      if (keys.has(entry.key)) problems.push(`The key ${entry.key} is listed twice.`);
      keys.add(entry.key);
      const id = entry.agentId ?? orgAgentId(entry.key);
      const canonical = orgAgentId(entry.key);
      if (id !== canonical && (isClaudeOnlyLane(id) || isClaudeOnlyLane(canonical)))
        problems.push("A private lane must keep its canonical agent ID.");
      if (ids.has(id)) problems.push(`The agent ${id} is listed twice.`);
      ids.add(id);
      if (!companies.has(entry.company))
        problems.push(`${entry.key} names the company ${entry.company}, which is not listed.`);
    }
    for (const entry of file.agents) {
      if (entry.reportsTo !== null && !keys.has(entry.reportsTo))
        problems.push(
          `${entry.key} reports to ${entry.reportsTo}, which is not a key in the file.`,
        );
    }
    return problems;
  };

  const primaryThread = (agent: WorkspaceAgent) =>
    Effect.gen(function* () {
      const current = yield* settings.getSettings;
      const key = agent.profile.projectKey
        ? decodeProjectKey(agent.profile.projectKey)
        : Option.none();
      const projectId = Option.isSome(key)
        ? ProjectId.make(key.value[1])
        : (yield* folders.ensureScratchProject).projectId;
      const modelSelection = agent.profile.modelSelection ?? current.defaultModelSelection;
      if (modelSelection === null) return yield* Effect.fail("there is no model to run it on");
      const threadId = ThreadId.make(`agent:${agent.profile.id}`);
      yield* launcher.launch({
        commandId: CommandId.make(`agent-primary-create:${agent.profile.id}`),
        threadId,
        projectId,
        title: agent.profile.name,
        prepareOnly: true,
        modelSelection,
        runtimeMode: current.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "agent",
        creationSource: "server",
      });
      return threadId;
    });

  /**
   * Aligns a managed agent's live primary thread shell with its effective `profile.modelSelection`
   * (including any active account-rebalance placement) without interrupting an active run or
   * touching missing/archived threads.
   */
  const syncPrimaryThreadModel = (agent: WorkspaceAgent): Effect.Effect<void> =>
    Effect.gen(function* () {
      const wanted = agent.profile.modelSelection;
      if (!agent.primaryThreadId || agent.archivedAt || wanted === null) return;
      const threadId = ThreadId.make(agent.primaryThreadId);
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null) return;
      if (shell.archivedAt !== null || (shell.deletedAt ?? null) !== null) return;
      if (shell.activeRunId !== null) return;
      const currentInstanceId = shell.providerInstanceId ?? shell.modelSelection.instanceId;
      if (
        currentInstanceId === wanted.instanceId &&
        modelSelectionsEqual(shell.modelSelection, wanted)
      ) {
        return;
      }
      yield* threads.dispatch({
        type: modelSelectionCommandType(currentInstanceId, wanted),
        commandId: CommandId.make(`org-primary-thread-model:${NodeCrypto.randomUUID()}`),
        threadId,
        modelSelection: wanted,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Primary thread could not follow the agent's model", {
          agentId: agent.profile.id,
          threadId: agent.primaryThreadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const syncManagedPrimaryThreads = Effect.gen(function* () {
    if (managedAgentIds.size === 0 && managedStandingGoals.size === 0) return;
    const all = yield* agents.list;
    for (const agent of all) {
      if (managedAgentIds.has(agent.profile.id)) {
        yield* syncPrimaryThreadModel(agent);
      }
      const standingGoalId = managedStandingGoals.get(agent.profile.id);
      if (standingGoalId !== undefined) {
        const goal = agent.goals?.find((candidate) => candidate.id === standingGoalId);
        if (goal?.status === "done") {
          yield* goals
            .setStatus({ agentId: agent.profile.id, goalId: standingGoalId, status: "active" })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Standing org goal could not be reopened", {
                  agentId: agent.profile.id,
                  goalId: standingGoalId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
        }
      }
    }
  }).pipe(Effect.ignoreCause);

  const apply = (root: string, file: typeof OrgFile.Type) =>
    Effect.gen(function* () {
      const board = yield* store.board;
      // Owners the account rebalance moved keep that account until it is safe to go back.
      const currentSettings = yield* settings.getSettings;
      const rebalancing = currentSettings.director2.accountRebalance;
      const lastMoves = rebalancing
        ? yield* readLastMoves.pipe(Effect.provideService(SqlClient.SqlClient, sql))
        : new Map<string, ModelSelection>();
      const currentGuide = yield* guide.current;
      const capacity =
        lastMoves.size > 0 && Option.isSome(registry)
          ? yield* placementCapacity(
              yield* registry.value.getProviders.pipe(Effect.orElseSucceed(() => [])),
              currentSettings,
              DateTime.toEpochMillis(yield* DateTime.now),
              quota,
            )
          : null;
      const hasRoomOn = (instanceId: string, model: string) => {
        const meter = capacity?.meterFor(instanceId, model);
        return (
          meter !== undefined &&
          hasRoom(meter) &&
          floorState(meter, agentFloor(currentGuide, instanceId)) === "clear" &&
          capacity?.offers(instanceId, model) === true
        );
      };
      const all = yield* agents.list;
      const byId = new Map(all.map((agent) => [agent.profile.id, agent]));
      const idOf = new Map(file.agents.map((e) => [e.key, e.agentId ?? orgAgentId(e.key)]));
      const companyName = new Map(file.companies.map((company) => [company.id, company.name]));
      const now = DateTime.formatIso(yield* DateTime.now);
      const created: string[] = [];
      const updated: Array<{ agentId: string; fields: string[] }> = [];
      const goalsCreated: string[] = [];
      const goalsUpdated: string[] = [];
      const otherGoals: Array<{ agentId: string; goalIds: string[] }> = [];
      const refused: Array<{ key: string; reason: string }> = [];
      const activeManagedIds = new Set<string>();
      const activeManagedStandingGoals = new Map<string, string>();

      const charterOf = (entry: OrgEntry) =>
        entry.charter == null
          ? Effect.succeed<string | null>(null)
          : fs.readFileString(path.resolve(root, entry.charter)).pipe(
              Effect.map((text) => text.trim()),
              Effect.mapError(() => `its charter ${entry.charter} could not be read`),
              Effect.flatMap((text) =>
                text.length > ORG_CHARTER_MAX_CHARS
                  ? Effect.fail(
                      `its charter is ${text.length} characters, over the ${ORG_CHARTER_MAX_CHARS} limit`,
                    )
                  : Effect.succeed<string | null>(text),
              ),
            );

      for (const entry of file.agents) {
        yield* Effect.gen(function* () {
          const id = idOf.get(entry.key)!;
          const managed = entry.managed !== false;
          const existing = byId.get(id);
          if (existing === undefined && entry.agentId !== null)
            return yield* Effect.fail(`the agent ${entry.agentId} is not on the team`);
          if (existing?.archivedAt) return yield* Effect.fail("the agent is archived");
          const org = {
            company: companyName.get(entry.company) ?? entry.company,
            department: entry.department,
            reportsTo: entry.reportsTo === null ? null : (idOf.get(entry.reportsTo) ?? null),
            ...(entry.routes === undefined ? {} : { routes: entry.routes }),
          };
          const charter = managed ? yield* charterOf(entry) : null;
          const placed = (
            field: "modelSelection" | "helperModelSelection",
            wanted: ModelSelection | null,
          ) =>
            wanted === null || existing === undefined || !isRebalanced(entry)
              ? wanted
              : placeFromOrg({
                  current: existing.profile[field] ?? null,
                  org: wanted,
                  fallbacks: ModelGuide.fallbacksForSelection(currentGuide, wanted, id),
                  lastMove: lastMoves.get(`${id}:${field}`) ?? null,
                  orgHasRoom: hasRoomOn(wanted.instanceId, wanted.model),
                });
          const base: WorkspaceAgent = existing ?? {
            profile: {
              id,
              name: entry.name,
              description: entry.description,
              instructions: "",
              color: "#3b82f6",
              pinned: false,
              projectKey: "",
              runtimeMode: "inherit",
              modelSelection: null,
            },
            revision: 0,
            archive: null,
            memories: [],
            primaryThreadId: null,
            recovery: {
              disposition: "ready",
              summary: "Created by the organisation file.",
              blockers: [],
              verifiedAt: now,
              evidence: [`Organisation file entry ${entry.key}.`],
            },
            updatedAt: now,
          };
          const profile = managed
            ? {
                ...base.profile,
                name: entry.name,
                description: entry.description,
                ...(charter === null ? {} : { instructions: charter }),
                ...(entry.projectKey == null ? {} : { projectKey: entry.projectKey }),
                ...(entry.model === undefined
                  ? {}
                  : { modelSelection: placed("modelSelection", entry.model) }),
                ...(entry.helperModel === undefined
                  ? {}
                  : { helperModelSelection: placed("helperModelSelection", entry.helperModel) }),
                org,
              }
            : { ...base.profile, org };
          const laneId = isClaudeOnlyLane(id) ? id : orgAgentId(entry.key);
          if (
            managed &&
            isClaudeOnlyLane(laneId) &&
            (!profile.modelSelection ||
              [profile.modelSelection, profile.helperModelSelection].some(
                (model) =>
                  model &&
                  (!isClaudeAccount(model.instanceId) || ModelGuide.retiredModel(model.model)),
              ))
          ) {
            return yield* Effect.fail(claudeOnlyRule(laneId));
          }
          const fields = (
            [
              "name",
              "description",
              "instructions",
              "projectKey",
              "modelSelection",
              "helperModelSelection",
              "org",
            ] as const
          ).filter((field) => !sameJson(base.profile[field], profile[field]));
          let agent = base;
          if (existing === undefined) {
            agent = yield* agents.save({ agent: { ...base, profile }, expectedRevision: 0 });
            created.push(id);
          } else if (fields.length > 0) {
            agent = yield* agents.save({
              agent: { ...existing, profile },
              expectedRevision: existing.revision,
            });
            updated.push({ agentId: id, fields });
            // A goal task copies the agent's model; a moved agent's waits move with it.
            if (fields.includes("modelSelection") || fields.includes("helperModelSelection")) {
              yield* goals.syncAgentTasks(id).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Goal tasks could not follow the new model", {
                    agentId: id,
                    reason: error.reason,
                  }),
                ),
              );
            }
          }
          // An agent the loader made gets its conversation, also when an earlier load stopped short.
          let createdPrimaryThread = false;
          if (agent.primaryThreadId === null && id === orgAgentId(entry.key)) {
            const threadId = yield* primaryThread(agent);
            agent = yield* agents.save({
              agent: {
                ...agent,
                primaryThreadId: threadId,
                threadIds: [...new Set([...(agent.threadIds ?? []), threadId])],
              },
              expectedRevision: agent.revision,
            });
            createdPrimaryThread = true;
          }
          if (managed) {
            activeManagedIds.add(id);
            if (!createdPrimaryThread) {
              yield* syncPrimaryThreadModel(agent);
            }
          }
          if (managed && entry.goal?.enabled === true) {
            const goalId = orgGoalId(entry.key);
            activeManagedStandingGoals.set(id, goalId);
            const goal = agent.goals?.find((candidate) => candidate.id === goalId);
            const wanted = {
              title: entry.goal.title,
              outcome: entry.goal.outcome,
              schedule: entry.goal.schedule,
              autonomy: entry.goal.autonomy,
            };
            // The auditor keeps its required model and a Claude-only lane its own accounts, so
            // neither takes a job kind (which would route its wakes through the guide).
            const jobKind =
              id === orgAgentId("system-auditor") || isClaudeOnlyLane(id)
                ? undefined
                : entry.goal.jobKind;
            const kindChanged = goal?.jobKind !== jobKind;
            const differs =
              goal === undefined ||
              kindChanged ||
              goal.title !== wanted.title ||
              goal.outcome !== wanted.outcome ||
              goal.autonomy !== wanted.autonomy ||
              !sameJson(goal.schedule, wanted.schedule);
            if (differs) {
              yield* goals
                .upsertGoal(
                  { agentId: id, goalId, ...wanted },
                  {
                    createWithId: true,
                    // Only a change is written, so a task tagged by hand keeps its kind.
                    ...(kindChanged ? { jobKind: jobKind ?? null } : {}),
                  },
                )
                .pipe(Effect.mapError((error) => `its goal could not be saved (${error.reason})`));
              (goal === undefined ? goalsCreated : goalsUpdated).push(goalId);
            }
            // Standing org goals are ongoing department responsibilities; reopen if marked done,
            // while leaving an owner-paused goal untouched.
            if (goal?.status === "done") {
              yield* goals
                .setStatus({ agentId: id, goalId, status: "active" })
                .pipe(
                  Effect.mapError(
                    (error) => `its standing goal could not be reopened (${error.reason})`,
                  ),
                );
              if (!goalsUpdated.includes(goalId)) goalsUpdated.push(goalId);
            }
          }
          if (entry.laneMaxConcurrent !== undefined || entry.laneDailyCapUsd !== undefined) {
            const existingLane = board.lanes.find((lane) => lane.agentId === id);
            const currentMax = existingLane?.maxConcurrent ?? 1;
            const currentCap = existingLane?.dailyCapUsd ?? null;
            const maxChanged =
              entry.laneMaxConcurrent !== undefined && currentMax !== entry.laneMaxConcurrent;
            const capChanged =
              entry.laneDailyCapUsd !== undefined && currentCap !== entry.laneDailyCapUsd;
            if (maxChanged || capChanged) {
              yield* store
                .command(
                  {
                    _tag: "lane.update",
                    agentId: id,
                    ...(entry.laneMaxConcurrent !== undefined
                      ? { maxConcurrent: entry.laneMaxConcurrent }
                      : {}),
                    ...(entry.laneDailyCapUsd !== undefined
                      ? { dailyCapUsd: entry.laneDailyCapUsd }
                      : {}),
                  },
                  "system",
                )
                .pipe(
                  Effect.mapError((error) => `its lane could not be updated (${error.message})`),
                );
            }
          }
          const others = (agent.goals ?? [])
            .map((goal) => goal.id)
            .filter((goalId) => goalId !== orgGoalId(entry.key));
          if (others.length > 0) otherGoals.push({ agentId: id, goalIds: others });
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              const reason = typeof error === "string" ? error : `it failed (${error._tag})`;
              refused.push({ key: entry.key, reason });
            }),
          ),
        );
      }
      managedAgentIds = activeManagedIds;
      managedStandingGoals = activeManagedStandingGoals;
      return {
        created,
        updated,
        goalsCreated,
        goalsUpdated,
        otherGoals,
        refused,
        noDirector: board.directorAgentId === null,
      } satisfies OrgLoadChanges;
    });

  const load: OrgLoader["Service"]["load"] = (filePath) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(filePath).pipe(Effect.option);
      if (Option.isNone(text)) return { status: "absent" } as const;
      const decoded = yield* decodeOrgFile(text.value).pipe(
        Effect.mapError((error) => `The file does not match the expected shape: ${error.message}`),
        Effect.flatMap((file) => {
          const problems = fileProblems(file);
          return problems.length === 0 ? Effect.succeed(file) : Effect.fail(problems.join(" "));
        }),
        Effect.result,
      );
      if (decoded._tag === "Failure") {
        const reason = decoded.failure.slice(0, 2_000);
        yield* record("org.invalid", "The organisation file was not loaded; nothing changed.", {
          reason,
        });
        return { status: "invalid", reason } as const;
      }
      // Charter paths are relative to the folder above the one holding org.json.
      const changes = yield* apply(path.dirname(path.dirname(filePath)), decoded.success);
      const changed =
        changes.created.length +
          changes.updated.length +
          changes.goalsCreated.length +
          changes.goalsUpdated.length >
        0;
      if (changed || changes.refused.length > 0) {
        const parts = [
          `${changes.created.length} created`,
          `${changes.updated.length} updated`,
          `${changes.goalsCreated.length + changes.goalsUpdated.length} goals saved`,
          ...(changes.refused.length > 0 ? [`${changes.refused.length} entries refused`] : []),
        ];
        yield* record(
          "org.loaded",
          `Organisation file loaded: ${parts.join(", ")}.${
            changes.noDirector ? " The board has no Director set; the loader does not set one." : ""
          }`,
          changes,
        );
      }
      return { status: "loaded", ...changes } as const;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("organisation file could not be loaded", {
          cause: Cause.pretty(cause),
        }).pipe(Effect.as({ status: "failed" } as const)),
      ),
    );

  const check: OrgLoader["Service"]["check"] = Effect.gen(function* () {
    if (Option.isNone(config)) return { status: "absent" } as const;
    const filePath = path.join(config.value.stateDir, "org", "org.json");
    const text = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isNone(text)) {
      lastHash = null;
      managedAgentIds = new Set();
      managedStandingGoals = new Map();
      return { status: "absent" } as const;
    }
    const hash = NodeCrypto.createHash("sha256").update(text.value).digest("hex");
    if (hash === lastHash) {
      yield* syncManagedPrimaryThreads;
      return { status: "unchanged" } as const;
    }
    const result = yield* load(filePath);
    // A load that failed outright is tried again next minute; a refused file waits for an edit.
    if (result.status !== "failed") lastHash = hash;
    return result;
  });

  const applyModels = (text: string) =>
    Effect.gen(function* () {
      const decoded = yield* decodeModelGuide(text).pipe(Effect.result);
      if (decoded._tag === "Failure") {
        const reason =
          `The file does not match the expected shape: ${decoded.failure.message}`.slice(0, 2_000);
        yield* guide.set(null);
        yield* Effect.logWarning("model guide refused; items run on their agents' own models", {
          reason,
        });
        yield* record(
          "org.models",
          "The model guide was not loaded; items run on their agents' own models.",
          { reason },
        );
        return { status: "invalid", reason } as const;
      }
      const providers = Option.isSome(registry)
        ? yield* registry.value.getProviders.pipe(Effect.orElseSucceed(() => []))
        : [];
      // Slugs are only checked against a catalog that has loaded; an empty one says nothing.
      const warnings =
        providers.length === 0 ? [] : ModelGuide.guideProblems(decoded.success, providers);
      if (warnings.length > 0)
        yield* Effect.logWarning("model guide does not match the server", {
          warnings,
        });
      yield* guide.set(decoded.success);
      // Kernel startup can precede the first guide load. Recheck waiting reviewer
      // assignments once the actual routing policy is available.
      yield* store.clearStaleStops.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Director question reconciliation failed", error),
        ),
      );
      yield* record(
        "org.models",
        `Model guide loaded.${warnings.length > 0 ? ` ${warnings.join(" ")}` : ""}`.slice(0, 2_000),
        { warnings },
      );
      return { status: "loaded", warnings } as const;
    });

  /** Applies the guide at `filePath`; `skipIfSame` returns `unchanged` when its content is. */
  const readModels = (filePath: string, skipIfSame: boolean) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(filePath).pipe(Effect.option);
      if (Option.isNone(text)) {
        if (lastModelsHash !== null) {
          yield* guide.set(null);
          yield* Effect.logWarning(
            "no model guide at org/models.json; items run on their agents' own models",
          );
        }
        lastModelsHash = null;
        return { status: "absent" } as const;
      }
      const hash = NodeCrypto.createHash("sha256").update(text.value).digest("hex");
      if (skipIfSame && hash === lastModelsHash) return { status: "unchanged" } as const;
      lastModelsHash = hash;
      return yield* applyModels(text.value);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("model guide could not be read", { cause: Cause.pretty(cause) }).pipe(
          Effect.andThen(guide.set(null)),
          Effect.as({ status: "absent" } as const),
        ),
      ),
    );

  const checkModels: OrgLoader["Service"]["checkModels"] = Option.isNone(config)
    ? Effect.succeed({ status: "absent" })
    : readModels(path.join(config.value.stateDir, "org", "models.json"), true);
  const loadModels: OrgLoader["Service"]["loadModels"] = (filePath) => readModels(filePath, false);

  const start: OrgLoader["Service"]["start"] = () =>
    forkParked(
      checkModels.pipe(
        Effect.andThen(check),
        Effect.repeat(Schedule.spaced(CHECK_EVERY_MS)),
        Effect.asVoid,
      ),
    );

  return OrgLoader.of({ check, load, checkModels, loadModels, start });
});

export const layer = Layer.effect(OrgLoader, make);
