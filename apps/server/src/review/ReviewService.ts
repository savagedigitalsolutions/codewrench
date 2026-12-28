import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  AssetReviewImageError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type AssetResource,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type ReviewDiffPreviewError,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

type ReviewImageResource = Extract<AssetResource, { readonly _tag: "review-image" }>;

export type ReviewImageLocation =
  | { readonly kind: "working-tree"; readonly repositoryRoot: string }
  | {
      readonly kind: "git-blob";
      readonly cwd: string;
      readonly objectId: string;
      readonly mimeType: string;
    };

/** Pictures only. An SVG is a document, and its change already reads as text in the diff. */
const REVIEW_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};
const REVIEW_IMAGE_MAX_BYTES = 25 * 1024 * 1024;
const OBJECT_ID_PATTERN = /^[0-9a-f]{40,64}$/;

export class ReviewService extends Context.Service<
  ReviewService,
  {
    readonly getDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, ReviewDiffPreviewError>;
    readonly getDiffFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult, ReviewDiffPreviewError>;
    /** Finds one side of a changed image, under the same checkout limits as the diff. */
    readonly locateImage: (
      input: ReviewImageResource,
    ) => Effect.Effect<ReviewImageLocation, AssetReviewImageError>;
  }
>()("t3/review/ReviewService") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const canonicalizePath = (value: string) => {
    const resolvedPath = path.resolve(value);
    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(resolvedPath)
            : Effect.fail(
                new VcsRepositoryDetectionError({
                  operation: "ReviewService.assertWorkspaceBoundCwd.canonicalizePath",
                  cwd: resolvedPath,
                  detail: "Failed to resolve a path while validating the review workspace.",
                  cause,
                }),
              ),
      }),
    );
  };

  const isWithinRoot = (candidate: string, root: string) => {
    const relative = path.relative(root, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  const assertWorkspaceBoundCwd = Effect.fn("ReviewService.assertWorkspaceBoundCwd")(function* (
    operation:
      | "ReviewService.getDiffPreview"
      | "ReviewService.getDiffFileContents"
      | "ReviewService.locateImage",
    cwd: string,
  ) {
    const [candidate, workspaceRoot, worktreesRoot] = yield* Effect.all([
      canonicalizePath(cwd),
      canonicalizePath(config.cwd),
      canonicalizePath(config.worktreesDir),
    ]);

    if (isWithinRoot(candidate, workspaceRoot) || isWithinRoot(candidate, worktreesRoot)) {
      return;
    }

    return yield* new VcsRepositoryDetectionError({
      operation,
      cwd,
      detail:
        operation === "ReviewService.getDiffPreview"
          ? "Review diff preview cwd must stay within the configured workspace root."
          : operation === "ReviewService.locateImage"
            ? "Review image cwd must stay within the configured workspace root."
            : "Review diff file contents cwd must stay within the configured workspace root.",
    });
  });

  const getDiffPreview: ReviewService["Service"]["getDiffPreview"] = Effect.fn(
    "ReviewService.getDiffPreview",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd("ReviewService.getDiffPreview", input.cwd);

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });
    if (!handle) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const getDriverDiffPreview = handle.driver.getDiffPreview;
    if (!getDriverDiffPreview) {
      if (handle.kind === "git") {
        return yield* git.getReviewDiffPreview(input);
      }
      return yield* new VcsUnsupportedOperationError({
        operation: "ReviewService.getDiffPreview",
        kind: handle.kind,
        detail: `The ${handle.kind} VCS driver does not support review diff previews.`,
      });
    }

    return yield* getDriverDiffPreview(input);
  });

  const getDiffFileContents: ReviewService["Service"]["getDiffFileContents"] = Effect.fn(
    "ReviewService.getDiffFileContents",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd("ReviewService.getDiffFileContents", input.cwd);

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });
    if (handle?.kind !== "git") {
      return yield* new VcsUnsupportedOperationError({
        operation: "ReviewService.getDiffFileContents",
        kind: handle?.kind ?? "unknown",
        detail: "Unchanged diff expansion currently requires a Git repository.",
      });
    }

    return yield* git.getReviewDiffFileContents(input);
  });

  const gitLine = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
    git
      .execute({
        operation: "ReviewService.locateImage",
        cwd,
        args,
        maxOutputBytes: 16_384,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.map((result) => result.stdout.trim()));

  const resolveObjectId = Effect.fn("ReviewService.resolveObjectId")(function* (
    cwd: string,
    revision: string,
  ) {
    // Refs and paths come from the client. `--end-of-options` keeps one that starts with a
    // dash from being read as a flag.
    const objectId = yield* gitLine(cwd, ["rev-parse", "--verify", "--end-of-options", revision]);
    return OBJECT_ID_PATTERN.test(objectId)
      ? objectId
      : yield* new AssetReviewImageError({ reason: "not-found" });
  });

  const locateImage: ReviewService["Service"]["locateImage"] = Effect.fn(
    "ReviewService.locateImage",
  )(
    function* (input) {
      const mimeType = REVIEW_IMAGE_MIME_TYPES[path.extname(input.path).toLowerCase()];
      if (mimeType === undefined) {
        return yield* new AssetReviewImageError({ reason: "unsupported-type" });
      }
      const { cwd } = input;
      yield* assertWorkspaceBoundCwd("ReviewService.locateImage", cwd);
      const handle = yield* vcsRegistry.detect({ cwd, requestedKind: "auto" });
      if (handle?.kind !== "git") {
        return yield* new AssetReviewImageError({ reason: "not-found" });
      }

      if (input.sourceKind === "working-tree" && input.side === "after") {
        const repositoryRoot = yield* gitLine(cwd, ["rev-parse", "--show-toplevel"]);
        return repositoryRoot.length > 0 && !path.isAbsolute(input.path)
          ? { kind: "working-tree" as const, repositoryRoot }
          : yield* new AssetReviewImageError({ reason: "not-found" });
      }

      let revision: string;
      if (input.sourceKind === "working-tree") {
        revision = yield* resolveObjectId(cwd, `${input.baseRef ?? "HEAD"}^{commit}`);
      } else {
        if (input.baseRef === null || input.headRef === null) {
          return yield* new AssetReviewImageError({ reason: "not-found" });
        }
        // A tag can share the branch's name, and Git would pick the tag.
        const head = yield* resolveObjectId(cwd, `refs/heads/${input.headRef}^{commit}`).pipe(
          Effect.catch(() => resolveObjectId(cwd, `${input.headRef}^{commit}`)),
        );
        revision =
          input.side === "after"
            ? head
            : yield* gitLine(cwd, [
                "merge-base",
                yield* resolveObjectId(cwd, `${input.baseRef}^{commit}`),
                head,
              ]);
      }

      const objectId = yield* resolveObjectId(cwd, `${revision}:${input.path}`);
      const [, type, size] = (yield* gitLine(
        cwd,
        ["cat-file", "--batch-check"],
        `${objectId}\n`,
      )).split(" ");
      if (type !== "blob") return yield* new AssetReviewImageError({ reason: "not-found" });
      if (Number(size) > REVIEW_IMAGE_MAX_BYTES) {
        return yield* new AssetReviewImageError({ reason: "too-large" });
      }
      return { kind: "git-blob" as const, cwd, objectId, mimeType };
    },
    Effect.mapError((cause) =>
      cause._tag === "AssetReviewImageError"
        ? cause
        : new AssetReviewImageError({ reason: "not-found", cause }),
    ),
  );

  return ReviewService.of({
    locateImage,
    getDiffPreview,
    getDiffFileContents,
  });
});

export const layer = Layer.effect(ReviewService, make);
