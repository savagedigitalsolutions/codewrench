import type { AgentTaskSection, EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { summarizeNeedsYouRows } from "../home/home-needs-you";
import { EnvironmentInboxSync } from "../tasks/EnvironmentInboxSync";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { mergeEnvironmentTasks, splitTaskRowsNotNow } from "../tasks/tasks.logic";
import { environmentTasksOf, useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { useEnvironmentsNotNow } from "../tasks/useNotNow";

/** Only Needs you is subscribed here; older servers ignore this and send every section. */
const NEEDS_YOU_ONLY: ReadonlyArray<AgentTaskSection> = ["needs-you"];

/**
 * Compact split-view sidebar jump banner showing the live "Needs you" count and breakdown across
 * connected environments, routing to the full Tasks screen via an outer navigation callback.
 */
export function SidebarNeedsYouBanner(props: {
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly onOpenTasks: () => void;
}) {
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
  const rows = useMemo(
    () => splitTaskRowsNotNow(merged.sections["needs-you"], notNowByEnvironment).shown,
    [merged.sections, notNowByEnvironment],
  );
  const summary = useMemo(() => summarizeNeedsYouRows(rows), [rows]);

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
          completedLimit={1}
          sections={NEEDS_YOU_ONLY}
          withAgentNames={false}
          onChange={report}
        />
      ))}
      {rows.length === 0 ? null : (
        <Pressable
          testID="sidebar-needs-you-banner"
          accessibilityRole="button"
          accessibilityLabel={
            summary ? `Needs you, ${rows.length}, ${summary}` : `Needs you, ${rows.length}`
          }
          accessibilityHint="Opens items waiting on you in Tasks"
          onPress={props.onOpenTasks}
          className={cn(
            "mb-2 mt-0.5 flex-row items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 active:opacity-70",
            Platform.OS === "android" ? "mx-3" : "mx-1",
          )}
        >
          <SymbolView
            name="exclamationmark.circle"
            size={17}
            tintColorClassName="accent-warning-foreground"
            type="monochrome"
            weight="semibold"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-sm font-t3-medium text-foreground">
              Needs you {"\u00b7"} {rows.length}
            </Text>
            {summary ? (
              <Text
                testID="sidebar-needs-you-summary"
                className="text-xs text-foreground-muted"
                numberOfLines={1}
              >
                {summary}
              </Text>
            ) : null}
          </View>
          <SymbolView
            name="chevron.right"
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
            weight="semibold"
          />
        </Pressable>
      )}
    </>
  );
}
