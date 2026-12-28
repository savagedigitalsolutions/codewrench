import type {
  DirectorEvidenceSpec,
  ProjectId,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksUnavailable,
} from "@t3tools/contracts";
import * as NodeOS from "node:os";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Path from "effect/Path";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ProcessRunner } from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { dedupeChecks } from "../pullRequest/pullRequestChecks.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import {
  isGitHubRepositoryResolutionError,
  makeGitHubAccountScope,
  mergeGitHubTokenEnv,
  parseGitHubRepositoryTarget,
} from "../sourceControl/gitHubAccountScope.ts";
import { PULL_REQUEST_URL, type EvidenceVerdict, type PendingEvidence } from "./DirectorDecide.ts";
import { matchesSiteHold, readSiteHold } from "./SiteHold.ts";

/**
 * Checks an item's acceptance evidence in code, so a worker never grades its own work. Every
 * spec must pass. A check that cannot run yet (checks still pending, a site not answering) is
 * `pending` and is tried again on the next heartbeat; a spec only a person can judge (a
 * screenshot, an approval) is `needs_owner`.
 */
export interface EvidenceResult {
  readonly verdict: EvidenceVerdict | "pending";
  readonly detail: string;
  /** Pending because a pull request was read and is still open (not merged, not closed). */
  readonly pullRequestOpen?: boolean;
  readonly siteHold?: NonNullable<PendingEvidence["siteHold"]>;
}

export class Evidence extends Context.Service<
  Evidence,
  {
    readonly check: (input: {
      readonly acceptance: ReadonlyArray<DirectorEvidenceSpec>;
      readonly projectId: ProjectId | null;
    }) => Effect.Effect<EvidenceResult>;
  }
>()("t3/director/Evidence") {}

const COMMAND_TIMEOUT = "5 minutes";
const URL_TIMEOUT = "30 seconds";
const COMMIT_SHA = /^[0-9a-f]{40,64}$/i;

type SpecResult = EvidenceResult & { readonly verdict: EvidenceResult["verdict"] };

/** All must pass; a failure outranks a blocked check, then waiting, then needing a person. */
export const combineEvidence = (results: ReadonlyArray<SpecResult>): EvidenceResult => {
  if (results.length === 1) return results[0]!;
  if (results.length === 0)
    return { verdict: "needs_owner", detail: "No evidence was set, so Owner confirms it." };
  for (const verdict of ["fail", "blocked", "ambiguous", "pending", "needs_owner"] as const) {
    const matching = results.filter((result) => result.verdict === verdict);
    if (matching.length > 0)
      return {
        verdict,
        detail: matching.map((result) => result.detail).join(" "),
        ...(verdict === "pending" && matching.some((result) => result.pullRequestOpen === true)
          ? { pullRequestOpen: true }
          : {}),
      };
  }
  return { verdict: "pass", detail: results.map((result) => result.detail).join(" ") };
};

/** What `gh pr view --json state,mergedAt,headRefOid` says, or null when it could not be read. */
const parsePullRequestView = (
  stdout: string,
): { readonly state: "open" | "merged" | "closed"; readonly headSha: string | null } | null => {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { state, mergedAt, headRefOid } = parsed as {
      state?: unknown;
      mergedAt?: unknown;
      headRefOid?: unknown;
    };
    const resolvedState =
      state === "MERGED" || (typeof mergedAt === "string" && mergedAt !== "")
        ? "merged"
        : state === "OPEN"
          ? "open"
          : state === "CLOSED"
            ? "closed"
            : null;
    if (resolvedState === null) return null;
    const headSha =
      typeof headRefOid === "string" && COMMIT_SHA.test(headRefOid.trim())
        ? headRefOid.trim()
        : null;
    return { state: resolvedState, headSha };
  } catch {
    return null;
  }
};

