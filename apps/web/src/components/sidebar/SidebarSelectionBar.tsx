import {
  ArchiveIcon,
  CircleCheckIcon,
  MailIcon,
  MailOpenIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../ui/button";

/**
 * Shown while threads are selected with Shift or Cmd/Ctrl click: the count and the bulk actions
 * that are safe to run on many threads at once. Archive can be undone and leaves running threads
 * alone; delete stays in the right-click menu.
 */
export function SidebarSelectionBar(props: {
  readonly count: number;
  readonly settleCount: number;
  readonly archiveCount: number;
  /** Selected threads with a run in progress; Stop shows only when there are some. */
  readonly stopCount: number;
  readonly showReviewActions: boolean;
  readonly busy: boolean;
  readonly onMarkRead: () => void;
  readonly onMarkUnread: () => void;
  readonly onSettle: () => void;
  readonly onArchive: () => void;
  readonly onStop: () => void;
  readonly onClear: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Selected threads"
      data-testid="sidebar-selection-bar"
      className="sticky top-0 z-30 mx-0.5 mb-1 flex items-center gap-0.5 rounded-md bg-sidebar py-0.5 pr-0.5 pl-2 shadow-xs ring-1 ring-primary/40 ring-inset"
    >
      <span
        role="status"
        aria-live="polite"
        className="mr-auto truncate whitespace-nowrap text-sidebar-foreground text-xs"
      >
        {props.count} selected
      </span>
      {props.showReviewActions ? (
        <>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={props.busy}
            onClick={props.onMarkRead}
            aria-label={`Mark ${props.count} read`}
            title="Mark read"
          >
            <MailOpenIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={props.busy}
            onClick={props.onMarkUnread}
            aria-label={`Mark ${props.count} unread`}
            title="Mark unread"
          >
            <MailIcon />
          </Button>
        </>
      ) : null}
      {props.stopCount > 0 ? (
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={props.busy}
          onClick={props.onStop}
          aria-label={`Stop ${props.stopCount}`}
          title="Stop: end the running turn. Nothing is deleted."
        >
          <SquareIcon />
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="icon-xs"
        disabled={props.busy || props.settleCount === 0}
        onClick={props.onSettle}
        aria-label={`Settle ${props.settleCount}`}
        title="Settle: move to Settled. Running work keeps running."
      >
        <CircleCheckIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        disabled={props.busy || props.archiveCount === 0}
        onClick={props.onArchive}
        aria-label={`Archive ${props.archiveCount}`}
        title="Archive: remove from the sidebar. Running threads are skipped."
      >
        <ArchiveIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={props.onClear}
        aria-label="Clear selection (Escape)"
        title="Clear selection (Esc)"
      >
        <XIcon />
      </Button>
    </div>
  );
}
