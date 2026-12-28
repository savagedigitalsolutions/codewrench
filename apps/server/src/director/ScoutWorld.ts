import {
  AGENT_BRIEF_TASK_ID,
  goalIdFromTaskId,
  isDirectorWorkerThread,
  type DirectorBoard,
  type DirectorWaitingExternalQuestion,
  type OrchestrationV2ThreadShell,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { threadPullRequestsOf } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeOS from "node:os";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ProcessRunner } from "../processRunner.ts";
import {
  extractGitHubPullRequestOwner,
  isGitHubRepositoryResolutionError,
  makeGitHubAccountScope,
  mergeGitHubTokenEnv,
} from "../sourceControl/gitHubAccountScope.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { directorItemIdOfThread } from "./DirectorDispatch.ts";
import { listExternalQuestions } from "./ExternalInboxBridge.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  isPrivateScoutThread,
  parseAgentStateEntry,
  parsePullRequestAnswer,
  parseProbeOutput,
  pullRequestQuery,
  type GitHubPullRequestFacts,
  type ScoutAgentStateEntry,
  type ScoutGoalView,
  type ScoutProbeLine,
  type ScoutProviderView,
  type ScoutPullRequestView,
  type ScoutScheduleView,
  type ScoutThreadView,
} from "./ScoutSources.ts";

/** Something the scout could not read; that source says nothing this scan. */
export class ScoutReadError extends Schema.TaggedError<ScoutReadError>()("ScoutReadError", {
  reason: Schema.String,
}) {}

export interface ScoutProbeResult {
  readonly name: string;
  readonly result:
    | { readonly ok: true; readonly lines: ReadonlyArray<ScoutProbeLine> }
    | { readonly ok: false; readonly error: string };
}

/**
 * How the Director scout reads the world, as plain views. One service so the scout's logic is
 * tested with a fake world, and so every read that can fail says so instead of returning empty.
 */
export class ScoutWorld extends Context.Service<
  ScoutWorld,
  {
    readonly threads: Effect.Effect<ReadonlyArray<ScoutThreadView>, ScoutReadError>;
    /**
     * Open pull requests linked to live conversations, read fresh from the host, for those the
     * links' last known state says may need work. Fails as a whole if one cannot be read.
     */
    readonly pullRequests: (
      threads: ReadonlyArray<ScoutThreadView>,
      now: number,
    ) => Effect.Effect<
      {
        readonly views: ReadonlyArray<ScoutPullRequestView>;
        /** Linked pull requests the host did not answer for. */
        readonly unreadable: ReadonlyArray<string>;
      },
      ScoutReadError
    >;
    /** This seat's agent-state entries and the seat's name (null when it is not known). */
    readonly agentState: Effect.Effect<
      { readonly seat: string | null; readonly entries: ReadonlyArray<ScoutAgentStateEntry> },
      ScoutReadError
    >;
    readonly schedules: Effect.Effect<ReadonlyArray<ScoutScheduleView>, ScoutReadError>;
    readonly providers: Effect.Effect<ReadonlyArray<ScoutProviderView>, ScoutReadError>;
    readonly goals: Effect.Effect<ReadonlyArray<ScoutGoalView>, ScoutReadError>;
    /** Open Team Inbox questions from Team Inbox Team Chat, when the bridge is configured. */
    readonly externalQuestions?: Effect.Effect<
      ReadonlyArray<DirectorWaitingExternalQuestion>,
      ScoutReadError
    >;
    /** Runs every probe in `<probes>/<kind>/`; a probe that fails reports that, not empty. */
    readonly probes: (kind: "health" | "leads") => Effect.Effect<ReadonlyArray<ScoutProbeResult>>;
  }
>()("t3/director/ScoutWorld") {}

type ScheduleBinding = Pick<ScoutScheduleView, "id" | "threadId" | "runThreadId">;

/** Read bindings even for disabled tasks and rows whose schedule no longer decodes. */
export const scheduleBindings = (sql: SqlClient.SqlClient) => sql<ScheduleBinding>`
  SELECT task_id AS id, thread_id AS threadId, run_thread_id AS runThreadId
  FROM scheduled_tasks WHERE thread_id IS NOT NULL OR run_thread_id IS NOT NULL`;

