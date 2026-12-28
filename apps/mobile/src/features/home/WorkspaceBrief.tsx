import { DirectorRecap } from "../voice/DirectorRecap";
import { TaskCard } from "../tasks/TaskCard";
import { mobileTaskActions, type TaskRow } from "../tasks/tasks.logic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AppText as Text } from "../../components/AppText";
import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { ageWords } from "../director/director.logic";
import { useNow } from "../director/useDirector";
import { useAccountSession } from "../cloud/AccountSessionProvider";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { EnvironmentInboxSync } from "../tasks/EnvironmentInboxSync";
import { mergeEnvironmentTasks, splitTaskRowsNotNow, taskRowKey } from "../tasks/tasks.logic";
import { useEnvironmentsNotNow } from "../tasks/useNotNow";
import { environmentTasksOf, useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { briefingPeriod, briefingGroups, activityMatches } from "./workspace-brief";
import type { HomeEnvironmentOption } from "./homeThreadList";
import { HomeNotificationsRow } from "../notifications/HomeNotificationsRow";
import { DirectorCountSource } from "../director/HomeDirectorRow";
import type { TodayCounts } from "../director/director.logic";

export function WorkspaceLink(props: {
  title: string;
  detail?: string | null;
  icon?: AppSymbolName;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-[44px] flex-row items-center gap-3 py-2.5 active:opacity-60"
    >
      {props.icon ? (
        <SymbolView name={props.icon} size={20} tintColorClassName="accent-icon" />
      ) : null}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground" numberOfLines={2}>
          {props.title}
        </Text>
        {props.detail ? (
          <Text className="text-sm text-foreground/75" numberOfLines={2}>
            {props.detail}
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={14} tintColorClassName="accent-chevron" />
    </Pressable>
  );
}

export function WorkspaceBrief(props: {
  targets: readonly HomeEnvironmentOption[];
  partial: boolean;
  activity: boolean;
  query: string;
  threads: readonly EnvironmentThreadShell[];
  onSelectThread: (thread: EnvironmentThreadShell) => void;
  onEnvironments: () => void;
  onBrief?: (prompt: string) => void;
  director?:
    | { environmentId: EnvironmentId; olderAfterDays?: number | undefined; label: string }
    | undefined;
  onCounts: (id: EnvironmentId, next: TodayCounts | null) => void;
  counts: TodayCounts | null;
  onActivity: () => void;
  onComplete: () => void;
}) {
  const navigation = useNavigation();
  const { identity } = useAccountSession();
  const now = useNow();
  const { reports, report } = useEnvironmentTaskReports();
  const [session] = useState(() => ({
    drafts: new Map<string, string>(),
    submitted: new Set<string>(),
  }));
  const [limit, setLimit] = useState(20);
  const { targets, activity, query, director } = props;
  const { notNowByEnvironment } = useEnvironmentsNotNow(
    targets.map((target) => target.environmentId),
  );
  const merged = useMemo(
    () => mergeEnvironmentTasks(environmentTasksOf(targets, reports)),
    [reports, targets],
  );
  const { sections } = merged;
  const previous = useRef<string | null>(null);
  const latest = sections.completed[0]?.item.completion?.completedAt ?? null;
  const { onComplete } = props;
  useEffect(() => {
    if (
      merged.ready &&
      !merged.errors.length &&
      latest &&
      previous.current &&
      latest > previous.current &&
      Math.abs(Date.now() - Date.parse(latest)) < 60000
    )
      onComplete();
    previous.current = merged.ready && !merged.errors.length ? latest : null;
  }, [latest, merged.ready, merged.errors, onComplete]);
  const needs = splitTaskRowsNotNow(sections["needs-you"], notNowByEnvironment).shown;
  const period = briefingPeriod(now, identity?.name);
  const groups = briefingGroups({ ...sections, "needs-you": needs }, now);
  if (activity) groups[4] = { label: "Completed", rows: sections.completed };
  const visible = groups
    .map((group) => ({
      ...group,
      rows: query.trim() ? group.rows.filter((row) => activityMatches(row, query)) : group.rows,
    }))
    .filter((group) => group.rows.length);
  const recent = useMemo(() => {
    const latest: EnvironmentThreadShell[] = [];
    if (activity) return latest;
    const connected = new Set(targets.map((target) => target.environmentId));
    for (const thread of props.threads) {
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.lineage.relationshipToParent === "subagent" ||
        !connected.has(thread.environmentId) ||
        isDirectorWorkerThread(thread.id) ||
        isDirectorPlannerThread(thread.id)
      )
        continue;
      let index = latest.length;
      while (index > 0 && latest[index - 1]!.updatedAt < thread.updatedAt) index--;
      if (index >= 3) continue;
      latest.splice(index, 0, thread);
      if (latest.length > 3) latest.pop();
    }
    return latest;
  }, [activity, props.threads, targets]);
  const tasks = () => navigation.navigate("Tasks");
  const offline = targets.length === 0;
  const directorDetail = props.counts
    ? [
        props.counts.needsYou === 1 ? "1 decision" : props.counts.needsYou + " decisions",
        props.counts.atWork + " in progress",
      ].join(" · ")
    : "View Decisions and Priorities";
  return (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="never"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{ paddingBottom: 28 }}
    >
      {targets.map((target) => (
        <EnvironmentInboxSync key={target.environmentId} environmentId={target.environmentId} />
      ))}
      {targets.map((target) => (
        <EnvironmentTasksSource
          key={target.environmentId}
          environmentId={target.environmentId}
          completedLimit={activity ? limit : 20}
          withAgentNames
          onChange={report}
        />
      ))}
      <View className="gap-1 px-5 pt-4">
        {!activity ? (
          <>
            <Text className="text-sm text-foreground-muted">
              {new Date(now).toLocaleDateString(undefined, {
                weekday: "long",
                month: "long",
                day: "numeric",
              })}
            </Text>
            <Text accessibilityRole="header" className="mb-2 text-3xl font-t3-bold text-foreground">
              {period.greeting}
            </Text>
          </>
        ) : null}
        {!activity ? <DirectorRecap targets={targets} /> : null}
        {offline || props.partial ? (
          <WorkspaceLink
            icon="desktopcomputer"
            title={offline ? "Reconnect an Environment" : "Some Environments Are Offline"}
            detail={
              offline
                ? "Saved conversations are available in Conversations."
                : "Showing connected environments only."
            }
            onPress={props.onEnvironments}
          />
        ) : null}
        {!activity && director ? (
          <View className="mb-2 gap-2 rounded-3xl bg-grouped-card px-4 pb-4 pt-1">
            <WorkspaceLink
              title="Director"
              detail={directorDetail}
              onPress={() => navigation.navigate("Director")}
            />
            {props.onBrief ? (
              <Pressable
                accessibilityRole="button"
                className="min-h-[44px] flex-row items-center justify-center gap-2 rounded-full bg-primary px-3 active:opacity-70"
                onPress={() => props.onBrief?.(period.prompt)}
              >
                <SymbolView name="mic" size={18} tintColorClassName="accent-primary-foreground" />
                <Text className="shrink text-center text-base font-t3-medium text-primary-foreground">
                  {period.label}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {!activity && !director && props.onBrief ? (
          <WorkspaceLink
            title={period.label}
            icon="mic"
            detail="Choose a Director"
            onPress={() => props.onBrief?.(period.prompt)}
          />
        ) : null}
        {director && !activity ? (
          <DirectorCountSource
            session={session}
            sharedTasks={
              targets.some((target) => target.environmentId === director.environmentId)
                ? (reports[director.environmentId] ?? null)
                : undefined
            }
            key={director.environmentId}
            environmentId={director.environmentId}
            olderAfterDays={director.olderAfterDays}
            onChange={props.onCounts}
          />
        ) : null}
        {merged.errors.map((error) => (
          <WorkspaceLink
            key={error.environmentId}
            icon="arrow.clockwise"
            title={error.label}
            detail={
              error.unsupported
                ? "Update this environment to see activity."
                : "Activity may be out of date. Tap to retry."
            }
            onPress={
              error.unsupported
                ? props.onEnvironments
                : () => reports[error.environmentId]?.refresh()
            }
          />
        ))}
        {!offline && !merged.ready ? (
          <Text className="py-3 text-foreground-muted">Updating activity…</Text>
        ) : null}
        {!offline && merged.ready && !merged.errors.length && !visible.length ? (
          <Text className="py-3 text-base text-foreground-muted">
            {query.trim() ? "No matching activity." : "No current activity to show."}
          </Text>
        ) : null}
        {visible.map(({ label, rows }) => (
          <View key={label} className="mt-3">
            <Pressable
              accessibilityRole="button"
              onPress={activity ? tasks : props.onActivity}
              className="min-h-11 flex-row items-center gap-2"
            >
              <Text className="shrink text-lg font-t3-bold text-foreground">{label}</Text>
              <Text className="text-base text-foreground-muted">
                {rows.length}
                {label === "Completed Today" && merged.completedTotal > sections.completed.length
                  ? "+"
                  : ""}
              </Text>
              <SymbolView name="chevron.right" size={14} tintColorClassName="accent-chevron" />
            </Pressable>
            {rows.slice(0, activity ? limit : 2).map((row) => {
              const { item, environmentId } = row;
              const id = item.threadId;
              const owner = item.agentId
                ? reports[environmentId]?.agentNames.get(item.agentId)
                : item.ownerLabel;
              const when = item.completion?.completedAt ?? item.updatedAt;
              const report = reports[environmentId];
              if (
                !item.access &&
                item.threadId &&
                item.request &&
                !report?.error &&
                report?.state &&
                mobileTaskActions(item).includes("answer")
              ) {
                return (
                  <HomeAnswer
                    key={JSON.stringify([taskRowKey(row), item.request.id])}
                    row={row}
                    owner={owner ?? null}
                    now={now}
                    refresh={report.refresh}
                  />
                );
              }
              if (item.completion || item.pullRequest) {
                return (
                  <WorkResult
                    key={taskRowKey(row)}
                    row={row}
                    meta={[owner, row.environmentLabel, when ? ageWords(when, now) : null]
                      .filter(Boolean)
                      .join(" · ")}
                  />
                );
              }
              return (
                <WorkspaceLink
                  key={taskRowKey(row)}
                  title={item.title}
                  detail={[owner, row.environmentLabel, when ? ageWords(when, now) : null]
                    .filter(Boolean)
                    .join(" · ")}
                  onPress={
                    id && !item.access && !item.checkInId
                      ? () =>
                          navigation.navigate("Thread", {
                            environmentId,
                            threadId: ThreadId.make(id),
                          })
                      : tasks
                  }
                />
              );
            })}
          </View>
        ))}
        {activity &&
        limit < 500 &&
        (merged.completedTotal > sections.completed.length ||
          visible.some((group) => group.rows.length > limit)) ? (
          <WorkspaceLink
            title="Show More Activity"
            onPress={() => setLimit((value) => Math.min(value + 40, 500))}
          />
        ) : null}
        {activity ? (
          <WorkspaceLink title="Manage Tasks" icon="list.number" onPress={tasks} />
        ) : null}
        {!activity && recent.length ? (
          <View className="mt-4">
            <Text className="mb-1 text-lg font-t3-bold text-foreground">Recent Conversations</Text>
            {recent.map((thread) => (
              <WorkspaceLink
                key={thread.environmentId + ":" + thread.id}
                title={thread.title}
                icon="text.bubble"
                onPress={() => props.onSelectThread(thread)}
              />
            ))}
          </View>
        ) : null}
      </View>
      {activity ? <HomeNotificationsRow /> : null}
    </ScrollView>
  );
}

function HomeAnswer({
  row,
  owner,
  now,
  refresh,
}: {
  row: TaskRow;
  owner: string | null;
  now: number;
  refresh: () => void;
}) {
  const navigation = useNavigation();
  const [result, setResult] = useState<string | null>(null);
  return (
    <View className="my-1 rounded-2xl border border-border bg-card">
      <TaskCard
        row={row}
        first
        now={now}
        agentName={owner}
        result={result}
        onHandled={(value) => {
          setResult(value);
          refresh();
        }}
        onOpen={(environmentId, threadId) =>
          navigation.navigate("Thread", { environmentId, threadId })
        }
      />
    </View>
  );
}

function WorkResult({ row, meta }: { row: TaskRow; meta: string }) {
  const { item, environmentId } = row;
  const navigation = useNavigation();
  const [failed, setFailed] = useState(false);
  const pr = item.pullRequest;
  const threadId = item.threadId;
  const report = item.detail?.trim();
  return (
    <View className="gap-1 border-b border-border py-2">
      <Text className="font-t3-medium text-base text-foreground">{item.title}</Text>
      {meta ? <Text className="text-sm text-foreground-muted">{meta}</Text> : null}
      {report && report !== item.title ? (
        <Text selectable numberOfLines={4} className="text-sm leading-5 text-foreground">
          {report}
        </Text>
      ) : !pr ? (
        <Text className="text-sm text-foreground-muted">No result summary attached.</Text>
      ) : null}
      {pr && /^https:\/\//i.test(pr.url) ? (
        <WorkspaceLink
          icon="arrow.triangle.pull"
          title={"Review PR #" + pr.number}
          detail={pr.title}
          onPress={async () => setFailed(!(await tryOpenExternalUrl(pr.url, "pull-request")))}
        />
      ) : null}
      {failed ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          Couldn’t open this pull request. Try again.
        </Text>
      ) : null}
      {threadId ? (
        <WorkspaceLink
          title="Open Conversation"
          icon="text.bubble"
          onPress={() =>
            navigation.navigate("Thread", { environmentId, threadId: ThreadId.make(threadId) })
          }
        />
      ) : item.completion?.kind === "director" ? (
        <WorkspaceLink
          title="View Director Work"
          onPress={() => navigation.navigate("Director", { environmentId })}
        />
      ) : null}
    </View>
  );
}
