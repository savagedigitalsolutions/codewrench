/**
 * Shared worktree provisioning for every server path that gives an agent its
 * own checkout: top-level thread launch (`ThreadLaunchService`) and delegated
 * sub-agent tasks (`DelegatedWorkspaceService`). Both use the same temporary
 * branch naming, origin fetch and `git worktree add` order so a sub-agent's
 * worktree is indistinguishable from a launched thread's.
 */
import type { GitCommandError } from "@t3tools/contracts";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";

import type * as GitWorkflow from "../git/GitWorkflowService.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { randomUuidV4 } from "./RandomUuid.ts";

type GitWorkflowShape = GitWorkflow.GitWorkflowService["Service"];

/**
 * The server owns worktree naming: without an explicit branch, provision under
 * a temporary `t3code/<hash>` name so the worktree never waits on name
 * generation.
 */
export const temporaryWorktreeBranchName: Effect.Effect<string> = randomUuidV4.pipe(
  Effect.map((uuid) => buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""))),
);

export interface ProvisionWorktreeInput {
  readonly workspaceRoot: string;
  readonly baseRef: string;
  /** The branch to create; callers resolve a temporary name first when none was requested. */
  readonly branch: string;
  readonly startFromOrigin?: boolean | undefined;
}

export interface ProvisionWorktreeHooks {
  readonly onFetchStage?: (status: "running" | "skipped" | "done") => Effect.Effect<void>;
  readonly onCheckoutStart?: Effect.Effect<void>;
  readonly progress?: GitVcsDriver.CreateWorktreeProgress;
}

export interface ProvisionedWorktree {
  readonly worktreePath: string;
  readonly branch: string;
}

/**
 * Creates a new worktree for `branch` from `baseRef`. "Start from origin" is a
 * stored default; repos without the requested remote branch fall back to the
 * local base branch.
 */
export const provisionWorktree = Effect.fn("WorktreeProvisioning.provisionWorktree")(function* (
  git: GitWorkflowShape,
  input: ProvisionWorktreeInput,
  hooks: ProvisionWorktreeHooks = {},
) {
  let startRef = input.baseRef;
  const startFromOrigin =
    input.startFromOrigin === true &&
    (yield* git.remoteExists({ cwd: input.workspaceRoot, remoteName: "origin" }));
  if (hooks.onFetchStage) yield* hooks.onFetchStage(startFromOrigin ? "running" : "skipped");
  if (startFromOrigin) {
    yield* git.fetchRemote({
      cwd: input.workspaceRoot,
      remoteName: "origin",
      refName: input.baseRef,
    });
    const remoteBaseExists = yield* git.remoteBranchExists({
      cwd: input.workspaceRoot,
      refName: input.baseRef,
      remoteName: "origin",
    });
    if (remoteBaseExists) {
      startRef = (yield* git.resolveRemoteTrackingCommit({
        cwd: input.workspaceRoot,
        refName: input.baseRef,
        fallbackRemoteName: "origin",
      })).commitSha;
    }
    if (hooks.onFetchStage) yield* hooks.onFetchStage("done");
  }
  if (hooks.onCheckoutStart) yield* hooks.onCheckoutStart;
  const worktree = yield* git.createWorktree(
    {
      cwd: input.workspaceRoot,
      refName: startRef,
      newRefName: input.branch,
      baseRefName: input.baseRef,
      path: null,
    },
    hooks.progress ? { progress: hooks.progress } : undefined,
  );
  return {
    worktreePath: worktree.worktree.path,
    branch: worktree.worktree.refName,
  } satisfies ProvisionedWorktree;
});

/** Error type of {@link provisionWorktree}, for callers that map it. */
export type ProvisionWorktreeError = GitCommandError;
