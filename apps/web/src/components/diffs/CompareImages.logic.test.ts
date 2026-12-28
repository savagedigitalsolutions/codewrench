import { describe, expect, it } from "vite-plus/test";

import { getRenderablePatch } from "../../lib/diffRendering";
import { imageComparisonFor } from "./CompareImages.logic";

const source = {
  cwd: "/repo/app",
  kind: "branch-range",
  baseRef: "main",
  headRef: "feature",
} as const;

/** Runs a patch as Git prints it through the same parser the diff view uses. */
function comparisonFor(patch: string) {
  const renderable = getRenderablePatch(patch);
  if (renderable?.kind !== "files") throw new Error("The patch did not parse.");
  return imageComparisonFor(renderable.files[0]!, source);
}

describe("imageComparisonFor", () => {
  it("asks for both sides of a changed image", () => {
    const comparison = comparisonFor(
      "diff --git a/shots/home.png b/shots/home.png\nindex 1111111..2222222 100644\nBinary files a/shots/home.png and b/shots/home.png differ\n",
    );
    expect(comparison).toMatchObject({
      path: "shots/home.png",
      previousPath: null,
      before: { _tag: "review-image", side: "before", path: "shots/home.png", baseRef: "main" },
      after: { _tag: "review-image", side: "after", path: "shots/home.png", headRef: "feature" },
    });
  });

  it("leaves out the side an added or deleted image does not have", () => {
    const added = comparisonFor(
      "diff --git a/new.webp b/new.webp\nnew file mode 100644\nindex 0000000..2222222\nBinary files /dev/null and b/new.webp differ\n",
    );
    expect(added).toMatchObject({ path: "new.webp", before: null, after: { path: "new.webp" } });
    const deleted = comparisonFor(
      "diff --git a/old.jpg b/old.jpg\ndeleted file mode 100644\nindex 1111111..0000000\nBinary files a/old.jpg and /dev/null differ\n",
    );
    expect(deleted).toMatchObject({ path: "old.jpg", before: { path: "old.jpg" }, after: null });
  });

  it("reads a renamed image from its old name", () => {
    const renamed = comparisonFor(
      "diff --git a/a.png b/b.png\nsimilarity index 60%\nrename from a.png\nrename to b.png\nindex 1111111..2222222 100644\nBinary files a/a.png and b/b.png differ\n",
    );
    expect(renamed).toMatchObject({
      path: "b.png",
      previousPath: "a.png",
      before: { path: "a.png" },
      after: { path: "b.png" },
    });
  });

  it("offers nothing for other files", () => {
    expect(
      comparisonFor(
        "diff --git a/logo.svg b/logo.svg\nindex 1111111..2222222 100644\n--- a/logo.svg\n+++ b/logo.svg\n@@ -1 +1 @@\n-<svg/>\n+<svg></svg>\n",
      ),
    ).toBeNull();
  });
});
