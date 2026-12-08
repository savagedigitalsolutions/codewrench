import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  type OrchestrationProjectShell,
  ProjectId,
  PullRequestUnavailableError,
  type PullRequestChecks,
} from "@t3tools/contracts";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as Evidence from "./Evidence.ts";

const layer = Evidence.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
  Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
  Layer.provide(
    Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(request.url.includes("down") ? "gone" : "Acme Studio", {
              status: request.url.includes("down") ? 503 : 200,
            }),
          ),
        ),
      ),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

/** A project with a real folder, so a home-relative target that were joined to it would be missing. */
const homeLayer = Evidence.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(
    Layer.mock(ProjectService.ProjectService)({
      getShell: () =>
        Effect.succeedSome({ workspaceRoot: NodeOS.tmpdir() } as OrchestrationProjectShell),
    }),
  ),
  Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
  Layer.provide(Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.die("unused")))),
  Layer.provideMerge(NodeServices.layer),
);

const failedRun: ProcessRunner.ProcessRunOutput = {
  stdout: "",
  stderr: "HTTP 502",
  code: ChildProcessSpawner.ExitCode(1),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
};

/** Pull request number to what GitHub says about it. */
const pullRequestLayer = (byNumber: Record<number, PullRequestChecks>) =>
  Evidence.layer.pipe(
    // The cheap state read finds GitHub not answering either.
    Layer.provide(
      Layer.mock(ProcessRunner.ProcessRunner)({
        run: () => Effect.succeed(failedRun),
      }),
    ),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(
      Layer.mock(PullRequestService.PullRequestService)({
        checks: (ref) => Effect.succeed(byNumber[ref.number] ?? null),
      }),
    ),
    Layer.provide(
      Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.die("unused"))),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
const run = (name: string, status: "success" | "failure" | "pending" | "cancelled") => ({
  name,
  status,
  description: null,
  url: null,
});

