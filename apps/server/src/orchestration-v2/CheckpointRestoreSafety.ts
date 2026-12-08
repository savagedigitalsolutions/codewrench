import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type * as ProjectStore from "./ProjectStore.ts";

export const SHARED_WORKSPACE_RESTORE_MESSAGE =
  "File restore requires an isolated worktree. This workspace may contain changes from another thread. Rewind the conversation without restoring files instead.";

// A checkpoint snapshots the whole checkout. Check at command admission and
// again before provider rollback so a newly shared worktree is rejected too.
export const isCheckpointRestoreIsolated = Effect.fn("orchestrationV2.isCheckpointRestoreIsolated")(
  function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "worktreePath">,
    scope: Pick<OrchestrationV2CheckpointScope, "cwd">,
    dependencies: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly projections: ProjectionStoreV2["Service"];
      readonly projects: ProjectStore.ProjectStoreV2["Service"];
      readonly path: Path.Path;
    },
  ) {
    const { fileSystem, projections, projects, path } = dependencies;
    const contains = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return (
        relative === "" ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
      );
    };
    const worktreePath = thread.worktreePath;
    let shared = worktreePath == null;
    if (!shared && worktreePath !== null) {
      const cwd = yield* fileSystem.realPath(scope.cwd);
      const worktreeCwd = yield* fileSystem.realPath(worktreePath);
      shared = cwd !== worktreeCwd;
      if (!shared) {
        const checkedPaths = new Set<string>();
        const projectWorkspaceRootCache = new Map<ProjectId, string | null>();
        const getProjectWorkspaceRoot = (projectId: ProjectId) =>
          Effect.gen(function* () {
            const cached = projectWorkspaceRootCache.get(projectId);
            if (cached !== undefined) return cached;
            const loaded = yield* projects.get(projectId, { includeDeleted: true });
            const workspaceRoot = Option.isSome(loaded) ? loaded.value.workspaceRoot : null;
            projectWorkspaceRootCache.set(projectId, workspaceRoot);
            return workspaceRoot;
          });
        const overlapsAnyPath = (candidates: Iterable<string>) =>
          Effect.gen(function* () {
            for (const candidate of candidates) {
              if (checkedPaths.has(candidate)) continue;
              checkedPaths.add(candidate);
              const otherCwd = yield* fileSystem
                .realPath(candidate)
                .pipe(
                  Effect.catch((error) =>
                    error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
                  ),
                );
              if (otherCwd !== null && (contains(cwd, otherCwd) || contains(otherCwd, cwd))) {
                return true;
              }
            }
            return false;
          });

        const listOtherThreadWorkspacePaths = Object.hasOwn(
          projections,
          "listOtherThreadWorkspacePaths",
        )
          ? projections.listOtherThreadWorkspacePaths
          : undefined;
        if (listOtherThreadWorkspacePaths !== undefined) {
          const otherWorkspaces = yield* listOtherThreadWorkspacePaths(thread.id);
          const candidatePaths = [...otherWorkspaces.paths];
          for (const projectId of otherWorkspaces.rootProjectIds) {
            // A thread without a worktree works in its project's checkout.
            const workspaceRoot = yield* getProjectWorkspaceRoot(projectId);
            if (workspaceRoot === null) return false;
            candidatePaths.push(workspaceRoot);
          }
          shared = yield* overlapsAnyPath(candidatePaths);
        } else {
          const shell = yield* projections.getShellSnapshot();
          for (const otherThread of [...shell.threads, ...shell.archivedThreads]) {
            if (otherThread.id === thread.id || otherThread.deletedAt !== null) continue;
            const other = yield* projections.getCheckpointContext(otherThread.id);
            const providerContext = yield* projections.getThreadProviderContext(otherThread.id);
            const paths = [
              otherThread.worktreePath,
              ...other.checkpointScopes.map((candidate) => candidate.cwd),
              // A failed turn can leave an errored session with a live event stream.
              // A session shared across threads keeps the cwd it was opened with,
              // often another thread's; each turn runs in the thread's own
              // worktree or project root, which this list already covers.
              ...providerContext.providerSessions
                .filter(
                  (session) =>
                    session.status !== "stopped" &&
                    !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
                )
                .map((session) => session.cwd),
            ].filter((value): value is string => value !== null);
            if (otherThread.worktreePath === null) {
              // A thread without a worktree works in its project's checkout.
              const workspaceRoot = yield* getProjectWorkspaceRoot(otherThread.projectId);
              if (workspaceRoot === null) return false;
              paths.push(workspaceRoot);
            }
            if (yield* overlapsAnyPath(paths)) {
              shared = true;
              break;
            }
          }
        }
      }
    }
    return !shared;
  },
);
