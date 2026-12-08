import {
  resolveThreadProvenance,
  type ThreadProvenance,
  type ThreadProvenanceKind,
} from "@t3tools/shared/threadOrigin";
import {
  BotIcon,
  ClockIcon,
  CornerUpLeftIcon,
  GitBranchIcon,
  GitForkIcon,
  SparklesIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import type { ThreadShell } from "~/types";
import { Badge } from "./ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

export function resolveThreadShellProvenance(
  thread: Pick<ThreadShell, "id" | "lineage" | "forkedFrom" | "source"> | null | undefined,
): ThreadProvenance | null {
  if (!thread) return null;
  return resolveThreadProvenance({
    id: thread.id,
    origin: thread.source?.origin,
    createdBy: thread.source?.createdBy,
    creationSource: thread.source?.creationSource,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
  });
}

export function ThreadProvenanceIcon({
  kind,
  className,
}: {
  readonly kind: ThreadProvenanceKind;
  readonly className?: string;
}) {
  switch (kind) {
    case "scheduled":
      return <ClockIcon aria-hidden className={className} />;
    case "director":
      return <SparklesIcon aria-hidden className={className} />;
    case "agent":
      return <BotIcon aria-hidden className={className} />;
    case "subagent":
      return <GitBranchIcon aria-hidden className={className} />;
    case "fork":
      return <GitForkIcon aria-hidden className={className} />;
  }
}

export function ThreadProvenanceBadge({
  provenance,
  compact = false,
  textClassName,
  parentTitle,
  onOpenParent,
  className,
}: {
  readonly provenance: ThreadProvenance;
  readonly compact?: boolean;
  readonly textClassName?: string;
  readonly parentTitle?: string | null;
  readonly onOpenParent?: () => void;
  readonly className?: string;
}) {
  if (compact) {
    return (
      <span
        data-testid="thread-provenance-badge"
        data-provenance-kind={provenance.kind}
        aria-label={provenance.detailLabel}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-muted/45 px-1.5 py-px text-3xs font-medium leading-4 text-muted-foreground",
          className,
        )}
      >
        <ThreadProvenanceIcon kind={provenance.kind} className="size-2.5 shrink-0" />
        <span>{provenance.badgeLabel}</span>
      </span>
    );
  }

  const resolvedParentLabel =
    parentTitle && parentTitle.trim().length > 0 ? parentTitle.trim() : "Parent session";

  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge
              data-testid="thread-provenance-badge"
              data-provenance-kind={provenance.kind}
              className="max-w-full"
              size="sm"
              variant="secondary"
            />
          }
        >
          <ThreadProvenanceIcon kind={provenance.kind} className="size-3 shrink-0" />
          <span className={textClassName}>{provenance.badgeLabel}</span>
        </TooltipTrigger>
        <TooltipPopup side="bottom">{provenance.detailLabel}</TooltipPopup>
      </Tooltip>
      {provenance.parentThreadId && onOpenParent ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-testid="thread-provenance-parent-link"
                aria-label={`Open parent session: ${resolvedParentLabel}`}
                onClick={onOpenParent}
                className="inline-flex h-5 max-w-44 shrink cursor-pointer items-center gap-1 rounded-sm border border-border/60 bg-secondary px-1.5 text-xs font-medium text-secondary-foreground/85 transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            <CornerUpLeftIcon aria-hidden className="size-3 shrink-0" />
            <span className={cn("truncate", textClassName)}>From {resolvedParentLabel}</span>
          </TooltipTrigger>
          <TooltipPopup side="bottom">Open parent session: {resolvedParentLabel}</TooltipPopup>
        </Tooltip>
      ) : null}
    </span>
  );
}
