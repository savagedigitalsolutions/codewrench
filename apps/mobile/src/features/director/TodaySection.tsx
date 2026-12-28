import type {
  AgentTaskItem,
  DirectorEvent,
  DirectorItem,
  DirectorBoard,
  EnvironmentId,
  WorkspaceAgent,
} from "@t3tools/contracts";
import {
  DECISION_FILTERS,
  calmInbox,
  calmText,
  matchesDecisionFilter,
  titleCaseLabel,
  triageNeeds,
  type DecisionFilter,
  type OtherDecisionSource,
} from "@t3tools/shared/calmInbox";
import {
  type AnswerChoice,
  type DirectorCompany,
  batchChoices,
  batchKey,
  boardHoldLabel,
  directorDigest,
  directorNotNowKey,
  formatUsd,
  itemsNeedingYou,
  needsByDepartment,
  voiceAsks,
} from "@t3tools/shared/director2Board";
import { directorStatus, type StuckEntry } from "@t3tools/shared/directorStatus";
import { Children, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

import { GlassSurface } from "../../components/GlassSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { CalmBoardRow, type DecisionSession } from "./CalmBoardRow";
import { CalmOtherDecision } from "./CalmOtherDecision";
import { CalmButton, CalmRow } from "./CalmRow";
import type { DirectorCommandRunner, useDirectorDeviceState } from "./useDirector";
import { useTodayTasks } from "./useTodayTasks";
import { otherDecisionHiddenKey, otherDecisionKey } from "./otherDecision.logic";
import { todayActivity } from "./director.logic";

export interface SectionProps {
  readonly environmentId: EnvironmentId;
  readonly board: DirectorBoard;
  readonly command: DirectorCommandRunner;
  readonly agents: ReadonlyMap<string, WorkspaceAgent>;
  readonly names: ReadonlyMap<string, string>;
  readonly nowMs: number;
  readonly device: ReturnType<typeof useDirectorDeviceState>;
  readonly company: DirectorCompany;
  readonly onWatch: (threadId: string) => void;
  readonly onOpen: (threadId: string) => void;
}

const todayTaskSections = ["needs-you", "working"] as const;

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

export function TodaySection(
  props: SectionProps & {
    composer: ReactNode;
    olderAfterDays?: number | undefined;
    focusDecisionKey?: string | null | undefined;
    focusNonce?: number | undefined;
    session: DecisionSession;
    retryBoard: () => void;
    onFocusConsumed?: (() => void) | undefined;
  },
) {
  const { board, nowMs, device, command } = props;
  const { themeAppearance } = useAppearancePreferences();
  const dark = themeAppearance === "dark";
  const { reports, report } = useEnvironmentTaskReports();
  const tasksReport = reports[props.environmentId];
  const companyAgents = props.company === "All" ? null : props.agents;
  const source = useTodayTasks(
    props.environmentId,
    tasksReport?.state?.sections["needs-you"],
    companyAgents,
  );
  const inbox = useMemo(
    () =>
      calmInbox({
        board,
        nowMs,
        notNow: device.notNowEntries,
        aside: device.aside,
        approvals: source.approvals,
        tasks: triageNeeds(source.tasks, nowMs, props.olderAfterDays).decide,
        voice: voiceAsks(board.recentEvents, device.voiceDone, nowMs),
        foldCheckIns: true,
      }),
    [
      board,
      nowMs,
      device.notNowEntries,
      device.aside,
      device.voiceDone,
      source.approvals,
      source.tasks,
      props.olderAfterDays,
    ],
  );
  const [showLater, setShowLater] = useState(false);
  const [activeFilter, setActiveFilter] = useState<DecisionFilter>("all");
  const [showBatch, setShowBatch] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  const [dismissedDigestAt, setDismissedDigestAt] = useState<string | null>(null);

  const later = [
    ...inbox.later.map((item) => ({ key: directorNotNowKey(item.id), title: item.title })),
    ...inbox.laterOther.map((entry) => ({
      key: entry.notNowKey,
      title: snoozedOtherTitle(entry.source),
    })),
  ];
  const decisions = inbox.decisions;
  const visibleDecisions = useMemo(
    () => decisions.filter((entry) => matchesDecisionFilter(entry, activeFilter)),
    [decisions, activeFilter],
  );
  const filterCounts = useMemo(() => {
    const counts: Record<DecisionFilter, number> = {
      all: decisions.length,
      urgent: 0,
      approvals: 0,
      prs: 0,
      questions: 0,
    };
    for (const entry of decisions) {
      if (matchesDecisionFilter(entry, "urgent")) counts.urgent += 1;
      if (matchesDecisionFilter(entry, "approvals")) counts.approvals += 1;
      if (matchesDecisionFilter(entry, "prs")) counts.prs += 1;
      if (matchesDecisionFilter(entry, "questions")) counts.questions += 1;
    }
    return counts;
  }, [decisions]);

  const {
    running,
    done,
    later: hiddenActivity,
  } = todayActivity(board, nowMs, device.notNowEntries);
  later.push(...hiddenActivity);
  const owned = new Set<string | null>(board.items.map((item) => item.threadId));
  const extraWorkingAll = (tasksReport?.state?.sections.working ?? []).filter((task) => {
    if (
      (task.threadId && owned.has(task.threadId)) ||
      (companyAgents && !companyAgents.has(task.agentId ?? ""))
    )
      return false;
    const hidden = otherDecisionHiddenKey({ kind: "task", task }, device.notNowEntries, nowMs);
    if (hidden) later.push({ key: hidden, title: task.title });
    return !hidden;
  });
  const pausedTasks = extraWorkingAll.filter((task) => task.pausedForLimit);
  const extra = extraWorkingAll.filter((task) => !task.pausedForLimit);

  const status = useMemo(() => {
    const dayStart = new Date(nowMs);
    dayStart.setHours(0, 0, 0, 0);
    return directorStatus(board, nowMs, dayStart.getTime());
  }, [board, nowMs]);
  const stuckCount = status.stuck.length + pausedTasks.length;

  const digest = useMemo(() => directorDigest(board, nowMs), [board, nowMs]);
  const showDigest = Boolean(digest && dismissedDigestAt !== digest.at);
  const waitingBoardItems = useMemo(() => itemsNeedingYou(board), [board]);

  const byItem = useMemo(() => {
    const rows = new Map<string, DirectorEvent[]>();
    for (const event of board.recentEvents) {
      if (!event.itemId) continue;
      const events = rows.get(event.itemId);
      if (events) events.push(event);
      else rows.set(event.itemId, [event]);
    }
    return rows;
  }, [board.recentEvents]);
  const focusKey = props.focusDecisionKey ?? null;
  const focusNonce = props.focusNonce;
  const focusedDecideIndex = focusKey ? decisions.findIndex((entry) => entry.key === focusKey) : -1;
  const focusedRunningIndex = focusKey ? running.findIndex((item) => item.id === focusKey) : -1;
  const focusedDoneIndex = focusKey ? done.findIndex((item) => item.id === focusKey) : -1;
  const result =
    focusKey && focusedDoneIndex < 0
      ? board.items.find(
          (item) => item.id === focusKey && (item.state === "done" || item.state === "cancelled"),
        )
      : undefined;
  const focusedInLater = focusKey
    ? inbox.later.some((item) => item.id === focusKey) ||
      inbox.laterOther.some((entry) => entry.key === focusKey) ||
      later.some((entry) => entry.key === directorNotNowKey(focusKey))
    : false;
  useEffect(() => {
    if (!focusKey || result || focusedDoneIndex >= 0) return;
    if (focusedDecideIndex >= 0) {
      if (activeFilter !== "all" && !visibleDecisions.some((entry) => entry.key === focusKey)) {
        setActiveFilter("all");
      }
      return;
    }
    if (focusedRunningIndex >= 0) return;
    if (focusedInLater) {
      setShowLater(true);
      props.onFocusConsumed?.();
      return;
    }
  }, [
    focusKey,
    result,
    focusedDoneIndex,
    focusedDecideIndex,
    focusedRunningIndex,
    focusedInLater,
    activeFilter,
    visibleDecisions,
    props.onFocusConsumed,
  ]);
  const hold = boardHoldLabel(board);
  const count = decisions.length;
  const jobs = running.length + extra.length;
  const showSpend = board.spentTodayUsd > 0 || (board.limits.dailyBudgetUsd ?? 0) > 0;
  const boardRow = (
    item: DirectorItem,
    kind: Parameters<typeof CalmBoardRow>[0]["kind"],
    extraRowProps?: {
      readonly checkIns?: ReadonlyArray<AgentTaskItem> | undefined;
      readonly urgencyLabel?: string | null | undefined;
      readonly urgencyReason?: Parameters<typeof CalmBoardRow>[0]["urgencyReason"];
    },
  ) => (
    <CalmBoardRow
      key={
        kind === "question"
          ? JSON.stringify([item.id, item.revision, item.question, item.questionChoices])
          : item.id
      }
      {...props}
      focusNonce={focusKey === item.id ? focusNonce : undefined}
      onFocusConsumed={focusKey === item.id ? props.onFocusConsumed : undefined}
      kind={kind}
      item={item}
      events={byItem.get(item.id) ?? []}
      checkIns={extraRowProps?.checkIns}
      urgencyLabel={extraRowProps?.urgencyLabel}
      urgencyReason={extraRowProps?.urgencyReason}
    />
  );
  return (
    <>
      <EnvironmentTasksSource
        environmentId={props.environmentId}
        sections={todayTaskSections}
        completedLimit={1}
        withAgentNames={false}
        onChange={report}
      />
      {result ? (
        <CalmBoardRow
          key={result.id}
          {...props}
          item={result}
          kind="done"
          events={byItem.get(result.id) ?? []}
          focusNonce={undefined}
          onSheetClose={props.onFocusConsumed}
        />
      ) : focusKey &&
        focusedDecideIndex < 0 &&
        focusedRunningIndex < 0 &&
        focusedDoneIndex < 0 &&
        !focusedInLater ? (
        <View className="gap-1 px-1">
          <Text accessibilityRole="alert" className="text-base text-foreground">
            This decision is unavailable. Check your connection and access, then refresh.
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <CalmButton
              label="Refresh"
              primary
              onPress={() => {
                props.retryBoard();
                tasksReport?.refresh();
                source.refresh();
              }}
            />
            <CalmButton label="Dismiss" onPress={() => props.onFocusConsumed?.()} />
          </View>
        </View>
      ) : null}
      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="min-w-0 flex-1">
          <Text accessibilityRole="header" className="text-3xl font-bold text-foreground">
            Today
          </Text>
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {count
              ? count + (count === 1 ? " decision needs you." : " decisions need you.")
              : "Nothing needs you."}{" "}
            {jobs} running.
            {showSpend ? ` Spent today: ${formatUsd(board.spentTodayUsd)}.` : ""}
          </Text>
        </View>
        <CalmButton
          label={board.paused ? "Resume" : "Pause All"}
          disabled={command.pending !== null}
          onPress={() =>
            void command.run(
              { _tag: board.paused ? "resume" : "pause" },
              {
                key: "board-pause",
                success: board.paused ? "The Director is back on." : "The Director is paused.",
                failure: "Could not change the Director",
              },
            )
          }
        />
      </View>
      {props.composer}
      {hold || board.mode === "shadow" ? (
        <Text className="px-1 text-sm text-foreground-muted">
          {hold ?? "Suggest mode. Choose Do It to start proposed work."}
        </Text>
      ) : null}
      {showDigest && digest && (
        <GlassSurface
          chrome="none"
          tintColor={dark ? "#244e8540" : "#96c7ff38"}
          fallbackColor={dark ? "#172738ed" : "#eff6ffed"}
          style={{ borderRadius: 16 }}
        >
          <View className="gap-2 px-3.5 py-2.5">
            <View className="flex-row items-center justify-between gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={digestOpen ? "Collapse Daily Digest" : "Expand Daily Digest"}
                onPress={() => setDigestOpen((open) => !open)}
                className="min-h-10 min-w-0 flex-1 justify-center"
              >
                <Text className="text-sm font-semibold text-foreground">
                  Daily Digest
                  {digest.done.length > 0 ? ` · ${digest.done.length} done` : ""}
                  {digest.doing.length > 0 ? ` · ${digest.doing.length} in progress` : ""}
                </Text>
              </Pressable>
              <CalmButton
                label="Dismiss"
                accessibilityLabel="Dismiss Daily Digest"
                onPress={() => setDismissedDigestAt(digest.at)}
              />
            </View>
            {digestOpen && (
              <View className="gap-2 border-t border-border pt-2">
                <Text className="text-sm text-foreground">
                  {calmText(digest.summary, "Daily summary ready.")}
                </Text>
                {digest.dryRun && (
                  <Text className="text-xs text-foreground-muted">Suggest mode snapshot.</Text>
                )}
                {digest.done.length > 0 && (
                  <View className="gap-1">
                    <Text className="text-xs font-semibold text-foreground-muted">Done</Text>
                    {digest.done.map((line) => (
                      <Text key={line} className="text-sm text-foreground">
                        • {calmText(line, line)}
                      </Text>
                    ))}
                  </View>
                )}
                {digest.doing.length > 0 && (
                  <View className="gap-1">
                    <Text className="text-xs font-semibold text-foreground-muted">In Progress</Text>
                    {digest.doing.map((line) => (
                      <Text key={line} className="text-sm text-foreground">
                        • {calmText(line, line)}
                      </Text>
                    ))}
                  </View>
                )}
              </View>
            )}
          </View>
        </GlassSurface>
      )}
      {count > 1 && (
        <View className="flex-row flex-wrap items-center gap-1.5 px-1">
          {DECISION_FILTERS.map((filter) => {
            const active = activeFilter === filter.id;
            const filterCount = filterCounts[filter.id];
            return (
              <Pressable
                key={filter.id}
                accessibilityRole="button"
                accessibilityLabel={`Filter: ${filter.label}`}
                accessibilityState={{ selected: active }}
                onPress={() => setActiveFilter(filter.id)}
                className="rounded-full border px-3 py-1"
                style={{
                  borderColor: active ? (dark ? "#ffffff" : "#111827") : "rgba(120,120,128,0.3)",
                  backgroundColor: active ? (dark ? "#ffffff" : "#111827") : "transparent",
                }}
              >
                <Text
                  className="text-xs font-semibold"
                  style={{
                    color: active ? (dark ? "#111827" : "#ffffff") : undefined,
                  }}
                >
                  {filter.label}
                  {filterCount > 0 ? ` ${filterCount}` : ""}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
      {waitingBoardItems.length >= 2 && (
        <View className="gap-2">
          <CalmButton
            label={showBatch ? "Hide Batch Answer" : "Batch Answer by Team"}
            onPress={() => setShowBatch((open) => !open)}
          />
          {showBatch && (
            <MobileDepartmentBatch
              items={waitingBoardItems}
              agents={props.agents}
              company={props.company === "All" ? null : props.company}
              command={command}
              dark={dark}
            />
          )}
        </View>
      )}
      <CalmSection
        label="Decide"
        count={visibleDecisions.length}
        empty={
          activeFilter !== "all" && count > 0
            ? "No waiting items match this filter."
            : "Nothing needs your decision."
        }
        forceExpand={focusedDecideIndex >= 5}
      >
        {visibleDecisions.map((entry) =>
          "item" in entry ? (
            boardRow(entry.item, entry.kind, {
              checkIns: entry.checkIns,
              urgencyLabel: entry.urgencyLabel,
              urgencyReason: entry.urgencyReason,
            })
          ) : (
            <CalmOtherDecision
              key={entry.key}
              {...props}
              source={entry}
              urgencyLabel={entry.urgencyLabel}
              urgencyReason={entry.urgencyReason}
              focusNonce={focusKey === entry.key ? focusNonce : undefined}
              onFocusConsumed={focusKey === entry.key ? props.onFocusConsumed : undefined}
            />
          ),
        )}
      </CalmSection>
      {activeFilter !== "all" && visibleDecisions.length === 0 && count > 0 && (
        <CalmButton label="Show All Decisions" onPress={() => setActiveFilter("all")} />
      )}
      {tasksReport?.error || source.error ? (
        <View>
          <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
            Some agent requests could not be loaded.
          </Text>
          <CalmButton
            label="Try Again"
            onPress={() => {
              tasksReport?.refresh();
              source.refresh();
            }}
          />
        </View>
      ) : null}
      {later.length > 0 && (
        <View className="gap-1">
          <CalmButton
            label={(showLater ? "Hide" : "Show") + " Put-Aside Items (" + later.length + ")"}
            onPress={() => setShowLater(!showLater)}
          />
          {showLater &&
            later.map((entry) => (
              <View key={entry.key} className="flex-row items-center gap-2 px-2">
                <Text className="min-w-0 flex-1 text-sm text-foreground">
                  {titleCaseLabel(calmText(entry.title, "Deferred Item"))}
                </Text>
                <CalmButton label="Bring Back" onPress={() => device.removeNotNow(entry.key)} />
              </View>
            ))}
        </View>
      )}
      {stuckCount > 0 && (
        <CalmSection label="Stuck and Why" count={stuckCount} empty="Nothing is stuck.">
          {status.stuck.map((stuck) => (
            <StuckRow key={stuck.item.id} stuck={stuck} {...props} />
          ))}
          {pausedTasks.map((task) => (
            <CalmRow
              key={task.key}
              title={titleCaseLabel(calmText(task.title, "Paused Work"))}
              ask="Paused at usage limit."
              agent={props.agents.get(task.agentId ?? "")}
              primaryLabel={task.threadId ? "Open" : "Details"}
              onPrimary={task.threadId ? () => props.onOpen(task.threadId!) : undefined}
            />
          ))}
        </CalmSection>
      )}
      <CalmSection
        label="Running"
        count={jobs}
        empty="No jobs are running."
        forceExpand={focusedRunningIndex >= 5}
      >
        {running.map((item) => boardRow(item, item.handlingReason ? "handling" : "running"))}
        {extra.map((task) => (
          <WorkingTask key={task.key} task={task} {...props} />
        ))}
      </CalmSection>
      <CalmSection
        forceExpand={focusedDoneIndex >= 5}
        label="Done Today"
        count={done.length}
        empty="No jobs have finished today."
      >
        {done.map((item) => boardRow(item, "done"))}
      </CalmSection>
    </>
  );
}

function StuckRow(props: SectionProps & { stuck: StuckEntry }) {
  const { stuck } = props;
  const threadId = stuck.item.threadId;
  return (
    <CalmRow
      title={titleCaseLabel(calmText(stuck.item.title, "Stuck Work"))}
      ask={calmText(`${stuck.label} · ${stuck.reason}`, stuck.label)}
      agent={props.agents.get(stuck.item.laneAgentId ?? stuck.item.requestedByAgentId ?? "")}
      primaryLabel={threadId ? "Open" : "Details"}
      onPrimary={threadId ? () => props.onOpen(threadId) : undefined}
    />
  );
}

function MobileDepartmentBatch(props: {
  items: ReadonlyArray<DirectorItem>;
  agents: ReadonlyMap<string, WorkspaceAgent>;
  company: string | null;
  command: DirectorCommandRunner;
  dark: boolean;
}) {
  const profiles = useMemo(() => {
    const map = new Map<string, WorkspaceAgent["profile"]>();
    for (const [id, agent] of props.agents) map.set(id, agent.profile);
    return map;
  }, [props.agents]);
  const groups = useMemo(
    () => needsByDepartment(props.items, profiles, props.company),
    [props.items, profiles, props.company],
  );
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const waiting = groups.flatMap((group) => group.members);
  const selected = waiting.filter((item) => picked.has(item.id));
  const selectedKey = selected[0] ? batchKey(selected[0]) : null;
  const choices = batchChoices(selected);

  const toggle = (item: DirectorItem) => {
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  };

  const answerAll = async (choice: AnswerChoice) => {
    setSending(true);
    setResult(null);
    let answered = 0;
    for (const item of selected) {
      const sent = await props.command.run(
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
    <GlassSurface
      chrome="none"
      tintColor={props.dark ? "#244e8540" : "#96c7ff38"}
      fallbackColor={props.dark ? "#172738ed" : "#eff6ffed"}
      style={{ borderRadius: 16 }}
    >
      <View className="gap-2.5 px-3.5 py-3">
        {result && <Text className="text-xs font-medium text-foreground-muted">{result}</Text>}
        {selected.length === 1 && (
          <Text className="text-xs text-foreground-muted">
            Select more questions of the same kind to answer together.
          </Text>
        )}
        {selected.length > 1 && (
          <View className="gap-1.5 rounded-xl bg-subtle p-2.5">
            <Text className="text-xs font-semibold text-foreground">
              {selected.length} questions selected
            </Text>
            <View className="flex-row flex-wrap gap-1.5">
              {choices.map((choice) => (
                <CalmButton
                  key={choice.key}
                  label={choice.label}
                  primary={choice.decision !== "cancel"}
                  disabled={sending}
                  onPress={() => void answerAll(choice)}
                />
              ))}
              <CalmButton label="Clear" disabled={sending} onPress={() => setPicked(new Set())} />
            </View>
          </View>
        )}
        {groups.map((group) => (
          <View key={`${group.company ?? ""}:${group.department}`} className="gap-1">
            <Text className="text-xs font-semibold text-foreground-muted">
              {group.company ? `${group.company} · ${group.department}` : group.department} (
              {group.members.length})
            </Text>
            {group.members.map((item) => {
              const checked = picked.has(item.id);
              const compatible = selectedKey === null || batchKey(item) === selectedKey;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="checkbox"
                  accessibilityLabel={`Select ${item.title}`}
                  accessibilityState={{ checked, disabled: !compatible || sending }}
                  disabled={!compatible || sending}
                  onPress={() => toggle(item)}
                  className="flex-row items-center gap-2 rounded-lg px-2 py-1.5"
                  style={{ opacity: compatible ? 1 : 0.45 }}
                >
                  <Text className="text-sm font-semibold text-foreground">
                    {checked ? "[x]" : "[ ]"}
                  </Text>
                  <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={2}>
                    {titleCaseLabel(calmText(item.title, "Question"))}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </GlassSurface>
  );
}

function WorkingTask(props: SectionProps & { task: AgentTaskItem }) {
  const { task, device } = props;
  const key = otherDecisionKey({ kind: "task", task });
  const open = task.threadId ? () => props.onOpen(task.threadId!) : undefined;
  return (
    <CalmRow
      title={titleCaseLabel(calmText(task.title, "Work in Progress"))}
      ask={calmText(task.detail, "The agent is working.")}
      agent={props.agents.get(task.agentId ?? "")}
      primaryLabel={open ? "Open" : "Details"}
      onPrimary={open}
      onNotNow={() => device.setNotNow(key)}
      onCloseItem={() => device.setNotNow("closed:" + key)}
      technical={task.detail}
      history={task.startedAt ? ["Started " + new Date(task.startedAt).toLocaleString()] : []}
    />
  );
}

function CalmSection(props: {
  label: string;
  count: number;
  empty: string;
  forceExpand?: boolean;
  children: ReactNode;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const [expanded, setExpanded] = useState(Boolean(props.forceExpand));
  useEffect(() => {
    if (props.forceExpand) setExpanded(true);
  }, [props.forceExpand]);
  const previewLimit = 5;
  const dark = themeAppearance === "dark";
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2 px-1">
        <Text accessibilityRole="header" className="text-xl font-semibold text-foreground">
          {props.label}
        </Text>
        <Text className="text-sm text-foreground-muted">{props.count}</Text>
      </View>
      {props.count > 0 ? (
        <GlassSurface
          chrome="none"
          tintColor={dark ? "#244e8540" : "#96c7ff38"}
          fallbackColor={dark ? "#172738ed" : "#eff6ffed"}
          style={{ borderRadius: 20 }}
        >
          {expanded ? props.children : Children.toArray(props.children).slice(0, previewLimit)}
          {props.count > previewLimit && (
            <CalmButton
              label={expanded ? "Show Less" : `Show All (${props.count})`}
              onPress={() => setExpanded(!expanded)}
            />
          )}
        </GlassSurface>
      ) : (
        <Text className="px-1 text-sm text-foreground-muted">{props.empty}</Text>
      )}
    </View>
  );
}
