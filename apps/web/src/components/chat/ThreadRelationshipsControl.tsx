import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { findQuestionThread } from "@t3tools/client-runtime/state/session-status";
import { useLiveEnvironmentIds } from "../../state/environments";
import { threadAgentSessionStatus } from "./threadAgentSessionStatus";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { CollapsibleSectionHeader, SectionHeaderStatus } from "../ui/collapsible-section-header";
import { WatchButton } from "../workbench/AgentWatch";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  subagentDescendants,
  isParentThreadRelationship,
  threadRelationshipRowStatus,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  type ThreadRelationshipEdge,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  canDetachThreadProviderSession,
  resolveLatestMergeBackRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerLeftUpIcon,
  GitForkIcon,
  LoaderCircleIcon,
  MoreHorizontalIcon,
  PlusIcon,
  UnplugIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  useProjects,
  useServerConfigs,
  useThreadProjection,
  useThreadShells,
} from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  THREAD_DETAILS_PANEL_LINK_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

// Lineage paging: a busy thread can accumulate dozens of forks and subagents,
// and the panel it lives in already scrolls. Show a workable window, keep the
// rest behind Show more, and bound what is shown so the sections below Lineage
// stay reachable.
const THREAD_LINEAGE_INITIAL_COUNT = 6;
const THREAD_LINEAGE_PAGE_COUNT = 12;

export function resolveThreadLineageWindow<Row>(
  rows: ReadonlyArray<Row>,
  visibleCount: number,
): { readonly visibleRows: ReadonlyArray<Row>; readonly hiddenCount: number } {
  const visibleRows = rows.slice(0, visibleCount);
  return { visibleRows, hiddenCount: rows.length - visibleRows.length };
}

export function ThreadLineageRowList(props: {
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
  readonly children: ReactNode;
}) {
  return (
    <>
      {/*
        Bounded rather than free-growing so Lineage cannot push the rest of the
        thread details panel out of view. Plain overflow, not a ScrollArea
        component: this sits inside an already scrolling panel, where a
        max-height-only virtual viewport measures badly. Every row is a focusable
        button, so keyboard users reach and scroll the region through the rows
        themselves and the container needs no extra tab stop of its own.
      */}
      <ul
        aria-label="Related threads"
        className="m-0 max-h-[13.5rem] list-none overflow-y-auto overscroll-contain p-0"
      >
        {props.children}
      </ul>
      {props.hiddenCount > 0 ? (
        <button
          type="button"
          onClick={props.onShowMore}
          className={`flex h-8 w-full cursor-pointer items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS} text-sm font-medium text-muted-foreground/70 hover:bg-black/[0.055] hover:text-foreground/80 dark:hover:bg-white/[0.075]`}
        >
          <PlusIcon aria-hidden className="size-4 shrink-0" />
          Show {Math.min(props.hiddenCount, THREAD_LINEAGE_PAGE_COUNT)} more
        </button>
      ) : null}
    </>
  );
}

