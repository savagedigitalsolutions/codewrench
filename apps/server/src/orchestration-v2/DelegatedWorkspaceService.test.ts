import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  GitCommandError,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as DelegatedWorkspace from "./DelegatedWorkspaceService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:delegated-workspace");
const childThreadId = ThreadId.make("thread:delegated-workspace-child");
const preparingRunId = RunId.make("run:delegated-workspace-child");
const commandId = CommandId.make("command:delegated-workspace");

const project = {
  id: projectId,
  workspaceRoot: "/repo",
  scripts: [],
};

const gitFailure = (operation: string) =>
  new GitCommandError({
    operation,
    command: "git",
    cwd: "/repo",
    detail: "fatal: submodule update failed",
  });

type ScriptResult = ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult;

const startedScript = (
  options: Partial<Pick<Extract<ScriptResult, { status: "started" }>, "async" | "completion">>,
): ScriptResult => ({
  status: "started",
  scriptId: "setup",
  scriptName: "Setup",
  scriptCommand: "vp install",
  terminalId: "setup",
  cwd: "/repo-worktrees/child",
  async: options.async ?? true,
  ...(options.completion === undefined ? {} : { completion: options.completion }),
});

const makeHarness = Effect.fn("makeDelegatedWorkspaceHarness")(function* (
  options: {
    readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
    readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  } = {},
) {
  const gitCalls = yield* Ref.make<ReadonlyArray<string>>([]);
  const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
  const settled = yield* Deferred.make<OrchestrationV2ServerCommand>();
  const record = (call: string) => Ref.update(gitCalls, (calls) => [...calls, call]);
  const layer = DelegatedWorkspace.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          remoteExists: () => Effect.succeed(false),
          listLocalBranchNames: () => Effect.succeed(["main", "fix/taken"]),
          createWorktree: (input) =>
            record(`createWorktree ${input.newRefName}`).pipe(
              Effect.as({
                worktree: {
                  path: "/repo-worktrees/child",
                  refName: input.newRefName ?? "detached",
                  headSha: "abc",
                },
              } as never),
            ),
          removeWorktree: (input) => record(`removeWorktree ${input.path}`),
          deleteLocalBranch: (input) => record(`deleteLocalBranch ${input.refName}`),
          ...options.git,
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed(Option.some(project as never)),
        }),
        Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
          runForThread:
            options.runSetup ?? (() => Effect.succeed({ status: "no-script" } as ScriptResult)),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              runs: [{ id: preparingRunId, status: "preparing" }],
            } as never),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "prepared-run.release" || command.type === "prepared-run.fail"
                  ? Deferred.succeed(settled, command)
                  : Effect.void,
              ),
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
        }),
      ),
    ),
  );
  return { layer, gitCalls, dispatched, settled };
});

const createdWorkspace: DelegatedWorkspace.DelegatedWorkspace = {
  branch: "fix/child",
  worktreePath: "/repo-worktrees/child",
  workspaceRoot: "/repo",
  created: true,
};

const prepareInput = (workspace: DelegatedWorkspace.DelegatedWorkspace) => ({
  projectId,
  commandId,
  childThreadId,
  workspace,
});

