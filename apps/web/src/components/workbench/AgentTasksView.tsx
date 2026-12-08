import type { AgentTaskItem, EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";
import { SERVER_UPDATE_NEEDED_MESSAGE } from "@t3tools/client-runtime/errors";
import { useMemo, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { AgentApprovalCards, useAgentApprovals } from "./AgentApprovalCards";
import { AgentTaskCard, type OpenTarget } from "./AgentTaskCard";
import { useAgentTaskActions, type HandledTask } from "./agentTaskActions";
import { useNotNow } from "./useNotNow";
import {
  TASK_SECTIONS,
  agentName,
  notNowKey,
  scopeAgentTasks,
  splitNotNow,
  withoutAccessItems,
  taskHeadline,
  type AgentTaskSections,
  type TaskSection,
} from "./agentTasks.logic";
import type { AgentProfile } from "./workbenchPreferences";

export type { OpenTarget } from "./AgentTaskCard";

const SECTION_EMPTY: Readonly<Record<TaskSection, string>> = {
  "needs-you": "Nothing needs you.",
  working: "No agent is working right now.",
  ready: "Finished work waits here until you mark it complete.",
  scheduled: "Nothing is scheduled.",
  completed: "Nothing completed yet.",
};

/** How long a card you acted on keeps showing its result. */
const HANDLED_SHOWN_MS = 10 * 60_000;

/** "This channel" or "All channels", shared by Tasks and Make. */
export function ScopeToggle({
  scopeName,
  allChannels,
  onChange,
}: {
  scopeName: string;
  allChannels: boolean;
  onChange: (allChannels: boolean) => void;
}) {
  return (
    <div data-wb-scope="" role="group" aria-label="Show work from">
      <button type="button" aria-pressed={!allChannels} onClick={() => onChange(false)}>
        {scopeName}
      </button>
      <button type="button" aria-pressed={allChannels} onClick={() => onChange(true)}>
        All Channels
      </button>
    </div>
  );
}

export function ViewState({
  ready,
  connected,
  error,
  onRetry,
  what,
  unsupported = false,
}: {
  ready: boolean;
  connected: boolean;
  error: string | null;
  onRetry: () => void;
  what: string;
  /** The server predates this view, so there is nothing to load or retry. */
  unsupported?: boolean;
}) {
  if (!connected)
    return <p data-wb-board-summary="">Connect to your agent workspace to see {what}.</p>;
  if (unsupported)
    return (
      <p data-wb-board-summary="" role="status" data-wb-server-update="">
        The CodeWrench server is too old to list {what}. {SERVER_UPDATE_NEEDED_MESSAGE}
      </p>
    );
  if (error)
    return (
      <div role="alert" data-wb-error="">
        Could not load {what}. {error}{" "}
        <button type="button" onClick={onRetry}>
          Try Again
        </button>
      </div>
    );
  if (!ready)
    return (
      <p data-wb-board-summary="" role="status">
        Loading {what}…
      </p>
    );
  return null;
}

/**
 * Everything the agents are doing, in five sections built by the server: what needs you first,
 * then what is working, what waits for your OK, what is scheduled and what is done. Each card
 * answers its task in place; Not now moves a card to the end of Needs you until you bring it back.
 */
export function AgentTasksView({
  environmentId,
  connected,
  error,
  unsupported = false,
  onRetry,
  sections: allSections,
  completedTotal,
  onShowMoreCompleted,
  agents,
  scopeAgent,
  allChannels,
  onScopeChange,
  onOpen,
  title = "Tasks",
  showScope = true,
  foldWhenIdle = false,
}: {
  environmentId: EnvironmentId | null;
  connected: boolean;
  error: string | null;
  /** The server predates the Tasks list. */
  unsupported?: boolean;
  onRetry: () => void;
  /** Null while the first list loads. */
  sections: AgentTaskSections | null;
  completedTotal: number;
  onShowMoreCompleted: () => void;
  agents: ReadonlyArray<WorkspaceAgent>;
  scopeAgent: AgentProfile | null;
  allChannels: boolean;
  onScopeChange: (allChannels: boolean) => void;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  /** The heading; Work shows these under "Other tasks". */
  title?: string;
  /** False where the view around it already picks whose work shows. */
  showScope?: boolean;
  /** With nothing open, show only the headline and Completed instead of four empty sections. */
  foldWhenIdle?: boolean;
}) {
  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  const scopeId = allChannels ? null : (scopeAgent?.id ?? null);
  const sections = useMemo(
    () => (allSections ? scopeAgentTasks(allSections, scopeId) : null),
    [allSections, scopeId],
  );
  const { keys: notNow, bringBack } = useNotNow(environmentId);
  const allHandled = useAgentTaskActions((state) => state.handled);
  const needs = useMemo(
    // Sign-in, spend and secret rows show once, as the approval cards above the list.
    () => splitNotNow(withoutAccessItems(sections?.["needs-you"] ?? []), notNow),
    [sections, notNow],
  );
  // Cards you just acted on keep their result in view, in the section where you acted, after the
  // work itself moves on.
  const handledBySection = useMemo(() => {
    const bySection = new Map<TaskSection, HandledTask[]>();
    for (const entry of allHandled) {
      const section = entry.item.section;
      const live = sections?.[section] ?? [];
      const stillHere =
        section === "needs-you"
          ? live.some((item) => notNowKey(item) === notNowKey(entry.item))
          : live.some((item) => item.key === entry.item.key);
      if (
        entry.environmentId !== environmentId ||
        stillHere ||
        (scopeId !== null && entry.item.agentId !== scopeId) ||
        nowMs - Date.parse(entry.at) >= HANDLED_SHOWN_MS
      )
        continue;
      bySection.set(section, [...(bySection.get(section) ?? []), entry]);
    }
    return bySection;
  }, [allHandled, sections, environmentId, scopeId, nowMs]);
  const handled = handledBySection.get("needs-you") ?? [];
  // Cards an agent raised for a key, a spend or a sign-in sit at the top of Needs you.
  const { approvals } = useAgentApprovals(environmentId, connected);
  const approvalsInScope = approvals.filter(
    (approval) => scopeId === null || approval.agentId === scopeId,
  ).length;
  const [laterOpen, setLaterOpen] = useState(false);
  const profiles = useMemo(
    () => new Map(agents.map((agent) => [agent.profile.id, agent.profile])),
    [agents],
  );
  const state = (
    <ViewState
      ready={sections !== null}
      connected={connected && environmentId !== null}
      error={error}
      unsupported={unsupported}
      onRetry={onRetry}
      what="tasks"
    />
  );
  const card = (item: AgentTaskItem, result?: string, putOff = false) =>
    environmentId && (
      <AgentTaskCard
        environmentId={environmentId}
        item={item}
        agent={item.agentId ? profiles.get(item.agentId) : undefined}
        nowMs={nowMs}
        result={result ?? null}
        isPutOff={putOff}
        onOpen={onOpen}
      />
    );
  // Live cards are keyed by what they ask, handled ones by when you acted, so a new question on
  // a task you just answered is a card of its own.
  const liveRow = (item: AgentTaskItem) => (
    <li key={item.section === "needs-you" ? notNowKey(item) : item.key}>{card(item)}</li>
  );
  const handledRows = (section: TaskSection) =>
    (handledBySection.get(section) ?? []).map((entry) => (
      <li key={`handled:${entry.at}:${notNowKey(entry.item)}`}>{card(entry.item, entry.result)}</li>
    ));
  // The server sends Completed a page at a time, newest first, across every channel.
  const moreCompleted = completedTotal > (allSections?.completed.length ?? 0);
  // In one channel only the loaded page can be counted; "+" says there may be more.
  const completedCount =
    scopeId === null
      ? String(completedTotal)
      : `${sections?.completed.length ?? 0}${moreCompleted ? "+" : ""}`;
  const idle =
    foldWhenIdle &&
    sections !== null &&
    approvalsInScope === 0 &&
    needs.shown.length === 0 &&
    needs.later.length === 0 &&
    (["needs-you", "working", "ready", "scheduled"] as const).every(
      (id) => sections[id].length === 0 && !handledBySection.has(id),
    );
  return (
    <section data-wb-tasks="" aria-label="Tasks">
      <header data-wb-view-heading="">
        <div>
          {title === "Tasks" ? <h2>{title}</h2> : <h3>{title}</h3>}
          {sections && <p aria-live="polite">{taskHeadline(sections)}</p>}
        </div>
        {scopeAgent && showScope && (
          <ScopeToggle
            scopeName={agentName(scopeAgent.name)}
            allChannels={allChannels}
            onChange={onScopeChange}
          />
        )}
      </header>
      {state}
      {sections &&
        !error &&
        connected &&
        TASK_SECTIONS.filter(({ id }) => !idle || (id === "completed" && completedTotal > 0)).map(
          ({ id, label }) => {
            const headingId = `wb-tasks-${id}`;
            if (id === "needs-you")
              return (
                <section key={id} data-wb-task-section={id} aria-labelledby={headingId}>
                  <h3 id={headingId}>
                    {label}{" "}
                    <span data-wb-task-count="">{needs.shown.length + approvalsInScope}</span>
                  </h3>
                  {environmentId && (
                    <AgentApprovalCards
                      environmentId={environmentId}
                      approvals={approvals}
                      agentId={scopeId}
                    />
                  )}
                  {needs.shown.length === 0 && handled.length === 0 ? (
                    approvalsInScope === 0 && <p data-wb-task-empty="">{SECTION_EMPTY[id]}</p>
                  ) : (
                    <ul data-wb-task-list="">
                      {needs.shown.map(liveRow)}
                      {handledRows("needs-you")}
                    </ul>
                  )}
                  {needs.later.length > 0 && (
                    <div data-wb-task-later="">
                      <button
                        type="button"
                        data-wb-link=""
                        aria-expanded={laterOpen}
                        onClick={() => setLaterOpen((open) => !open)}
                      >
                        {laterOpen ? "Hide" : "Show"} {needs.later.length} Put Off With Not Now
                      </button>
                      {laterOpen && (
                        <ul data-wb-task-list="">
                          {needs.later.map((item) => (
                            <li key={notNowKey(item)} data-wb-task-later-item="">
                              {card(item, undefined, true)}
                              <button
                                type="button"
                                data-wb-link=""
                                onClick={() => bringBack(notNowKey(item))}
                              >
                                Bring Back
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </section>
              );
            const tasks = sections[id];
            if (id === "completed")
              return (
                <details key={id} data-wb-task-section={id}>
                  <summary>
                    <h3 id={headingId}>
                      {label} <span data-wb-task-count="">{completedCount}</span>
                    </h3>
                  </summary>
                  {tasks.length === 0 && !moreCompleted && !handledBySection.has(id) ? (
                    <p data-wb-task-empty="">{SECTION_EMPTY[id]}</p>
                  ) : (
                    <>
                      <ul data-wb-task-list="">
                        {tasks.map(liveRow)}
                        {handledRows(id)}
                      </ul>
                      {moreCompleted && (
                        <button type="button" data-wb-link="" onClick={onShowMoreCompleted}>
                          Show Older
                        </button>
                      )}
                    </>
                  )}
                </details>
              );
            return (
              <section key={id} data-wb-task-section={id} aria-labelledby={headingId}>
                <h3 id={headingId}>
                  {label} <span data-wb-task-count="">{tasks.length}</span>
                </h3>
                {tasks.length === 0 && !handledBySection.has(id) ? (
                  <p data-wb-task-empty="">{SECTION_EMPTY[id]}</p>
                ) : (
                  <ul data-wb-task-list="">
                    {tasks.map(liveRow)}
                    {handledRows(id)}
                  </ul>
                )}
              </section>
            );
          },
        )}
    </section>
  );
}
