import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type WorkspaceAgent,
} from "@t3tools/contracts";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  GitHubAccountScopeConfig,
  type GitHubHostAccounts,
} from "../sourceControl/gitHubAccountScope.ts";
import type { ScoutThreadView } from "./ScoutSources.ts";
import * as ScoutWorld from "./ScoutWorld.ts";

const makeOutput = (code: number, stdout: string, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  code: ChildProcessSpawner.ExitCode(code),
  stdout,
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
  timedOut: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const makeThread = (
  id: string,
  pullRequests: ReadonlyArray<{
    readonly url: string;
    readonly repository: string;
    readonly number: number;
  }>,
  now: number,
): ScoutThreadView => ({
  id,
  projectId: ProjectId.make("proj-1"),
  title: `Thread ${id}`,
  createdBy: "user",
  subagent: false,
  directorWorker: false,
  putAway: false,
  status: "idle",
  stoppedByRestart: false,
  activeRun: false,
  latestRunId: null,
  latestRunCompletedAt: now - 60_000,
  latestUserMessageAt: now - 60_000,
  lastError: null,
  lastErrorClass: null,
  autoResumes: false,
  pullRequests: pullRequests.map((pr) => ({
    ...pr,
    lastKnownUpdatedAt: now - 60_000,
  })),
  lastActivityAt: now - 60_000,
});

const multiAccountHosts = new Map<string, GitHubHostAccounts>([
  [
    "github.com",
    {
      activeUser: "savagedigitalsolutions",
      users: ["example", "savagedigitalsolutions"],
    },
  ],
]);

describe("ScoutWorld.pullRequests per-owner scoping", () => {
  it.effect(
    "groups PR batches by repository owner and scopes GH_TOKEN per owner when active account drifted",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-12-09T10:00:00Z");
        const calls: Array<{ args: ReadonlyArray<string>; env?: NodeJS.ProcessEnv }> = [];

        const worldLayer = ScoutWorld.layer.pipe(
          Layer.provide(
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (input) => {
                const args = input.args ?? [];
                calls.push({ args, ...(input.env ? { env: input.env } : {}) });
                if (args[0] === "auth" && args[1] === "token") {
                  const userIdx = args.indexOf("--user");
                  const user = userIdx >= 0 ? args[userIdx + 1] : "";
                  return Effect.succeed(makeOutput(0, `tok_${user}\n`));
                }
                if (args[0] === "api" && args[1] === "graphql") {
                  const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
                  if (queryArg.includes('owner: "example"')) {
                    if (input.env?.GH_TOKEN !== "tok_example") {
                      return Effect.succeed(
                        makeOutput(
                          1,
                          "",
                          "GraphQL: Could not resolve to a Repository with the name 'example/studio-website'. (repository)",
                        ),
                      );
                    }
                    return Effect.succeed(
                      makeOutput(
                        0,
                        JSON.stringify({
                          data: {
                            p0: {
                              pullRequest: {
                                url: "https://github.com/example/studio-website/pull/1702",
                                number: 1702,
                                title: "Fix gallery",
                                state: "MERGED",
                                isDraft: false,
                                mergeable: "UNKNOWN",
                                reviewDecision: null,
                                updatedAt: "2026-12-09T06:29:20Z",
                                headRefName: "fix/gallery",
                                headRefOid: "a".repeat(40),
                                commits: { nodes: [] },
                              },
                            },
                          },
                        }),
                      ),
                    );
                  }
                  if (queryArg.includes('owner: "savagedigitalsolutions"')) {
                    return Effect.succeed(
                      makeOutput(
                        0,
                        JSON.stringify({
                          data: {
                            p0: {
                              pullRequest: {
                                url: "https://github.com/savagedigitalsolutions/site/pull/12",
                                number: 12,
                                title: "Update hero",
                                state: "OPEN",
                                isDraft: false,
                                mergeable: "MERGEABLE",
                                reviewDecision: null,
                                updatedAt: "2026-12-09T09:00:00Z",
                                headRefName: "feat/hero",
                                headRefOid: "b".repeat(40),
                                commits: { nodes: [] },
                              },
                            },
                          },
                        }),
                      ),
                    );
                  }
                }
                return Effect.succeed(makeOutput(1, "", "unexpected call"));
              },
            }),
          ),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(AgentWorkspace.AgentWorkspace)({})),
          Layer.provide(SqlitePersistenceMemory),
          Layer.provideMerge(NodeServices.layer),
        );

        const result = yield* Effect.gen(function* () {
          const world = yield* ScoutWorld.ScoutWorld;
          return yield* world.pullRequests(
            [
              makeThread(
                "t1",
                [
                  {
                    url: "https://github.com/example/studio-website/pull/1702",
                    repository: "example/studio-website",
                    number: 1702,
                  },
                  {
                    url: "https://github.com/savagedigitalsolutions/site/pull/12",
                    repository: "savagedigitalsolutions/site",
                    number: 12,
                  },
                ],
                now,
              ),
            ],
            now,
          );
        }).pipe(
          Effect.provide(worldLayer),
          Effect.provideService(GitHubAccountScopeConfig, {
            hosts: multiAccountHosts,
            processEnv: {},
          }),
        );

        assert.strictEqual(result.unreadable.length, 0);
        assert.strictEqual(result.views.length, 2);
        const graphqlCalls = calls.filter((c) => c.args[0] === "api" && c.args[1] === "graphql");
        assert.strictEqual(graphqlCalls.length, 2);
        const supportCall = graphqlCalls.find((c) =>
          c.args.some((arg) => arg.includes('owner: "example"')),
        );
        const northwindCall = graphqlCalls.find((c) =>
          c.args.some((arg) => arg.includes('owner: "savagedigitalsolutions"')),
        );
        assert.strictEqual(supportCall?.env?.GH_TOKEN, "tok_example");
        assert.strictEqual(northwindCall?.env?.GH_TOKEN, "tok_savagedigitalsolutions");
      }),
  );

  it.effect(
    "recovers on Could not resolve to a Repository for org PR batches when multiple accounts exist",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-12-09T10:00:00Z");
        const calls: Array<{ args: ReadonlyArray<string>; env?: NodeJS.ProcessEnv }> = [];

        const worldLayer = ScoutWorld.layer.pipe(
          Layer.provide(
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (input) => {
                const args = input.args ?? [];
                calls.push({ args, ...(input.env ? { env: input.env } : {}) });
                if (args[0] === "auth" && args[1] === "token") {
                  const userIdx = args.indexOf("--user");
                  const user = userIdx >= 0 ? args[userIdx + 1] : "";
                  return Effect.succeed(makeOutput(0, `tok_${user}\n`));
                }
                if (args[0] === "api" && args[1] === "graphql") {
                  if (input.env?.GH_TOKEN !== "tok_example") {
                    return Effect.succeed(
                      makeOutput(
                        1,
                        JSON.stringify({ data: { p0: null } }),
                        "GraphQL: Could not resolve to a Repository with the name 'acme-studios/portal'. (repository)",
                      ),
                    );
                  }
                  return Effect.succeed(
                    makeOutput(
                      0,
                      JSON.stringify({
                        data: {
                          p0: {
                            pullRequest: {
                              url: "https://github.com/acme-studios/portal/pull/42",
                              number: 42,
                              title: "Portal fix",
                              state: "OPEN",
                              isDraft: false,
                              mergeable: "MERGEABLE",
                              reviewDecision: null,
                              updatedAt: "2026-12-09T09:30:00Z",
                              headRefName: "fix/portal",
                              headRefOid: "d".repeat(40),
                              commits: { nodes: [] },
                            },
                          },
                        },
                      }),
                    ),
                  );
                }
                return Effect.succeed(makeOutput(1, "", "unexpected call"));
              },
            }),
          ),
          Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
          Layer.provide(Layer.mock(AgentWorkspace.AgentWorkspace)({})),
          Layer.provide(SqlitePersistenceMemory),
          Layer.provideMerge(NodeServices.layer),
        );

        const result = yield* Effect.gen(function* () {
          const world = yield* ScoutWorld.ScoutWorld;
          return yield* world.pullRequests(
            [
              makeThread(
                "t2",
                [
                  {
                    url: "https://github.com/acme-studios/portal/pull/42",
                    repository: "acme-studios/portal",
                    number: 42,
                  },
                ],
                now,
              ),
            ],
            now,
          );
        }).pipe(
          Effect.provide(worldLayer),
          Effect.provideService(GitHubAccountScopeConfig, {
            hosts: multiAccountHosts,
            processEnv: {},
          }),
        );

        assert.strictEqual(result.unreadable.length, 0);
        assert.strictEqual(result.views.length, 1);
        assert.strictEqual(result.views[0]?.number, 42);
        const graphqlCalls = calls.filter((c) => c.args[0] === "api" && c.args[1] === "graphql");
        assert.strictEqual(graphqlCalls.length, 2);
        assert.strictEqual(graphqlCalls[0]?.env?.GH_TOKEN, undefined);
        assert.strictEqual(graphqlCalls[1]?.env?.GH_TOKEN, "tok_example");
      }),
  );
});

