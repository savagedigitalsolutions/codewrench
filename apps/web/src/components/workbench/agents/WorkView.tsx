import type { DirectorBoard, DirectorInitiative, EnvironmentId } from "@t3tools/contracts";
import { Pause, Play, Plus, Target } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import type { OpenTarget } from "../AgentTaskCard";
import { agentName } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import { DirectorItemCard } from "./DirectorItemCard";
import { useSuggestionsAside } from "./useSuggestionsAside";
import { SectionBoundary, SectionState } from "./SectionBoundary";
import {
  boardHoldLabel,
  formatUsd,
  groupByInitiative,
  isSuggestion,
  itemWaitingOn,
  suggestionKey,
  type InitiativeGroup,
} from "./director2.logic";
import type { useDirectorCommand } from "./useDirector2";
import type { ThreadWaitingOnInput } from "@t3tools/shared/threadWaitingOn";

/**
 * Work: every outcome the Director owns with the work under it, then the agents' other tasks
 * (conversations, check-ins, schedules) in the familiar Tasks sections. One agent filter scopes
 * both. Replaces Tasks, the team board, check-ins and goals.
 */
export function WorkView({
  environmentId,
  board,
  boardLoading,
  boardError,
  onRetryBoard,
  command,
  profiles,
  team,
  agentFilter,
  onAgentFilter,
  onOpen,
  threads,
  tasks,
}: {
  environmentId: EnvironmentId | null;
  board: DirectorBoard | null;
  boardLoading: boolean;
  boardError: string | null;
  onRetryBoard: () => void;
  command: ReturnType<typeof useDirectorCommand>;
  profiles: ReadonlyMap<string, AgentProfile>;
  team: ReadonlyArray<AgentProfile>;
  /** Null shows everyone's work. */
  agentFilter: string | null;
  onAgentFilter: (agentId: string | null) => void;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  /** This environment's conversations by id, for what each piece of work is waiting on. */
  threads: ReadonlyMap<string, ThreadWaitingOnInput>;
  /** The agents' other tasks, already scoped to `agentFilter`. */
  tasks: ReactNode;
}) {
  const id = useId();
  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  const groups = useMemo(
    () => (board ? groupByInitiative(board, agentFilter) : []),
    [board, agentFilter],
  );
  const hold = board ? boardHoldLabel(board) : null;
  return (
    <section data-wb-d2-work="" aria-labelledby={`${id}-title`}>
      <header data-wb-view-heading="">
        <div>
          <h2 id={`${id}-title`}>Work</h2>
          <p>What the Director owns, and who is doing each part.</p>
        </div>
        <div data-wb-d2-filter="">
          <label htmlFor={`${id}-agent`}>Show work from</label>
          <select
            id={`${id}-agent`}
            value={agentFilter ?? ""}
            onChange={(event) => onAgentFilter(event.target.value || null)}
          >
            <option value="">Everyone</option>
            {team.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agentName(agent.name)}
              </option>
            ))}
          </select>
        </div>
      </header>
      {hold && (
        <p role="status" data-wb-d2-hold="">
          {hold}
        </p>
      )}
      <SectionBoundary label="Outcomes">
        <SectionState
          loading={boardLoading && !board}
          error={board ? null : boardError}
          onRetry={onRetryBoard}
          what="the Director's work"
        />
        {board && environmentId && (
          <>
            {agentFilter === null && <NewOutcome command={command} />}
            {groups.length === 0 ? (
              <p data-wb-task-empty="">
                {agentFilter === null
                  ? "The Director owns no outcomes yet. Add one above, or tell it what you want from Today."
                  : "This agent has no work from the Director."}
              </p>
            ) : (
              groups.map((group) => (
                <OutcomeSection
                  key={group.initiative?.id ?? "loose"}
                  group={group}
                  environmentId={environmentId}
                  board={board}
                  command={command}
                  profiles={profiles}
                  team={team}
                  nowMs={nowMs}
                  onOpen={onOpen}
                  threads={threads}
                />
              ))
            )}
          </>
        )}
      </SectionBoundary>
      <SectionBoundary label="Other tasks">{tasks}</SectionBoundary>
    </section>
  );
}

