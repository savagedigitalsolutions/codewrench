/**
 * Gives a delegated sub-agent task (`delegate_task`) its own git worktree.
 *
 * Top-level threads get a worktree through `ThreadLaunchService`; every such
 * thread is a sidebar row. A delegated child stays inside the thread that owns
 * it, so this service provisions the worktree up front with the same helper
 * launch uses, and afterwards runs the project's setup script for the child
 * before releasing its first run.
 *
 * Ordering, matching launch: the child's run is dispatched deferred
 * ("preparing"); the setup script starts in the child's terminal; an async
 * script (the default) releases the run at once, while a script marked
 * `async: false` releases it only after a zero exit, in the background, so the
 * delegating MCP call never waits on dependency installs.
 */
import {
  CommandId,
  type OrchestrationV2ExistingWorktreeWorkspaceStrategy,
  type OrchestrationV2NewWorktreeWorkspaceStrategy,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { makeProviderFailure } from "./ProviderFailure.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as WorktreeProvisioning from "./WorktreeProvisioning.ts";

export type DelegatedWorkspaceStrategy =
  | OrchestrationV2NewWorktreeWorkspaceStrategy
  | OrchestrationV2ExistingWorktreeWorkspaceStrategy;

export interface DelegatedWorkspace {
  readonly branch: string | null;
  readonly worktreePath: string;
  readonly workspaceRoot: string;
  /**
   * True when this service created the worktree and its branch. Only a created
   * workspace runs the setup script, and only a created one is removed by
   * `discard`; an existing worktree is never touched.
   */
  readonly created: boolean;
}

export class DelegatedWorkspaceError extends Schema.TaggedError<DelegatedWorkspaceError>()(
  "DelegatedWorkspaceError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface DelegatedWorkspacePrepareInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly childThreadId: ThreadId;
  readonly workspace: DelegatedWorkspace;
}

export class DelegatedWorkspaceService extends Context.Service<
  DelegatedWorkspaceService,
  {
    /** Creates or resolves the child's worktree. On failure nothing is left behind. */
    readonly provision: (input: {
      readonly projectId: ProjectId;
      readonly strategy: DelegatedWorkspaceStrategy;
    }) => Effect.Effect<DelegatedWorkspace, DelegatedWorkspaceError>;
    /** Removes a workspace this service created, for a child that was never made. */
    readonly discard: (workspace: DelegatedWorkspace) => Effect.Effect<void>;
    /**
     * Runs the setup script for a created workspace and releases the child's
     * deferred run. Never fails and never waits for an `async: false` script;
     * that wait runs in the background.
     */
    readonly prepare: (input: DelegatedWorkspacePrepareInput) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedWorkspaceService") {}

function causeDetail(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const make = Effect.gen(function* () {
  const git = yield* GitWorkflow.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const preparationScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(preparationScope, Exit.void));

  const loadProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorkspaceError({
            detail: `Unable to read project ${projectId}: ${causeDetail(cause)}`,
            cause,
          }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new DelegatedWorkspaceError({ detail: `Project ${projectId} no longer exists.` }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const removeCreated = (workspace: DelegatedWorkspace) =>
    // Removing the worktree must succeed before deleting its new branch;
    // otherwise the branch is still checked out there.
    git
      .removeWorktree({ cwd: workspace.workspaceRoot, path: workspace.worktreePath, force: true })
      .pipe(
        Effect.andThen(
          workspace.branch === null
            ? Effect.void
            : git.deleteLocalBranch({
                cwd: workspace.workspaceRoot,
                refName: workspace.branch,
                force: true,
              }),
        ),
        Effect.ignoreCause({ log: true }),
      );

  const provisionNew = Effect.fn("DelegatedWorkspaceService.provisionNew")(function* (
    workspaceRoot: string,
    strategy: OrchestrationV2NewWorktreeWorkspaceStrategy,
  ) {
    const gitFailure = (cause: unknown) =>
      new DelegatedWorkspaceError({
        detail: `Unable to create the worktree from '${strategy.baseRef}': ${causeDetail(cause)}`,
        cause,
      });
    const branch = strategy.branch ?? (yield* WorktreeProvisioning.temporaryWorktreeBranchName);
    if (strategy.branch !== undefined) {
      const existing = yield* git
        .listLocalBranchNames(workspaceRoot)
        .pipe(Effect.mapError(gitFailure));
      if (existing.includes(strategy.branch)) {
        return yield* new DelegatedWorkspaceError({
          detail: `Branch '${strategy.branch}' already exists. Choose another branch, or use existing_worktree with that branch's worktree.`,
        });
      }
    }
    // `git worktree add -b` creates the branch and the directory together; a
    // path reported here belongs to this call, so a failure after it (for
    // example in the submodule step) is rolled back.
    let claimedPath: string | null = null;
    const worktree = yield* WorktreeProvisioning.provisionWorktree(
      git,
      {
        workspaceRoot,
        baseRef: strategy.baseRef,
        branch,
        startFromOrigin: strategy.startFromOrigin,
      },
      {
        progress: {
          onWorktreeClaimed: (path) =>
            Effect.sync(() => {
              claimedPath = path;
            }),
        },
      },
    ).pipe(
      Effect.mapError(gitFailure),
      Effect.onError(() =>
        Effect.suspend(() =>
          claimedPath === null
            ? Effect.void
            : removeCreated({ branch, worktreePath: claimedPath, workspaceRoot, created: true }),
        ),
      ),
    );
    return {
      branch: worktree.branch,
      worktreePath: worktree.worktreePath,
      workspaceRoot,
      created: true,
    } satisfies DelegatedWorkspace;
  });

  const resolveExisting = Effect.fn("DelegatedWorkspaceService.resolveExisting")(function* (
    workspaceRoot: string,
    strategy: OrchestrationV2ExistingWorktreeWorkspaceStrategy,
  ) {
    const status = yield* git.localStatus({ cwd: strategy.worktreePath }).pipe(
      Effect.mapError(
        (cause) =>
          new DelegatedWorkspaceError({
            detail: `Unable to read the worktree at '${strategy.worktreePath}': ${causeDetail(cause)}`,
            cause,
          }),
      ),
    );
    if (!status.isRepo) {
      return yield* new DelegatedWorkspaceError({
        detail: `'${strategy.worktreePath}' is not a git worktree.`,
      });
    }
    return {
      branch: strategy.branch ?? status.refName,
      worktreePath: strategy.worktreePath,
      workspaceRoot,
      created: false,
    } satisfies DelegatedWorkspace;
  });

  const provision: DelegatedWorkspaceService["Service"]["provision"] = (input) =>
    loadProject(input.projectId).pipe(
      Effect.flatMap((project): Effect.Effect<DelegatedWorkspace, DelegatedWorkspaceError> =>
        input.strategy.type === "worktree"
          ? provisionNew(project.workspaceRoot, input.strategy)
          : resolveExisting(project.workspaceRoot, input.strategy),
      ),
      Effect.withSpan("DelegatedWorkspaceService.provision"),
    );

  const discard: DelegatedWorkspaceService["Service"]["discard"] = (workspace) =>
    workspace.created ? removeCreated(workspace) : Effect.void;

  const failRun = (input: DelegatedWorkspacePrepareInput, runId: RunId, detail: string) =>
    threads
      .dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make(`${input.commandId}:workspace-fail`),
        threadId: input.childThreadId,
        runId,
        failure: makeProviderFailure({
          cause: detail,
          message: `Workspace preparation failed: ${detail}`,
          class: "validation_error",
          retryable: false,
        }),
      })
      .pipe(Effect.asVoid);

  const releaseRun = (input: DelegatedWorkspacePrepareInput, runId: RunId) =>
    threads
      .dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make(`${input.commandId}:workspace-release`),
        threadId: input.childThreadId,
        runId,
      })
      .pipe(Effect.asVoid);

  const runSetupThenRelease = Effect.fn("DelegatedWorkspaceService.runSetupThenRelease")(function* (
    input: DelegatedWorkspacePrepareInput,
    runId: RunId,
  ) {
    const project = yield* loadProject(input.projectId);
    yield* threads.dispatch({
      type: "prepared-run.progress",
      commandId: CommandId.make(`${input.commandId}:workspace-progress:setup`),
      threadId: input.childThreadId,
      runId,
      phase: "setup",
    });
    const setup = yield* setupScripts.runForThread({
      threadId: input.childThreadId,
      projectId: input.projectId,
      projectCwd: project.workspaceRoot,
      worktreePath: input.workspace.worktreePath,
      observeCompletion: {},
      project: {
        id: project.id,
        workspaceRoot: project.workspaceRoot,
        scripts: project.scripts,
      },
    });
    if (setup.status === "no-script" || setup.async || setup.completion === undefined) {
      return yield* releaseRun(input, runId);
    }
    // `async: false` asks the agent to wait for the script. Wait in the
    // background so the delegating tool call returns at once.
    const completion = setup.completion;
    yield* Effect.gen(function* () {
      const exit = yield* completion;
      if (exit.exitCode === 0) return yield* releaseRun(input, runId);
      return yield* failRun(
        input,
        runId,
        `setup script exited with ${exit.exitCode ?? "no exit code"}`,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Delegated task workspace setup did not release the child run", {
          commandId: input.commandId,
          childThreadId: input.childThreadId,
          cause: Cause.pretty(cause),
        }),
      ),
      Effect.forkIn(preparationScope),
    );
  });

  const prepare: DelegatedWorkspaceService["Service"]["prepare"] = (input) =>
    Effect.gen(function* () {
      const child = yield* threads.getThreadRecords(input.childThreadId, ["runs"]);
      const run = child.runs.find((candidate) => candidate.status === "preparing");
      // Nothing deferred: a replay after release, or a run already cancelled.
      if (run === undefined) return;
      if (!input.workspace.created) return yield* releaseRun(input, run.id);
      // A child left in "preparing" never starts; fail its run instead.
      yield* runSetupThenRelease(input, run.id).pipe(
        Effect.catchCause((cause) =>
          failRun(input, run.id, causeDetail(Cause.squash(cause))).pipe(
            Effect.andThen(Effect.failCause(cause)),
          ),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Delegated task workspace preparation failed", {
          commandId: input.commandId,
          childThreadId: input.childThreadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  return DelegatedWorkspaceService.of({ provision, discard, prepare });
});

export const layer = Layer.effect(DelegatedWorkspaceService, make);
