/* oxlint-disable shadcn/no-unknown-classes -- The Calm Inbox classes are defined in workbench.css and calm-decision.css. */
import {
  ThreadId,
  type AgentTaskItem,
  type DirectorBoard,
  type EnvironmentId,
} from "@t3tools/contracts";
import { decisionAge } from "@t3tools/shared/calmInbox";
import {
  firstLine,
  type DirectorStatus,
  type FinishedEntry,
  type StuckEntry,
  type WorkingEntry,
} from "@t3tools/shared/directorStatus";
import { Bot } from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";

import { Sheet, SheetPopup } from "../../ui/sheet";
import { JobDetails } from "./JobDetails";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { AgentAvatar } from "../AgentAvatar";
import { ItemWatchButton } from "../AgentWatch";
import { agentName } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import { calmText, titleCaseLabel } from "./calmInbox.logic";
import { groupByDepartment, type DepartmentGroup } from "./director2.logic";
import { SectionBoundary } from "./SectionBoundary";
import "./calm-decision.css";

/** One row in a status section, whichever list it came from. */
interface StatusRow {
  readonly key: string;
  /** The agent doing the work; null shows the Director. */
  readonly agentId: string | null;
  /** The agent whose department the row is filed under, when no agent owns it yet. */
  readonly groupAgentId: string | null;
  readonly title: string;
  readonly threadId: string | null;
  readonly at: string | null;
  readonly entry:
    | { readonly kind: "working"; readonly value: WorkingEntry }
    | { readonly kind: "task"; readonly value: AgentTaskItem }
    | { readonly kind: "finished"; readonly value: FinishedEntry }
    | { readonly kind: "stuck"; readonly value: StuckEntry }
    | { readonly kind: "task-limit"; readonly value: AgentTaskItem };
}

const stuckRow = (value: StuckEntry): StatusRow => ({
  key: value.item.id,
  agentId: value.agentId,
  groupAgentId: value.agentId ?? value.requestedBy,
  title: value.item.title,
  threadId: value.item.threadId,
  at: value.since,
  entry: { kind: "stuck", value },
});

const FINISHED_SHOWN = 5;

/**
 * The Director's status at a glance, by department: what each agent is working on and for how
 * long, what is stuck and why, and what finished today with its proof and pull request.
 */
