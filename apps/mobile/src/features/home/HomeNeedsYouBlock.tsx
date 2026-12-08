import type { AgentTaskSection, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { SettingsSection } from "../settings/components/SettingsSection";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { SecretAccessTaskCard } from "../tasks/SecretAccessTaskCard";
import { TaskCard } from "../tasks/TaskCard";
import { mergeEnvironmentTasks, taskRowKey } from "../tasks/tasks.logic";
import { environmentTasksOf, useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { needsYouBlockRows } from "./home-needs-you";

/** Only Needs you is read here; an older server ignores this and sends every section. */
const NEEDS_YOU_ONLY: ReadonlyArray<AgentTaskSection> = ["needs-you"];
/** Cards shown on Home; the rest are one tap away in Tasks. */
const SHOWN = 3;

/**
 * "Needs you" at the top of Home: approvals, questions, sign-ins, spends, and saved-key requests
 * from every connected server, answerable in place with the same cards as Tasks. Renders nothing
 * when nothing waits.
 */
export function HomeNeedsYouBlock(props: {
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}) {
  const navigation = useNavigation();
  const { reports, report } = useEnvironmentTaskReports();
  const merged = useMemo(
    () => mergeEnvironmentTasks(environmentTasksOf(props.targets, reports)),
    [props.targets, reports],
  );
  // What you just did stays on its card until the server moves the item away.
  const [handled, setHandled] = useState<ReadonlyMap<string, string>>(new Map());
  const recordHandled = useCallback(
    (key: string, result: string) => setHandled((current) => new Map(current).set(key, result)),
    [],
  );
  const openThread = useCallback(
    (environmentId: EnvironmentId, threadId: ThreadId) =>
      navigation.navigate("Thread", { environmentId, threadId }),
    [navigation],
  );
  const rows = merged.sections["needs-you"];
  const { shown, more } = needsYouBlockRows(rows, SHOWN);
  // Each card's "5m ago"; a minute's precision is all it shows.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      {props.targets.map((target) => (
        <EnvironmentTasksSource
          key={target.environmentId}
          environmentId={target.environmentId}
          completedLimit={1}
          sections={NEEDS_YOU_ONLY}
          withAgentNames={false}
          onChange={report}
        />
      ))}
      {rows.length === 0 ? null : (
        <View className="mx-4 mb-2 mt-1 gap-2">
          <View className="flex-row items-center justify-between px-1">
            <Text accessibilityRole="header" className="text-sm font-t3-medium text-foreground">
              Needs you · {rows.length}
            </Text>
            {more > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`See all ${rows.length} that need you`}
                hitSlop={8}
                onPress={() => navigation.navigate("Tasks")}
              >
                <Text className="text-sm font-t3-medium text-primary-text">See All</Text>
              </Pressable>
            ) : null}
          </View>
          <SettingsSection>
            {shown.map((row, index) => {
              const key = taskRowKey(row);
              const cardProps = {
                row,
                first: index === 0,
                now,
                agentName: null,
                result: handled.get(key) ?? null,
                onHandled: (result: string) => recordHandled(key, result),
                onOpen: openThread,
              };
              return row.item.access?.kind === "secret" ? (
                <SecretAccessTaskCard key={key} {...cardProps} />
              ) : (
                <TaskCard key={key} {...cardProps} />
              );
            })}
          </SettingsSection>
        </View>
      )}
    </>
  );
}