/** Ownership outlives activation. Retain only identifiers for excluded work. */
export const scoutPrivacy = (
  team: readonly WorkspaceAgent[],
  bindings: readonly ScheduleBinding[] = [],
  board?: DirectorBoard,
) => {
  const goals = new Set<string>();
  const tasks = new Set<string>();
  const threads = new Set<string>();
  for (const agent of team) {
    const restricted = isClaudeOnlyLane(agent.profile.id);
    if (restricted) {
      if (agent.primaryThreadId) threads.add(agent.primaryThreadId);
      for (const id of agent.threadIds ?? []) threads.add(id);
    }
    for (const goal of agent.goals ?? []) {
      if (!restricted && !isClaudeOnlyLane(goal.id)) continue;
      goals.add(goal.id);
      if (goal.scheduledTaskId) tasks.add(goal.scheduledTaskId);
    }
  }
  const privateGoal = (id: string) => isClaudeOnlyLane(id) || goals.has(id);
  const initiatives = new Set(
    board?.initiatives.filter((i) => i.goalId !== null && privateGoal(i.goalId)).map((i) => i.id),
  );
  const items = new Set<string>();
  for (const item of board?.items ?? []) {
    if (
      isClaudeOnlyLane(item.laneAgentId) ||
      isClaudeOnlyLane(item.requestedByAgentId) ||
      (item.initiativeId !== null && initiatives.has(item.initiativeId))
    ) {
      items.add(item.id);
      if (item.threadId) threads.add(item.threadId);
    }
  }
  const privateThread = (id: string | null | undefined) =>
    !!id &&
    (threads.has(id) ||
      isPrivateScoutThread(id, privateGoal) ||
      items.has(directorItemIdOfThread(id) ?? ""));
  const privateTask = (id: string) => {
    const goal = goalIdFromTaskId(id);
    return tasks.has(id) || (goal !== null && privateGoal(goal));
  };
  for (const task of bindings) {
    if (!privateTask(task.id) && !privateThread(task.threadId) && !privateThread(task.runThreadId))
      continue;
    tasks.add(task.id);
    if (task.threadId) threads.add(task.threadId);
    if (task.runThreadId) threads.add(task.runThreadId);
  }
  return {
    privateGoal,
    privateThread,
    privateSource: (key: string) => {
      if (key.startsWith("schedule:")) return privateTask(key.slice("schedule:".length));
      if (key.startsWith("thread:") && key.endsWith(":stopped"))
        return privateThread(key.slice("thread:".length, -":stopped".length));
      return false;
    },
    privateItem: (id: string) => items.has(id),
    visibleThread: (thread: Pick<ScoutThreadView, "id" | "lineage">) =>
      !privateThread(thread.id) &&
      !privateThread(thread.lineage?.rootThreadId) &&
      !privateThread(thread.lineage?.parentThreadId),
    visibleSchedule: (task: ScheduleBinding) =>
      !privateTask(task.id) && !privateThread(task.threadId) && !privateThread(task.runThreadId),
  };
};

const ms = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

const threadView = (shell: OrchestrationV2ThreadShell, now: number): ScoutThreadView => {
  const snoozed = shell.snoozedUntil != null && DateTime.toEpochMillis(shell.snoozedUntil) > now;
  const settled =
    shell.settledOverride === "settled" ||
    (shell.settledAt !== null && shell.settledOverride !== "active");
  return {
    id: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    createdBy: shell.createdBy,
    lineage: shell.lineage,
    subagent: shell.lineage.relationshipToParent === "subagent",
    directorWorker: isDirectorWorkerThread(shell.id),
    putAway: shell.archivedAt !== null || settled || snoozed,
    status: shell.status,
    stoppedByRestart: shell.stoppedByRestart === true,
    activeRun: shell.activeRunId !== null,
    latestRunId: shell.latestRunId,
    latestRunCompletedAt: ms(shell.latestRunCompletedAt),
    latestUserMessageAt: ms(shell.latestUserMessageAt),
    lastError: shell.lastError ?? null,
    lastErrorClass: shell.lastErrorClass ?? null,
    autoResumes: shell.limitRecovery?.autoResume === true,
    pullRequests: threadPullRequestsOf(shell)
      .filter((link) => link.source !== "stack-dismissed")
      .filter((link) => (link.snapshot?.state ?? "open") === "open")
      .filter((link) => link.snapshot?.isDraft !== true)
      .map((link) => ({
        url: link.url,
        repository: link.repository,
        number: link.number,
        lastKnownUpdatedAt:
          link.snapshot?.updatedAt == null ? null : Date.parse(link.snapshot.updatedAt),
      })),
    lastActivityAt: Math.max(
      ms(shell.latestRunCompletedAt) ?? 0,
      ms(shell.latestUserMessageAt) ?? 0,
      ms(shell.updatedAt) ?? 0,
    ),
  };
};

