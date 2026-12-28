import * as NodeOS from "node:os";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, it, vi } from "@effect/vitest";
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
import {
  GitHubAccountScopeConfig,
  type GitHubHostAccounts,
} from "../sourceControl/gitHubAccountScope.ts";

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
const pullRequestLayer = (
  byNumber: Record<number, PullRequestChecks>,
  view: () => ProcessRunner.ProcessRunOutput = () => failedRun,
) =>
  Evidence.layer.pipe(
    // By default, GitHub does not answer the cheap state read either.
    Layer.provide(
      Layer.mock(ProcessRunner.ProcessRunner)({
        run: () => Effect.succeed(view()),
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
  it.effect.skipIf(HostProcessPlatform.defaultValue() === "win32")(
    "requires a private waiting receipt and fresh open head for each December 19 review",
    () => {
      const now = Date.parse("2026-12-19T22:13:03.664-05:00");
      const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
      const repo = "example/marketing-site";
      const checks: Record<number, PullRequestChecks> = {};
      let response = failedRun;
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        vi.stubEnv("HOME", home);
        const dir = home + "/.local/state/codewrench/site-holds";
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
        yield* TestClock.setTime(now);
        const evidence = yield* Evidence.Evidence;
        // Events 25284–25287. Receipt heads and write dates from the Dec 18 audit.
        for (const [number, head, scope, modified] of [
          [645, "aee33fc7420e9f1436b5a9d160ae8ca4fdf961c4", "review", "2026-12-16T18:14:48Z"],
          [654, "0e6b36b67efbe8773ab458f95cfcd4665aa58558", "mixed", "2026-12-17T03:04:33Z"],
          [641, "a88ec3f1a0c15170c246109cf6f1d54bd18462d2", "review", "2026-12-17T04:06:31Z"],
          [642, "be75e8770d0acffef78b9cca92d723bcc436661a", "mixed", "2026-12-17T04:08:06Z"],
        ] as const) {
          const target = `https://github.com/${repo}/pull/${number}`;
          const file = `${dir}/marketing-site-${number}.json`;
          const check = () =>
            evidence.check({
              acceptance: [{ kind: "pr_merged", target }],
              projectId: ProjectId.make("site"),
            });
          const data = { repo, number, head, scope, state: "waiting", due: "2026-12-23" };
          const seconds = Date.parse(modified) / 1000;
          const write = (payload: string) =>
            fs
              .writeFileString(file, payload, { mode: 0o600 })
              .pipe(Effect.andThen(fs.utimes(file, seconds, seconds)));
          const live = {
            url: target,
            state: "OPEN",
            mergedAt: null,
            isDraft: false,
            isCrossRepository: false,
            baseRefName: "main",
            headRefOid: head,
            labels: [],
            reviewDecision: "",
          };
          const good = {
            ...failedRun,
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            stdout: encode(live),
          };
          response = good;
          checks[number] = { state: "open", checks: [run("CI", "success")] };
          assert.isUndefined((yield* check()).siteHold);
          yield* write(encode(data));
          const result = yield* check();
          assert.equal(result.verdict, "pending");
          assert.isTrue(result.pullRequestOpen);
          assert.deepEqual(result.siteHold, {
            target,
            checkedAt: now,
            dueAt: Date.parse("2026-12-23T00:00:00-05:00"),
          });
          if (number !== 645) continue;
          for (const change of [
            { headRefOid: "a".repeat(40) },
            { url: target + "1" },
            { state: "CLOSED" },
            { isDraft: true },
            { isCrossRepository: true },
            { baseRefName: "other" },
            { labels: [{ name: "needs-owner" }] },
            { labels: [{ name: "held:impact-hold" }, { name: "do-not-merge" }] },
            { reviewDecision: "CHANGES_REQUESTED" },
            { labels: null },
          ]) {
            response = { ...good, stdout: encode({ ...live, ...change }) };
            assert.isUndefined((yield* check()).siteHold);
          }
          response = failedRun;
          assert.isUndefined((yield* check()).siteHold);
          response = good;
          for (const change of [
            { number: 654 },
            { repo: "example/studio-website" },
            { scope: "unknown" },
            { state: "closed" },
            { due: "2026-12-19" },
            { due: "2026-12-18" },
            { due: "2026-12-24" },
            { due: "2026-12-32" },
            { due: "2026-12-23T05:00:00Z" },
          ]) {
            yield* write(encode({ ...data, ...change }));
            assert.isUndefined((yield* check()).siteHold);
          }
          yield* write("{");
          assert.isUndefined((yield* check()).siteHold);
          yield* write(encode(data));
          yield* fs.chmod(file, 0o644);
          assert.isUndefined((yield* check()).siteHold);
          yield* fs.chmod(file, 0o600);
          yield* fs.rename(file, file + ".original");
          yield* fs.symlink(file + ".original", file);
          assert.isUndefined((yield* check()).siteHold);
          yield* fs.rename(file + ".original", file);
          assert.isDefined((yield* check()).siteHold);
          checks[number] = { state: "open", checks: [], checksUnavailable: "permission-denied" };
          response = failedRun;
          assert.isUndefined((yield* check()).siteHold);
          checks[number] = { state: "open", checks: [run("CI", "failure")] };
          assert.equal((yield* check()).verdict, "blocked");
          checks[number] = { state: "merged", checks: [run("CI", "success")] };
          assert.equal((yield* check()).verdict, "pass");
        }
      }).pipe(
        Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
        Effect.provide(pullRequestLayer(checks, () => response)),
      );
    },
  );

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
      assert.notInclude(failed.detail, "nope", "command text and output stay off the timeline");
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

  it.effect(
    "scopes gh pr view and workflow_runs fallback calls by repository owner when active account drifted",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ args: ReadonlyArray<string>; env?: NodeJS.ProcessEnv }> = [];
        const sha = "c".repeat(40);
        const scopedLayer = Evidence.layer.pipe(
          Layer.provide(
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (input) => {
                const args = input.args ?? [];
                calls.push({ args, ...(input.env ? { env: input.env } : {}) });
                if (args[0] === "auth" && args[1] === "token") {
                  const userIdx = args.indexOf("--user");
                  const user = userIdx >= 0 ? args[userIdx + 1] : "";
                  return Effect.succeed({
                    ...failedRun,
                    stdout: `tok_${user}\n`,
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  });
                }
                if (input.env?.GH_TOKEN !== "tok_example") {
                  return Effect.succeed({
                    ...failedRun,
                    stderr:
                      "GraphQL: Could not resolve to a Repository with the name 'example/studio-website'. (repository)",
                  });
                }
                if (args[0] === "pr" && args[1] === "view") {
                  return Effect.succeed({
                    ...failedRun,
                    stdout: JSON.stringify({
                      state: "MERGED",
                      mergedAt: "2026-12-09T06:29:20Z",
                      headRefOid: sha,
                    }),
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  });
                }
                if (args[0] === "api") {
                  return Effect.succeed({
                    ...failedRun,
                    stdout: JSON.stringify({
                      workflow_runs: [
                        {
                          name: "CI",
                          status: "completed",
                          conclusion: "success",
                          updated_at: "2026-12-09T06:28:00Z",
                        },
                      ],
                    }),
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

        const result = yield* Effect.gen(function* () {
          const evidence = yield* Evidence.Evidence;
          return yield* evidence.check({
            acceptance: [
              {
                kind: "pr_merged",
                target: "https://github.com/example/studio-website/pull/1702",
              },
            ],
            projectId: ProjectId.make("no-project"),
          });
        }).pipe(
          Effect.provide(scopedLayer),
          Effect.provideService(GitHubAccountScopeConfig, {
            hosts: new Map<string, GitHubHostAccounts>([
              [
                "github.com",
                {
                  activeUser: "savagedigitalsolutions",
                  users: ["example", "savagedigitalsolutions"],
                },
              ],
            ]),
            processEnv: {},
          }),
        );

        assert.equal(result.verdict, "pass");
        assert.include(result.detail, "merged with green checks");
        const prCall = calls.find((c) => c.args[0] === "pr");
        const apiCall = calls.find((c) => c.args[0] === "api");
        assert.strictEqual(prCall?.env?.GH_TOKEN, "tok_example");
        assert.strictEqual(apiCall?.env?.GH_TOKEN, "tok_example");
        assert.strictEqual(
          calls.filter((c) => c.args[0] === "auth" && c.args[1] === "token").length,
          1,
        );
      }),
  );

  it.effect(
    "recovers on Could not resolve to a Repository for org PRs when multiple accounts are configured",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ args: ReadonlyArray<string>; env?: NodeJS.ProcessEnv }> = [];
        const scopedLayer = Evidence.layer.pipe(
          Layer.provide(
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (input) => {
                const args = input.args ?? [];
                calls.push({ args, ...(input.env ? { env: input.env } : {}) });
                if (args[0] === "auth" && args[1] === "token") {
                  const userIdx = args.indexOf("--user");
                  const user = userIdx >= 0 ? args[userIdx + 1] : "";
                  return Effect.succeed({
                    ...failedRun,
                    stdout: `tok_${user}\n`,
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  });
                }
                if (args[0] === "pr" && args[1] === "view") {
                  if (input.env?.GH_TOKEN !== "tok_example") {
                    return Effect.succeed({
                      ...failedRun,
                      stderr:
                        "GraphQL: Could not resolve to a Repository with the name 'acme-studios/portal'. (repository)",
                    });
                  }
                  return Effect.succeed({
                    ...failedRun,
                    stdout: JSON.stringify({
                      state: "MERGED",
                      mergedAt: "2026-12-09T06:29:20Z",
                    }),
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

        const result = yield* Effect.gen(function* () {
          const evidence = yield* Evidence.Evidence;
          return yield* evidence.check({
            acceptance: [
              {
                kind: "pr_merged",
                target: "https://github.com/acme-studios/portal/pull/99",
              },
            ],
            projectId: ProjectId.make("no-project"),
          });
        }).pipe(
          Effect.provide(scopedLayer),
          Effect.provideService(GitHubAccountScopeConfig, {
            hosts: new Map<string, GitHubHostAccounts>([
              [
                "github.com",
                {
                  activeUser: "savagedigitalsolutions",
                  users: ["example", "savagedigitalsolutions"],
                },
              ],
            ]),
            processEnv: {},
          }),
        );

        assert.equal(result.verdict, "pass");
        const prCalls = calls.filter((c) => c.args[0] === "pr");
        assert.strictEqual(prCalls.length, 2);
        assert.strictEqual(prCalls[0]?.env?.GH_TOKEN, undefined);
        assert.strictEqual(prCalls[1]?.env?.GH_TOKEN, "tok_example");
      }),
  );

  it.effect(
    "falls back to authenticated GitHub CLI when a url check returns 404 for a private PR URL",
    () =>
      Effect.gen(function* () {
        const ghCalls: Array<ReadonlyArray<string>> = [];
        const urlFallbackLayer = Evidence.layer.pipe(
          Layer.provide(
            Layer.mock(ProcessRunner.ProcessRunner)({
              run: (input) => {
                const args = input.args ?? [];
                ghCalls.push(args);
                if (args[0] === "pr" && args[1] === "view" && args[2] === "299") {
                  return Effect.succeed({
                    ...failedRun,
                    stdout: JSON.stringify({
                      state: "OPEN",
                      mergedAt: null,
                      headRefOid: "a".repeat(40),
                    }),
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  });
                }
                if (args[0] === "pr" && args[1] === "view" && args[2] === "300") {
                  return Effect.succeed({
                    ...failedRun,
                    stdout: JSON.stringify({
                      state: "MERGED",
                      mergedAt: "2026-12-12T20:00:00Z",
                      headRefOid: "b".repeat(40),
                    }),
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                  });
                }
                return Effect.succeed({
                  ...failedRun,
                  stderr: "GraphQL: Could not resolve to a PullRequest with the number of 999.",
                });
              },
            }),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
          Layer.provide(
            Layer.succeed(HttpClient.HttpClient)(
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
                ),
              ),
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const evidence = yield* Evidence.Evidence;

          const openPr = yield* evidence.check({
            acceptance: [
              {
                kind: "url",
                target: "https://github.com/example/staff-mobile/pull/299",
              },
            ],
            projectId: null,
          });
          assert.equal(openPr.verdict, "pass");
          assert.include(openPr.detail, "GitHub CLI (open)");

          const mergedPr = yield* evidence.check({
            acceptance: [
              {
                kind: "url",
                target: "https://github.com/example/staff-mobile/pull/300",
              },
            ],
            projectId: null,
          });
          assert.equal(mergedPr.verdict, "pass");
          assert.include(mergedPr.detail, "GitHub CLI (merged)");

          const missingPr = yield* evidence.check({
            acceptance: [
              {
                kind: "url",
                target: "https://github.com/example/staff-mobile/pull/999",
              },
            ],
            projectId: null,
          });
          assert.equal(missingPr.verdict, "fail");
          assert.include(missingPr.detail, "answered 404.");

          const callsBeforeExpect = ghCalls.length;
          const withExpect = yield* evidence.check({
            acceptance: [
              {
                kind: "url",
                target: "https://github.com/example/staff-mobile/pull/299",
                expect: "Expected Body",
              },
            ],
            projectId: null,
          });
          assert.equal(withExpect.verdict, "fail");
          assert.include(withExpect.detail, "answered 404.");
          assert.strictEqual(ghCalls.length, callsBeforeExpect);

          const nonGitHub = yield* evidence.check({
            acceptance: [{ kind: "url", target: "https://example.com/missing" }],
            projectId: null,
          });
          assert.equal(nonGitHub.verdict, "fail");
          assert.include(nonGitHub.detail, "answered 404.");
          assert.strictEqual(ghCalls.length, callsBeforeExpect);
        }).pipe(
          Effect.provide(urlFallbackLayer),
          Effect.provideService(GitHubAccountScopeConfig, {
            hosts: new Map<string, GitHubHostAccounts>(),
            processEnv: {},
          }),
        );
      }),
  );
});
