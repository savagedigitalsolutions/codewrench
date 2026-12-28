import type { PreviewAnnotationPayload, PreviewSessionSnapshot } from "@t3tools/contracts";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import type { TurnDiffSummary } from "../../types";

export type ReviewCheckpoint = Pick<
  TurnDiffSummary,
  "checkpointTurnCount" | "runId" | "status" | "completedAt"
>;

// A newer checkpoint invalidates the capture. The converse cannot establish
// freshness (local edits and page changes can happen between checkpoints).
export function reviewRevision(
  latest: ReviewCheckpoint | undefined,
  capturedAt: string | undefined,
) {
  if (!latest) return "Revision Unknown";
  if (latest.status === "missing") return "Missing Checkpoint";
  if (latest.status === "error") return "Inaccessible Checkpoint";
  if (latest.status === "stale") return "Stale Checkpoint";
  if (
    !capturedAt ||
    !Number.isFinite(Date.parse(capturedAt)) ||
    !Number.isFinite(Date.parse(latest.completedAt))
  )
    return "Revision Unknown";
  return Date.parse(latest.completedAt) > Date.parse(capturedAt) ? "Stale" : "Needs Recheck";
}

export function reviewPage(
  annotation: PreviewAnnotationPayload,
  sessions: Readonly<Record<string, PreviewSessionSnapshot>> | null,
) {
  if (!annotation.pageUrl) return { status: "Missing Page", tabId: null };
  if (!sessions) return { status: "Browser Unavailable", tabId: null };
  const matches = Object.values(sessions).filter(
    ({ navStatus }) => navStatus._tag !== "Idle" && navStatus.url === annotation.pageUrl,
  );
  if (!matches.length) return { status: "Tab Closed or Moved", tabId: null };
  if (matches.length > 1) return { status: "Multiple Matching Tabs", tabId: null };
  const session = matches[0]!;
  if (session.navStatus._tag !== "Success")
    return {
      status: session.navStatus._tag === "Loading" ? "Loading" : "Inaccessible Page",
      tabId: null,
    };
  return { status: null, tabId: session.tabId };
}

export function reviewSource(
  comment: ReviewCommentContext,
  checkpoints: readonly ReviewCheckpoint[],
) {
  const latest = checkpoints.at(-1);
  const original = checkpoints.find(
    (checkpoint) => comment.sectionId === `turn:${checkpoint.runId}`,
  );
  if (comment.sectionId.startsWith("turn:")) {
    if (!original || original.status === "missing") return { status: "Missing Checkpoint" };
    if (original.status === "error") return { status: "Inaccessible Checkpoint" };
    if (original.status === "stale") return { status: "Stale Checkpoint" };
    return { status: original !== latest ? "Stale" : "Needs Recheck", runId: original.runId };
  }
  if (comment.sectionId.startsWith("pull-request:")) return { status: "PR Revision Unknown" };
  if (!comment.filePath || /^(?:[/\\]|[a-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(comment.filePath))
    return { status: "Unavailable File" };
  const line = comment.sectionId.startsWith("file:")
    ? comment.startIndex + 1
    : comment.selection?.side === "additions"
      ? comment.selection.start
      : undefined;
  return {
    status: comment.sourceChanged ? "Stale" : reviewRevision(latest, comment.capturedAt),
    file: true,
    line,
  };
}