describe("DelegatedWorkspaceService.provision", () => {
  it.effect("creates a worktree on the requested branch", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const workspace = yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        return yield* service.provision({
          projectId,
          strategy: { type: "worktree", baseRef: "main", branch: "fix/child" },
        });
      }).pipe(Effect.provide(harness.layer));
      assert.deepEqual(workspace, createdWorkspace);
      assert.deepEqual(yield* Ref.get(harness.gitCalls), ["createWorktree fix/child"]);
    }),
  );

  it.effect("refuses a branch that already exists before touching the checkout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        return yield* service.provision({
          projectId,
          strategy: { type: "worktree", baseRef: "main", branch: "fix/taken" },
        });
      }).pipe(Effect.provide(harness.layer), Effect.flip);
      assert.include(error.message, "Branch 'fix/taken' already exists.");
      assert.isEmpty(yield* Ref.get(harness.gitCalls));
    }),
  );

  it.effect("removes a half-made worktree and its branch when provisioning fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        git: {
          createWorktree: (input, createOptions) =>
            (
              createOptions?.progress?.onWorktreeClaimed?.("/repo-worktrees/half") ?? Effect.void
            ).pipe(Effect.andThen(Effect.fail(gitFailure(`createWorktree ${input.newRefName}`)))),
        },
      });
      const error = yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        return yield* service.provision({
          projectId,
          strategy: { type: "worktree", baseRef: "main", branch: "fix/child" },
        });
      }).pipe(Effect.provide(harness.layer), Effect.flip);
      assert.include(error.message, "Unable to create the worktree from 'main'");
      assert.deepEqual(yield* Ref.get(harness.gitCalls), [
        "removeWorktree /repo-worktrees/half",
        "deleteLocalBranch fix/child",
      ]);
    }),
  );

  it.effect("uses an existing worktree as it is and reads its branch", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        git: {
          localStatus: () => Effect.succeed({ isRepo: true, refName: "fix/stack-2" } as never),
        },
      });
      const workspace = yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        const resolved = yield* service.provision({
          projectId,
          strategy: { type: "existing_worktree", worktreePath: "/repo-worktrees/stack-2" },
        });
        // An existing worktree is never removed.
        yield* service.discard(resolved);
        return resolved;
      }).pipe(Effect.provide(harness.layer));
      assert.deepEqual(workspace, {
        branch: "fix/stack-2",
        worktreePath: "/repo-worktrees/stack-2",
        workspaceRoot: "/repo",
        created: false,
      });
      assert.isEmpty(yield* Ref.get(harness.gitCalls));
    }),
  );

  it.effect("rejects an existing worktree path that is not a git checkout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        git: { localStatus: () => Effect.succeed({ isRepo: false } as never) },
      });
      const error = yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        return yield* service.provision({
          projectId,
          strategy: { type: "existing_worktree", worktreePath: "/tmp/not-a-repo" },
        });
      }).pipe(Effect.provide(harness.layer), Effect.flip);
      assert.equal(error.message, "'/tmp/not-a-repo' is not a git worktree.");
    }),
  );
});

describe("DelegatedWorkspaceService.prepare", () => {
  it.effect("releases the child at once while an async setup script runs", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runSetup: () => Effect.succeed(startedScript({ async: true })),
      });
      yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        yield* service.prepare(prepareInput(createdWorkspace));
      }).pipe(Effect.provide(harness.layer));
      assert.deepEqual(
        (yield* Ref.get(harness.dispatched)).map((command) => command.type),
        ["prepared-run.progress", "prepared-run.release"],
      );
    }),
  );

  it.effect("waits in the background for a blocking setup script before releasing", () =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
      const harness = yield* makeHarness({
        runSetup: () =>
          Effect.succeed(startedScript({ async: false, completion: Deferred.await(finish) })),
      });
      yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        // Returns while the script is still running.
        yield* service.prepare(prepareInput(createdWorkspace));
        assert.deepEqual(
          (yield* Ref.get(harness.dispatched)).map((command) => command.type),
          ["prepared-run.progress"],
        );
        yield* Deferred.succeed(finish, { exitCode: 0, durationMs: 5 });
        const settled = yield* Deferred.await(harness.settled);
        assert.equal(settled.type, "prepared-run.release");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("fails the child's run when a blocking setup script exits non-zero", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runSetup: () =>
          Effect.succeed(
            startedScript({
              async: false,
              completion: Effect.succeed({ exitCode: 1, durationMs: 5 }),
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        yield* service.prepare(prepareInput(createdWorkspace));
        const settled = yield* Deferred.await(harness.settled);
        assert.equal(settled.type, "prepared-run.fail");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("starts a child in an existing worktree without running setup", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        runSetup: () => Effect.die("an existing worktree must not run setup"),
      });
      yield* Effect.gen(function* () {
        const service = yield* DelegatedWorkspace.DelegatedWorkspaceService;
        yield* service.prepare(prepareInput({ ...createdWorkspace, created: false }));
      }).pipe(Effect.provide(harness.layer));
      assert.deepEqual(
        (yield* Ref.get(harness.dispatched)).map((command) => command.type),
        ["prepared-run.release"],
      );
    }),
  );
});
