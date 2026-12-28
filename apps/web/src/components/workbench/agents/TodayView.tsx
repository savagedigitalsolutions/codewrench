/* oxlint-disable shadcn/no-unknown-classes -- The Calm Inbox classes are defined in workbench.css. */
import {
  ThreadId,
  type AgentTaskItem,
  type DirectorBoard,
  type EnvironmentId,
} from "@t3tools/contracts";
import { ArrowUp, ChevronDown, ChevronRight, Layers, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DECISION_FILTERS,
  matchesDecisionFilter,
  type DecisionFilter,
  type OtherDecisionSource,
} from "@t3tools/shared/calmInbox";
import { boardHoldLabel, directorDigest, directorNotNowKey } from "@t3tools/shared/director2Board";
import { directorStatus, type StuckEntry } from "@t3tools/shared/directorStatus";

import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { AgentAvatar } from "../AgentAvatar";
import type { OpenTarget } from "../AgentTaskCard";
import { useWorkbenchStore } from "../workbenchStore";
import { agentName } from "../agentTasks.logic";
import { inboxRemove } from "../inboxStateStore";
import type { AgentProfile } from "../workbenchPreferences";
import { useNextDecision } from "./NextDecision";
import { CalmDecision } from "./CalmDecision";
import { OtherDecision } from "./OtherDecision";
import { calmText, titleCaseLabel, type CalmInbox } from "./calmInbox.logic";
import { SectionBoundary, SectionState } from "./SectionBoundary";
import { StatusSections } from "./StatusSections";
import { DepartmentNeeds } from "./TeamView";
import type { useDirectorCommand } from "./useDirector2";

function snoozedOtherTitle(source: OtherDecisionSource): string {
  switch (source.kind) {
    case "pr":
      return source.pr.title;
    case "externalInbox":
      return source.question.clientName
        ? `Team Inbox asks about ${source.question.clientName}`
        : source.question.question;
    case "approval":
      return source.approval.agentLabel;
    case "task":
      return source.task.title;
    case "voice":
      return source.ask.text;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest(
      '[data-wb-d2-bar], [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"]',
    ),
  );
}

