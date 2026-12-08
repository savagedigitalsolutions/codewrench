import {
  TASK_SECTIONS,
  taskHeadline,
  type TaskSection,
} from "@t3tools/client-runtime/operations/agent-tasks";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useCallback, useMemo, useState } from "react";
import { AppState, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { ActionButton } from "../settings/components/ActionButton";
import {
  AndroidSettingsEnvironmentFilter,
  SettingsEnvironmentFilterHeader,
} from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";
import { SecretAccessTaskCard } from "./SecretAccessTaskCard";
import { TaskCard } from "./TaskCard";
import { mergeEnvironmentTasks, taskRowKey, type TaskRow } from "./tasks.logic";
import { EnvironmentTasksSource } from "./EnvironmentTasksSource";
import {
  FIRST_COMPLETED_PAGE,
  environmentTasksOf,
  useEnvironmentTaskReports,
} from "./useEnvironmentTasks";

const SECTION_EMPTY: Readonly<Record<TaskSection, string>> = {
  "needs-you": "Nothing needs you.",
  working: "No agent is working right now.",
  ready: "Finished work waits here until you mark it complete.",
  scheduled: "Nothing is scheduled.",
  completed: "Nothing completed yet.",
};

/** The most Completed items the stream sends. */
const MAX_COMPLETED = 500;

/** How long a card you acted on keeps showing its result after the work moves on. */
const HANDLED_SHOWN_MS = 10 * 60_000;

interface Handled {
  readonly row: TaskRow;
  readonly result: string;
  readonly at: number;
}

/**
 * Everything the agents are doing, in the five sections the web Agents tab shows: what needs you
 * first, then what is working, what waits for your OK, what is scheduled and what is done. Each
 * card answers its task here, or opens the thread.
 */
export function TasksRouteScreen() {
  const { selectedTargets, availableTargets } = useSettingsEnvironmentFilter();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const [now, setNow] = useState(Date.now);
  useFocusEffect(
    useCallback(() => {
      const update = () => setNow(Date.now());
      update();
      const timer = setInterval(update, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") update();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, []),
  );
  const [completedLimit, setCompletedLimit] = useState(FIRST_COMPLETED_PAGE);
  const { reports, report } = useEnvironmentTaskReports();
  const merged = useMemo(
    () => mergeEnvironmentTasks(environmentTasksOf(selectedTargets, reports)),
    [reports, selectedTargets],
  );
  const [handled, setHandled] = useState<ReadonlyArray<Handled>>([]);
  const recordHandled = useCallback(
    (row: TaskRow, result: string) =>
      setHandled((current) => {
        const at = Date.now();
        return [
          ...current.filter(
            (entry) =>
              taskRowKey(entry.row) !== taskRowKey(row) && at - entry.at < HANDLED_SHOWN_MS,
          ),
          { row, result, at },
        ];
      }),
    [],
  );
  const openThread = useCallback(
    (environmentId: EnvironmentId, threadId: ThreadId) =>
      navigation.navigate("Thread", { environmentId, threadId }),
    [navigation],
  );
  const agentName = (row: TaskRow) =>
    row.item.agentId
      ? (reports[row.environmentId]?.agentNames.get(row.item.agentId) ?? null)
      : null;

  // Cards you just acted on keep their result where you acted, after the work itself moves on.
  // A task can move to another section under the same key (Stop sends a thread to Ready): there
  // it is new work with its own buttons, and the old card goes.
  const recentHandled = handled.filter((entry) => now - entry.at < HANDLED_SHOWN_MS);
  const liveAnywhere = new Map(
    TASK_SECTIONS.flatMap(({ id }) => merged.sections[id].map((row) => [taskRowKey(row), id])),
  );
  const rowsFor = (section: TaskSection) => {
    const here = recentHandled.filter((entry) => entry.row.item.section === section);
    const handledHere = new Map(here.map((entry) => [taskRowKey(entry.row), entry.result]));
    const gone = here.filter((entry) => !liveAnywhere.has(taskRowKey(entry.row)));
    return [
      ...merged.sections[section].map((row) => ({
        row,
        result: handledHere.get(taskRowKey(row)) ?? null,
      })),
      ...gone.map((entry) => ({ row: entry.row, result: entry.result })),
    ];
  };
  const moreCompleted =
    merged.completedTotal > merged.sections.completed.length && completedLimit < MAX_COMPLETED;
  const retry = () => {
    for (const target of selectedTargets) reports[target.environmentId]?.refresh();
  };

  return (
    <>
      {selectedTargets.map((target) => (
        <EnvironmentTasksSource
          key={target.environmentId}
          environmentId={target.environmentId}
          completedLimit={completedLimit}
          withAgentNames
          onChange={report}
        />
      ))}
      <SettingsEnvironmentFilterHeader />
      <SettingsScreen title="Tasks" trailing={<AndroidSettingsEnvironmentFilter />}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-5 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {selectedTargets.length === 0 ? (
            <Text accessibilityRole="alert" className="px-2 text-base text-foreground-muted">
              {availableTargets.length === 0
                ? "Connect to your agent workspace to see tasks."
                : "No environments match these filters. Change the filter above."}
            </Text>
          ) : (
            <>
              <Text
                accessibilityLiveRegion="polite"
                className="px-2 text-base font-t3-medium text-foreground"
              >
                {!merged.ready
                  ? "Loading tasks…"
                  : merged.loaded
                    ? taskHeadline(merged.sections)
                    : "Tasks could not be shown."}
              </Text>
              {merged.errors.map((entry) => (
                <View key={entry.environmentId} className="gap-2 rounded-2xl bg-grouped-card p-4">
                  <Text accessibilityRole="alert" className="text-base text-danger-foreground">
                    {selectedTargets.length > 1 ? `${entry.label}: ` : ""}
                    {entry.unsupported ? entry.error : `Could not load tasks. ${entry.error}`}
                  </Text>
                  {entry.unsupported ? null : <ActionButton label="Try Again" onPress={retry} />}
                </View>
              ))}
              {merged.ready && merged.loaded
                ? TASK_SECTIONS.map(({ id, label }) => {
                    const rows = rowsFor(id);
                    return (
                      <View key={id} className="gap-2">
                        <Text
                          accessibilityRole="header"
                          className="px-2 text-sm font-t3-medium text-foreground-muted"
                        >
                          {label} ·{" "}
                          {id === "completed" ? merged.completedTotal : merged.sections[id].length}
                        </Text>
                        {rows.length === 0 ? (
                          <Text className="px-2 text-sm text-foreground-muted">
                            {SECTION_EMPTY[id]}
                          </Text>
                        ) : (
                          <SettingsSection>
                            {rows.map(({ row, result }, index) => {
                              const cardKey = `${taskRowKey(row)}|${result ?? ""}`;
                              const cardProps = {
                                row,
                                first: index === 0,
                                now,
                                agentName: agentName(row),
                                result,
                                onHandled: (text: string) => recordHandled(row, text),
                                onOpen: openThread,
                              };
                              return row.item.access?.kind === "secret" ? (
                                <SecretAccessTaskCard key={cardKey} {...cardProps} />
                              ) : (
                                <TaskCard key={cardKey} {...cardProps} />
                              );
                            })}
                          </SettingsSection>
                        )}
                        {id === "completed" && moreCompleted ? (
                          <View className="flex-row px-2">
                            <ActionButton
                              label="Show Older"
                              onPress={() =>
                                setCompletedLimit((limit) =>
                                  Math.min(limit + FIRST_COMPLETED_PAGE, MAX_COMPLETED),
                                )
                              }
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })
                : null}
            </>
          )}
        </ScrollView>
      </SettingsScreen>
    </>
  );
}
