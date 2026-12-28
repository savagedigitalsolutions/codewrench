import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { AgentTaskSection, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppState, Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { SettingsSection } from "../settings/components/SettingsSection";
import { EnvironmentInboxSync } from "../tasks/EnvironmentInboxSync";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { SecretAccessTaskCard } from "../tasks/SecretAccessTaskCard";
import { TaskCard } from "../tasks/TaskCard";
import {
  mergeEnvironmentTasks,
  splitTaskRowsNotNow,
  taskNotNowKey,
  taskRowKey,
} from "../tasks/tasks.logic";
import { environmentTasksOf, useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { useEnvironmentsNotNow } from "../tasks/useNotNow";
import {
  activeHandledNeedsYouResult,
  needsYouBlockRows,
  pruneHandledNeedsYou,
  recordHandledNeedsYou,
  resolveHomeNeedsYouExpanded,
  shouldShowNeedsYouSeeAll,
  summarizeNeedsYouRows,
  type HandledNeedsYouEntry,
} from "./home-needs-you";

/** Only Needs you is read here; an older server ignores this and sends every section. */
const NEEDS_YOU_ONLY: ReadonlyArray<AgentTaskSection> = ["needs-you"];
/** Cards shown on Home; the rest are one tap away in Tasks. */
const SHOWN = 3;

/**
 * "Needs you" at the top of Home: approvals, questions, sign-ins, spends, and saved-key requests
 * from every connected server, answerable in place with the same cards as Tasks. Collapsible with
 * persisted device preference; renders nothing when nothing waits.
 */
export function HomeNeedsYouBlock(props: {
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}) {
  const navigation = useNavigation();
  const { reports, report } = useEnvironmentTaskReports();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const preferencesLoaded = AsyncResult.isSuccess(preferencesResult);
  const expanded = resolveHomeNeedsYouExpanded(
    preferencesLoaded ? preferencesResult.value : undefined,
  );

  const toggleExpanded = useCallback(() => {
    savePreferences({ homeNeedsYouExpanded: !expanded });
  }, [expanded, savePreferences]);

  const targetIds = useMemo(
    () => props.targets.map((target) => target.environmentId),
    [props.targets],
  );
  const { notNowByEnvironment, putOff } = useEnvironmentsNotNow(targetIds);

  const merged = useMemo(
    () => mergeEnvironmentTasks(environmentTasksOf(props.targets, reports)),
    [props.targets, reports],
  );
  const rows = useMemo(
    () => splitTaskRowsNotNow(merged.sections["needs-you"], notNowByEnvironment).shown,
    [merged.sections, notNowByEnvironment],
  );
  const summary = useMemo(() => summarizeNeedsYouRows(rows), [rows]);

  // Each card's "5m ago" + handled expiry; refreshes every minute and immediately on foreground resume.
  const [now, setNow] = useState(Date.now);
  // What you just did stays on its card until the server moves the item away or 10m passes.
  const [handled, setHandled] = useState<ReadonlyMap<string, HandledNeedsYouEntry>>(new Map());
  useEffect(() => {
    const update = () => {
      const nextNow = Date.now();
      setNow(nextNow);
      setHandled((current) => pruneHandledNeedsYou(current, nextNow));
    };
    const timer = setInterval(update, 60_000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") update();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, []);
  const recordHandled = useCallback(
    (key: string, result: string) =>
      setHandled((current) => recordHandledNeedsYou(current, key, result, Date.now())),
    [],
  );

  const openThread = useCallback(
    (environmentId: EnvironmentId, threadId: ThreadId) =>
      navigation.navigate("Thread", { environmentId, threadId }),
    [navigation],
  );

  const { shown, more } = needsYouBlockRows(rows, SHOWN);
  const showSeeAll = shouldShowNeedsYouSeeAll({ expanded, more });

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
        <View testID="home-needs-you" className="mx-4 mb-2 mt-1 gap-2">
          <View className="flex-row items-center justify-between gap-3 px-1">
            <Pressable
              testID="home-needs-you-toggle"
              accessibilityRole="button"
              accessibilityLabel={
                !expanded && summary
                  ? `Needs you, ${rows.length}, ${summary}`
                  : `Needs you, ${rows.length}`
              }
              accessibilityHint={
                expanded ? "Collapses items waiting on you" : "Expands items waiting on you"
              }
              accessibilityState={{ expanded }}
              className="min-w-0 flex-1 flex-row items-center gap-1.5 py-0.5 active:opacity-70"
              hitSlop={8}
              onPress={toggleExpanded}
            >
              <Text className="text-sm font-t3-medium text-foreground">
                Needs you {"\u00b7"} {rows.length}
              </Text>
              {!expanded && summary ? (
                <Text
                  testID="home-needs-you-summary"
                  className="min-w-0 shrink text-xs text-foreground-muted"
                  numberOfLines={1}
                >
                  {"\u00b7"} {summary}
                </Text>
              ) : null}
              <SymbolView
                name="chevron.down"
                size={10}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
                style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
              />
            </Pressable>
            {showSeeAll ? (
              <Pressable
                testID="home-needs-you-see-all"
                accessibilityRole="button"
                accessibilityLabel={`See all ${rows.length} that need you`}
                hitSlop={8}
                onPress={() => navigation.navigate("Tasks")}
              >
                <Text className="text-sm font-t3-medium text-primary-text">See All</Text>
              </Pressable>
            ) : null}
          </View>
          {expanded ? (
            <SettingsSection>
              {shown.map((row, index) => {
                const key = taskRowKey(row);
                const result = activeHandledNeedsYouResult(handled, key, now);
                const itemKey = taskNotNowKey(row.item);
                const cardProps = {
                  row,
                  first: index === 0,
                  now,
                  agentName: null,
                  result,
                  onHandled: (text: string) => recordHandled(key, text),
                  onOpen: openThread,
                  onNotNow:
                    result === null && itemKey !== null
                      ? () => putOff(row.environmentId, itemKey)
                      : undefined,
                };
                return row.item.access?.kind === "secret" ? (
                  <SecretAccessTaskCard key={key} {...cardProps} />
                ) : (
                  <TaskCard key={key} {...cardProps} />
                );
              })}
            </SettingsSection>
          ) : null}
        </View>
      )}
    </>
  );
}