export function TodayView({
  environmentId,
  board,
  boardLoading,
  boardError,
  onRetryBoard,
  inbox,
  nowMs,
  command,
  profiles,
  team,
  director,
  setupNeeded,
  otherWorking,
  ownThreadsWaiting,
  onShowOwnThreads,
  onShowSessions,
  onShowWork,
  onVoiceAskDone,
  callDirector,
  decisionLoading = false,
  decisionUnavailable = false,
  focusPendingCompanyReset = false,
  onAddOutcome,
  onAskDirector,
  onFinishSetup,
  onOpen,
}: {
  environmentId: EnvironmentId | null;
  board: DirectorBoard | null;
  boardLoading: boolean;
  boardError: string | null;
  onRetryBoard: () => void;
  inbox: CalmInbox;
  nowMs: number;
  command: ReturnType<typeof useDirectorCommand>;
  profiles: ReadonlyMap<string, AgentProfile>;
  team: ReadonlyArray<AgentProfile>;
  director: AgentProfile | null;
  setupNeeded: boolean;
  otherWorking: ReadonlyArray<AgentTaskItem>;
  ownThreadsWaiting: number;
  onShowOwnThreads: () => void;
  onShowSessions: () => void;
  /** Opens the Work view, filtered to one agent's work when an id is given. */
  onShowWork: (agentId?: string | null) => void;
  onVoiceAskDone: (sequence: number) => void;
  callDirector: ReactNode;
  decisionLoading?: boolean;
  decisionUnavailable?: boolean;
  focusPendingCompanyReset?: boolean;
  onAddOutcome: (text: string) => Promise<boolean>;
  onAskDirector?: (text: string) => Promise<boolean>;
  onFinishSetup: () => void;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
}) {
  const id = useId();
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [showHandling, setShowHandling] = useState(false);
  const [showLater, setShowLater] = useState(false);
  const [activeFilter, setActiveFilter] = useState<DecisionFilter>("all");
  const [showBatch, setShowBatch] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  const [dismissedDigestAt, setDismissedDigestAt] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [keyboardAction, setKeyboardAction] = useState<{
    readonly key: string;
    readonly nonce: number;
    readonly kind: "open" | "preview" | "snooze" | "choice";
    readonly choiceIndex?: number;
  } | null>(null);
  const keyboardNonceRef = useRef(0);
  const advanceIndexRef = useRef<number | null>(null);

  const focusedDecisionKey = useWorkbenchStore((s) => s.focusedDecisionKey);
  const focusedDecisionNonce = useWorkbenchStore((s) => s.focusedDecisionNonce);
  const clearFocusedDecision = useWorkbenchStore((s) => s.clearFocusedDecision);

  const laterOther = useMemo(
    () => (inbox.laterOther ?? []).filter((entry) => !entry.closed),
    [inbox.laterOther],
  );
  const laterTotal = inbox.later.length + laterOther.length;

  const filteredGroups = useMemo(
    () =>
      inbox.groups
        .map((group) => ({
          ...group,
          decisions: group.decisions.filter((entry) => matchesDecisionFilter(entry, activeFilter)),
        }))
        .filter((group) => group.decisions.length > 0),
    [inbox.groups, activeFilter],
  );
  const visibleDecisions = useMemo(
    () => filteredGroups.flatMap((group) => group.decisions),
    [filteredGroups],
  );
  useNextDecision(
    environmentId,
    visibleDecisions,
    boardLoading || decisionLoading,
    decisionUnavailable || !!boardError || focusPendingCompanyReset,
    ({ key }) => {
      setKeyboardAction({ key, nonce: ++keyboardNonceRef.current, kind: "preview" });
    },
  );
  // An action is a one-shot event. Filtering a row out and back in must never replay it.
  useEffect(() => {
    if (keyboardAction) setKeyboardAction(null);
  }, [keyboardAction]);

  const filterCounts = useMemo(() => {
    const counts: Record<DecisionFilter, number> = {
      all: inbox.decisions.length,
      urgent: 0,
      approvals: 0,
      prs: 0,
      questions: 0,
    };
    for (const entry of inbox.decisions) {
      if (matchesDecisionFilter(entry, "urgent")) counts.urgent += 1;
      if (matchesDecisionFilter(entry, "approvals")) counts.approvals += 1;
      if (matchesDecisionFilter(entry, "prs")) counts.prs += 1;
      if (matchesDecisionFilter(entry, "questions")) counts.questions += 1;
    }
    return counts;
  }, [inbox.decisions]);

  useEffect(() => {
    if (!focusedDecisionKey || boardLoading || !board || focusPendingCompanyReset) return;
    if (inbox.decisions.some((entry) => entry.key === focusedDecisionKey)) {
      if (
        activeFilter !== "all" &&
        !visibleDecisions.some((entry) => entry.key === focusedDecisionKey)
      ) {
        setActiveFilter("all");
      }
      setSelectedKey(focusedDecisionKey);
      return;
    }
    if (inbox.handling.some((item) => item.id === focusedDecisionKey)) {
      if (!showHandling) setShowHandling(true);
      return;
    }
    if (
      inbox.later.some((item) => item.id === focusedDecisionKey) ||
      laterOther.some((entry) => entry.key === focusedDecisionKey)
    ) {
      setShowLater(true);
      clearFocusedDecision();
      return;
    }
    const result = board.items.find((item) => item.id === focusedDecisionKey);
    if (result && (result.state === "done" || result.state === "cancelled")) {
      setSelectedJobId(result.id);
    } else {
      toastManager.add({
        type: "info",
        title: "This decision is unavailable. Check your access or refresh the Inbox.",
      });
    }
    clearFocusedDecision();
  }, [
    focusedDecisionKey,
    focusedDecisionNonce,
    board,
    boardLoading,
    focusPendingCompanyReset,
    inbox,
    laterOther,
    activeFilter,
    visibleDecisions,
    showHandling,
    clearFocusedDecision,
  ]);

  useEffect(() => {
    if (selectedKey && visibleDecisions.some((entry) => entry.key === selectedKey)) return;
    if (advanceIndexRef.current !== null && visibleDecisions.length > 0) {
      const nextIdx = Math.min(advanceIndexRef.current, visibleDecisions.length - 1);
      advanceIndexRef.current = null;
      setSelectedKey(visibleDecisions[nextIdx]?.key ?? null);
    } else if (selectedKey !== null) {
      setSelectedKey(visibleDecisions[0]?.key ?? null);
    }
  }, [visibleDecisions, selectedKey]);

  useEffect(() => {
    if (!environmentId || visibleDecisions.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (
        document.querySelector(
          '[data-wb-calm-overlay][data-open], [role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }
      const key = event.key;
      const currentIdx = selectedKey
        ? visibleDecisions.findIndex((entry) => entry.key === selectedKey)
        : -1;
      if (key === "j" || key === "ArrowDown") {
        event.preventDefault();
        const nextIdx = currentIdx < 0 ? 0 : Math.min(currentIdx + 1, visibleDecisions.length - 1);
        setSelectedKey(visibleDecisions[nextIdx]?.key ?? null);
        return;
      }
      if (key === "k" || key === "ArrowUp") {
        event.preventDefault();
        const prevIdx = currentIdx < 0 ? visibleDecisions.length - 1 : Math.max(currentIdx - 1, 0);
        setSelectedKey(visibleDecisions[prevIdx]?.key ?? null);
        return;
      }
      if (key >= "1" && key <= "4") {
        const target = visibleDecisions[currentIdx >= 0 ? currentIdx : 0];
        if (!target) return;
        event.preventDefault();
        setSelectedKey(target.key);
        keyboardNonceRef.current += 1;
        setKeyboardAction({
          key: target.key,
          nonce: keyboardNonceRef.current,
          kind: "choice",
          choiceIndex: Number(key) - 1,
        });
        return;
      }
      if (key === "s") {
        const target = visibleDecisions[currentIdx >= 0 ? currentIdx : 0];
        if (!target) return;
        event.preventDefault();
        setSelectedKey(target.key);
        keyboardNonceRef.current += 1;
        setKeyboardAction({
          key: target.key,
          nonce: keyboardNonceRef.current,
          kind: "snooze",
        });
        return;
      }
      if (key === "Enter" && selectedKey) {
        if (event.target instanceof HTMLElement && event.target.closest("button, a")) return;
        const target = visibleDecisions[currentIdx];
        if (!target) return;
        event.preventDefault();
        keyboardNonceRef.current += 1;
        setKeyboardAction({
          key: target.key,
          nonce: keyboardNonceRef.current,
          kind: "open",
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [environmentId, visibleDecisions, selectedKey]);

  const handleActionComplete = (actedKey: string) => {
    const idx = visibleDecisions.findIndex((entry) => entry.key === actedKey);
    if (idx < 0) return;
    advanceIndexRef.current = idx;
    const next = visibleDecisions[idx + 1] ?? visibleDecisions[idx - 1] ?? null;
    setSelectedKey(next?.key ?? null);
  };

  const digest = useMemo(() => (board ? directorDigest(board, nowMs) : null), [board, nowMs]);
  const showDigest = Boolean(digest && dismissedDigestAt !== digest.at);
  const waitingBoardItems = useMemo(
    () => visibleDecisions.flatMap((entry) => (entry.kind === "question" ? [entry.item] : [])),
    [visibleDecisions],
  );

  const status = useMemo(() => {
    if (!board) return null;
    // "Today" is the viewer's own day, from their local midnight.
    const dayStart = new Date(nowMs);
    dayStart.setHours(0, 0, 0, 0);
    const current = directorStatus(board, nowMs, dayStart.getTime());
    // Use the full inventory so changing a filter never sends a decision back to System Issues.
    const decisions = new Set(
      inbox.decisions.flatMap((entry) => ("item" in entry ? [entry.item.id] : [])),
    );
    for (const item of inbox.later) decisions.add(item.id);
    const outcomes = new Map(board.initiatives.map((outcome) => [outcome.id, outcome.title]));
    const pausedOutcomes = new Map<string, { title: string; jobs: StuckEntry[] }>();
    const stuck = current.stuck.filter((entry) => {
      const item = entry.item;
      if (decisions.has(item.id)) return false;
      if (
        item.state !== "queued" ||
        item.handlingReason ||
        item.holdReason !== "initiative_paused" ||
        !item.initiativeId
      )
        return true;
      const title = outcomes.get(item.initiativeId);
      if (!title) return true;
      const group = pausedOutcomes.get(item.initiativeId) ?? { title, jobs: [] as StuckEntry[] };
      group.jobs.push(entry);
      pausedOutcomes.set(item.initiativeId, group);
      return false;
    });
    return { ...current, stuck, pausedOutcomes };
  }, [board, nowMs, inbox.decisions, inbox.later]);
  // The agents' own tasks the board does not already own; a task paused for a usage limit is stuck.
  const extra = useMemo(() => {
    const owned = new Set(
      board?.items.flatMap((item) => (item.threadId ? [String(item.threadId)] : [])),
    );
    return otherWorking.filter((task) => !task.threadId || !owned.has(task.threadId));
  }, [board, otherWorking]);
  const count = inbox.decisions.length;
  const paused = extra.filter((task) => task.pausedForLimit).length;
  const running = (status?.working.length ?? 0) + extra.length - paused;
  const issues = (status?.stuck.length ?? 0) + (status?.pausedOutcomes.size ?? 0) + paused;
  const done = status?.finished.length ?? 0;
  const hold = board && boardHoldLabel(board);
  const agentNames = useMemo(
    () => new Map([...profiles].map(([key, profile]) => [key, agentName(profile.name)])),
    [profiles],
  );

  const openThread = (threadId: string, agentId: string | null) => {
    if (environmentId) onOpen({ environmentId, threadId: ThreadId.make(threadId) }, agentId);
  };
  const liveProps = {
    team,
    profiles,
    command,
    agentNames,
    onOpen: openThread,
    onWatch: (threadId: ThreadId) => {
      if (environmentId) useWorkbenchStore.getState().watchItem({ environmentId, threadId });
    },
  };
  return (
    <section className="calm-page" aria-labelledby={id}>
      <header>
        <h1 className="calm-heading" id={id}>
          Inbox
        </h1>
        {board && (
          <p className="calm-summary" aria-live="polite">
            {count === 0
              ? "Nothing needs you"
              : `${count} ${count === 1 ? "decision needs" : "decisions need"} you`}
            . {running} {running === 1 ? "job is" : "jobs are"} running. {issues}{" "}
            {issues === 1 ? "system issue" : "system issues"}. {done} finished today.
          </p>
        )}
      </header>
      <DirectorComposer
        ready={Boolean(director && board)}
        callDirector={callDirector}
        onSend={onAddOutcome}
        onAskDirector={onAskDirector}
      />
      {setupNeeded && (
        <Button variant="outline" size="sm" onClick={onFinishSetup}>
          Finish Setup
        </Button>
      )}
      {hold && (
        <p role="status" className="calm-summary">
          {hold}
        </p>
      )}
      {showDigest && digest && (
        <div className="calm-digest" data-wb-calm-digest="">
          <div className="calm-digest-head">
            <button
              type="button"
              className="calm-digest-toggle"
              aria-expanded={digestOpen}
              aria-controls={`${id}-digest-body`}
              onClick={() => setDigestOpen((open) => !open)}
            >
              {digestOpen ? (
                <ChevronDown size={15} aria-hidden />
              ) : (
                <ChevronRight size={15} aria-hidden />
              )}
              <strong>Daily Digest</strong>
              <span className="calm-digest-meta">
                {new Date(digest.at).toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                })}
                {digest.done.length > 0 ? ` · ${digest.done.length} Done` : ""}
                {digest.doing.length > 0 ? ` · ${digest.doing.length} in Progress` : ""}
              </span>
            </button>
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label="Dismiss Daily Digest"
              onClick={() => setDismissedDigestAt(digest.at)}
            >
              <X size={14} aria-hidden />
            </Button>
          </div>
          {digestOpen && (
            <div id={`${id}-digest-body`} className="calm-digest-body">
              <p>{calmText(digest.summary, "Daily summary ready.")}</p>
              {digest.dryRun && <p className="calm-digest-meta">Suggest mode snapshot.</p>}
              {digest.done.length > 0 && (
                <div>
                  <h3>Done</h3>
                  <ul>
                    {digest.done.map((line) => (
                      <li key={line}>{calmText(line, line)}</li>
                    ))}
                  </ul>
                </div>
              )}
              {digest.doing.length > 0 && (
                <div>
                  <h3>In Progress</h3>
                  <ul>
                    {digest.doing.map((line) => (
                      <li key={line}>{calmText(line, line)}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {!board && (
        <SectionState
          loading={boardLoading}
          error={boardError || !boardLoading ? "Check your connection and try again." : null}
          onRetry={onRetryBoard}
          what="the Director’s board"
        />
      )}
      <section className="calm-section" aria-labelledby={id + "-decide"}>
        <div className="calm-section-head">
          <h2 id={id + "-decide"}>Decide</h2>
          <span className="calm-count">{count}</span>
          {environmentId && board && waitingBoardItems.length >= 2 && (
            <Button
              variant="outline"
              size="sm"
              data-wb-calm-batch-toggle=""
              aria-expanded={showBatch}
              onClick={() => setShowBatch((open) => !open)}
            >
              <Layers size={14} aria-hidden />
              {showBatch ? "Hide Batch Answer" : "Batch Answer by Team"}
            </Button>
          )}
        </div>
        {environmentId && (count > 1 || activeFilter !== "all") && (
          <div className="calm-filter-bar" role="group" aria-label="Filter Decisions">
            {DECISION_FILTERS.map((filter) => {
              const filterCount = filterCounts[filter.id];
              const active = activeFilter === filter.id;
              return (
                <button
                  key={filter.id}
                  type="button"
                  className="calm-filter-chip"
                  data-active={active ? "true" : undefined}
                  aria-pressed={active}
                  onClick={() => setActiveFilter(filter.id)}
                >
                  <span>{filter.label}</span>
                  {filterCount > 0 && <span className="calm-filter-count">{filterCount}</span>}
                </button>
              );
            })}
            <span className="calm-kbd-hint" aria-hidden="true">
              j/k move · 1–4 answer · s snooze · Enter details
            </span>
          </div>
        )}
        {showBatch && environmentId && board && waitingBoardItems.length >= 2 && (
          <div className="calm-batch-panel" data-wb-calm-batch="">
            <DepartmentNeeds
              environmentId={environmentId}
              board={{ ...board, items: waitingBoardItems }}
              profiles={profiles}
              team={team}
              company={null}
              command={command}
              onOpen={onOpen}
            />
          </div>
        )}
        <SectionBoundary label="Decisions">
          {environmentId && count > 0 ? (
            filteredGroups.length > 0 ? (
              <div data-wb-calm-decide="">
                {filteredGroups.map((group) => (
                  <section
                    key={group.group}
                    className="calm-decide-group"
                    aria-labelledby={`${id}-decide-${group.group}`}
                  >
                    <h3 id={`${id}-decide-${group.group}`}>
                      {group.label}
                      <span className="calm-count">{group.decisions.length}</span>
                    </h3>
                    <ul aria-label={group.label} className="calm-list">
                      {group.decisions.map((entry) => {
                        const waiting = { at: entry.at, nowMs, stale: entry.stale };
                        const focused = focusedDecisionKey === entry.key;
                        const urgency = entry.urgencyLabel
                          ? { reason: entry.urgencyReason, label: entry.urgencyLabel }
                          : undefined;
                        const rowKeyboardAction =
                          keyboardAction?.key === entry.key ? keyboardAction : null;
                        return "item" in entry ? (
                          <CalmDecision
                            key={entry.key}
                            kind={entry.kind}
                            item={entry.item}
                            environmentId={environmentId}
                            waiting={waiting}
                            selected={selectedKey === entry.key}
                            onSelect={() => setSelectedKey(entry.key)}
                            onActionComplete={() => handleActionComplete(entry.key)}
                            keyboardAction={rowKeyboardAction}
                            {...(urgency ? { urgency } : {})}
                            {...(focused
                              ? {
                                  focusNonce: focusedDecisionNonce,
                                  onFocusConsumed: clearFocusedDecision,
                                }
                              : {})}
                            {...(entry.checkIns ? { checkIns: entry.checkIns } : {})}
                            {...liveProps}
                          />
                        ) : (
                          <OtherDecision
                            key={entry.key}
                            source={entry}
                            environmentId={environmentId}
                            profiles={profiles}
                            onOpen={onOpen}
                            onVoiceAskDone={onVoiceAskDone}
                            waiting={waiting}
                            selected={selectedKey === entry.key}
                            onSelect={() => setSelectedKey(entry.key)}
                            onActionComplete={() => handleActionComplete(entry.key)}
                            keyboardAction={rowKeyboardAction}
                            {...(urgency ? { urgency } : {})}
                            {...(focused
                              ? {
                                  focusNonce: focusedDecisionNonce,
                                  onFocusConsumed: clearFocusedDecision,
                                }
                              : {})}
                          />
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            ) : (
              <div className="calm-empty">
                <strong>No Matching Decisions</strong>
                <p>No waiting items match this filter right now.</p>
                <Button variant="outline" size="sm" onClick={() => setActiveFilter("all")}>
                  Show All
                </Button>
              </div>
            )
          ) : (
            board && (
              <div className="calm-empty">
                {director && <AgentAvatar agent={director} state="idle" size={48} />}
                <strong>Nothing Needs You</strong>
                <p>The Director will bring you the next real decision.</p>
              </div>
            )
          )}
        </SectionBoundary>
        {environmentId && inbox.handling.length > 0 && (
          <>
            <button
              className="calm-quiet"
              type="button"
              aria-expanded={showHandling}
              aria-controls={id + "-handling"}
              onClick={() => setShowHandling(!showHandling)}
            >
              {director && <AgentAvatar agent={director} state="working" size={26} />}
              <span>The Director Is Handling {inbox.handling.length} More Without You</span>
              <span>{showHandling ? "Hide" : "Show"}</span>
            </button>
            {showHandling && (
              <ul id={id + "-handling"} className="calm-list" aria-label="Handled by the Director">
                {inbox.handling.map((item) => (
                  <CalmDecision
                    key={item.id}
                    item={item}
                    kind="handling"
                    environmentId={environmentId}
                    {...(focusedDecisionKey === item.id
                      ? {
                          focusNonce: focusedDecisionNonce,
                          onFocusConsumed: clearFocusedDecision,
                        }
                      : {})}
                    {...liveProps}
                  />
                ))}
              </ul>
            )}
          </>
        )}
        {environmentId && laterTotal > 0 && (
          <details
            className="calm-later"
            open={showLater}
            onToggle={(event) => setShowLater(event.currentTarget.open)}
          >
            <summary>Put Off With Not Now ({laterTotal})</summary>
            <ul className="calm-list">
              {inbox.later.map((item) => (
                <li className="calm-row" key={item.id}>
                  <span className="calm-copy">
                    <strong>{titleCaseLabel(calmText(item.title, "Deferred Decision"))}</strong>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => inboxRemove(environmentId, "notNow", directorNotNowKey(item.id))}
                  >
                    Bring Back
                  </Button>
                </li>
              ))}
              {laterOther.map((entry) => (
                <li className="calm-row" key={entry.key}>
                  <span className="calm-copy">
                    <strong>
                      {titleCaseLabel(
                        calmText(snoozedOtherTitle(entry.source), "Deferred Decision"),
                      )}
                    </strong>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => inboxRemove(environmentId, "notNow", entry.notNowKey)}
                  >
                    Bring Back
                  </Button>
                </li>
              ))}
            </ul>
          </details>
        )}
        {ownThreadsWaiting > 0 && (
          <button type="button" className="calm-link" onClick={onShowOwnThreads}>
            Your Waiting Threads ({ownThreadsWaiting})
          </button>
        )}
        {!!board?.waitingOnYou?.deferred.length && (
          <details className="calm-later">
            <summary>Waiting for Room ({board.waitingOnYou.deferred.length})</summary>
            <ul>
              {board.waitingOnYou.deferred.map((finding) => (
                <li key={finding.source + finding.title}>
                  {titleCaseLabel(calmText(finding.title, "Queued Work"))}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <StatusSections
        selectedId={selectedJobId}
        setSelectedId={setSelectedJobId}
        key={environmentId}
        board={board}
        environmentId={environmentId}
        status={status}
        nowMs={nowMs}
        profiles={profiles}
        otherWorking={extra}
        onOpenThread={openThread}
        onShowSessions={onShowSessions}
        onShowWork={onShowWork}
      />
    </section>
  );
}

function DirectorComposer({
  ready,
  callDirector,
  onSend,
  onAskDirector,
}: {
  ready: boolean;
  callDirector: ReactNode;
  onSend: (text: string) => Promise<boolean>;
  onAskDirector?: ((text: string) => Promise<boolean>) | undefined;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const trimmed = text.trim();
  const [assign, setAssign] = useState(false);
  const pending = useRef(false);
  const chat = !assign && onAskDirector !== undefined;
  const submit = async () => {
    if (!ready || !trimmed || pending.current) return;
    pending.current = true;
    setSending(true);
    try {
      const send = chat ? onAskDirector : onSend;
      if (await send(trimmed)) {
        setText("");
        setAssign(false);
      }
    } finally {
      pending.current = false;
      setSending(false);
    }
  };
  const label = chat ? "Ask the Director" : "Describe the Work";
  return (
    <div data-wb-director-composer="">
      <form
        className="calm-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {onAskDirector && (
          <div className="calm-intent" role="group" aria-label="Message Type">
            <Button
              type="button"
              variant="ghost"
              disabled={sending}
              aria-pressed={chat}
              onClick={() => setAssign(false)}
            >
              Ask Director
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={sending}
              aria-pressed={!chat}
              onClick={() => setAssign(true)}
            >
              Assign Work
            </Button>
          </div>
        )}
        <textarea
          aria-label={label}
          placeholder={chat ? "What would you like to know?" : "What should the team accomplish?"}
          rows={2}
          disabled={!ready || sending}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div className="calm-submit">
          {callDirector}
          <Button type="submit" disabled={!ready || !trimmed || sending}>
            {chat ? "Send to Chat" : "Create Outcome"}
            <ArrowUp aria-hidden />
          </Button>
        </div>
      </form>
    </div>
  );
}
