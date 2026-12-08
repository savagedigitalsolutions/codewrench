import { createPortal } from "react-dom";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { cloneElement, useId, useRef, useState, type ReactElement } from "react";
import { XIcon } from "lucide-react";
import { SwarmBoardPanel } from "./SwarmBoardPanel";
import { ThreadRelationshipsPanel, type AgentStopControls } from "./ThreadRelationshipsControl";
import type { TimelineEntry } from "../../session-logic";
import { Button } from "../ui/button";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import type { MessagesTimelineProps } from "./MessagesTimeline";

const noop = () => {};

/** A second list instance keeps Activity scrolling independent of conversation anchoring. */
export function SessionAgentsPanel(props: {
  threadRef: ScopedThreadRef;
  desktopHost: HTMLElement | null;
  open: boolean;
  narrow: boolean;
  onClose: () => void;
  entries: ReadonlyArray<TimelineEntry>;
  stopControls?: AgentStopControls;
  onSpawnVerifier?: () => void;
  children: ReactElement<MessagesTimelineProps>;
}) {
  const panelId = useId();
  const cancelPositionRestoreRef = useRef<(() => void) | null>(null);
  const listRef = useRef<LegendListRef | null>(null);
  const [viewMode, setViewMode] = useState<"swarm" | "agents">("swarm");
  const timeline = props.children.props;
  const content = (
    <>
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
        <div className="flex items-center gap-2">
          {props.narrow ? (
            <SheetTitle>Agents</SheetTitle>
          ) : (
            <h2 className="text-sm font-medium">Agents</h2>
          )}
          <div className="inline-flex rounded-md border border-border/60 bg-muted/30 p-0.5">
            <Button
              size="xs"
              variant={viewMode === "swarm" ? "secondary" : "ghost"}
              type="button"
              onClick={() => setViewMode("swarm")}
            >
              Swarm Board
            </Button>
            <Button
              size="xs"
              variant={viewMode === "agents" ? "secondary" : "ghost"}
              type="button"
              onClick={() => setViewMode("agents")}
            >
              Lineage
            </Button>
          </div>
        </div>
        <Button variant="ghost" size="icon" aria-label="Close Agents" onClick={props.onClose}>
          <XIcon />
        </Button>
      </div>
      <div className="max-h-[55%] shrink-0 overflow-y-auto border-b px-3 py-2.5">
        {viewMode === "swarm" ? (
          <SwarmBoardPanel
            environmentId={props.threadRef.environmentId}
            threadId={props.threadRef.threadId}
            onOpenThread={timeline.onOpenThread}
            {...(props.onSpawnVerifier ? { onSpawnVerifier: props.onSpawnVerifier } : {})}
          />
        ) : (
          <ThreadRelationshipsPanel
            environmentId={props.threadRef.environmentId}
            threadId={props.threadRef.threadId}
            onOpenThread={timeline.onOpenThread}
            emptyMessage="No other agents on this thread."
            variant="agents"
            {...(props.stopControls ? { stopControls: props.stopControls } : {})}
          />
        )}
      </div>
      <h3 className="px-4 pt-3 text-xs font-medium text-muted-foreground">Activity history</h3>
      <div className="relative min-h-0 flex-1">
        {cloneElement(props.children, {
          registerWithCanvas: false,
          timelineEntries: props.entries,
          listRef,
          agentHistory: null,
          displayThreadKey: `${timeline.routeThreadKey}:activity:${panelId}`,
          citationRequest: null,
          citationHistoryLoading: false,
          anchorMessageId: null,
          onAnchorReady: noop,
          onAnchorSizeChanged: noop,
          onIsAtEndChange: noop,
          onContentOverflowChange: noop,
          onManualNavigation: noop,
          onToolOutputCollapsedAtEnd: noop,
          contentInsetEndAdjustment: 0,
          liveFollowEnabled: false,
          cancelPositionRestoreRef,
          worktreeSetup: null,
          isWorking: false,
          activeTurnInProgress: false,
          runlessWorkActive: false,
          latestRun: null,
          runningRunId: null,
          parentThreadLink: null,
          hideEmptyPlaceholder: true,
        })}
        {props.entries.length === 0 ? (
          <p className="pointer-events-none absolute inset-x-0 top-16 text-center text-sm text-muted-foreground">
            No activity in the loaded history.
          </p>
        ) : null}
      </div>
    </>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="relative min-h-0 min-w-0 flex-1">{props.children}</div>
      {props.narrow ? (
        <Sheet
          open={props.open}
          onOpenChange={(open) => {
            if (!open) props.onClose();
          }}
        >
          <SheetPopup side="right" showCloseButton={false}>
            {content}
          </SheetPopup>
        </Sheet>
      ) : props.open && props.desktopHost ? (
        createPortal(content, props.desktopHost)
      ) : null}
    </div>
  );
}
