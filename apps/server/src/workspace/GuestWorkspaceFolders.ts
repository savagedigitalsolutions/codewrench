// @effect-diagnostics nodeBuiltinImport:off
/**
 * GuestWorkspaceFolders - the folders a guest session's file requests may name.
 *
 * A file request carries its own `cwd`, so "inside the thread's folder" only holds if the
 * folder itself is one CodeWrench made: a project's workspace root, a thread worktree, or a
 * scratch folder. A guest naming `/` as its folder would otherwise reach the whole host.
 * The owner is not checked here; the owner reaches any host file anyway.
 *
 * @module GuestWorkspaceFolders
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { WorkspaceHostFileForbiddenError } from "./WorkspaceFileSystem.ts";

/** Whether `target` is `folder` or inside it. Both must already be real, absolute paths. */
export function isInsideFolder(target: string, folder: string): boolean {
  const relative = NodePath.relative(folder, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

const realPathOrNull = (value: string): Promise<string | null> =>
  NodePath.isAbsolute(value) ? NodeFSP.realpath(value).catch(() => null) : Promise.resolve(null);

/**
 * Succeeds when `cwd` resolves inside one of `allowedFolders` (project roots, the worktrees
 * folder, the scratch folder); fails with the owner-only error otherwise, including when
 * `cwd` does not exist.
 */
export const ensureGuestWorkspaceFolder = Effect.fn("GuestWorkspaceFolders.ensure")(function* (
  input: { readonly cwd: string; readonly relativePath: string },
  allowedFolders: ReadonlyArray<string>,
) {
  const [realCwd, ...realFolders] = yield* Effect.promise(() =>
    Promise.all([realPathOrNull(input.cwd), ...allowedFolders.map(realPathOrNull)]),
  );
  if (
    realCwd !== null &&
    realCwd !== undefined &&
    realFolders.some((folder) => folder !== null && isInsideFolder(realCwd, folder))
  ) {
    return;
  }
  return yield* new WorkspaceHostFileForbiddenError({
    workspaceRoot: input.cwd,
    relativePath: input.relativePath,
  });
});
