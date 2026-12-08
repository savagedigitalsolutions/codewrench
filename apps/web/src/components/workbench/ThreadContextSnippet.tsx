import { resolveInlineThreadContext } from "@t3tools/shared/calmInbox";
import { MessageSquare } from "lucide-react";

/**
 * Compact inline snippet showing the originating thread title and a two-line plain-text preview
 * of the latest assistant message right inside approval, check-in, and decision cards.
 * Uses phrasing (`<span>`) elements so it is valid inside both cards and row `<button>` triggers.
 */
export function ThreadContextSnippet({
  threadTitle,
  latestAssistantPreview,
  calm = false,
  compact = false,
  dedupeAgainst,
}: {
  readonly threadTitle?: string | null | undefined;
  readonly latestAssistantPreview?: string | null | undefined;
  readonly calm?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly dedupeAgainst?: string | null | undefined;
}) {
  const context = resolveInlineThreadContext({
    threadTitle,
    latestAssistantPreview,
    calm,
    dedupeAgainst,
  });
  if (!context) return null;
  return (
    <span data-wb-thread-context="" data-compact={compact ? "" : undefined}>
      {context.threadTitle && (
        <span data-wb-thread-context-title="">
          <MessageSquare size={compact ? 11 : 12} aria-hidden />
          <span>{context.threadTitle}</span>
        </span>
      )}
      {context.latestAssistantPreview && (
        <span data-wb-thread-context-preview="">{context.latestAssistantPreview}</span>
      )}
    </span>
  );
}
