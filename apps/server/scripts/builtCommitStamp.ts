import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { type BuildStamp, resolveBuildStamp } from "../../../scripts/lib/build-stamp.ts";

const FULL_COMMIT = /^[0-9a-f]{40}$/u;

/**
 * Writes `apps/server/dist/.built-commit` whenever the server bundle is built
 * from a resolvable git commit (or `CODEWRENCH_BUILD_COMMIT`).
 *
 * `~/codewrench-deploy/switch-release.sh` and `~/codewrench-deploy/apps-catchup.sh`
 * both require `apps/server/dist/.built-commit` to contain the full 40-char SHA
 * so Mac, Windows, and Mobile OTA stay caught up with `codewrench.service` even
 * when a release worktree is built via `t3 build` directly. When no commit can
 * be resolved (for example, a source archive outside git), any stale
 * `.built-commit` from an earlier build is removed rather than left behind.
 */
export const stampServerBuiltCommit = Effect.fn("stampServerBuiltCommit")(function* (input: {
  readonly repoRoot: string;
  readonly serverDistDir: string;
  readonly resolveStamp?: (options: { readonly cwd: string }) => BuildStamp | null;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = path.join(input.serverDistDir, ".built-commit");
  const resolve = input.resolveStamp ?? resolveBuildStamp;
  const stamp = resolve({ cwd: input.repoRoot });
  const commit = stamp?.commit.trim().toLowerCase() ?? "";

  if (!FULL_COMMIT.test(commit)) {
    yield* fs.remove(targetPath, { force: true });
    return null;
  }

  yield* fs.makeDirectory(input.serverDistDir, { recursive: true });
  yield* fs.writeFileString(targetPath, `${commit}\n`);
  return commit;
});