export function StatusSections({
  selectedId,
  setSelectedId,
  board,
  environmentId,
  status,
  nowMs,
  profiles,
  otherWorking,
  onOpenThread,
  onShowSessions,
  onShowWork,
}: {
  selectedId: string | null;
  setSelectedId: (itemId: string | null) => void;
  board: DirectorBoard | null;
  environmentId: EnvironmentId | null;
  /**
   * Null while the board loads or when it failed; Today shows that state above, and Working On
   * still lists the agents' own tasks.
   */
  status:
    | (DirectorStatus & {
        pausedOutcomes: ReadonlyMap<string, { title: string; jobs: readonly StuckEntry[] }>;
      })
    | null;
  nowMs: number;
  profiles: ReadonlyMap<string, AgentProfile>;
  /** The agents' own running tasks that no board item owns. */
  otherWorking: ReadonlyArray<AgentTaskItem>;
  onOpenThread: (threadId: string, agentId: string | null) => void;
  onShowSessions: () => void;
  /** Opens the Work view, filtered to one agent's work when an id is given. */
  onShowWork: (agentId?: string | null) => void;
}) {
  const id = useId();
  const [showAllFinished, setShowAllFinished] = useState(false);
  const rows = useMemo(() => {
    const tasks = otherWorking;
    const working: StatusRow[] = [
      ...(status?.working ?? []).map((value): StatusRow => ({
        key: value.item.id,
        agentId: value.agentId,
        groupAgentId: value.agentId,
        title: value.item.title,
        threadId: value.item.threadId,
        at: value.since,
        entry: { kind: "working", value },
      })),
      ...tasks
        .filter((task) => !task.pausedForLimit)
        .map((value): StatusRow => ({
          key: value.key,
          agentId: value.agentId,
          groupAgentId: value.agentId,
          title: value.title,
          threadId: value.threadId,
          at: value.startedAt ?? value.updatedAt,
          entry: { kind: "task", value },
        })),
    ];
    const stuck: StatusRow[] = [
      ...(status?.stuck ?? []).map(stuckRow),
      ...tasks
        .filter((task) => task.pausedForLimit)
        .map((value): StatusRow => ({
          key: value.key,
          agentId: value.agentId,
          groupAgentId: value.agentId,
          title: value.title,
          threadId: value.threadId,
          at: value.updatedAt,
          entry: { kind: "task-limit", value },
        })),
    ];
    const finished = (status?.finished ?? []).map((value): StatusRow => ({
      key: value.item.id,
      agentId: value.agentId,
      groupAgentId: value.agentId,
      title: value.item.title,
      threadId: value.item.threadId,
      at: value.at,
      entry: { kind: "finished", value },
    }));
    return { working, stuck, finished };
  }, [status, otherWorking]);

  const loaded = status !== null;
  const finishedShown =
    showAllFinished || rows.finished.length <= FINISHED_SHOWN
      ? rows.finished
      : rows.finished.slice(0, FINISHED_SHOWN);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const viewItem = (itemId: string, button: HTMLButtonElement) => {
    trigger.current = button;
    setSelectedId(itemId);
  };
  const close = () => setSelectedId(null);
  const rowProps = { environmentId, profiles, nowMs, onOpenThread, onShowWork, viewItem };
  return (
    <>
      <Sheet
        open={selectedId !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <SheetPopup
          data-wb-calm-overlay="sheet"
          data-job-details=""
          finalFocus={() =>
            trigger.current?.isConnected
              ? trigger.current
              : document.getElementById(`${id}-working`)
          }
        >
          {selectedId !== null && (
            <JobDetails
              environmentId={environmentId}
              nowMs={nowMs}
              board={board}
              itemId={selectedId}
              profiles={profiles}
              onBack={close}
              onShowWork={(agentId) => {
                close();
                onShowWork(agentId);
              }}
              onOpenThread={(threadId, agentId) => {
                close();
                onOpenThread(threadId, agentId);
              }}
            />
          )}
        </SheetPopup>
      </Sheet>
      <StatusSection
        id={`${id}-working`}
        title="Working On"
        count={rows.working.length}
        action={
          <button type="button" className="calm-link" onClick={onShowSessions}>
            All Sessions
          </button>
        }
        empty={loaded ? "No agent is working on anything right now." : null}
        rows={rows.working}
        profiles={profiles}
        render={(row) => <StatusRowView key={row.key} row={row} {...rowProps} />}
      />
      {(loaded || rows.stuck.length > 0) && (
        <StatusSection
          id={`${id}-stuck`}
          title="System Issues"
          count={rows.stuck.length + (status?.pausedOutcomes.size ?? 0)}
          empty={status?.pausedOutcomes.size ? null : "No system issues."}
          extra={
            status &&
            Array.from(status.pausedOutcomes).map(([key, { title, jobs }]) => (
              <details key={key} className="calm-paused-outcome">
                <summary>
                  <strong>{titleCaseLabel(calmText(title, "Paused Outcome"))}</strong>
                  <span>
                    {" "}
                    · {jobs.length} {jobs.length === 1 ? "Job" : "Jobs"} Paused
                  </span>
                </summary>
                <ul className="calm-list">
                  {jobs.map((job) => (
                    <StatusRowView
                      key={job.item.id}
                      pausedOutcome
                      row={stuckRow(job)}
                      {...rowProps}
                    />
                  ))}
                </ul>
              </details>
            ))
          }
          rows={rows.stuck}
          profiles={profiles}
          render={(row) => <StatusRowView key={row.key} row={row} {...rowProps} />}
        />
      )}
      {loaded && (
        <StatusSection
          id={`${id}-finished`}
          title="Finished Today"
          count={rows.finished.length}
          action={
            rows.finished.length > FINISHED_SHOWN && (
              <button
                type="button"
                className="calm-link"
                aria-expanded={showAllFinished}
                onClick={() => setShowAllFinished(!showAllFinished)}
              >
                {showAllFinished ? "Show Less" : `Show All ${rows.finished.length}`}
              </button>
            )
          }
          empty="Nothing has finished today yet."
          rows={finishedShown}
          profiles={profiles}
          render={(row) => <StatusRowView key={row.key} row={row} {...rowProps} />}
        />
      )}
    </>
  );
}

function StatusSection({
  id,
  title,
  count,
  action,
  extra,
  empty,
  rows,
  profiles,
  render,
}: {
  id: string;
  title: string;
  count: number;
  action?: ReactNode;
  extra?: ReactNode;
  /** Null shows nothing when there are no rows, for a list that has not loaded. */
  empty: string | null;
  rows: ReadonlyArray<StatusRow>;
  profiles: ReadonlyMap<string, AgentProfile>;
  render: (row: StatusRow) => ReactNode;
}) {
  const groups = useMemo(() => departmentGroups(rows, profiles), [rows, profiles]);
  // With no organisation file every row is in one unnamed group; a header would only repeat it.
  const named = groups.some((group) => group.company !== null);
  return (
    <section className="calm-section" aria-labelledby={id}>
      <div className="calm-section-head">
        <h2 id={id} tabIndex={-1}>
          {title}
        </h2>
        <span className="calm-count">{count}</span>
        {action}
      </div>
      <SectionBoundary label={title}>
        {rows.length === 0 ? (
          empty !== null && <p className="calm-placeholder">{empty}</p>
        ) : (
          <div className="calm-status-groups">
            {groups.map((group, index) => {
              const label = group.company
                ? `${group.company} · ${group.department}`
                : group.department;
              const members = group.members.map((member) => member.row);
              return named ? (
                <section
                  key={`${group.company ?? ""}:${group.department}`}
                  className="calm-decide-group"
                  aria-labelledby={`${id}-group-${index}`}
                >
                  <h3 id={`${id}-group-${index}`}>
                    <span className="calm-group-name">{label}</span>
                    <span className="calm-count">{members.length}</span>
                  </h3>
                  <ul aria-label={label} className="calm-list">
                    {members.map(render)}
                  </ul>
                </section>
              ) : (
                <ul key="all" aria-label={title} className="calm-list">
                  {members.map(render)}
                </ul>
              );
            })}
          </div>
        )}
        {extra}
      </SectionBoundary>
    </section>
  );
}

function departmentGroups(
  rows: ReadonlyArray<StatusRow>,
  profiles: ReadonlyMap<string, AgentProfile>,
): ReadonlyArray<DepartmentGroup<{ profile: Pick<AgentProfile, "id" | "org">; row: StatusRow }>> {
  return groupByDepartment(
    rows.map((row) => {
      const profile = row.groupAgentId ? profiles.get(row.groupAgentId) : undefined;
      return { profile: profile ?? { id: row.key, org: undefined }, row };
    }),
    null,
  );
}

function StatusRowView({
  viewItem,
  pausedOutcome,
  row,
  environmentId,
  profiles,
  nowMs,
  onOpenThread,
  onShowWork,
}: {
  viewItem: (itemId: string, button: HTMLButtonElement) => void;
  pausedOutcome?: boolean;
  row: StatusRow;
  environmentId: EnvironmentId | null;
  profiles: ReadonlyMap<string, AgentProfile>;
  nowMs: number;
  onOpenThread: (threadId: string, agentId: string | null) => void;
  onShowWork: (agentId?: string | null) => void;
}) {
  const agent = row.agentId ? profiles.get(row.agentId) : undefined;
  const requester =
    row.entry.kind === "stuck" && row.entry.value.requestedBy
      ? profiles.get(row.entry.value.requestedBy)
      : undefined;
  const who = agent
    ? calmText(agentName(agent.name), "Agent")
    : requester
      ? `Requested by ${calmText(agentName(requester.name), "an Agent")}`
      : "Director";
  const model =
    row.entry.kind === "working"
      ? (row.entry.value.model ?? (calmText(agent?.modelSelection?.model, "") || null))
      : null;
  const fallback = row.entry.kind === "finished" ? "Finished Work" : "Work in Progress";
  const title = titleCaseLabel(calmText(row.title, fallback));
  const job = "item" in row.entry.value ? row.entry.value.item : null;
  const working = row.entry.kind === "working" || row.entry.kind === "task";
  const age = row.at ? decisionAge(row.at, nowMs) : null;
  const ageLabel = row.entry.kind === "finished" ? "Finished" : working ? "Working for" : "Updated";
  return (
    <li className="calm-row calm-status-row" data-status={row.entry.kind}>
      {agent ? (
        <AgentAvatar agent={agent} state={working ? "working" : "idle"} size={32} />
      ) : (
        <Bot size={32} aria-hidden />
      )}
      <span className="calm-copy">
        <strong>
          {row.threadId ? (
            <button
              type="button"
              className="calm-title-link"
              onClick={() => onOpenThread(row.threadId!, row.agentId)}
            >
              {title}
            </button>
          ) : (
            title
          )}
        </strong>
        {pausedOutcome ? <small>{who}</small> : <StatusDetail row={row} who={who} model={model} />}
      </span>
      <span className="calm-status-end">
        {age !== null && row.at && (
          <span className="calm-decision-age">
            <span className="sr-only">{`${ageLabel} `}</span>
            <time dateTime={row.at}>{working ? age : `${age} Ago`}</time>
          </span>
        )}
        {row.entry.kind === "working" && row.entry.value.overdue && (
          <Badge variant="warning" size="sm">
            Taking Longer Than Expected
          </Badge>
        )}
        {working && environmentId && row.threadId ? (
          <ItemWatchButton environmentId={environmentId} threadId={ThreadId.make(row.threadId)} />
        ) : null}
        {job ? (
          <Button
            size="sm"
            variant="outline"
            aria-label={`View Work for ${title}`}
            onClick={(event) => viewItem(job.id, event.currentTarget)}
          >
            View Work
          </Button>
        ) : row.entry.kind === "task" || (row.entry.kind === "task-limit" && !row.threadId) ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onShowWork(row.agentId ?? row.groupAgentId)}
          >
            View Work
          </Button>
        ) : null}
      </span>
    </li>
  );
}