function ThreadLineageGroup<Row>(props: {
  readonly label: string | null;
  readonly rows: ReadonlyArray<Row>;
  readonly failedCount: number;
  readonly expanded: boolean;
  readonly header?: ReactNode;
  readonly children: (rows: ReadonlyArray<Row>) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(props.expanded);
  const [visibleCount, setVisibleCount] = useState(THREAD_LINEAGE_INITIAL_COUNT);
  const { visibleRows, hiddenCount } = resolveThreadLineageWindow(props.rows, visibleCount);
  if (props.rows.length === 0) return null;
  return (
    <div>
      {props.label ? (
        <CollapsibleSectionHeader
          expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          accessory={
            props.failedCount > 0 ? (
              <SectionHeaderStatus>{props.failedCount} failed</SectionHeaderStatus>
            ) : null
          }
        >
          {props.label}
          {!expanded && ` (${props.rows.length})`}
        </CollapsibleSectionHeader>
      ) : null}
      {expanded ? (
        <>
          {props.header}
          <ThreadLineageRowList
            hiddenCount={hiddenCount}
            onShowMore={() => setVisibleCount((count) => count + THREAD_LINEAGE_PAGE_COUNT)}
          >
            {props.children(visibleRows)}
          </ThreadLineageRowList>
        </>
      ) : null}
    </div>
  );
}

function relationshipLabel(edge: ThreadRelationshipEdge, currentThreadId: ThreadId) {
  if (edge.kind === "transfer") return "Context transfer";
  if (edge.kind === "subagent") {
    return edge.sourceThreadId === currentThreadId ? "Subagent" : "Parent agent";
  }
  return edge.sourceThreadId === currentThreadId ? "Fork" : "Parent thread";
}

/**
 * The row's title: the thread's own title, else the delegation's, never a raw thread id. A
 * subagent with neither is an "Untitled agent".
 */
function relationshipThreadTitle(input: {
  readonly titles: ReadonlyArray<string | null | undefined>;
  readonly isSubagent: boolean;
}): string {
  for (const title of input.titles) {
    const display = (input.isSubagent && title ? formatSubagentDisplayTitle(title) : title)?.trim();
    if (display) return display;
  }
  return input.isSubagent ? "Untitled agent" : "Untitled thread";
}

const SETTLED_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "error",
  "cancelled",
  "interrupted",
  "idle",
]);
const ACTIVE_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "queued",
  "running",
  "waiting",
]);

/**
 * What a subagent row can show inline: its result once it has settled, its progress while it
 * runs. The hover card shows a short preview of the same text; this is the full text, for touch.
 */
function agentRowDetail(input: {
  readonly status: string;
  readonly result: string | null | undefined;
  readonly progress: string | null | undefined;
}): { readonly label: "result" | "progress"; readonly text: string } | null {
  const result = input.result?.trim();
  const progress = input.progress?.trim();
  if (SETTLED_AGENT_STATUSES.has(input.status)) {
    if (result) return { label: "result", text: result };
    return progress ? { label: "progress", text: progress } : null;
  }
  if (progress) return { label: "progress", text: progress };
  return result ? { label: "result", text: result } : null;
}

/**
 * Stopping from the Agents panel, with the same rules as the Working line under the last message: a helper with
 * its own thread stops alone (an interrupt on that thread); work without one stops only with
 * all of the parent's background work, once the parent's own turn has ended.
 */
export interface AgentStopControls {
  readonly stoppingKeys: ReadonlySet<string>;
  readonly onStop: (target: {
    readonly key: string;
    readonly childThreadId: ThreadId;
    readonly title: string;
  }) => void;
  readonly canStopBackgroundWork: boolean;
  readonly stoppingBackgroundWork: boolean;
  readonly onStopBackgroundWork: () => void;
}

type PanelSubagent = RuntimeSubagent & {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: string;
};

type PanelRow =
  | ({ readonly kind: "thread" } & ThreadRelationshipWalkRow)
  | { readonly kind: "threadless"; readonly agent: PanelSubagent };

function AgentRowDetail(props: {
  readonly detail: { readonly label: "result" | "progress"; readonly text: string };
  readonly title: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const Icon = props.expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <ThreadDetailsControl
      size="icon-xs"
      variant="ghost"
      part="icon"
      aria-expanded={props.expanded}
      aria-label={`${props.expanded ? "Hide" : "Show"} ${props.detail.label} of ${props.title}`}
      onClick={props.onToggle}
    >
      <Icon className="size-3.5 text-muted-foreground" />
    </ThreadDetailsControl>
  );
}

