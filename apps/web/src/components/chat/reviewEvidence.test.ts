import { RunId, type PreviewSessionSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { buildFileReviewComment, remapDraftComment } from "../../reviewCommentContext";
import { reviewPage, reviewSource, reviewRevision, type ReviewCheckpoint } from "./reviewEvidence";

const first: ReviewCheckpoint = {
  runId: RunId.make("first"),
  checkpointTurnCount: 1,
  status: "ready",
  completedAt: "2026-01-03T12:00:00Z",
};
const second = {
  ...first,
  runId: RunId.make("second"),
  checkpointTurnCount: 2,
  completedAt: "2026-01-04T12:00:00Z",
};
const file = buildFileReviewComment({
  id: "a",
  filePath: "src/app.ts",
  startLine: 2,
  endLine: 2,
  text: "Check",
  contents: "first\nsecond",
});
const turn = { ...file, sectionId: "turn:first" };
const annotation = {
  id: "b",
  pageUrl: "https://example.org/cart",
  pageTitle: null,
  comment: "Align",
  elements: [],
  regions: [],
  strokes: [],
  styleChanges: [],
  screenshot: null,
  createdAt: "2026-01-03T14:00:00Z",
};
const tab: PreviewSessionSnapshot = {
  threadId: "thread",
  tabId: "one",
  canGoBack: false,
  canGoForward: false,
  updatedAt: annotation.createdAt,
  navStatus: { _tag: "Success", url: annotation.pageUrl, title: "Cart" },
};
describe("review draft evidence", () => {
  it("keeps the original diff target after another checkpoint and never infers approval", () => {
    expect(reviewSource(turn, [first])).toEqual({ status: "Needs Recheck", runId: first.runId });
    expect(reviewSource(turn, [first, second])).toEqual({ status: "Stale", runId: first.runId });
    expect(reviewRevision(first, annotation.createdAt)).toBe("Needs Recheck");
    expect(reviewRevision(second, annotation.createdAt)).toBe("Stale");
    expect(reviewRevision(first, undefined)).toBe("Revision Unknown");
    expect(reviewRevision(first, "invalid")).toBe("Revision Unknown");
  });
  it("does not substitute a different diff for unavailable evidence", () => {
    expect(reviewSource(turn, [second])).toEqual({ status: "Missing Checkpoint" });
    expect(reviewSource(turn, [{ ...first, status: "error" }])).toEqual({
      status: "Inaccessible Checkpoint",
    });
    expect(reviewSource(turn, [{ ...first, status: "stale" }])).toEqual({
      status: "Stale Checkpoint",
    });
  });
  it("links to the selected file line but never resolves other workspaces as local files", () => {
    expect(reviewSource({ ...file, capturedAt: annotation.createdAt }, [second])).toEqual({
      status: "Stale",
      file: true,
      line: 2,
    });
    expect(reviewSource({ ...file, filePath: "../other" }, [first])).toEqual({
      status: "Unavailable File",
    });
    expect(reviewSource({ ...file, sectionId: "pull-request:42" }, [first])).toEqual({
      status: "PR Revision Unknown",
    });
  });
  it("retains draft edits and invalidates changed file excerpts without resurrecting deleted notes", () => {
    const entry = { id: file.id, startLine: 3, endLine: 3 };
    const edited = { ...file, text: "Revised", capturedAt: annotation.createdAt };
    const moved = remapDraftComment([edited], entry, file.filePath, "new\nfirst\nsecond")!;
    expect(moved).toMatchObject({
      text: "Revised",
      capturedAt: annotation.createdAt,
      sourceChanged: false,
    });
    const changed = remapDraftComment([moved], entry, file.filePath, "new\nfirst\nchanged")!;
    expect(reviewSource(changed, [first]).status).toBe("Stale");
    expect(remapDraftComment([], entry, file.filePath, "")).toBeNull();
  });
  it("only targets a unique successful tab for the exact page", () => {
    expect(reviewPage(annotation, { one: tab }).tabId).toBe("one");
    expect(reviewPage(annotation, { one: tab, two: { ...tab, tabId: "two" } }).tabId).toBeNull();
    expect(
      reviewPage({ ...annotation, pageUrl: annotation.pageUrl + "?other" }, { one: tab }),
    ).toEqual({ status: "Tab Closed or Moved", tabId: null });
    expect(reviewPage(annotation, null).status).toBe("Browser Unavailable");
    expect(reviewPage({ ...annotation, pageUrl: "" }, {}).status).toBe("Missing Page");
    expect(
      reviewPage(annotation, {
        one: {
          ...tab,
          navStatus: {
            _tag: "LoadFailed",
            url: annotation.pageUrl,
            title: "Cart",
            code: 403,
            description: "Denied",
          },
        },
      }),
    ).toEqual({ status: "Inaccessible Page", tabId: null });
  });
});