/** Links whose last known update is older than this are history; the host is not asked. */
const PR_LOOKBACK_MS = 8 * 24 * 60 * 60_000;
/** Each pull request is read from the host at most this often. */
const PR_CACHE_MS = 25 * 60_000;
const GH_TIMEOUT = "30 seconds";

/** Pull requests asked about in one GraphQL request. */
const PR_BATCH = 25;
const GraphQlAnswer = Schema.fromJsonString(Schema.Unknown);
const decodeGraphQlAnswer = Schema.decodeUnknownOption(GraphQlAnswer);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const scheduler = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const config = yield* Effect.serviceOption(ServerConfig);
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const home = process.env.HOME ?? "";
  const kbDir = process.env.KB_DIR ?? path.join(home, "knowledge-base");
  const probesDir =
    process.env.CODEWRENCH_DIRECTOR_PROBES ??
    path.join(
      Option.isSome(config) ? config.value.baseDir : path.join(home, ".codewrench"),
      "director-probes",
    );
  const prCache = new Map<
    string,
    { readonly at: number; readonly value: GitHubPullRequestFacts }
  >();

  const readThreads = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* threads.getShellSnapshot({ location: "active" });
    const privacy = scoutPrivacy(yield* agents.list, yield* scheduleBindings(sql));
    return snapshot.threads.filter(privacy.visibleThread).map((shell) => threadView(shell, now));
  }).pipe(
    Effect.mapError(() => new ScoutReadError({ reason: "Could not read the conversations." })),
  );

  const accountScope = makeGitHubAccountScope(({ host, user }) =>
    runner
      .run({
        command: "gh",
        args: ["auth", "token", "--user", user, "--hostname", host],
        cwd: NodeOS.tmpdir(),
        env: { GH_DEBUG: "" },
        timeout: GH_TIMEOUT,
        maxOutputBytes: 16 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((output) => {
          const token = output.stdout.trim();
          return output.code === 0 && token.length > 0 ? token : null;
        }),
        Effect.catchCause(() => Effect.succeed(null)),
      ),
  );

  /** Facts for each pull request, fresh at most every PR_CACHE_MS; unanswered ones are absent. */
  const readPullRequests = (urls: ReadonlyArray<string>, now: number) =>
    Effect.gen(function* () {
      const facts = new Map<string, GitHubPullRequestFacts>();
      const stale: string[] = [];
      for (const url of urls) {
        const cached = prCache.get(url);
        if (cached !== undefined && now - cached.at < PR_CACHE_MS) facts.set(url, cached.value);
        else stale.push(url);
      }

      // Group by repository owner so each GraphQL batch can be scoped to that owner's `gh` account
      // without mixing private repositories across different accounts in one query.
      const groups = new Map<string, { readonly owner: string | null; readonly urls: string[] }>();
      for (const url of stale) {
        const owner = extractGitHubPullRequestOwner(url);
        const key = owner?.toLowerCase() ?? "";
        const existing = groups.get(key);
        if (existing !== undefined) {
          existing.urls.push(url);
        } else {
          groups.set(key, { owner, urls: [url] });
        }
      }

      for (const group of groups.values()) {
        for (let start = 0; start < group.urls.length; start += PR_BATCH) {
          const batch = group.urls.slice(start, start + PR_BATCH);
          const query = pullRequestQuery(batch);
          if (query === null) continue;
          const args = ["api", "graphql", "-f", `query=${query}`] as const;
          const scope = yield* accountScope.resolveCommandScope({
            args,
            target: { host: "github.com", owner: group.owner },
          });
          const runBatch = (env: NodeJS.ProcessEnv | undefined) =>
            runner
              .run({
                command: "gh",
                args,
                ...(env !== undefined ? { env } : {}),
                timeout: GH_TIMEOUT,
                maxOutputBytes: 1024 * 1024,
                outputMode: "truncate",
              })
              .pipe(Effect.option);
          const parseOutput = (stdout: string) => {
            const answer = decodeGraphQlAnswer(stdout);
            return Option.isSome(answer)
              ? parsePullRequestAnswer(batch, answer.value)
              : new Map<string, GitHubPullRequestFacts>();
          };

          const output = yield* runBatch(scope.env);
          // A partly failed answer still carries the pull requests it could read.
          if (Option.isNone(output)) continue;
          let parsed = parseOutput(output.value.stdout);
          if (
            parsed.size === 0 &&
            scope.fallbackUsers.length > 0 &&
            isGitHubRepositoryResolutionError(output.value.stderr, output.value.stdout)
          ) {
            for (const candidateUser of scope.fallbackUsers) {
              const candidateToken = yield* accountScope.resolveUserToken(
                scope.host,
                candidateUser,
              );
              if (candidateToken === null) continue;
              const retry = yield* runBatch(
                mergeGitHubTokenEnv(scope.host, undefined, Redacted.value(candidateToken)),
              );
              if (Option.isNone(retry)) continue;
              const retryParsed = parseOutput(retry.value.stdout);
              if (retryParsed.size > 0) {
                parsed = retryParsed;
                break;
              }
            }
          }
          for (const [url, value] of parsed) {
            prCache.set(url, { at: now, value });
            facts.set(url, value);
          }
        }
      }
      return facts;
    });

  const pullRequests: ScoutWorld["Service"]["pullRequests"] = (views, now) =>
    Effect.gen(function* () {
      const byUrl = new Map<
        string,
        { link: ScoutThreadView["pullRequests"][number]; threads: ScoutThreadView[] }
      >();
      for (const thread of views) {
        if (thread.directorWorker || thread.subagent || isPrivateScoutThread(thread.id)) continue;
        for (const link of thread.pullRequests) {
          if (link.lastKnownUpdatedAt !== null && now - link.lastKnownUpdatedAt > PR_LOOKBACK_MS)
            continue;
          const entry = byUrl.get(link.url) ?? { link, threads: [] };
          entry.threads.push(thread);
          byUrl.set(link.url, entry);
        }
      }
      const entries = [...byUrl.values()];
      const facts = yield* readPullRequests(
        entries.map((entry) => entry.link.url),
        now,
      );
      if (entries.length > 0 && facts.size === 0)
        return yield* new ScoutReadError({
          reason: "GitHub answered for none of the pull requests.",
        });
      const found: ScoutPullRequestView[] = [];
      for (const { link, threads: linked } of entries) {
        const fact = facts.get(link.url);
        if (fact === undefined) continue;
        found.push({
          url: link.url,
          repository: link.repository,
          number: link.number,
          ...fact,
          threads: linked.map((thread) => ({
            id: thread.id,
            projectId: thread.projectId,
            activeRun: thread.activeRun,
            lastActivityAt: thread.lastActivityAt,
          })),
        });
      }
      return {
        views: found,
        unreadable: entries.map((entry) => entry.link.url).filter((url) => !facts.has(url)),
      };
    });

  /** The seat name agent-state files are written under, as `scripts/agent-state` finds it. */
  const seatName = Effect.gen(function* () {
    const slug = (name: string) =>
      name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || null;
    if (process.env.AGENT_STATE_SEAT) return slug(process.env.AGENT_STATE_SEAT);
    const conf = yield* fs
      .readFileString(path.join(home, ".claude", "seat.conf"))
      .pipe(Effect.orElseSucceed(() => ""));
    const named = /^\s*name\s*=\s*(.*\S)\s*$/m.exec(conf)?.[1];
    if (named) return slug(named);
    const cached = yield* fs
      .readFileString(path.join(home, ".claude", "state", "agent-state-seat"))
      .pipe(Effect.orElseSucceed(() => ""));
    return slug(cached.split("\n")[0] ?? "");
  });

  const agentState = Effect.gen(function* () {
    const dir = path.join(kbDir, "agent-state");
    const names = yield* fs.readDirectory(dir);
    const entries: ScoutAgentStateEntry[] = [];
    for (const file of names) {
      if (!file.endsWith(".md") || file.startsWith(".")) continue;
      const text = yield* fs
        .readFileString(path.join(dir, file))
        .pipe(Effect.orElseSucceed(() => ""));
      const entry = parseAgentStateEntry(file.slice(0, -3), text);
      if (entry !== null) entries.push(entry);
    }
    return { seat: yield* seatName, entries };
  }).pipe(
    Effect.mapError(
      () => new ScoutReadError({ reason: "Could not read knowledge-base/agent-state." }),
    ),
  );

  const schedules = Option.isNone(scheduler)
    ? Effect.fail(new ScoutReadError({ reason: "Scheduled tasks are not available." }))
    : Effect.gen(function* () {
        const { tasks } = yield* scheduler.value.list();
        const privacy = scoutPrivacy(yield* agents.list, tasks);
        return tasks
          .filter(privacy.visibleSchedule)
          .filter((task) => task.id !== AGENT_BRIEF_TASK_ID)
          .map((task): ScoutScheduleView => ({
            id: task.id,
            title: task.title,
            enabled: task.enabled,
            lastRunStatus: task.lastRunStatus,
            lastRunAt: task.lastRunAt === null ? null : Date.parse(task.lastRunAt),
            lastRunError: task.lastRunError,
            projectId: task.projectId,
            threadId: task.threadId,
            runThreadId: task.runThreadId ?? null,
          }));
      }).pipe(
        Effect.mapError(
          () => new ScoutReadError({ reason: "Could not read the scheduled tasks." }),
        ),
      );

  const providers = Option.isNone(registry)
    ? Effect.fail(new ScoutReadError({ reason: "Providers are not available." }))
    : Effect.gen(function* () {
        const list = yield* registry.value.getProviders;
        const autoPilotAccounts = Option.isSome(serverSettings)
          ? (yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
              ?.autoPilotAccounts
          : undefined;
        const referencedInstances = new Set<string>();
        if (autoPilotAccounts) {
          const team = yield* agents.list.pipe(Effect.orElseSucceed(() => []));
          for (const agent of team) {
            if (agent.archivedAt) continue;
            const instanceId = agent.profile.modelSelection?.instanceId;
            if (instanceId) referencedInstances.add(instanceId);
          }
        }
        return list
          .filter((provider) => provider.installed)
          .map((provider): ScoutProviderView => {
            const pref = autoPilotAccounts?.[provider.instanceId];
            const inUse = pref?.use !== false || referencedInstances.has(provider.instanceId);
            return {
              instanceId: provider.instanceId,
              enabled: provider.enabled,
              status: provider.status,
              authStatus: provider.auth.status,
              message: provider.message ?? null,
              inUse,
            };
          });
      });

  const goals = Effect.gen(function* () {
    const team = yield* agents.list;
    const privacy = scoutPrivacy(team);
    const visible = team.filter(
      (agent) => !agent.archivedAt && !isClaudeOnlyLane(agent.profile.id),
    );
    const ids = visible
      .flatMap((agent) => (agent.goals ?? []).map((goal) => goal.id))
      .filter((id) => !privacy.privateGoal(id));
    if (ids.length === 0) return [];
    const checkIns = yield* sql<{
      agent_id: string;
      goal_id: string;
      created_at: string;
      summary: string;
    }>`
      SELECT agent_id, goal_id, MAX(created_at) AS created_at, summary FROM workbench_agent_checkins
      WHERE agent_id IN ${sql.in(visible.map((agent) => agent.profile.id))}
        AND goal_id IN ${sql.in(ids)}
      GROUP BY agent_id, goal_id`;
    const byGoal = Map.groupBy(checkIns, (row) => row.goal_id);
    // The same count that pauses a goal in AgentGoals.
    const pending = new Map(
      (yield* sql<{ goal_id: string; n: number }>`
        SELECT goal_id, COUNT(*) AS n FROM workbench_agent_checkins
        WHERE agent_id IN ${sql.in(visible.map((agent) => agent.profile.id))}
          AND goal_id IN ${sql.in(ids)} AND status = 'pending'
          AND needs_from_owner IS NOT NULL AND TRIM(needs_from_owner) <> ''
        GROUP BY goal_id`).map((row) => [row.goal_id, row.n]),
    );
    const tasks = Option.isNone(scheduler)
      ? []
      : (yield* scheduler.value.list().pipe(Effect.orElseSucceed(() => ({ tasks: [] })))).tasks;
    const byTask = new Map(
      tasks.filter(privacy.visibleSchedule).map((task) => [task.id as string, task]),
    );
    const views: ScoutGoalView[] = [];
    for (const agent of visible) {
      for (const goal of agent.goals ?? []) {
        if (privacy.privateGoal(goal.id)) continue;
        const checkIn = byGoal.get(goal.id)?.find((row) => row.agent_id === agent.profile.id);
        const task = goal.scheduledTaskId ? byTask.get(goal.scheduledTaskId) : undefined;
        const ran = task?.lastRunAt ?? null;
        const next = task?.enabled ? task.nextRunAt : null;
        views.push({
          id: goal.id,
          agentId: agent.profile.id,
          agentName: agent.profile.name,
          title: goal.title,
          outcome: goal.outcome,
          status: goal.status,
          pausedReason: goal.pausedReason ?? null,
          lastRunAt: ran ? Date.parse(ran) : null,
          nextRunAt: next ? Date.parse(next) : null,
          // A schedule the goal names but the scheduler no longer has is off as well.
          scheduleEnabled: goal.scheduledTaskId ? (task?.enabled ?? false) : null,
          lastRunStatus: task?.lastRunStatus ?? null,
          pendingReviews: pending.get(goal.id) ?? 0,
          lastCheckIn: checkIn
            ? { at: Date.parse(checkIn.created_at), summary: checkIn.summary }
            : null,
        });
      }
    }
    return views;
  }).pipe(
    Effect.mapError(() => new ScoutReadError({ reason: "Could not read the agents' goals." })),
  );

  const probes: ScoutWorld["Service"]["probes"] = (kind) =>
    Effect.gen(function* () {
      const dir = path.join(probesDir, kind);
      const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      const results: ScoutProbeResult[] = [];
      for (const name of names.toSorted()) {
        if (name.startsWith(".") || name.endsWith(".md")) continue;
        const file = path.join(dir, name);
        const info = yield* fs.stat(file).pipe(Effect.option);
        // Executable files only, so a README or a disabled probe (chmod -x) is skipped.
        if (Option.isNone(info) || info.value.type !== "File" || (info.value.mode & 0o111) === 0)
          continue;
        const output = yield* runner
          .run({
            command: file,
            args: [],
            cwd: dir,
            timeout: "90 seconds",
            maxOutputBytes: 256 * 1024,
            outputMode: "truncate",
          })
          .pipe(Effect.option);
        results.push({
          name,
          result:
            Option.isSome(output) && output.value.code === 0 && !output.value.timedOut
              ? { ok: true, lines: parseProbeOutput(output.value.stdout) }
              : {
                  ok: false,
                  error: Option.isNone(output)
                    ? "could not run"
                    : output.value.timedOut
                      ? "timed out"
                      : `exited ${output.value.code ?? "without a code"}`,
                },
        });
      }
      return results;
    });

  const baseDir = Option.isSome(config) ? config.value.baseDir : path.join(home, ".codewrench");
  const externalQuestions = listExternalQuestions({ runner, fs, path, baseDir }).pipe(
    Effect.mapError((reason) => new ScoutReadError({ reason })),
  );

  return ScoutWorld.of({
    threads: readThreads,
    pullRequests,
    agentState,
    schedules,
    providers,
    goals,
    probes,
    externalQuestions,
  });
});

export const layer = Layer.effect(ScoutWorld, make);