function NewOutcome({ command }: { command: ReturnType<typeof useDirectorCommand> }) {
  const id = useId();
  const [title, setTitle] = useState("");
  const saving = command.pending === "initiative-create";
  return (
    <form
      data-wb-d2-new-outcome=""
      onSubmit={async (event) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed) return;
        const done = await command.run(
          { _tag: "initiative.create", title: trimmed.slice(0, 200) },
          {
            key: "initiative-create",
            success: "Outcome added",
            failure: "Could not add the outcome",
          },
        );
        if (done) setTitle("");
      }}
    >
      <label htmlFor={`${id}-title`} className="sr-only">
        New outcome
      </label>
      <Input
        id={`${id}-title`}
        value={title}
        maxLength={200}
        placeholder="Add an outcome, for example: Clear the correspondence backlog"
        onChange={(event) => setTitle(event.target.value)}
      />
      <Button type="submit" size="sm" disabled={saving || title.trim().length === 0}>
        <Plus size={14} aria-hidden />
        {saving ? "Adding…" : "Add outcome"}
      </Button>
    </form>
  );
}

function OutcomeSection({
  group,
  environmentId,
  board,
  command,
  profiles,
  team,
  nowMs,
  onOpen,
  threads,
}: {
  group: InitiativeGroup;
  environmentId: EnvironmentId;
  board: DirectorBoard;
  command: ReturnType<typeof useDirectorCommand>;
  profiles: ReadonlyMap<string, AgentProfile>;
  team: ReadonlyArray<AgentProfile>;
  nowMs: number;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  threads: ReadonlyMap<string, ThreadWaitingOnInput>;
}) {
  const id = useId();
  const initiative = group.initiative;
  const lanes = new Map(board.lanes.map((lane) => [lane.agentId, lane]));
  const { aside, putAside, bringBack } = useSuggestionsAside(environmentId);
  return (
    <section data-wb-task-section="" data-wb-d2-outcome="" aria-labelledby={`${id}-title`}>
      <div data-wb-d2-outcome-head="">
        <Target size={16} aria-hidden />
        <h3 id={`${id}-title`}>{initiative ? initiative.title : "Not part of an outcome"}</h3>
        <span data-wb-task-count="">
          {group.open} open{group.done > 0 ? ` · ${group.done} done` : ""}
        </span>
        {initiative && <OutcomeMeta initiative={initiative} />}
        {initiative && <OutcomeToggle initiative={initiative} command={command} />}
      </div>
      {group.items.length === 0 ? (
        <p data-wb-task-empty="">
          {initiative?.status === "paused"
            ? "Paused. Resume it to let the Director plan it."
            : board.mode === "shadow"
              ? "The Director will suggest how to split this."
              : "The Director will break this into work for the team."}
        </p>
      ) : (
        <ul data-wb-task-list="">
          {group.items.map((item) => (
            <li key={item.id}>
              <DirectorItemCard
                environmentId={environmentId}
                item={item}
                profiles={profiles}
                team={team}
                lane={item.laneAgentId ? lanes.get(item.laneAgentId) : undefined}
                nowMs={nowMs}
                command={command}
                onOpen={onOpen}
                waitingOn={itemWaitingOn(item, item.threadId ? threads.get(item.threadId) : null, {
                  nowMs,
                })}
                suggestion={
                  isSuggestion(item, board)
                    ? {
                        aside: aside.has(suggestionKey(item)),
                        onNotNow: () => putAside(suggestionKey(item)),
                        onBringBack: () => bringBack(suggestionKey(item)),
                      }
                    : undefined
                }
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function OutcomeMeta({ initiative }: { initiative: DirectorInitiative }) {
  const parts = [
    initiative.status === "paused" ? "Paused" : initiative.status === "done" ? "Done" : null,
    initiative.priority === "urgent" || initiative.priority === "high"
      ? initiative.priority === "urgent"
        ? "Urgent"
        : "High priority"
      : null,
    initiative.budgetCapUsd !== null
      ? `${formatUsd(initiative.spentUsd)} of ${formatUsd(initiative.budgetCapUsd)} spent`
      : initiative.spentUsd > 0
        ? `${formatUsd(initiative.spentUsd)} spent`
        : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  return <small data-wb-d2-outcome-meta="">{parts.join(" · ")}</small>;
}

function OutcomeToggle({
  initiative,
  command,
}: {
  initiative: DirectorInitiative;
  command: ReturnType<typeof useDirectorCommand>;
}) {
  if (initiative.status !== "active" && initiative.status !== "paused") return null;
  const pausing = initiative.status === "active";
  const key = `initiative-status:${initiative.id}`;
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={command.pending === key}
      aria-label={`${pausing ? "Pause" : "Resume"} ${initiative.title}`}
      onClick={() =>
        void command.run(
          {
            _tag: "initiative.update",
            initiativeId: initiative.id,
            status: pausing ? "paused" : "active",
          },
          {
            key,
            success: pausing ? "Outcome paused" : "Outcome resumed",
            failure: pausing ? "Could not pause it" : "Could not resume it",
          },
        )
      }
    >
      {pausing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
      {command.pending === key ? "Saving…" : pausing ? "Pause" : "Resume"}
    </Button>
  );
}
