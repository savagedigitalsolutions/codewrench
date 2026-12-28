import { SERVER_UPDATE_NEEDED_MESSAGE } from "@t3tools/client-runtime/errors";
import { taskHeadline } from "@t3tools/client-runtime/operations/agent-tasks";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { SettingsSection } from "../settings/components/SettingsSection";
import { EnvironmentInboxSync } from "./EnvironmentInboxSync";
import { EnvironmentTasksSource } from "./EnvironmentTasksSource";
import { mergeEnvironmentTasks, splitTaskRowsNotNow } from "./tasks.logic";
import {
  FIRST_COMPLETED_PAGE,
  environmentTasksOf,
  useEnvironmentTaskReports,
} from "./useEnvironmentTasks";
import { useEnvironmentsNotNow } from "./useNotNow";

/**
 * A row on the agents screen that opens Tasks, with the same headline the web Agents tab shows:
 * "5 things in progress and 2 that need you".
 */
export function AgentTasksLink(props: {
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}) {
  const navigation = useNavigation();
  const { reports, report } = useEnvironmentTaskReports();
  const targetIds = useMemo(
    () => props.targets.map((target) => target.environmentId),
    [props.targets],
  );
  const { notNowByEnvironment } = useEnvironmentsNotNow(targetIds);
  const merged = useMemo(
    () => mergeEnvironmentTasks(environmentTasksOf(props.targets, reports)),
    [props.targets, reports],
  );
  const activeSections = useMemo(
    () => ({
      ...merged.sections,
      "needs-you": splitTaskRowsNotNow(merged.sections["needs-you"], notNowByEnvironment).shown,
    }),
    [merged.sections, notNowByEnvironment],
  );
  const needsYou = activeSections["needs-you"].length;
  const value = !merged.ready
    ? "Loading\u2026"
    : merged.loaded
      ? taskHeadline(activeSections)
      : merged.errors.every((entry) => entry.unsupported)
        ? SERVER_UPDATE_NEEDED_MESSAGE
        : "Could not load tasks.";
  return (
    <>
      {props.targets.map((target) => (
        <EnvironmentInboxSync
          key={`inbox:${target.environmentId}`}
          environmentId={target.environmentId}
        />
      ))}
      {props.targets.map((target) => (
        <EnvironmentTasksSource
          key={target.environmentId}
          environmentId={target.environmentId}
          completedLimit={FIRST_COMPLETED_PAGE}
          withAgentNames={false}
          onChange={report}
        />
      ))}
      <SettingsSection>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Tasks, ${value}`}
          className="min-h-14 flex-row items-center gap-4 p-4 active:opacity-70"
          onPress={() => navigation.navigate("Tasks")}
        >
          <SymbolView
            name="list.number"
            size={22}
            tintColorClassName="accent-icon"
            type="monochrome"
            weight="regular"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-lg text-foreground">Tasks</Text>
            <Text
              className={
                needsYou > 0
                  ? "text-sm font-t3-medium text-primary-text"
                  : "text-sm text-foreground-muted"
              }
              numberOfLines={2}
            >
              {value}
            </Text>
          </View>
          <SymbolView
            name="chevron.right"
            size={16}
            tintColorClassName="accent-chevron"
            type="monochrome"
            weight="semibold"
          />
        </Pressable>
      </SettingsSection>
    </>
  );
}
