import {
  DIRECTOR_LANE_CONCURRENCY_MAX,
  type DirectorBoard,
  type DirectorItem,
  type DirectorLane,
  type EnvironmentId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import { Archive, ArchiveRestore, ArrowLeft, Crown, Plus } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { AgentAvatar } from "../AgentAvatar";
import type { OpenTarget } from "../AgentTaskCard";
import { agentName } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import { BoardCapacity } from "./BoardCapacity";
import { BoardSpending } from "./BoardSpending";
import { DirectorItemCard } from "./DirectorItemCard";
import {
  type AnswerChoice,
  type DepartmentGroup,
  batchChoices,
  batchKey,
  type OrgChart,
  NO_DEPARTMENT,
  agentNow,
  companiesOf,
  formatUsd,
  orgChart,
  itemsNeedingYou,
  needsByDepartment,
} from "./director2.logic";
import type { useDirectorCommand } from "./useDirector2";
import { formatModelSlugName } from "@t3tools/shared/model";
import { teamActivity, type TeamActivity, type TeamSignals } from "./teamActivity";

const groupKey = (group: DepartmentGroup<unknown>) => `${group.company ?? ""}:${group.department}`;
const groupTitle = (group: DepartmentGroup<unknown>, company: string | null) =>
  group.company && company === null ? `${group.company} · ${group.department}` : group.department;

/**
 * Team: the agents in use as an org chart (the Director on top, then each company's departments
 * and what each agent is doing now), the questions waiting on the owner by department, and the archived agents to restore. Choosing an
 * agent opens its page here (keys, tool access, its work limits), so the roster and an agent's
 * settings are one place.
 */
export function TeamView({
  environmentId,
  shownCompany,
  agents,
  archived,
  unusedCount,
  directorAgentId,
  board,
  profiles,
  team,
  command,
  threads,
  tasks,
  counts,
  checkIns,
  connected,
  directorCallLive,
  openAgentId,
  details,
  busy,
  onOpen,
  onOpenAgent,
  onCloseAgent,
  onNewAgent,
  onArchiveUnused,
  onRestore,
}: TeamSignals & {
  environmentId: EnvironmentId | null;
  shownCompany: string | null;
  agents: ReadonlyArray<WorkspaceAgent>;
  archived: ReadonlyArray<WorkspaceAgent>;
  unusedCount: number;
  directorAgentId: string | null;
  board: DirectorBoard | null;
  profiles: ReadonlyMap<string, AgentProfile & Pick<WorkspaceAgent["profile"], "org">>;
  /** Agents work can be handed to. */
  team: ReadonlyArray<AgentProfile>;
  command: ReturnType<typeof useDirectorCommand>;
  /** The agent whose page is open, or null for the roster. */
  openAgentId: string | null;
  /** The open agent's page. */
  details: ReactNode;
  busy: boolean;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  onOpenAgent: (agentId: string) => void;
  onCloseAgent: () => void;
  onNewAgent: () => void;
  onArchiveUnused: () => void;
  onRestore: (agent: WorkspaceAgent) => Promise<void>;
}) {
  const id = useId();
  const [restoring, setRestoring] = useState<string | null>(null);

  const companies = useMemo(() => companiesOf(agents.map((agent) => agent.profile)), [agents]);

  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  const chart = useMemo(
    () =>
      orgChart(
        agents.toSorted((a, b) => Number(b.profile.pinned) - Number(a.profile.pinned)),
        shownCompany,
        directorAgentId,
      ),
    [agents, directorAgentId, shownCompany],
  );
  if (openAgentId) {
    const model = profiles.get(openAgentId)?.modelSelection?.model;
    const current =
      board &&
      connected &&
      agentNow(board.items, openAgentId, model ? formatModelSlugName(model) : null, nowMs);
    return (
      <section data-wb-d2-team="" aria-label="Agent">
        <Button variant="ghost" size="sm" onClick={onCloseAgent} data-wb-d2-back="">
          <ArrowLeft size={14} aria-hidden />
          Team
        </Button>
        {current && (
          <p>{[current.title, current.model, current.step].filter(Boolean).join(" · ")}</p>
        )}
        {details}
      </section>
    );
  }
  const activity = teamActivity(
    board,
    { threads, tasks, counts, checkIns, connected, directorCallLive },
    nowMs,
  );
  const departmentsNamed = companies.length > 0;
  return (
    <section data-wb-d2-team="" aria-labelledby={`${id}-title`}>
      <header data-wb-view-heading="">
        <div>
          <h2 id={`${id}-title`}>Team</h2>
          <p>
            {agents.length} active {agents.length === 1 ? "agent" : "agents"}
            {archived.length > 0 ? ` · ${archived.length} archived` : ""}
          </p>
        </div>
        <div data-wb-d2-header-actions="">
          {unusedCount > 0 && (
            <Button variant="outline" size="sm" disabled={busy} onClick={onArchiveUnused}>
              <Archive size={14} aria-hidden />
              Archive Unused ({unusedCount})
            </Button>
          )}
          <Button size="sm" disabled={busy} onClick={onNewAgent}>
            <Plus size={14} aria-hidden />
            New Agent
          </Button>
        </div>
      </header>
      {board && (
        <details data-wb-d2-team-settings="">
          <summary>Capacity and Spending</summary>
          <div data-wb-d2-board-controls="">
            <BoardCapacity board={board} agents={agents} command={command} />
            <BoardSpending board={board} command={command} />
          </div>
        </details>
      )}
      {board && environmentId && departmentsNamed && (
        <DepartmentNeeds
          environmentId={environmentId}
          board={board}
          profiles={profiles}
          team={team}
          company={shownCompany}
          command={command}
          onOpen={onOpen}
        />
      )}
      {agents.length === 0 ? (
        <p data-wb-task-empty="">No active agents. Create one, or restore one below.</p>
      ) : (
        <OrgChartView
          chart={chart}
          departmentsNamed={departmentsNamed}
          directorAgentId={directorAgentId}
          activity={activity}
          onOpenAgent={onOpenAgent}
        />
      )}
      {archived.length > 0 && (
        <details data-wb-d2-archived="">
          <summary>
            <h3>Archived ({archived.length})</h3>
          </summary>
          <ul aria-label="Archived Agents">
            {archived.map((agent) => (
              <li key={agent.profile.id}>
                <AgentAvatar agent={agent.profile} size={28} />
                <span>{agentName(agent.profile.name)}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={restoring !== null}
                  onClick={async () => {
                    setRestoring(agent.profile.id);
                    await onRestore(agent);
                    setRestoring(null);
                  }}
                >
                  <ArchiveRestore size={14} aria-hidden />
                  {restoring === agent.profile.id ? "Restoring…" : "Restore"}
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * The org chart: the Director on top, then each company with its departments and their owners.
 * Companies sit side by side when there is room and stack into one list when there is not.
 */
function OrgChartView({
  chart,
  departmentsNamed,
  directorAgentId,
  activity,
  onOpenAgent,
}: {
  chart: OrgChart<WorkspaceAgent>;
  departmentsNamed: boolean;
  directorAgentId: string | null;
  activity: ReturnType<typeof teamActivity>;
  onOpenAgent: (id: string) => void;
}) {
  const id = useId();
  const member = (agent: WorkspaceAgent) => {
    const director = agent.profile.id === directorAgentId;
    return (
      <TeamMember
        agent={agent}
        director={director}
        activity={activity(agent.profile.id, director, agent.threadIds, agent.primaryThreadId)}
        onOpen={() => onOpenAgent(agent.profile.id)}
      />
    );
  };
  const roster = (members: ReadonlyArray<WorkspaceAgent>) => (
    <ul data-wb-d2-roster="">
      {members.map((agent) => (
        <li key={agent.profile.id}>{member(agent)}</li>
      ))}
    </ul>
  );
  if (!departmentsNamed)
    // No organisation file yet: one list, the Director first.
    return (
      <section data-wb-d2-department="" aria-label="Active Agents">
        {roster([
          ...(chart.director ? [chart.director] : []),
          ...chart.unplaced,
          ...chart.companies.flatMap((entry) => entry.departments.flatMap((d) => d.members)),
        ])}
      </section>
    );
  return (
    <div data-wb-d2-org="">
      {chart.director && (
        <section data-wb-d2-org-top="" aria-label="Director">
          {member(chart.director)}
        </section>
      )}
      {chart.companies.length > 0 && (
        <div data-wb-d2-org-companies="" data-wb-d2-org-linked={directorAgentId ? "" : undefined}>
          {chart.companies.map((entry, index) => (
            <section
              key={entry.company}
              data-wb-d2-org-company=""
              aria-labelledby={`${id}-company-${index}`}
            >
              <h3 id={`${id}-company-${index}`}>{entry.company}</h3>
              {entry.departments.map((group) => (
                <section
                  key={groupKey(group)}
                  data-wb-d2-department=""
                  aria-label={`${entry.company}: ${group.department}`}
                >
                  <h4>{group.department}</h4>
                  {roster(group.members)}
                </section>
              ))}
            </section>
          ))}
        </div>
      )}
      {chart.unplaced.length > 0 && (
        <section data-wb-d2-department="" aria-labelledby={`${id}-unplaced`}>
          <h3 id={`${id}-unplaced`}>{NO_DEPARTMENT}</h3>
          {roster(chart.unplaced)}
        </section>
      )}
    </div>
  );
}

function TeamMember({
  agent,
  director,
  activity,
  onOpen,
}: {
  agent: WorkspaceAgent;
  director: boolean;
  activity: TeamActivity;
  onOpen: () => void;
}) {
  const { status, active, notes, wake, lastCheckIn } = activity;
  const name = agentName(agent.profile.name);
  const role = director
    ? "Plans the work and hands it to your agents"
    : agent.profile.description.trim() || agent.profile.org?.department || "No role assigned";
  return (
    <button type="button" data-wb-d2-member="" data-wb-d2-member-state={status} onClick={onOpen}>
      <AgentAvatar agent={agent.profile} size={director ? 44 : 36} />
      <span data-wb-d2-member-body="">
        <strong>
          {name}
          {director && (
            <span data-wb-d2-director-badge="">
              <Crown size={12} aria-hidden />
              Director
            </span>
          )}
          <span data-wb-d2-member-status="">
            {status}
            {active.length > 1 ? ` · ${active.length} Active` : null}
          </span>
        </strong>
        <small>{role}</small>
        {active.map(({ key, title }) => (
          <span key={key} data-wb-d2-member-now="">
            {title}
          </span>
        ))}
        {notes.map((note) => (
          <span key={note} data-wb-d2-member-note="">
            {note}
          </span>
        ))}
        <small data-wb-d2-member-times="">
          <span>Next Wake · {wake}</span>
          <span>Last Check-In · {lastCheckIn}</span>
        </small>
        <span className="sr-only">Open Agent Details</span>
      </span>
    </button>
  );
}

/**
 * Needs You by department. Questions of the same kind can be ticked and answered once; the answer
 * is sent to each as its own `item.answer`, so every item records it the way a single answer does.
 */
export function DepartmentNeeds({
  environmentId,
  board,
  profiles,
  team,
  company,
  command,
  onOpen,
}: {
  environmentId: EnvironmentId;
  board: DirectorBoard;
  profiles: ReadonlyMap<string, AgentProfile & Pick<WorkspaceAgent["profile"], "org">>;
  team: ReadonlyArray<AgentProfile>;
  company: string | null;
  command: ReturnType<typeof useDirectorCommand>;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
}) {
  const id = useId();
  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  const groups = useMemo(
    () => needsByDepartment(itemsNeedingYou(board), profiles, company),
    [board, profiles, company],
  );
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const waiting = groups.flatMap((group) => group.members);
  // An answered or hidden question drops out of the selection on its own.
  const selected = waiting.filter((item) => picked.has(item.id));
  const selectedKey = selected[0] ? batchKey(selected[0]) : null;
  const choices = batchChoices(selected);
  const lanes = new Map(board.lanes.map((lane) => [lane.agentId, lane]));
  if (waiting.length === 0) return null;
  const toggle = (item: DirectorItem) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  const answerAll = async (choice: AnswerChoice) => {
    setSending(true);
    setResult(null);
    let answered = 0;
    for (const item of selected) {
      const sent = await command.run(
        {
          _tag: "item.answer",
          itemId: item.id,
          decision: choice.decision,
          ...(choice.note ? { note: choice.note } : {}),
        },
        { key: `answer-batch:${item.id}`, failure: `Could not answer "${item.title}"` },
      );
      if (sent) answered += 1;
    }
    setSending(false);
    setPicked(new Set());
    setResult(
      answered === selected.length
        ? `${choice.label}: sent to ${answered} ${answered === 1 ? "question" : "questions"}.`
        : `${choice.label}: sent to ${answered} of ${selected.length} questions.`,
    );
  };
  return (
    <section data-wb-task-section="needs-you" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>
        Needs You <span data-wb-task-count="">{waiting.length}</span>
      </h3>
      {selected.length === 1 && (
        <p data-wb-d2-batch-result="">
          Tick more questions of the same kind to answer them together.
        </p>
      )}
      {selected.length > 1 && (
        <div data-wb-d2-batch="" role="group" aria-label="Answer Together">
          <span>{selected.length} questions selected</span>
          {choices.map((choice) => (
            <Button
              key={choice.key}
              size="sm"
              variant={choice.decision === "cancel" ? "ghost" : "outline"}
              disabled={sending}
              onClick={() => void answerAll(choice)}
            >
              {choice.label}
            </Button>
          ))}
          <Button size="sm" variant="ghost" disabled={sending} onClick={() => setPicked(new Set())}>
            Clear
          </Button>
        </div>
      )}
      {(sending || result) && (
        <p role="status" data-wb-d2-batch-result="">
          {sending ? "Sending your answer…" : result}
        </p>
      )}
      {groups.map((group) => (
        <section key={groupKey(group)} data-wb-d2-department="">
          <h4>{groupTitle(group, company)}</h4>
          <ul data-wb-task-list="">
            {group.members.map((item) => {
              const compatible = selectedKey === null || batchKey(item) === selectedKey;
              return (
                <li key={item.id} data-wb-d2-batchable="">
                  <input
                    type="checkbox"
                    aria-label={`Select "${item.title}" to Answer Together`}
                    checked={picked.has(item.id)}
                    disabled={sending || (!compatible && !picked.has(item.id))}
                    onChange={() => toggle(item)}
                  />
                  <DirectorItemCard
                    environmentId={environmentId}
                    item={item}
                    profiles={profiles}
                    team={team}
                    lane={item.laneAgentId ? lanes.get(item.laneAgentId) : undefined}
                    nowMs={nowMs}
                    command={command}
                    onOpen={onOpen}
                  />
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </section>
  );
}

/**
 * An agent's limits as the Director's worker: how many things it works on at once, its daily
 * spending limit, and a pause. Saved one change at a time.
 */
export function LaneSettings({
  agentId,
  agentLabel,
  lane,
  command,
}: {
  agentId: string;
  /** The agent's name, for what each save says. */
  agentLabel: string;
  lane: DirectorLane | undefined;
  command: ReturnType<typeof useDirectorCommand>;
}) {
  const id = useId();
  const [cap, setCap] = useState(
    lane?.dailyCapUsd === null || !lane ? "" : String(lane.dailyCapUsd),
  );
  const key = `lane:${agentId}`;
  const busy = command.pending === key;
  const save = (
    patch: { maxConcurrent?: number; dailyCapUsd?: number | null; paused?: boolean },
    success: string,
  ) =>
    void command.run(
      { _tag: "lane.update", agentId, ...patch },
      { key, success, failure: "Could not save its limits" },
    );
  const capValue = cap.trim() === "" ? null : Number(cap);
  const capValid = capValue === null || (Number.isFinite(capValue) && capValue >= 0);
  return (
    <section data-wb-d2-lane-settings="" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Work From the Director</h3>
      <p>
        {lane
          ? `${formatUsd(lane.spentTodayUsd)} spent today.`
          : "The Director has not given this agent work yet."}
      </p>
      <div data-wb-d2-field="">
        <label htmlFor={`${id}-concurrent`}>Things at Once</label>
        <select
          id={`${id}-concurrent`}
          value={lane?.maxConcurrent ?? 1}
          disabled={busy}
          onChange={(event) =>
            save({ maxConcurrent: Number(event.target.value) }, `Saved ${agentLabel}'s limits`)
          }
        >
          {Array.from({ length: DIRECTOR_LANE_CONCURRENCY_MAX }, (_, index) => index + 1).map(
            (n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ),
          )}
        </select>
      </div>
      <form
        data-wb-d2-field=""
        onSubmit={(event) => {
          event.preventDefault();
          if (capValid)
            save(
              { dailyCapUsd: capValue },
              capValue === null
                ? `${agentLabel} has no daily limit now`
                : `${agentLabel}'s daily limit is saved`,
            );
        }}
      >
        <label htmlFor={`${id}-cap`}>Spending Limit per Day (US Dollars)</label>
        <span data-wb-d2-inline="">
          <Input
            id={`${id}-cap`}
            type="number"
            inputMode="decimal"
            min={0}
            placeholder="No limit"
            value={cap}
            aria-invalid={!capValid || undefined}
            onChange={(event) => setCap(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={busy || !capValid}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </span>
      </form>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() =>
          save(
            { paused: !lane?.paused },
            lane?.paused
              ? `${agentLabel} is taking work again`
              : `${agentLabel} is paused: it gets no new work`,
          )
        }
      >
        {lane?.paused ? "Resume This Agent" : "Pause This Agent"}
      </Button>
    </section>
  );
}
