import {
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  type PreviewAnnotationPayload,
  type RunId,
} from "@t3tools/contracts";
import { isPullRequestSummaryContext } from "../../lib/composerContextRecords";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import { reviewPage, reviewRevision, reviewSource, type ReviewCheckpoint } from "./reviewEvidence";

export interface ReviewWork {
  checkpoints: readonly ReviewCheckpoint[];
  sessions: Parameters<typeof reviewPage>[1];
  onOpenTurn: (runId: RunId, filePath: string) => void;
}

export function ReviewDraft(
  props: ReviewWork & {
    recipient: string;
    annotations: readonly PreviewAnnotationPayload[];
    comments: readonly ReviewCommentContext[];
    onEdit: (kind: "preview" | "code", id: string, text: string) => void;
    onOpenTab: (tabId: string) => void;
    onOpenFile: (path: string, line?: number) => void;
  },
) {
  const latest = props.checkpoints.at(-1);
  const notes = [
    ...props.annotations.map((annotation) => {
      const { tabId, status } = reviewPage(annotation, props.sessions);
      return {
        kind: "preview" as const,
        id: annotation.id,
        title: annotation.pageTitle?.trim() || "Browser Annotation",
        text: annotation.comment,
        status: [reviewRevision(latest, annotation.createdAt), status].filter(Boolean).join(" · "),
        jump: tabId ? { label: "Show Tab", open: () => props.onOpenTab(tabId) } : null,
      };
    }),
    ...props.comments
      .filter((comment) => !isPullRequestSummaryContext(comment))
      .map((comment) => {
        const source = reviewSource(comment, props.checkpoints);
        const runId = source.runId;
        return {
          kind: "code" as const,
          id: comment.id,
          title: `${comment.filePath} · ${comment.rangeLabel} · ${comment.sectionTitle}`,
          text: comment.text,
          status: source.status,
          jump: runId
            ? { label: "Show Diff", open: () => props.onOpenTurn(runId, comment.filePath) }
            : source.file
              ? { label: "Show File", open: () => props.onOpenFile(comment.filePath, source.line) }
              : null,
        };
      }),
  ];
  if (!notes.length) return null;
  const stale = notes.some((note) => note.status.startsWith("Stale"));
  const unavailable = notes.some((note) => !note.jump);
  return (
    <details className="mb-2 border-b border-border text-xs text-foreground">
      <summary className="min-h-11 cursor-pointer py-2 leading-5 [overflow-wrap:anywhere] focus-visible:outline-ring">
        <span className="font-medium">Review Draft ({notes.length})</span>
        <span className="tabular-nums">
          {" "}
          · {latest ? `Checkpoint ${latest.checkpointTurnCount}` : "Revision Unknown"} ·{" "}
          {stale ? "Stale Evidence" : "Needs Recheck"}
          {unavailable && " · Source Unavailable"}
        </span>
        <span className="block text-muted-foreground">To {props.recipient}</span>
      </summary>
      <div className="max-h-[30dvh] divide-y divide-border overflow-y-auto overscroll-contain">
        {notes.map((note) => (
          <div key={note.kind + note.id} className="pb-2">
            <div className="flex min-h-11 items-center justify-between gap-2">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                {note.title}
                <div className="text-muted-foreground">{note.status}</div>
              </div>
              {note.jump && (
                <button
                  type="button"
                  className="min-h-11 min-w-11 shrink-0 px-2 text-primary underline-offset-4 hover:underline focus-visible:underline"
                  onClick={note.jump.open}
                >
                  {note.jump.label}
                </button>
              )}
            </div>
            <textarea
              aria-label={`Edit ${note.title}`}
              rows={2}
              className="block min-h-11 w-full resize-y rounded-md border border-border bg-background px-2 py-1 text-base leading-5 focus-visible:outline-ring sm:text-sm"
              maxLength={note.kind === "code" ? COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS : 8000}
              value={note.text}
              onChange={(event) => props.onEdit(note.kind, note.id, event.target.value)}
            />
          </div>
        ))}
      </div>
    </details>
  );
}
