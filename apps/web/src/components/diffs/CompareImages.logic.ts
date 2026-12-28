import type { FileDiffMetadata } from "@pierre/diffs";
import type { AssetResource, ReviewDiffPreviewSourceKind } from "@t3tools/contracts";

import { resolveFileDiffPath, resolveFileDiffPreviousPath } from "../../lib/diffRendering";

/** An SVG stays out: its change already reads as text in the diff. */
const COMPARABLE_IMAGE_PATTERN = /\.(?:avif|gif|jpe?g|png|webp)$/i;

interface ImageDiffSource {
  readonly cwd: string;
  readonly kind: ReviewDiffPreviewSourceKind;
  readonly baseRef: string | null;
  readonly headRef: string | null;
}

/** Both sides of a changed image. A side that does not exist is null. */
export interface ImageComparison {
  readonly path: string;
  readonly previousPath: string | null;
  readonly before: AssetResource | null;
  readonly after: AssetResource | null;
}

export function imageComparisonFor(
  fileDiff: FileDiffMetadata,
  source: ImageDiffSource,
): ImageComparison | null {
  const path = resolveFileDiffPath(fileDiff);
  const previousPath = resolveFileDiffPreviousPath(fileDiff);
  if (!COMPARABLE_IMAGE_PATTERN.test(path)) return null;
  const side = (name: "before" | "after", sidePath: string): AssetResource => ({
    _tag: "review-image",
    cwd: source.cwd,
    sourceKind: source.kind,
    baseRef: source.baseRef,
    headRef: source.headRef,
    side: name,
    path: sidePath,
  });
  return {
    path,
    previousPath: previousPath === path ? null : previousPath,
    before: fileDiff.type === "new" ? null : side("before", previousPath),
    after: fileDiff.type === "deleted" ? null : side("after", path),
  };
}
