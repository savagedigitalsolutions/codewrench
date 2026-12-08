import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveThreadRelationshipGraph,
  subagentDescendants,
} from "@t3tools/client-runtime/state/thread-relationships";
import { threadAgentSessionStatus } from "./threadAgentSessionStatus";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import {
  CheckCircle2Icon,
  ClockIcon,
  GitBranchIcon,
  KanbanIcon,
  LoaderCircleIcon,
  ShieldCheckIcon,
  UsersIcon,
  XCircleIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useThreadProjection, useThreadShells } from "../../state/entities";
import {
  deriveSwarmBoardState,
  SWARM_ROLE_PRESETS,
  type SwarmBoardColumnId,
  type SwarmMemberNode,
  type SwarmMemberStatus,
  type SwarmNodeInput,
} from "../../swarm";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export type SwarmPanelTab = "board" | "members" | "graph";

const BOARD_COLUMNS: ReadonlyArray<{
  readonly id: SwarmBoardColumnId;
  readonly label: string;
}> = [
  { id: "queued", label: "Queued" },
  { id: "in_progress", label: "In Progress" },
  { id: "verification", label: "Verification" },
  { id: "done", label: "Done" },
];

function StatusIcon({ status }: { readonly status: SwarmMemberStatus }) {
  switch (status) {
    case "running":
      return <LoaderCircleIcon className="size-3.5 shrink-0 animate-spin text-primary" />;
    case "waiting":
      return <ClockIcon className="size-3.5 shrink-0 text-warning" />;
    case "completed":
      return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />;
    case "failed":
      return <XCircleIcon className="size-3.5 shrink-0 text-destructive" />;
    default:
      return <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export interface SwarmBoardPanelViewProps {
  readonly nodes: ReadonlyArray<SwarmNodeInput>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSpawnVerifier?: () => void;
  readonly initialTab?: SwarmPanelTab;
}

export function SwarmBoardPanelView(props: SwarmBoardPanelViewProps) {
  const { nodes, onOpenThread, onSpawnVerifier, initialTab = "board" } = props;
  const [activeTab, setActiveTab] = useState<SwarmPanelTab>(initialTab);
  const board = useMemo(() => deriveSwarmBoardState(nodes), [nodes]);

  const memberById = useMemo(
    () => new Map(board.members.map((member) => [member.id, member])),
    [board.members],
  );

  const groupedByDepth = useMemo(() => {
    const layers = new Map<number, SwarmMemberNode[]>();
    for (const member of board.members) {
      const list = layers.get(member.depth) ?? [];
      list.push(member);
      layers.set(member.depth, list);
    }
    return Array.from(layers.entries()).sort(([a], [b]) => a - b);
  }, [board.members]);

  return (
    <div className="flex flex-col gap-2.5" data-testid="swarm-board-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-md border border-border/60 bg-muted/30 p-0.5">
          <Button
            size="xs"
            variant={activeTab === "board" ? "secondary" : "ghost"}
            type="button"
            onClick={() => setActiveTab("board")}
            aria-label="Swarm Board tab"
          >
            <KanbanIcon className="size-3" />
            Board
          </Button>
          <Button
            size="xs"
            variant={activeTab === "members" ? "secondary" : "ghost"}
            type="button"
            onClick={() => setActiveTab("members")}
            aria-label="Swarm Members tab"
          >
            <UsersIcon className="size-3" />
            Members ({board.members.length})
          </Button>
          <Button
            size="xs"
            variant={activeTab === "graph" ? "secondary" : "ghost"}
            type="button"
            onClick={() => setActiveTab("graph")}
            aria-label="Swarm Graph tab"
          >
            <GitBranchIcon className="size-3" />
            Graph ({board.edges.length})
          </Button>
        </div>

        {onSpawnVerifier ? (
          <Button
            size="xs"
            variant="outline"
            type="button"
            onClick={onSpawnVerifier}
            aria-label="Spawn Verifier agent"
          >
            <ShieldCheckIcon className="size-3 text-primary" />
            Spawn Verifier
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
        <Badge variant="outline">{board.activeCount} active</Badge>
        <Badge variant="outline">{board.verifierCount} verifier</Badge>
        <Badge variant="secondary">{board.completedCount} done</Badge>
        {board.failedCount > 0 ? (
          <Badge variant="destructive">{board.failedCount} failed</Badge>
        ) : null}
      </div>

      {activeTab === "board" ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="swarm-board-columns">
          {BOARD_COLUMNS.map((col) => {
            const items = board.columns[col.id];
            return (
              <div
                key={col.id}
                className="space-y-1.5 rounded-lg border border-border/50 bg-muted/20 p-2"
                data-swarm-column={col.id}
              >
                <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
                  <span>{col.label}</span>
                  <span>{items.length}</span>
                </div>
                {items.length === 0 ? (
                  <p className="py-1 text-3xs text-muted-foreground/70">Empty</p>
                ) : (
                  <div className="space-y-1.5">
                    {items.map((member) => (
                      <button
                        key={member.id}
                        type="button"
                        onClick={() => {
                          if (member.threadId) onOpenThread(member.threadId);
                        }}
                        className="flex w-full flex-col gap-1 rounded-md border border-border/60 bg-background p-2 text-left transition-colors hover:border-primary/40 hover:bg-muted/30"
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {member.title}
                          </span>
                          <StatusIcon status={member.status} />
                        </div>
                        <div className="flex items-center gap-1">
                          <Badge variant={member.role === "verifier" ? "default" : "outline"}>
                            {SWARM_ROLE_PRESETS[member.role].label}
                          </Badge>
                          <span className="text-3xs text-muted-foreground">{member.status}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : null}

      {activeTab === "members" ? (
        <ul
          className="divide-y divide-border/50 rounded-lg border border-border/60"
          data-testid="swarm-members-list"
        >
          {board.members.map((member) => (
            <li key={member.id} className="flex items-center justify-between gap-2 p-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <StatusIcon status={member.status} />
                  <span className="truncate text-xs font-medium text-foreground">
                    {member.title}
                  </span>
                </div>
                <p className="mt-0.5 text-3xs text-muted-foreground">
                  {SWARM_ROLE_PRESETS[member.role].summary}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Badge variant={member.role === "verifier" ? "default" : "secondary"}>
                  {SWARM_ROLE_PRESETS[member.role].label}
                </Badge>
                {member.threadId ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    type="button"
                    onClick={() => onOpenThread(member.threadId!)}
                  >
                    Open
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {activeTab === "graph" ? (
        <div
          className="space-y-2 rounded-lg border border-border/60 bg-muted/15 p-2.5"
          data-testid="swarm-execution-graph"
        >
          {groupedByDepth.map(([depth, layerMembers]) => (
            <div key={depth} className="space-y-1">
              <div className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                Stage {depth + 1}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {layerMembers.map((member) => {
                  const parent = member.parentId ? memberById.get(member.parentId) : undefined;
                  return (
                    <button
                      key={member.id}
                      type="button"
                      onClick={() => {
                        if (member.threadId) onOpenThread(member.threadId);
                      }}
                      className="flex items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-1 text-left text-xs hover:border-primary/40"
                    >
                      <StatusIcon status={member.status} />
                      <span className="max-w-36 truncate font-medium text-foreground">
                        {member.title}
                      </span>
                      <Badge variant={member.role === "verifier" ? "default" : "outline"}>
                        {SWARM_ROLE_PRESETS[member.role].label}
                      </Badge>
                      {parent ? (
                        <span className="text-3xs text-muted-foreground">
                          ← {parent.title.slice(0, 18)}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function mapThreadShellStatus(shell: {
  readonly runState?: string | null;
  readonly status?: string | null;
}): SwarmMemberStatus {
  const raw = `${shell.runState ?? ""} ${shell.status ?? ""}`.toLowerCase();
  if (raw.includes("error") || raw.includes("fail")) return "failed";
  if (raw.includes("running") || raw.includes("starting")) return "running";
  if (raw.includes("waiting") || raw.includes("pending")) return "waiting";
  if (raw.includes("queued")) return "queued";
  return "completed";
}

export function SwarmBoardPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSpawnVerifier?: () => void;
}) {
  const shells = useThreadShells();
  const projection =
    useThreadProjection(scopeThreadRef(props.environmentId, props.threadId))?.projection ?? null;

  const nodes = useMemo<ReadonlyArray<SwarmNodeInput>>(() => {
    const envShells = shells.filter((shell) => shell.environmentId === props.environmentId);
    const rawShells: ReadonlyArray<OrchestrationV2ThreadShell> = envShells.map(
      (shell) => shell.source,
    );
    const graph = deriveThreadRelationshipGraph({
      threads: rawShells,
      projection,
    });
    const byId = new Map(envShells.map((shell) => [shell.id, shell]));
    const rootShell = byId.get(props.threadId);
    const descendants = subagentDescendants(graph, props.threadId);

    const out: SwarmNodeInput[] = [];
    if (rootShell) {
      out.push({
        id: rootShell.id,
        threadId: rootShell.id,
        parentId: null,
        title: rootShell.title || "Lead Thread",
        status: mapThreadShellStatus({
          status: threadAgentSessionStatus(rootShell, true).status,
        }),
        isRoot: true,
      });
    }

    const seen = new Set<string>(rootShell ? [rootShell.id] : []);
    for (const row of descendants) {
      if (seen.has(row.threadId)) continue;
      seen.add(row.threadId);
      const shell = byId.get(row.threadId);
      if (!shell) continue;
      out.push({
        id: shell.id,
        threadId: shell.id,
        parentId: row.edge.sourceThreadId ?? props.threadId,
        title: shell.title || "Worker Thread",
        roleHint: row.edge.kind,
        status: mapThreadShellStatus({
          status: row.edge.status ?? threadAgentSessionStatus(shell, true).status,
        }),
      });
    }
    return out;
  }, [projection, props.environmentId, props.threadId, shells]);

  return (
    <SwarmBoardPanelView
      nodes={nodes}
      onOpenThread={props.onOpenThread}
      {...(props.onSpawnVerifier ? { onSpawnVerifier: props.onSpawnVerifier } : {})}
    />
  );
}
