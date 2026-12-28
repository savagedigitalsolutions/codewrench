import {
  ThreadChangesUnavailableError,
  type ReviewDiffPreviewResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ReviewService from "./ReviewService.ts";

export class ThreadChangesNotFoundError extends Schema.TaggedError<ThreadChangesNotFoundError>()(
  "ThreadChangesNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class ThreadChangesLookupError extends Schema.TaggedError<ThreadChangesLookupError>()(
  "ThreadChangesLookupError",
  { threadId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not look up the workspace of thread ${this.threadId}.`;
  }
}

export class ThreadChanges extends Context.Service<
  ThreadChanges,
  {
    /** Uncommitted and branch changes in the thread's worktree, or its project when it has none. */
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<
      ReviewDiffPreviewResult,
      ThreadChangesNotFoundError | ThreadChangesLookupError | ThreadChangesUnavailableError
    >;
  }
>()("t3/review/ThreadChanges") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const review = yield* ReviewService.ReviewService;

  const workspaceOf = Effect.fn("ThreadChanges.workspaceOf")(function* (threadId: ThreadId) {
    const lookupFailed = (cause: unknown) => new ThreadChangesLookupError({ threadId, cause });
    const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(lookupFailed));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new ThreadChangesNotFoundError({ threadId });
    }
    if (thread.worktreePath !== null) return thread.worktreePath;
    const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(lookupFailed));
    if (Option.isNone(project)) return yield* new ThreadChangesNotFoundError({ threadId });
    return project.value.workspaceRoot;
  });

  const read: ThreadChanges["Service"]["read"] = Effect.fn("ThreadChanges.read")(
    function* (threadId) {
      const cwd = yield* workspaceOf(threadId);
      // A removed worktree would otherwise read as a folder without version control.
      const exists = yield* fs.exists(cwd).pipe(Effect.orElseSucceed(() => false));
      if (!exists) {
        return yield* new ThreadChangesUnavailableError({
          reason: "workspace_missing",
          detail: `The thread's workspace folder is missing: ${cwd}`,
        });
      }
      return yield* review
        .getDiffPreview({ cwd })
        .pipe(
          Effect.mapError(
            (error) =>
              new ThreadChangesUnavailableError({ reason: "diff_failed", detail: error.message }),
          ),
        );
    },
  );

  return ThreadChanges.of({ read });
});

export const layer = Layer.effect(ThreadChanges, make);