export function ThreadRelationshipsPanel(props: {
  readonly onOpenThread?: (threadId: ThreadId) => void;
  readonly emptyMessage?: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /**
   * `agents` is the conversation's Agents panel: it has its own heading, so the section's is
   * hidden, and each subagent's result opens inline because a hover card never opens on touch.
   */
  readonly variant?: "details" | "agents";
  /** Adds Stop to running helpers. Omitted where the panel is only for reading. */
  readonly stopControls?: AgentStopControls;
}) {
  const agentsVariant = props.variant === "agents";
  const [expandedDetails, setExpandedDetails] = useState<ReadonlySet<string>>(() => new Set());
  const toggleDetail = (key: string) =>
    setExpandedDetails((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useThreadProjection(ref)?.projection ?? null;
  const providers = useServerConfigs().get(props.environmentId)?.providers;
  const { subagentsByThreadId, threadlessSubagents } = useMemo(() => {
    const toPanel = (
      subagent: NonNullable<typeof projection>["subagents"][number],
    ): PanelSubagent => ({
      ...projectedSubagentsToRuntime([subagent])[0]!,
      driver: subagent.driver,
      providerInstanceId: subagent.providerInstanceId,
    });
    const subagents = projection?.subagents ?? [];
    return {
      subagentsByThreadId: new Map(
        subagents
          .filter((subagent) => subagent.childThreadId !== null)
          .map((subagent) => [subagent.childThreadId, toPanel(subagent)]),
      ),
      // Helpers the provider runs inside the parent's own session, with no thread of their own.
      threadlessSubagents: subagents
        .filter((subagent) => subagent.childThreadId === null)
        .map(toPanel),
    };
  }, [projection?.subagents]);
  const threadShells = useThreadShells();
  const connectionConfirmed = useLiveEnvironmentIds().includes(props.environmentId);
  const projects = useProjects().filter((project) => project.environmentId === props.environmentId);
  const archived = useArchivedThreadSnapshots([props.environmentId]);
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  // Live snapshots win when an archived child has since been restored or resumed.
  const childStatuses = new Map(
    [
      ...(archivedShells ?? []).map((thread) => presentThreadShell(props.environmentId, thread)),
      ...threadShells.filter((thread) => thread.environmentId === props.environmentId),
    ].map((thread) => [thread.id, threadAgentSessionStatus(thread, connectionConfirmed)]),
  );
  // A helper waiting on the user opens the question it (or a helper below it) asked.
  const questionTarget = (threadId: ThreadId, status: string | null) =>
    status === "needs-input"
      ? (findQuestionThread(
          threadShells.filter((thread) => thread.environmentId === props.environmentId),
          threadId,
        )?.id ?? threadId)
      : threadId;
  const childStatus = (threadId: ThreadId) =>
    childStatuses.get(threadId) ?? threadAgentSessionStatus(undefined, connectionConfirmed);
  const graph = useMemo(() => {
    const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
      ...threadShells
        .filter((thread) => thread.environmentId === props.environmentId)
        .map((thread) => thread.source),
      ...(archivedShells ?? []),
    ];
    return deriveThreadRelationshipGraph({ threads: shells, projection });
  }, [archivedShells, projection, props.environmentId, threadShells]);
  const currentThread = projection?.thread ?? graph.nodes.get(props.threadId)?.thread;
  const currentProject = projects.find((project) => project.id === currentThread?.projectId);
  const navigate = useNavigate();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const stopSession = useAtomCommand(threadEnvironment.stopSession);
  const [busyAction, setBusyAction] = useState<"merge" | "detach" | null>(null);
  const latestMergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergeTargetThreadId = resolveMergeBackTargetThreadId(projection);
  const relationshipRows = useMemo(
    () =>
      orderWebThreadLineageRows({
        graph,
        rows: immediateThreadRelationships(graph, props.threadId),
        currentThreadId: props.threadId,
        mergeTargetThreadId,
      }),
    [graph, mergeTargetThreadId, props.threadId],
  );
  const canMerge = mergeTargetThreadId !== null && latestMergeBackRun !== null;
  const canDetach = projection ? canDetachThreadProviderSession(projection) : false;

  const {
    related = [],
    active = [],
    previous = [],
  } = groupBy(
    relationshipRows.map((row) =>
      row.edge.kind === "subagent" && !isParentThreadRelationship(row.edge, props.threadId)
        ? { ...row, edge: { ...row.edge, status: childStatus(row.threadId).status } }
        : row,
    ),
    ({ edge, threadId }) => {
      if (edge.kind !== "subagent" || isParentThreadRelationship(edge, props.threadId))
        return "related";
      return ["completed", "failed", "error", "cancelled", "interrupted", "idle"].includes(
        childStatus(threadId).status,
      )
        ? "previous"
        : "active";
    },
  );
  // A threadless helper's status comes from the parent's projection, so while disconnected an
  // active one may be stale and is left out, as the running count leaves it out.
  const threadlessActive = connectionConfirmed
    ? threadlessSubagents.filter((agent) => ACTIVE_AGENT_STATUSES.has(agent.status))
    : [];
  // Finished ones are only kept in the Agents panel, where their result opens inline; on
  // providers that run every helper inside the parent's session they would crowd Thread details.
  const threadlessPrevious = agentsVariant
    ? threadlessSubagents.filter((agent) => SETTLED_AGENT_STATUSES.has(agent.status))
    : [];
  // The Agents panel shows the whole tree: each helper's own helpers follow it, indented, and
  // keep their own status and Stop. Thread details stays one level deep.
  const asThreadRows = (rows: ReadonlyArray<ThreadRelationshipWalkRow>): PanelRow[] =>
    rows.flatMap((row) => [
      { kind: "thread", ...row },
      ...(agentsVariant &&
      row.edge.kind === "subagent" &&
      !isParentThreadRelationship(row.edge, props.threadId)
        ? subagentDescendants(graph, row.threadId).map((nested): PanelRow => ({
            kind: "thread",
            ...nested,
            depth: nested.depth + 1,
          }))
        : []),
    ]);
  const asThreadlessRows = (agents: ReadonlyArray<PanelSubagent>): PanelRow[] =>
    agents.map((agent) => ({ kind: "threadless", agent }));
  const rowFailed = (row: PanelRow) =>
    row.kind === "thread"
      ? row.edge.status === "failed" || row.edge.status === "error"
      : row.agent.status === "failed";
  const groups = [
    {
      id: "active",
      label: null,
      // Helpers without a thread come first, right under the line that stops them together, so
      // paging never hides them behind "Show more".
      rows: [...asThreadlessRows(threadlessActive), ...asThreadRows(active)],
      expanded: true,
    },
    { id: "related", label: null, rows: asThreadRows(related), expanded: true },
    {
      id: "previous",
      label: "Previous agents",
      rows: [...asThreadRows(previous), ...asThreadlessRows(threadlessPrevious)],
      expanded: false,
    },
  ];
  const runningCount =
    active.filter(({ threadId }) => childStatus(threadId).status === "running").length +
    threadlessActive.filter((agent) => agent.status === "running").length;

  if (relationshipRows.length === 0 && threadlessActive.length + threadlessPrevious.length === 0) {
    return props.emptyMessage ? (
      <p className="px-2 py-1 text-xs text-muted-foreground">{props.emptyMessage}</p>
    ) : null;
  }

  // "Previous agents" already folds finished work into one count row that expands.
  const onlySubagents = relationshipRows.every(
    ({ edge }) => edge.kind === "subagent" && !isParentThreadRelationship(edge, props.threadId),
  );
  const baseTitle = onlySubagents ? "Subagents" : "Related threads";

  const openThread = (threadId: ThreadId) => {
    if (props.onOpenThread) {
      props.onOpenThread(threadId);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(props.environmentId, threadId)),
    });
  };

  const merge = async () => {
    if (!latestMergeBackRun || mergeTargetThreadId === null || busyAction !== null) return;
    setBusyAction("merge");
    const result = await mergeBack({
      environmentId: props.environmentId,
      input: {
        sourceThreadId: props.threadId,
        targetThreadId: mergeTargetThreadId,
        runId: latestMergeBackRun.id,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") openThread(mergeTargetThreadId);
  };

  const detach = async () => {
    if (!canDetach || busyAction !== null) return;
    setBusyAction("detach");
    await stopSession({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setBusyAction(null);
  };

  const parentTitle =
    mergeTargetThreadId === null
      ? null
      : (graph.nodes.get(mergeTargetThreadId)?.thread?.title ?? null);

  const stopBackgroundWorkAvailable = threadlessActive.length > 0;

  const renderDetailText = (key: string, text: string) =>
    agentsVariant && expandedDetails.has(key) ? (
      <p
        data-agent-row-detail=""
        className="mx-2.5 mt-0.5 mb-1.5 max-h-40 overflow-y-auto rounded-md bg-black/[0.035] px-2 py-1.5 text-xs leading-4 break-words whitespace-pre-wrap text-muted-foreground dark:bg-white/[0.05]"
      >
        {text}
      </p>
    ) : null;

  const renderThreadRow = ({ threadId, edge, depth }: ThreadRelationshipWalkRow) => {
    const node = graph.nodes.get(threadId);
    const isSubagent = edge.kind === "subagent";
    const isMergeTarget = threadId === mergeTargetThreadId;
    const isParent = isParentThreadRelationship(edge, props.threadId);
    const session = isSubagent && !isParent ? childStatus(threadId) : null;
    const status = session?.status ?? threadRelationshipRowStatus(graph, { threadId, edge });
    const RelationshipIcon = isParent ? CornerLeftUpIcon : isSubagent ? BotIcon : GitForkIcon;
    const relationship = relationshipLabel(edge, props.threadId);
    const agent = isSubagent && !isParent ? subagentsByThreadId.get(threadId) : undefined;
    const originalRunStatusMatches =
      !session || status === agent?.status || (status === "idle" && agent?.status === "completed");
    const threadTitle = relationshipThreadTitle({
      titles: [node?.thread?.title, agent?.title],
      isSubagent,
    });
    const provider = providers?.find(
      (entry) =>
        entry.instanceId === (agent?.providerInstanceId ?? node?.thread?.providerInstanceId),
    );
    const providerDriver = agent?.driver ?? provider?.driver;
    const project = projects.find((project) => project.id === node?.thread?.projectId);
    const relationshipHint = node?.missing
      ? "This related thread is unavailable"
      : `Open ${relationship.toLowerCase()} in this chat`;
    // A resumed child's old delegation text describes the earlier run, not what it is doing now.
    const agentResult = status === "running" && agent?.status !== "running" ? null : agent?.result;
    const agentProgress =
      status === "running" && agent?.status !== "running" ? null : agent?.progress;
    const statusLabel = session?.label ?? threadRelationshipStatusLabel(status);
    const RelationshipPopup = agent ? ThreadHoverCardPopup : TooltipPopup;
    const relationshipTooltip = agent ? (
      <SubagentTooltipContent
        title={threadTitle}
        model={agent.model}
        provider={provider}
        driver={providerDriver}
        elapsed={originalRunStatusMatches ? <AgentElapsed agent={agent} /> : undefined}
        status={status ?? "unknown"}
        result={agentResult}
        progress={agentProgress}
        parentThread={currentThread ?? undefined}
        childThread={node?.thread ?? undefined}
        parentProject={currentProject}
        childProject={project}
      />
    ) : (
      relationshipHint
    );
    const relationshipContent = (
      <>
        <ThreadRelationshipIcon
          driver={isSubagent && !isParent ? providerDriver : undefined}
          provider={provider}
          fallbackIcon={RelationshipIcon}
          status={status}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
            {threadTitle}
          </span>
        </span>
        {agent ? (
          agent.startedAt && originalRunStatusMatches ? (
            <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
              <AgentElapsed agent={agent} />
            </span>
          ) : null
        ) : (
          <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
        )}
        {!isMergeTarget ? (
          <span className="shrink-0 text-2xs text-muted-foreground">{statusLabel}</span>
        ) : null}
      </>
    );
    if (isMergeTarget) {
      return (
        <li key={threadId} className="group flex h-8 items-center rounded-lg">
          <div className={THREAD_DETAILS_PANEL_LINK_SPLIT_GROUP_CLASS}>
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={
                  <ThreadDetailsControl
                    size="sm"
                    variant="ghost"
                    part="link-primary"
                    aria-label={`${threadTitle} ${statusLabel}`}
                    disabled={node?.missing === true}
                    onClick={() => openThread(threadId)}
                  />
                }
              >
                {relationshipContent}
              </TooltipTrigger>
              <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
            </Tooltip>
            <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="sm"
                    variant="ghost"
                    part="secondary"
                    aria-label={
                      parentTitle
                        ? `Merge back to ${parentTitle}`
                        : "Merge back to source conversation"
                    }
                    disabled={!canMerge || busyAction !== null}
                    onClick={() => void merge()}
                  >
                    {busyAction === "merge" ? (
                      <LoaderCircleIcon className="size-3 animate-spin" />
                    ) : (
                      <PullRequestGlyph.merged className="size-3" />
                    )}
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup side="left">
                {latestMergeBackRun === null
                  ? "Complete a run in this fork before merging it back"
                  : parentTitle
                    ? `Merge this conversation back into ${parentTitle}`
                    : "Merge this conversation back into its source"}
              </TooltipPopup>
            </Tooltip>
            <span className="shrink-0 border border-transparent ps-1 pe-2.5 text-2xs font-medium text-muted-foreground">
              {statusLabel}
            </span>
          </div>
        </li>
      );
    }
    const detail =
      agentsVariant && agent
        ? agentRowDetail({
            status: status ?? "unknown",
            result: agentResult,
            progress: agentProgress,
          })
        : null;
    // Only the helper's own thread is interrupted, as task_cancel does; the parent keeps working.
    const stopKey = agent ? `subagent:${agent.id}` : `thread:${threadId}`;
    const canStop =
      props.stopControls !== undefined &&
      isSubagent &&
      !isParent &&
      node?.missing !== true &&
      ACTIVE_AGENT_STATUSES.has(status ?? "");
    const stopping = props.stopControls?.stoppingKeys.has(stopKey) === true;
    return (
      <li
        key={threadId}
        className="group flex min-h-8 flex-col justify-center rounded-lg"
        style={depth > 1 ? { paddingInlineStart: `${(depth - 1) * 0.75}rem` } : undefined}
      >
        <div className="flex h-8 min-w-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  disabled={node?.missing === true}
                  onClick={() => openThread(questionTarget(threadId, status))}
                  part="row"
                  className={canStop || detail ? "w-auto min-w-0 flex-1 shrink" : undefined}
                />
              }
            >
              {relationshipContent}
            </TooltipTrigger>
            <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
          </Tooltip>
          {canStop ? (
            <WatchButton
              environmentId={props.environmentId}
              threadId={threadId}
              title={threadTitle}
              size="xs"
            />
          ) : null}
          {canStop ? (
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Stop ${threadTitle}`}
              disabled={stopping}
              onClick={() =>
                props.stopControls?.onStop({
                  key: stopKey,
                  childThreadId: threadId,
                  title: threadTitle,
                })
              }
            >
              {stopping ? "Stopping…" : "Stop"}
            </Button>
          ) : null}
          {detail ? (
            <AgentRowDetail
              detail={detail}
              title={threadTitle}
              expanded={expandedDetails.has(stopKey)}
              onToggle={() => toggleDetail(stopKey)}
            />
          ) : null}
        </div>
        {detail ? renderDetailText(stopKey, detail.text) : null}
      </li>
    );
  };

  // No thread to open, and no Stop of its own: interrupting it would interrupt the parent.
  const renderThreadlessRow = (agent: PanelSubagent) => {
    const key = `subagent:${agent.id}`;
    const title = relationshipThreadTitle({ titles: [agent.title], isSubagent: true });
    const provider = providers?.find((entry) => entry.instanceId === agent.providerInstanceId);
    const statusLabel = threadRelationshipStatusLabel(agent.status);
    const detail = agentsVariant
      ? agentRowDetail({ status: agent.status, result: agent.result, progress: agent.progress })
      : null;
    return (
      <li key={key} className="group flex min-h-8 flex-col justify-center rounded-lg">
        <div className="flex h-8 min-w-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger
              delay={200}
              render={
                <div
                  data-threadless-agent=""
                  tabIndex={0}
                  className={`flex h-8 min-w-0 flex-1 items-center rounded-lg ${THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS}`}
                />
              }
            >
              <ThreadRelationshipIcon
                driver={agent.driver}
                provider={provider}
                fallbackIcon={BotIcon}
                status={agent.status}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
                  {title}
                </span>
              </span>
              {agent.startedAt ? (
                <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
                  <AgentElapsed agent={agent} />
                </span>
              ) : null}
              <span className="shrink-0 text-2xs text-muted-foreground">{statusLabel}</span>
            </TooltipTrigger>
            <ThreadHoverCardPopup side="left">
              <SubagentTooltipContent
                title={title}
                model={agent.model}
                provider={provider}
                driver={agent.driver}
                elapsed={<AgentElapsed agent={agent} />}
                status={agent.status}
                result={agent.result}
                progress={agent.progress}
                parentThread={currentThread ?? undefined}
                parentProject={currentProject}
              />
            </ThreadHoverCardPopup>
          </Tooltip>
          {detail ? (
            <AgentRowDetail
              detail={detail}
              title={title}
              expanded={expandedDetails.has(key)}
              onToggle={() => toggleDetail(key)}
            />
          ) : null}
        </div>
        {detail ? renderDetailText(key, detail.text) : null}
      </li>
    );
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-lineage-heading"
      title={runningCount > 0 ? `${baseTitle} · ${runningCount} running` : baseTitle}
      showHeading={!agentsVariant}
      separated={!agentsVariant}
      data-thread-relationships-panel
      actions={
        canDetach ? (
          <Menu>
            <MenuTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label="More thread actions"
                  disabled={busyAction !== null}
                />
              }
            >
              <MoreHorizontalIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end" className="min-w-60 max-w-(--available-width)">
              <MenuItem onClick={() => void detach()}>
                <UnplugIcon className="size-3.5" />
                Disconnect agent session
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null
      }
    >
      {groups.map((group) => (
        <ThreadLineageGroup
          key={`${scopedThreadKey(ref)}:${group.id}`}
          label={group.label}
          rows={group.rows}
          failedCount={group.rows.filter(rowFailed).length}
          expanded={group.expanded}
          header={
            group.id === "active" &&
            stopBackgroundWorkAvailable &&
            props.stopControls?.canStopBackgroundWork ? (
              // Work without its own thread can only be stopped together, through the parent.
              <div className="flex min-h-7 items-center justify-between gap-2 ps-2.5 text-2xs text-muted-foreground">
                <span className="min-w-0 truncate">Helpers without a thread stop together</span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={props.stopControls.stoppingBackgroundWork}
                  onClick={props.stopControls.onStopBackgroundWork}
                >
                  {props.stopControls.stoppingBackgroundWork ? "Stopping…" : "Stop background work"}
                </Button>
              </div>
            ) : null
          }
        >
          {(visibleRows) =>
            visibleRows.map((row) =>
              row.kind === "thread" ? renderThreadRow(row) : renderThreadlessRow(row.agent),
            )
          }
        </ThreadLineageGroup>
      ))}
    </ThreadDetailsSection>
  );
}
