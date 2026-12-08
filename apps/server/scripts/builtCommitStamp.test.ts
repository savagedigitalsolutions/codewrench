import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { stampServerBuiltCommit } from "./builtCommitStamp.ts";

const SAMPLE_COMMIT = "8c1bf36eeedd9e1f8fca665d6f96547dfd68fec8";

it.layer(NodeServices.layer)("stampServerBuiltCommit", (it) => {
  it.effect("writes a trailing-newline 40-char SHA to dist/.built-commit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped();
      const serverDistDir = path.join(tempRoot, "apps/server/dist");

      const written = yield* stampServerBuiltCommit({
        repoRoot: tempRoot,
        serverDistDir,
        resolveStamp: () => ({
          commit: SAMPLE_COMMIT.toUpperCase(),
          committedAt: "2026-12-07T10:39:22.000Z",
        }),
      });

      assert.strictEqual(written, SAMPLE_COMMIT);
      const raw = yield* fs.readFileString(path.join(serverDistDir, ".built-commit"));
      assert.strictEqual(raw, `${SAMPLE_COMMIT}\n`);
    }),
  );

  it.effect("removes any stale dist/.built-commit when no git commit can be resolved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped();
      const serverDistDir = path.join(tempRoot, "apps/server/dist");
      const builtCommitPath = path.join(serverDistDir, ".built-commit");
      yield* fs.makeDirectory(serverDistDir, { recursive: true });
      yield* fs.writeFileString(builtCommitPath, `${SAMPLE_COMMIT}\n`);

      const written = yield* stampServerBuiltCommit({
        repoRoot: tempRoot,
        serverDistDir,
        resolveStamp: () => null,
      });

      assert.isNull(written);
      assert.isFalse(yield* fs.exists(builtCommitPath));
    }),
  );
});