const toWorkflowRunCheckStatus = (
  status: string | null,
  conclusion: string | null,
): PullRequestCheckStatus => {
  const normalizedStatus = status?.trim().toUpperCase();
  if (normalizedStatus === "ACTION_REQUIRED") return "action-required";
  if (normalizedStatus !== undefined && normalizedStatus !== "COMPLETED" && normalizedStatus !== "")
    return "pending";
  switch (conclusion?.trim().toUpperCase()) {
    case "SUCCESS":
      return "success";
    case "ACTION_REQUIRED":
      return "action-required";
    case "FAILURE":
    case "ERROR":
    case "TIMED_OUT":
    case "STARTUP_FAILURE":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
      return "skipped";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "neutral";
  }
};

/**
 * Maps `/repos/{owner}/{repo}/actions/runs?head_sha={sha}` output into deduplicated checks
 * (newest run per workflow wins), or null when the payload could not be parsed.
 */
export const parseWorkflowRunsChecks = (stdout: string): ReadonlyArray<PullRequestCheck> | null => {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null) return null;
    const workflowRuns = (parsed as { workflow_runs?: unknown }).workflow_runs;
    if (!Array.isArray(workflowRuns)) return null;
    const entries: Array<{
      readonly check: PullRequestCheck;
      readonly workflowName: string | null;
      readonly at: string | null;
    }> = [];
    for (const raw of workflowRuns) {
      if (typeof raw !== "object" || raw === null) continue;
      const run = raw as {
        name?: unknown;
        display_title?: unknown;
        status?: unknown;
        conclusion?: unknown;
        html_url?: unknown;
        updated_at?: unknown;
        created_at?: unknown;
      };
      const name =
        typeof run.name === "string" && run.name.trim() !== ""
          ? run.name.trim()
          : typeof run.display_title === "string" && run.display_title.trim() !== ""
            ? run.display_title.trim()
            : null;
      if (name === null) continue;
      const status = typeof run.status === "string" ? run.status : null;
      const conclusion = typeof run.conclusion === "string" ? run.conclusion : null;
      const url =
        typeof run.html_url === "string" && run.html_url.trim() !== "" ? run.html_url.trim() : null;
      const at =
        typeof run.updated_at === "string" && run.updated_at.trim() !== ""
          ? run.updated_at.trim()
          : typeof run.created_at === "string" && run.created_at.trim() !== ""
            ? run.created_at.trim()
            : null;
      entries.push({
        check: {
          name,
          status: toWorkflowRunCheckStatus(status, conclusion),
          description: null,
          url,
        },
        workflowName: null,
        at,
      });
    }
    return dedupeChecks(entries);
  } catch {
    return null;
  }
};

const evaluatePullRequestChecks = (
  target: string,
  state: "open" | "merged" | "closed",
  runs: ReadonlyArray<PullRequestCheck>,
  checksUnavailable: PullRequestChecksUnavailable | undefined,
): SpecResult => {
  // Closed or failing asks Owner at once; open with checks running or green waits.
  if (state === "closed")
    return {
      verdict: "blocked",
      detail: `${target} was closed without merging.`,
    };
  const failing = runs.filter((run) => run.status === "failure" || run.status === "cancelled");
  if (state === "open")
    return failing.length > 0
      ? {
          verdict: "blocked",
          detail: `${target} has failing checks: ${failing.map((run) => run.name).join(", ")}.`,
        }
      : {
          verdict: "pending",
          detail: checksUnavailable
            ? `${target} is not merged yet (its checks could not be read).`
            : `${target} is not merged yet.`,
          pullRequestOpen: true,
        };
  if (failing.length > 0)
    return {
      verdict: "fail",
      detail: `${target} merged with failing checks: ${failing.map((run) => run.name).join(", ")}.`,
    };
  if (runs.some((run) => run.status === "pending" || run.status === "action-required"))
    return {
      verdict: "pending",
      detail: `${target} merged; checks still running.`,
    };
  return {
    verdict: "pass",
    detail: checksUnavailable
      ? `${target} merged (its checks could not be read).`
      : `${target} merged with green checks.`,
  };
};

/**
 * "~" and "~/x" are the server user's home folder: charters and playbooks write evidence paths as
 * ~/.agent-org/..., and a path joined to the project folder would be reported missing. "~name/" is
 * left as written.
 */