function StatusDetail({ row, who, model }: { row: StatusRow; who: string; model: string | null }) {
  switch (row.entry.kind) {
    case "working":
      return <small>{[who, row.entry.value.step, model].filter(Boolean).join(" · ")}</small>;
    case "task":
      return (
        <small>{`${who} · ${calmText(firstLine(row.entry.value.detail, 120), "Working")}`}</small>
      );
    case "finished": {
      const pr = row.entry.value.pullRequestUrl;
      const number = pr?.match(/\/pull\/(\d+)/)?.[1];
      return (
        <small>
          {`${who} · ${row.entry.value.outcome}`}
          {pr && (
            <>
              {" · "}
              <a href={pr} target="_blank" rel="noreferrer">
                {number ? `Pull Request #${number}` : "Pull Request"}
              </a>
            </>
          )}
        </small>
      );
    }
    case "stuck":
      return (
        <small className="calm-status-reason">
          <span data-stuck={row.entry.value.kind}>{row.entry.value.label}</span>
          {` · ${who}: ${row.entry.value.reason}`}
        </small>
      );
    case "task-limit":
      return (
        <small className="calm-status-reason">
          <span data-stuck="usage_limit">Usage Limit Reached</span>
          {` · ${who}: Its account used up its allowance. It starts again when the limit resets.`}
        </small>
      );
  }
}
