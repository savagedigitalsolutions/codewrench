import {
  AGENT_BRIEF_TASK_ID,
  isDirectorWorkerThread,
  type DirectorWaitingExternalQuestion,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { threadPullRequestsOf } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ProcessRunner } from "../processRunner.ts";
import { listExternalQuestions } from "./ExternalInboxBridge.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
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
    return snapshot.threads.map((shell) => threadView(shell, now));
  }).pipe(
    Effect.mapError(() => new ScoutReadError({ reason: "Could not read the conversations." })),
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
      for (let start = 0; start < stale.length; start += PR_BATCH) {
        const batch = stale.slice(start, start + PR_BATCH);
        const query = pullRequestQuery(batch);
        if (query === null) continue;
        const output = yield* runner
          .run({
            command: "gh",
            args: ["api", "graphql", "-f", `query=${query}`],
            timeout: GH_TIMEOUT,
            maxOutputBytes: 1024 * 1024,
            outputMode: "truncate",
          })
          .pipe(Effect.option);
        // A partly failed answer still carries the pull requests it could read.
        if (Option.isNone(output)) continue;
        const answer = decodeGraphQlAnswer(output.value.stdout);
        if (Option.isNone(answer)) continue;
        for (const [url, value] of parsePullRequestAnswer(batch, answer.value)) {
          prCache.set(url, { at: now, value });
          facts.set(url, value);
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
        if (thread.directorWorker || thread.subagent) continue;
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
    : scheduler.value.list().pipe(
        Effect.map((result) =>
          result.tasks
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
            })),
        ),
        Effect.mapError(
          () => new ScoutReadError({ reason: "Could not read the scheduled tasks." }),
        ),
      );

  const providers = Option.isNone(registry)
    ? Effect.fail(new ScoutReadError({ reason: "Providers are not available." }))
    : registry.value.getProviders.pipe(
        Effect.map((list) =>
          list
            .filter((provider) => provider.installed)
            .map((provider): ScoutProviderView => ({
              instanceId: provider.instanceId,
              enabled: provider.enabled,
              status: provider.status,
              authStatus: provider.auth.status,
              message: provider.message ?? null,
            })),
        ),
      );

  const goals = Effect.gen(function* () {
    const team = yield* agents.list;
    const checkIns = yield* sql<{ goal_id: string; created_at: string; summary: string }>`
      SELECT goal_id, MAX(created_at) AS created_at, summary FROM workbench_agent_checkins
      GROUP BY goal_id`;
    const lastCheckIn = new Map(checkIns.map((row) => [row.goal_id, row]));
    const tasks = Option.isNone(scheduler)
      ? []
      : (yield* scheduler.value.list().pipe(Effect.orElseSucceed(() => ({ tasks: [] })))).tasks;
    const byTask = new Map(tasks.map((task) => [task.id as string, task]));
    const views: ScoutGoalView[] = [];
    for (const agent of team) {
      if (agent.archivedAt) continue;
      for (const goal of agent.goals ?? []) {
        const checkIn = lastCheckIn.get(goal.id);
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