export const expandHome = (target: string, home: string = NodeOS.homedir()): string =>
  target === "~" ? home : target.startsWith("~/") ? `${home}${target.slice(1)}` : target;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  // The scout's ledger, for `source_cleared`; without a database that evidence cannot be read.
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const projectRoot = (projectId: ProjectId | null) =>
    projectId === null
      ? Effect.succeed(null)
      : projects.getShell(projectId).pipe(
          Effect.map((shell) => (Option.isSome(shell) ? shell.value.workspaceRoot : null)),
          Effect.orElseSucceed(() => null),
        );

  const accountScope = makeGitHubAccountScope(({ host, user }) =>
    runner
      .run({
        command: "gh",
        args: ["auth", "token", "--user", user, "--hostname", host],
        cwd: NodeOS.tmpdir(),
        env: { GH_DEBUG: "" },
        timeout: URL_TIMEOUT,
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

  const runScopedGh = (input: {
    readonly repository: string;
    readonly args: ReadonlyArray<string>;
    readonly maxOutputBytes: number;
  }) =>
    Effect.gen(function* () {
      const target = parseGitHubRepositoryTarget(input.repository);
      const scope = yield* accountScope.resolveCommandScope({
        args: input.args,
        cwd: NodeOS.tmpdir(),
        ...(target === null ? {} : { target }),
      });
      const runWithEnv = (env: NodeJS.ProcessEnv | undefined) =>
        runner
          .run({
            command: "gh",
            args: input.args,
            // `--repo` or REST path names the repository, so no checkout is needed.
            cwd: NodeOS.tmpdir(),
            ...(env !== undefined ? { env } : {}),
            timeout: URL_TIMEOUT,
            maxOutputBytes: input.maxOutputBytes,
            outputMode: "truncate",
          })
          .pipe(Effect.option);

      const first = yield* runWithEnv(scope.env);
      if (Option.isNone(first) || first.value.code === 0) {
        return first;
      }
      if (
        scope.fallbackUsers.length > 0 &&
        isGitHubRepositoryResolutionError(first.value.stderr, first.value.stdout)
      ) {
        for (const candidateUser of scope.fallbackUsers) {
          const candidateToken = yield* accountScope.resolveUserToken(scope.host, candidateUser);
          if (candidateToken === null) continue;
          const retry = yield* runWithEnv(
            mergeGitHubTokenEnv(scope.host, undefined, Redacted.value(candidateToken)),
          );
          if (Option.isSome(retry) && retry.value.code === 0) {
            return retry;
          }
        }
      }
      return first;
    });

  const readPullRequestView = (repository: string, number: number) =>
    runScopedGh({
      repository,
      args: [
        "pr",
        "view",
        String(number),
        "--repo",
        repository,
        "--json",
        "state,mergedAt,headRefOid",
      ],
      maxOutputBytes: 64 * 1024,
    }).pipe(
      Effect.map((output) =>
        Option.isSome(output) && output.value.code === 0
          ? parsePullRequestView(output.value.stdout)
          : null,
      ),
    );

  /**
   * Fallback when `check-runs` or GraphQL `statusCheckRollup` returns HTTP 403 (or when no local
   * checkout is available): `/repos/{owner}/{repo}/actions/runs?head_sha={sha}` works with
   * Actions read scope even when the Checks API is refused.
   */
  const readWorkflowRunsForSha = (repository: string, headSha: string) =>
    runScopedGh({
      repository,
      args: ["api", `repos/${repository}/actions/runs?head_sha=${headSha}&per_page=100`],
      maxOutputBytes: 256 * 1024,
    }).pipe(
      Effect.map((output) =>
        Option.isSome(output) && output.value.code === 0
          ? parseWorkflowRunsChecks(output.value.stdout)
          : null,
      ),
    );

  const checkSpec = (
    spec: DirectorEvidenceSpec,
    projectId: ProjectId | null,
    single: boolean,
  ): Effect.Effect<SpecResult> => {
    switch (spec.kind) {
      case "owner_approval":
        return Effect.succeed({ verdict: "needs_owner", detail: "Owner approves it." });
      case "screenshot":
        return Effect.succeed({
          verdict: "needs_owner",
          detail: `Owner checks the screen of ${spec.target || "the agent's computer"}.`,
        });
      case "source_cleared":
        return Effect.gen(function* () {
          if (Option.isNone(sql))
            return {
              verdict: "ambiguous",
              detail: "The scout's ledger is not available.",
            } as const;
          const rows = yield* sql.value<{ cleared_at: string | null; title: string }>`
            SELECT cleared_at, title FROM director_scout_findings WHERE source_key = ${spec.target}`.pipe(
            Effect.orElseSucceed(() => null),
          );
          if (rows === null)
            return {
              verdict: "pending",
              detail: "Could not read the scout's ledger yet.",
            } as const;
          const row = rows[0];
          if (row === undefined)
            return {
              verdict: "ambiguous",
              detail: `The scout has no record of ${spec.target}.`,
            } as const;
          // The scout clears a problem after two scans without it; until then it may still be there.
          return row.cleared_at === null
            ? ({ verdict: "pending", detail: `"${row.title}" is still there.` } as const)
            : ({ verdict: "pass", detail: `"${row.title}" is gone (${row.cleared_at}).` } as const);
        });
      case "file":
        return Effect.gen(function* () {
          const root = yield* projectRoot(projectId);
          const written = expandHome(spec.target);
          const target = path.isAbsolute(written)
            ? written
            : root === null
              ? null
              : path.resolve(root, written);
          if (target === null)
            return {
              verdict: "ambiguous",
              detail: `${spec.target} is relative but the item has no project.`,
            } as const;
          const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
          return exists
            ? ({ verdict: "pass", detail: `${spec.target} exists.` } as const)
            : ({ verdict: "fail", detail: `${spec.target} does not exist.` } as const);
        });
      case "url":
        return Effect.gen(function* () {
          const response = yield* http.execute(HttpClientRequest.get(spec.target)).pipe(
            Effect.flatMap((res) =>
              res.text.pipe(Effect.map((body) => ({ status: res.status, body }))),
            ),
            Effect.timeout(URL_TIMEOUT),
            Effect.option,
          );
          if (Option.isNone(response)) {
            return {
              verdict: "pending",
              detail: `${spec.target} did not answer yet.`,
            } as const;
          }
          const { status, body } = response.value;
          if (status === 404 && !spec.expect) {
            const match = PULL_REQUEST_URL.exec(spec.target);
            if (match !== null && match[1] !== undefined && match[2] !== undefined) {
              const view = yield* readPullRequestView(match[1], Number(match[2]));
              if (view !== null) {
                return {
                  verdict: "pass",
                  detail: `${spec.target} is reachable via GitHub CLI (${view.state}).`,
                } as const;
              }
            }
          }
          if (status !== 200)
            return { verdict: "fail", detail: `${spec.target} answered ${status}.` } as const;
          if (spec.expect && !body.includes(spec.expect))
            return {
              verdict: "fail",
              detail: `${spec.target} does not contain "${spec.expect}".`,
            } as const;
          return { verdict: "pass", detail: `${spec.target} answered 200.` } as const;
        });
      case "command":
        return Effect.gen(function* () {
          const cwd =
            spec.cwd === undefined || spec.cwd === null
              ? yield* projectRoot(projectId)
              : expandHome(spec.cwd);
          if (cwd === null)
            return {
              verdict: "ambiguous",
              detail: "No folder was set for the evidence command.",
            } as const;
          const output = yield* runner
            .run({
              command: "bash",
              args: ["-lc", spec.target],
              cwd,
              timeout: COMMAND_TIMEOUT,
              maxOutputBytes: 256 * 1024,
              outputMode: "truncate",
            })
            .pipe(Effect.option);
          if (Option.isNone(output))
            return {
              verdict: "fail",
              detail: "The evidence command could not run or timed out.",
            } as const;
          return output.value.code === 0
            ? ({ verdict: "pass", detail: "The evidence command exited 0." } as const)
            : ({
                verdict: "fail",
                // This detail is persisted and sent to subsequent workers. Neither the
                // shell command nor its output is safe to replay as instructions.
                detail: `The evidence command exited ${output.value.code ?? "without a code"}. Inspect the failed check in its working directory.`,
              } as const);
        });
      case "pr_merged":
        return Effect.gen(function* () {
          const match = PULL_REQUEST_URL.exec(spec.target);
          if (match === null || projectId === null)
            return {
              verdict: "ambiguous",
              detail: `${spec.target} is not a GitHub pull request URL, or the item has no project.`,
            } as const;
          const repository = match[1]!;
          const number = Number(match[2]);
          const ref = { projectId, repository, number };
          const evaluate = Effect.fnUntraced(function* (
            state: "open" | "closed" | "merged",
            runs: ReadonlyArray<PullRequestCheck>,
            unavailable?: PullRequestChecksUnavailable,
            fallbackHead?: string,
          ) {
            const result = evaluatePullRequestChecks(spec.target, state, runs, unavailable);
            if (
              !single ||
              !result.pullRequestOpen ||
              unavailable ||
              runs.some((run) => run.status === "action-required")
            )
              return result;
            const checkedAt = yield* Clock.currentTimeMillis;
            const hold = yield* Effect.promise(() => readSiteHold(spec.target, checkedAt));
            if (!hold || (fallbackHead !== undefined && hold.head !== fallbackHead)) return result;
            // The checks cache has no head or owner labels. Require a fresh, exact GitHub view.
            const live = yield* runScopedGh({
              repository,
              args: [
                "pr",
                "view",
                String(number),
                "--repo",
                repository,
                "--json",
                "url,state,mergedAt,isDraft,isCrossRepository,baseRefName,headRefOid,labels,reviewDecision",
              ],
              maxOutputBytes: 64 * 1024,
            });
            if (
              Option.isNone(live) ||
              live.value.code !== 0 ||
              live.value.stdoutTruncated ||
              live.value.stdoutInvalidUtf8 ||
              live.value.timedOut ||
              !matchesSiteHold(live.value.stdout, hold)
            )
              return result;
            return { ...result, siteHold: { target: hold.target, checkedAt, dueAt: hold.dueAt } };
          });
          const checks = yield* pullRequests.checks(ref).pipe(Effect.option);
          if (Option.isNone(checks) || checks.value === null) {
            // The full read fails for a repository that is not the project's own (or a project
            // with no checkout) and when the sign-in may not see check contexts. Read the PR state
            // and head SHA by the cheap route, then fall back to GitHub Actions workflow runs.
            const view = yield* readPullRequestView(repository, number);
            if (view === null)
              return {
                verdict: "pending",
                detail: `Could not read ${spec.target} yet, neither its checks nor its state.`,
              } as const;
            if (view.state === "closed")
              return evaluatePullRequestChecks(spec.target, "closed", [], undefined);
            if (view.headSha !== null) {
              const fallbackRuns = yield* readWorkflowRunsForSha(repository, view.headSha);
              if (fallbackRuns !== null && fallbackRuns.length > 0)
                return yield* evaluate(view.state, fallbackRuns, undefined, view.headSha);
            }
            return evaluatePullRequestChecks(spec.target, view.state, [], "permission-denied");
          }
          const { state, checks: runs, checksUnavailable } = checks.value;
          if (
            checksUnavailable === "permission-denied" &&
            runs.length === 0 &&
            state !== "closed"
          ) {
            const view = yield* readPullRequestView(repository, number);
            if (view?.headSha != null) {
              const fallbackRuns = yield* readWorkflowRunsForSha(repository, view.headSha);
              if (fallbackRuns !== null && fallbackRuns.length > 0) {
                if (view.state !== state)
                  return evaluatePullRequestChecks(spec.target, state, fallbackRuns, undefined);
                return yield* evaluate(state, fallbackRuns, undefined, view.headSha);
              }
            }
          }
          return yield* evaluate(state, runs, checksUnavailable);
        });
    }
  };

  return Evidence.of({
    check: ({ acceptance, projectId }) =>
      Effect.forEach(acceptance, (spec) => checkSpec(spec, projectId, acceptance.length === 1), {
        concurrency: 4,
      }).pipe(Effect.map(combineEvidence)),
  });
});

export const layer = Layer.effect(Evidence, make);