describe("Evidence", () => {
  it("combines: any failure fails, then pending, then a person's check", () => {
    assert.equal(Evidence.combineEvidence([]).verdict, "needs_owner");
    assert.equal(
      Evidence.combineEvidence([
        { verdict: "pass", detail: "a" },
        { verdict: "pending", detail: "b" },
        { verdict: "fail", detail: "c" },
      ]).verdict,
      "fail",
    );
    assert.equal(
      Evidence.combineEvidence([
        { verdict: "needs_owner", detail: "a" },
        { verdict: "pending", detail: "b" },
      ]).verdict,
      "pending",
    );
    assert.equal(Evidence.combineEvidence([{ verdict: "pass", detail: "a" }]).verdict, "pass");
  });

  it.effect("checks commands, files and pages in code", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const check = (acceptance: Parameters<typeof evidence.check>[0]["acceptance"]) =>
        evidence.check({ acceptance, projectId: null });
      assert.equal(
        (yield* check([{ kind: "command", target: "true", cwd: "/tmp" }])).verdict,
        "pass",
      );
      const failed = yield* check([
        { kind: "command", target: "echo nope >&2; exit 3", cwd: "/tmp" },
      ]);
      assert.equal(failed.verdict, "fail");
      assert.include(failed.detail, "exited 3");
      assert.equal((yield* check([{ kind: "file", target: "/etc/hostname" }])).verdict, "pass");
      assert.equal((yield* check([{ kind: "file", target: "/nope/missing" }])).verdict, "fail");
      assert.equal((yield* check([{ kind: "file", target: "relative.txt" }])).verdict, "ambiguous");
      assert.equal(
        (yield* check([{ kind: "url", target: "https://example.com/", expect: "Acme Studio" }]))
          .verdict,
        "pass",
      );
      assert.equal(
        (yield* check([{ kind: "url", target: "https://down.example/" }])).verdict,
        "fail",
      );
      assert.equal(
        (yield* check([{ kind: "pr_merged", target: "https://example.com/not-a-pr" }])).verdict,
        "ambiguous",
      );
      assert.equal((yield* check([{ kind: "owner_approval", target: "" }])).verdict, "needs_owner");
    }).pipe(Effect.provide(layer)),
  );

  /**
   * Charters write evidence as ~/.agent-org/...; on 2026-11-23 such a file was looked up under the
   * project folder and reported missing while it was on disk. The home folder is a temporary one.
   */
  const withHome = <A, E, R>(body: (home: string) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* Effect.acquireUseRelease(
        Effect.gen(function* () {
          const home = yield* fs.realPath(
            yield* fs.makeTempDirectory({ prefix: "evidence-home-" }),
          );
          const previous = process.env.HOME;
          process.env.HOME = home;
          return { home, previous };
        }),
        ({ home }) => body(home),
        ({ home, previous }) =>
          Effect.gen(function* () {
            if (previous === undefined) delete process.env.HOME;
            else process.env.HOME = previous;
            yield* fs.remove(home, { recursive: true }).pipe(Effect.ignore);
          }),
      );
    });

  it("expands home-relative paths and leaves ~name/ forms as written", () => {
    assert.equal(Evidence.expandHome("~", "/home/a"), "/home/a");
    assert.equal(Evidence.expandHome("~/.agent-org/x.md", "/home/a"), "/home/a/.agent-org/x.md");
    assert.equal(Evidence.expandHome("~owner/x.md", "/home/a"), "~owner/x.md");
    assert.equal(Evidence.expandHome("/abs/~/x.md", "/home/a"), "/abs/~/x.md");
    assert.equal(Evidence.expandHome("docs/x.md", "/home/a"), "docs/x.md");
  });

  it.effect("passes a home-relative file target that exists, even with a project", () =>
    withHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(home, ".agent-org", "lane"), { recursive: true });
        yield* fs.writeFileString(path.join(home, ".agent-org", "lane", "draft.md"), "Result\n");
        const evidence = yield* Evidence.Evidence;
        for (const projectId of [null, ProjectId.make("project-1")]) {
          const result = yield* evidence.check({
            acceptance: [{ kind: "file", target: "~/.agent-org/lane/draft.md" }],
            projectId,
          });
          assert.equal(result.verdict, "pass");
          assert.include(result.detail, "~/.agent-org/lane/draft.md exists.");
        }
      }),
    ).pipe(Effect.provide(homeLayer)),
  );

  it.effect(
    "fails a home-relative file target that does not exist, naming the path as written",
    () =>
      withHome(() =>
        Effect.gen(function* () {
          const evidence = yield* Evidence.Evidence;
          const result = yield* evidence.check({
            acceptance: [{ kind: "file", target: "~/.agent-org/lane/missing.md" }],
            projectId: null,
          });
          assert.equal(result.verdict, "fail");
          assert.include(result.detail, "~/.agent-org/lane/missing.md does not exist.");
        }),
      ).pipe(Effect.provide(homeLayer)),
  );

  it.effect("runs a command with a home-relative cwd in the home folder", () =>
    withHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(home, ".agent-org"), { recursive: true });
        const evidence = yield* Evidence.Evidence;
        const inHome = yield* evidence.check({
          acceptance: [{ kind: "command", target: `test "$(pwd -P)" = '${home}'`, cwd: "~" }],
          projectId: null,
        });
        assert.equal(inHome.verdict, "pass");
        const inFolder = yield* evidence.check({
          acceptance: [
            {
              kind: "command",
              target: `test "$(pwd -P)" = '${path.join(home, ".agent-org")}'`,
              cwd: "~/.agent-org",
            },
          ],
          projectId: null,
        });
        assert.equal(inFolder.verdict, "pass");
      }),
    ).pipe(Effect.provide(homeLayer)),
  );

  it.effect("waits on an open pull request until it merges, and blocks on failure", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const pr = (n: number) =>
        evidence.check({
          acceptance: [{ kind: "pr_merged", target: `https://github.com/o/r/pull/${n}` }],
          projectId: ProjectId.make("project-1"),
        });
      // Open with checks running or green: keep waiting.
      assert.equal((yield* pr(1)).verdict, "pending");
      assert.equal((yield* pr(2)).verdict, "pending");
      // Open with a failed check, or closed without merging: Owner is asked.
      const failing = yield* pr(3);
      assert.equal(failing.verdict, "blocked");
      assert.include(failing.detail, "has failing checks: test");
      assert.equal((yield* pr(4)).verdict, "blocked");
      assert.equal((yield* pr(5)).verdict, "pass");
      // GitHub not answering is not a failure.
      assert.equal((yield* pr(6)).verdict, "pending");
    }).pipe(
      Effect.provide(
        pullRequestLayer({
          1: { state: "open", checks: [run("test", "pending")] },
          2: { state: "open", checks: [run("test", "success")] },
          3: { state: "open", checks: [run("lint", "success"), run("test", "failure")] },
          4: { state: "closed", checks: [] },
          5: { state: "merged", checks: [run("test", "success")] },
        }),
      ),
    ),
  );

  /**
   * The live failure of 2026-11-17/18: the item's project has no checkout (or names a repository
   * that is not its own), so the full read fails before GitHub is asked; and the sign-in is
   * refused check contexts. The cheap state read still answers.
   */
  const unreadableLayer = (states: Record<number, string | null>) =>
    Evidence.layer.pipe(
      Layer.provide(
        Layer.mock(ProcessRunner.ProcessRunner)({
          run: (input) => {
            const state = states[Number(input.args?.[2])];
            return Effect.succeed(
              state === null || state === undefined
                ? failedRun
                : {
                    ...failedRun,
                    stdout: state,
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  },
            );
          },
        }),
      ),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(
        Layer.mock(PullRequestService.PullRequestService)({
          checks: (ref) =>
            ref.number === 20
              ? Effect.succeed(null)
              : Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" })),
        }),
      ),
      Layer.provide(
        Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.die("unused"))),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

  it.effect("reads the state by the cheap route when the full read fails", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const pr = (n: number) =>
        evidence.check({
          acceptance: [{ kind: "pr_merged", target: `https://github.com/example/other/pull/${n}` }],
          projectId: ProjectId.make("no-project"),
        });
      const merged = yield* pr(10);
      assert.equal(merged.verdict, "pass");
      assert.include(merged.detail, "merged (its checks could not be read)");
      // A null full read (checks not available) takes the same route.
      assert.equal((yield* pr(20)).verdict, "pass");
      const open = yield* pr(11);
      assert.equal(open.verdict, "pending");
      assert.equal(open.pullRequestOpen, true);
      assert.equal((yield* pr(12)).verdict, "blocked");
      const unread = yield* pr(13);
      assert.equal(unread.verdict, "pending");
      assert.notEqual(unread.pullRequestOpen, true);
      assert.include(unread.detail, "neither its checks nor its state");
    }).pipe(
      Effect.provide(
        unreadableLayer({
          10: '{"mergedAt":"2026-11-18T01:16:29Z","state":"MERGED"}',
          20: '{"mergedAt":"2026-11-17T06:25:18Z","state":"MERGED"}',
          11: '{"mergedAt":null,"state":"OPEN"}',
          12: '{"mergedAt":null,"state":"CLOSED"}',
          13: null,
        }),
      ),
    ),
  );

  it.effect("falls back to GitHub Actions workflow runs when check contexts return HTTP 403", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const pr = (n: number) =>
        evidence.check({
          acceptance: [{ kind: "pr_merged", target: `https://github.com/o/r/pull/${n}` }],
          projectId: ProjectId.make("project-1"),
        });

      const mergedGreen = yield* pr(31);
      assert.equal(mergedGreen.verdict, "pass");
      assert.include(mergedGreen.detail, "merged with green checks");
      assert.notInclude(mergedGreen.detail, "its checks could not be read");

      const mergedFail = yield* pr(32);
      assert.equal(mergedFail.verdict, "fail");
      assert.include(mergedFail.detail, "CI");

      const mergedPending = yield* pr(33);
      assert.equal(mergedPending.verdict, "pending");
      assert.include(mergedPending.detail, "checks still running");

      const openFail = yield* pr(34);
      assert.equal(openFail.verdict, "blocked");
      assert.include(openFail.detail, "Lint");

      const openGreen = yield* pr(35);
      assert.equal(openGreen.verdict, "pending");
      assert.equal(openGreen.pullRequestOpen, true);
      assert.notInclude(openGreen.detail, "its checks could not be read");

      const rerunGreen = yield* pr(36);
      assert.equal(rerunGreen.verdict, "pass");
      assert.include(rerunGreen.detail, "merged with green checks");

      const actionsAlso403 = yield* pr(37);
      assert.equal(actionsAlso403.verdict, "pass");
      assert.include(actionsAlso403.detail, "its checks could not be read");

      const actionsEmpty = yield* pr(38);
      assert.equal(actionsEmpty.verdict, "pass");
      assert.include(actionsEmpty.detail, "its checks could not be read");
    }).pipe(
      Effect.provide(
        (() => {
          const sha = (digit: string) => digit.repeat(40);
          const prViews: Record<number, string> = {
            31: JSON.stringify({
              state: "MERGED",
              mergedAt: "2026-12-07T09:00:00Z",
              headRefOid: sha("1"),
            }),
            32: JSON.stringify({
              state: "MERGED",
              mergedAt: "2026-12-07T09:00:00Z",
              headRefOid: sha("2"),
            }),
            33: JSON.stringify({
              state: "MERGED",
              mergedAt: "2026-12-07T09:00:00Z",
              headRefOid: sha("3"),
            }),
            34: JSON.stringify({ state: "OPEN", mergedAt: null, headRefOid: sha("4") }),
            35: JSON.stringify({ state: "OPEN", mergedAt: null, headRefOid: sha("5") }),
            36: JSON.stringify({
              state: "MERGED",
              mergedAt: "2026-12-07T09:00:00Z",
              headRefOid: sha("6"),
            }),
            37: JSON.stringify({
              state: "MERGED",
              mergedAt: "2026-12-07T09:00:00Z",
              headRefOid: sha("7"),
            }),
            38: JSON.stringify({
              state: "MERGED",
              mergedAt: "2026-12-07T09:00:00Z",
              headRefOid: sha("8"),
            }),
          };
          const actionsBySha: Record<string, string | null> = {
            [sha("1")]: JSON.stringify({
              workflow_runs: [
                {
                  name: "CI",
                  status: "completed",
                  conclusion: "success",
                  updated_at: "2026-12-07T08:55:00Z",
                },
                {
                  name: "secret-guard",
                  status: "completed",
                  conclusion: "skipped",
                  updated_at: "2026-12-07T08:54:00Z",
                },
              ],
            }),
            [sha("2")]: JSON.stringify({
              workflow_runs: [
                {
                  name: "CI",
                  status: "completed",
                  conclusion: "failure",
                  updated_at: "2026-12-07T08:55:00Z",
                },
              ],
            }),
            [sha("3")]: JSON.stringify({
              workflow_runs: [
                {
                  name: "CI",
                  status: "in_progress",
                  conclusion: null,
                  updated_at: "2026-12-07T08:55:00Z",
                },
              ],
            }),
            [sha("4")]: JSON.stringify({
              workflow_runs: [
                {
                  name: "Lint",
                  status: "completed",
                  conclusion: "timed_out",
                  updated_at: "2026-12-07T08:55:00Z",
                },
              ],
            }),
            [sha("5")]: JSON.stringify({
              workflow_runs: [
                {
                  name: "CI",
                  status: "completed",
                  conclusion: "success",
                  updated_at: "2026-12-07T08:55:00Z",
                },
              ],
            }),
            [sha("6")]: JSON.stringify({
              workflow_runs: [
                {
                  name: "CI",
                  status: "completed",
                  conclusion: "failure",
                  updated_at: "2026-12-07T08:50:00Z",
                },
                {
                  name: "CI",
                  status: "completed",
                  conclusion: "success",
                  updated_at: "2026-12-07T08:58:00Z",
                },
              ],
            }),
            [sha("7")]: null,
            [sha("8")]: JSON.stringify({ workflow_runs: [] }),
          };
          return Evidence.layer.pipe(
            Layer.provide(
              Layer.mock(ProcessRunner.ProcessRunner)({
                run: (input) => {
                  const args = input.args ?? [];
                  if (args[0] === "pr" && args[1] === "view") {
                    const stdout = prViews[Number(args[2])];
                    return Effect.succeed(
                      stdout === undefined
                        ? failedRun
                        : {
                            ...failedRun,
                            stdout,
                            stderr: "",
                            code: ChildProcessSpawner.ExitCode(0),
                          },
                    );
                  }
                  if (args[0] === "api") {
                    const endpoint = args[1] ?? "";
                    const shaMatch = /head_sha=([0-9a-f]+)/i.exec(endpoint);
                    const payload = shaMatch ? actionsBySha[shaMatch[1]!] : null;
                    return Effect.succeed(
                      payload === null || payload === undefined
                        ? {
                            ...failedRun,
                            stderr: "gh: Resource not accessible by integration (HTTP 403)",
                          }
                        : {
                            ...failedRun,
                            stdout: payload,
                            stderr: "",
                            code: ChildProcessSpawner.ExitCode(0),
                          },
                    );
                  }
                  return Effect.succeed(failedRun);
                },
              }),
            ),
            Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
            Layer.provide(
              Layer.mock(PullRequestService.PullRequestService)({
                checks: (ref) =>
                  Effect.succeed({
                    state: ref.number === 34 || ref.number === 35 ? "open" : "merged",
                    checks: [],
                    checksUnavailable: "permission-denied",
                  }),
              }),
            ),
            Layer.provide(
              Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.die("unused"))),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
        })(),
      ),
    ),
  );

  it.effect("falls back to GitHub Actions workflow runs when pullRequests.checks fails", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const openFailing = yield* evidence.check({
        acceptance: [{ kind: "pr_merged", target: "https://github.com/example/other/pull/41" }],
        projectId: ProjectId.make("no-project"),
      });
      assert.equal(openFailing.verdict, "blocked");
      assert.include(openFailing.detail, "Build");

      const mergedGreen = yield* evidence.check({
        acceptance: [{ kind: "pr_merged", target: "https://github.com/example/other/pull/42" }],
        projectId: ProjectId.make("no-project"),
      });
      assert.equal(mergedGreen.verdict, "pass");
      assert.include(mergedGreen.detail, "merged with green checks");
    }).pipe(
      Effect.provide(
        (() => {
          const sha41 = "a".repeat(40);
          const sha42 = "b".repeat(40);
          return Evidence.layer.pipe(
            Layer.provide(
              Layer.mock(ProcessRunner.ProcessRunner)({
                run: (input) => {
                  const args = input.args ?? [];
                  if (args[0] === "pr" && args[1] === "view") {
                    const stdout =
                      args[2] === "41"
                        ? JSON.stringify({ state: "OPEN", mergedAt: null, headRefOid: sha41 })
                        : JSON.stringify({
                            state: "MERGED",
                            mergedAt: "2026-12-07T09:00:00Z",
                            headRefOid: sha42,
                          });
                    return Effect.succeed({
                      ...failedRun,
                      stdout,
                      stderr: "",
                      code: ChildProcessSpawner.ExitCode(0),
                    });
                  }
                  if (args[0] === "api") {
                    const endpoint = args[1] ?? "";
                    const stdout = endpoint.includes(sha41)
                      ? JSON.stringify({
                          workflow_runs: [
                            {
                              name: "Build",
                              status: "completed",
                              conclusion: "cancelled",
                              updated_at: "2026-12-07T08:00:00Z",
                            },
                          ],
                        })
                      : JSON.stringify({
                          workflow_runs: [
                            {
                              name: "Build",
                              status: "completed",
                              conclusion: "success",
                              updated_at: "2026-12-07T08:00:00Z",
                            },
                          ],
                        });
                    return Effect.succeed({
                      ...failedRun,
                      stdout,
                      stderr: "",
                      code: ChildProcessSpawner.ExitCode(0),
                    });
                  }
                  return Effect.succeed(failedRun);
                },
              }),
            ),
            Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
            Layer.provide(
              Layer.mock(PullRequestService.PullRequestService)({
                checks: () =>
                  Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" })),
              }),
            ),
            Layer.provide(
              Layer.succeed(HttpClient.HttpClient)(HttpClient.make(() => Effect.die("unused"))),
            ),
            Layer.provideMerge(NodeServices.layer),
          );
        })(),
      ),
    ),
  );

  it("parses and deduplicates GitHub Actions workflow_runs payloads", () => {
    assert.isNull(Evidence.parseWorkflowRunsChecks("not json"));
    assert.isNull(Evidence.parseWorkflowRunsChecks("{}"));
    const parsed = Evidence.parseWorkflowRunsChecks(
      JSON.stringify({
        workflow_runs: [
          {
            name: "CI",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/o/r/actions/runs/1",
            updated_at: "2026-12-07T08:00:00Z",
          },
          {
            name: "CI",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/o/r/actions/runs/2",
            updated_at: "2026-12-07T08:10:00Z",
          },
          {
            name: "Deploy",
            status: "action_required",
            conclusion: null,
            html_url: "https://github.com/o/r/actions/runs/3",
            created_at: "2026-12-07T08:05:00Z",
          },
        ],
      }),
    );
    assert.deepStrictEqual(parsed, [
      {
        name: "CI",
        status: "success",
        description: null,
        url: "https://github.com/o/r/actions/runs/2",
      },
      {
        name: "Deploy",
        status: "action-required",
        description: null,
        url: "https://github.com/o/r/actions/runs/3",
      },
    ]);
  });

  it.effect("passes a merged pull request whose check contexts were refused", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const result = yield* evidence.check({
        acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/7" }],
        projectId: ProjectId.make("project-1"),
      });
      assert.equal(result.verdict, "pass");
      assert.include(result.detail, "its checks could not be read");
    }).pipe(
      Effect.provide(
        pullRequestLayer({
          7: { state: "merged", checks: [], checksUnavailable: "permission-denied" },
        }),
      ),
    ),
  );

  it("a blocked check outranks waiting but not a failure", () => {
    assert.equal(
      Evidence.combineEvidence([
        { verdict: "pending", detail: "a" },
        { verdict: "blocked", detail: "b" },
      ]).verdict,
      "blocked",
    );
    assert.equal(
      Evidence.combineEvidence([
        { verdict: "blocked", detail: "a" },
        { verdict: "fail", detail: "b" },
      ]).verdict,
      "fail",
    );
  });

  it.effect("passes source_cleared once the scout found the problem gone", () =>
    Effect.gen(function* () {
      const evidence = yield* Evidence.Evidence;
      const sql = yield* SqlClient.SqlClient;
      const check = (target: string) =>
        evidence.check({ acceptance: [{ kind: "source_cleared", target }], projectId: null });
      const row = (key: string, clearedAt: string | null) =>
        sql`INSERT INTO director_scout_findings ${sql.insert({
          source_key: key,
          source: "health",
          scope: "health:schedules",
          fingerprint: "f",
          title: `Problem ${key}`,
          priority: "normal",
          first_seen_at: "2026-11-03T00:00:00.000Z",
          last_seen_at: "2026-11-03T00:00:00.000Z",
          cleared_at: clearedAt,
          updated_at: "2026-11-03T00:00:00.000Z",
        })}`;
      yield* row("still", null);
      yield* row("gone", "2026-11-03T01:00:00.000Z");
      assert.equal((yield* check("still")).verdict, "pending");
      assert.equal((yield* check("gone")).verdict, "pass");
      assert.equal((yield* check("unknown")).verdict, "ambiguous");
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(SqlitePersistenceMemory)))),
  );
});