describe("ScoutWorld ownership", () => {
  const at = "2026-12-02T10:00:00Z";
  const schedule = { type: "interval", everyMs: 60_000 } as const;
  const agent = (id: string, goal: string): WorkspaceAgent => ({
    profile: {
      id,
      name: id,
      description: "",
      instructions: "",
      color: "#ffffff",
      pinned: false,
      projectKey: "",
      runtimeMode: "inherit",
      modelSelection: null,
    },
    revision: 1,
    archive: null,
    recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
    memories: [],
    primaryThreadId: `home-${goal}`,
    threadIds: [`worker-${goal}`],
    archivedAt: null,
    updatedAt: at,
    goals: [
      {
        id: goal,
        title: goal,
        outcome: goal,
        schedule,
        autonomy: "propose",
        status: "active",
        scheduledTaskId: ScheduledTaskId.make(`legacy-${goal}`),
        createdAt: at,
        updatedAt: at,
      },
    ],
  });
  const task = (id: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: id,
    enabled: true,
    schedule,
    projectId: ProjectId.make("project"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("local"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "server",
    createdAt: at,
    updatedAt: at,
    nextRunAt: null,
    lastRunAt: at,
    lastRunStatus: "failed",
    lastRunError: `Error for ${id}`,
    runCount: 1,
    ...overrides,
  });

  it.effect.each([false, true])(
    "filters private owners before reading goal progress and schedule details (archived %s)",
    (archived) =>
      Effect.gen(function* () {
        const world = yield* ScoutWorld.ScoutWorld;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO workbench_agent_checkins
        (id, agent_id, goal_id, thread_id, created_at, summary, source, status, needs_from_owner) VALUES
        ('1','normal','shared','home-shared',${at},'Public progress','agent','pending','Approve it?'),
        ('2','org:finance-admin','shared','home-private','2026-12-03T10:00:00Z','Private progress','agent','pending','Pay it?'),
        ('3','normal','shared','home-shared','2026-12-01T00:00:00Z','Only news','agent','pending',NULL),
        ('4','normal','shared','home-shared','2026-12-01T00:00:00Z','Answered','agent','approved','Approve?')`;
        const goals = yield* world.goals;
        assert.deepEqual(
          goals.map((g) => [g.id, g.lastCheckIn?.summary, g.lastRunStatus]),
          [["shared", "Public progress", "failed"]],
        );
        // Only a waiting check-in that asks something counts towards the pause.
        assert.equal(goals[0]?.pendingReviews, 1);
        assert.deepEqual(
          (yield* world.schedules).map((t) => t.id),
          ["legacy-shared", "ordinary"],
        );
      }).pipe(
        Effect.provide(
          ScoutWorld.layer.pipe(
            Layer.provide(
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  agent("normal", "shared"),
                  { ...agent("org:finance-admin", "private"), archivedAt: archived ? at : null },
                ]),
              }),
            ),
            Layer.provide(
              Layer.mock(ScheduledTaskService)({
                list: () =>
                  Effect.succeed({
                    tasks: [
                      task("legacy-shared"),
                      task("ordinary"),
                      task("legacy-private", { enabled: false }),
                      task("agent-goal:private"),
                      task("agent-goal:org:finance-admin"),
                      task("bound", { threadId: ThreadId.make("home-private") }),
                      task("unbound", {
                        runThreadId: ThreadId.make("worker-private"),
                        lastRunStatus: "blocked",
                      }),
                    ],
                  }),
              }),
            ),
            Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
            Layer.provide(Layer.mock(ProcessRunner.ProcessRunner)({})),
            Layer.provideMerge(SqlitePersistenceMemory),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );
});
