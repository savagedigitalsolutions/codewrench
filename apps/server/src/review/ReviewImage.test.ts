import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { AssetResource } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpServerResponse } from "effect/unstable/http";

import { gitBlobResponse } from "../assets/GitBlobResponse.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as ReviewService from "./ReviewService.ts";

type ReviewImage = Extract<AssetResource, { readonly _tag: "review-image" }>;

// Bytes that are not valid UTF-8, so any text decoding on the way would change them.
const BEFORE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
// Larger than one read from a pipe.
const AFTER = Uint8Array.from({ length: 300_000 }, (_, index) => (index * 31) % 256);
const MAIN_ONLY = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x03]);

const layerFor = (root: string, baseDir: string) =>
  ReviewService.layer.pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(ServerConfig.layerTest(root, baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );

const withRepository = <A, E, R>(test: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-image-" }),
    );
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-image-base-" });
    return yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(root, "shots"));
      yield* fs.makeDirectory(path.join(root, "nested"));
      yield* fs.writeFileString(path.join(root, "nested", "keep.txt"), "kept\n");
      yield* fs.writeFile(path.join(root, "shots", "home.png"), BEFORE);
      yield* git(root, ["init", "-b", "main"]);
      yield* commit(root, "base");
      yield* git(root, ["checkout", "-b", "feature"]);
      return yield* test(root);
    }).pipe(Effect.provide(layerFor(root, baseDir)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const git = Effect.fn("git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  return yield* driver.execute({
    operation: "ReviewImage.test",
    cwd,
    args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
  });
});
const commit = Effect.fn("commit")(function* (cwd: string, message: string) {
  yield* git(cwd, ["add", "-A"]);
  yield* git(cwd, ["commit", "-m", message]);
});

const image = (cwd: string, overrides: Partial<ReviewImage> = {}): ReviewImage => ({
  _tag: "review-image",
  cwd,
  sourceKind: "branch-range",
  baseRef: "main",
  headRef: "feature",
  side: "before",
  path: "shots/home.png",
  ...overrides,
});

/** The exact bytes the asset route would send for one side. */
const read = Effect.fn("read")(function* (input: ReviewImage) {
  const review = yield* ReviewService.ReviewService;
  const location = yield* review.locateImage(input);
  if (location.kind !== "git-blob") return location;
  const response = yield* gitBlobResponse({ ...location, expiresAt: Number.MAX_SAFE_INTEGER });
  const web = HttpServerResponse.toWeb(response);
  return new Uint8Array(yield* Effect.promise(() => web.arrayBuffer()));
});

describe("ReviewService.locateImage", () => {
  it.effect("reads both sides of a branch from where the branch left its base", () =>
    withRepository((root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(root, "shots", "home.png");
        yield* fs.writeFile(file, AFTER);
        yield* commit(root, "feature image");
        // Git reads a bare name as the tag before the branch.
        yield* git(root, ["tag", "feature", "main"]);
        // The base moving on is not part of this branch's change.
        yield* git(root, ["checkout", "main"]);
        yield* fs.writeFile(file, MAIN_ONLY);
        yield* commit(root, "main image");
        yield* git(root, ["checkout", "refs/heads/feature"]);

        // Diff paths start at the repository root, wherever inside it the project sits.
        const cwd = path.join(root, "nested");
        assert.deepStrictEqual(yield* read(image(cwd)), BEFORE);
        assert.deepStrictEqual(yield* read(image(cwd, { side: "after" })), AFTER);
      }),
    ),
  );

  it.effect("compares uncommitted changes with the last commit", () =>
    withRepository((root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFile(path.join(root, "shots", "home.png"), AFTER);
        const dirty = { sourceKind: "working-tree", baseRef: "HEAD", headRef: null } as const;

        assert.deepStrictEqual(yield* read(image(root, dirty)), BEFORE);
        assert.deepStrictEqual(yield* read(image(root, { ...dirty, side: "after" })), {
          kind: "working-tree",
          repositoryRoot: root,
        });
      }),
    ),
  );

  it.effect("refuses anything but an image in an allowed checkout", () =>
    withRepository((root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const review = yield* ReviewService.ReviewService;
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
        yield* fs.makeDirectory(path.join(root, "folder.png"));
        yield* fs.writeFileString(path.join(root, "folder.png", "a.txt"), "text\n");
        yield* commit(root, "folder named like an image");
        const reason = (input: ReviewImage) =>
          review.locateImage(input).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          );

        assert.strictEqual(
          yield* reason(image(root, { path: "nested/keep.txt" })),
          "unsupported-type",
        );
        assert.strictEqual(yield* reason(image(root, { path: "shots/gone.png" })), "not-found");
        assert.strictEqual(
          yield* reason(image(root, { side: "after", path: "folder.png" })),
          "not-found",
        );
        assert.strictEqual(yield* reason(image(root, { baseRef: "--all" })), "not-found");
        assert.strictEqual(yield* reason(image(root, { headRef: null })), "not-found");
        assert.strictEqual(yield* reason(image(outside)), "not-found");

        yield* fs.writeFile(path.join(root, "huge.png"), new Uint8Array(25 * 1024 * 1024 + 1));
        yield* commit(root, "huge image");
        assert.strictEqual(
          yield* reason(image(root, { side: "after", path: "huge.png" })),
          "too-large",
        );
      }).pipe(Effect.scoped),
    ),
  );
});
