import type { EnvironmentId } from "@t3tools/contracts";
import { calmInbox, triageNeeds } from "@t3tools/shared/calmInbox";
import { todayHeadline, voiceAsks } from "@t3tools/shared/director2Board";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useEnvironments } from "../../state/environments";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import { useEnvironmentTaskReports } from "../tasks/useEnvironmentTasks";
import { useTodayTasks } from "./useTodayTasks";
import { hasDirector, todayActivity, type TodayCounts } from "./director.logic";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";
import { useDirectorBoard, useDirectorDeviceState, useNow } from "./useDirector";

/**
 * The way to the Director's to-do list from Home, under Agents: what needs you and who is at
 * work, the same count Today shows. Hidden on servers where the Director is off.
 */
export function HomeDirectorRow() {
  const navigation = useNavigation();
  const directorCall = useMobileDirectorCall();
  const { environments } = useEnvironments();
  const targets = useMemo(
    () =>
      environments.filter((environment) => {
        const serverConfig = environment.serverConfig;
        return serverConfig ? hasDirector({ serverConfig }) : false;
      }),
    [environments],
  );
  const [counts, setCounts] = useState<ReadonlyMap<EnvironmentId, TodayCounts>>(new Map());
  const report = useCallback(
    (environmentId: EnvironmentId, next: TodayCounts | null) =>
      setCounts((current) => {
        const before = current.get(environmentId);
        if (
          next === null
            ? before === undefined
            : before?.needsYou === next.needsYou && before.atWork === next.atWork
        )
          return current;
        const copy = new Map(current);
        if (next === null) copy.delete(environmentId);
        else copy.set(environmentId, next);
        return copy;
      }),
    [],
  );
  if (targets.length === 0) return null;
  const known = targets
    .map((target) => counts.get(target.environmentId))
    .filter((entry) => entry !== undefined);
  const needsYou = known.reduce((sum, entry) => sum + entry.needsYou, 0);
  const atWork = known.reduce((sum, entry) => sum + entry.atWork, 0);
  const detail = known.length === 0 ? "Loading the to-do list…" : todayHeadline(needsYou, atWork);
  return (
    <>
      {targets.map(({ environmentId, serverConfig }) => (
        <DirectorCountSource
          key={environmentId}
          environmentId={environmentId}
          olderAfterDays={serverConfig?.settings.staleRequestOlderAfterDays}
          onChange={report}
        />
      ))}
      <View className="mx-4 mb-2 mt-1 flex-row items-center gap-2 rounded-2xl bg-grouped-card py-2.5 pl-4 pr-2.5">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Director, ${detail}`}
          className="min-h-11 min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
          onPress={() => navigation.navigate("Director")}
        >
          <View className="shrink-0">
            <SymbolView
              name="checkmark.circle"
              size={22}
              tintColorClassName="accent-icon"
              type="monochrome"
              weight="regular"
            />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
              Director
            </Text>
            <Text
              className={
                needsYou > 0
                  ? "text-sm font-t3-medium text-primary-text"
                  : "text-sm text-foreground-muted"
              }
              numberOfLines={1}
            >
              {detail}
            </Text>
          </View>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={directorCall.active ? "Open live Director call" : "Call Director"}
          className={
            directorCall.active
              ? "shrink-0 flex-row items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 py-2 active:opacity-80"
              : "shrink-0 flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 py-2 active:opacity-80"
          }
          onPress={() => {
            const first = targets[0];
            if (!first) return;
            void directorCall.startCall({
              environmentId: first.environmentId,
              label: first.label,
            });
          }}
        >
          <SymbolView
            name="mic"
            size={15}
            tintColor={directorCall.active ? "#ffffff" : undefined}
            tintColorClassName={directorCall.active ? undefined : "accent-primary-foreground"}
            type="monochrome"
            weight="semibold"
          />
          <Text
            numberOfLines={1}
            className={
              directorCall.active
                ? "font-t3-bold text-xs text-white"
                : "font-t3-bold text-xs text-primary-foreground"
            }
          >
            {directorCall.active ? "Live Call" : "Call"}
          </Text>
        </Pressable>
      </View>
    </>
  );
}

const sections = ["needs-you"] as const;
function DirectorCountSource(props: {
  readonly olderAfterDays: number | undefined;
  readonly environmentId: EnvironmentId;
  readonly onChange: (environmentId: EnvironmentId, counts: TodayCounts | null) => void;
}) {
  const { board } = useDirectorBoard(props.environmentId);
  const { aside, voiceDone, notNowEntries } = useDirectorDeviceState(props.environmentId);
  const nowMs = useNow();
  const { environmentId, onChange } = props;
  const { reports, report } = useEnvironmentTaskReports();
  const source = useTodayTasks(environmentId, reports[environmentId]?.state?.sections["needs-you"]);
  const needsYou = useMemo(
    () =>
      board
        ? calmInbox({
            board,
            nowMs,
            aside,
            notNow: notNowEntries,
            voice: voiceAsks(board.recentEvents, voiceDone, nowMs),
            approvals: source.approvals,
            tasks: triageNeeds(source.tasks, nowMs, props.olderAfterDays).decide,
            foldCheckIns: true,
          }).decisions.length
        : undefined,
    [board, nowMs, aside, voiceDone, notNowEntries, source, props.olderAfterDays],
  );
  const atWork = board ? todayActivity(board, nowMs, notNowEntries).running.length : undefined;
  useEffect(() => {
    onChange(
      environmentId,
      needsYou === undefined || atWork === undefined ? null : { needsYou, atWork },
    );
  }, [environmentId, onChange, needsYou, atWork]);
  useEffect(() => () => onChange(environmentId, null), [environmentId, onChange]);
  return (
    <EnvironmentTasksSource
      environmentId={environmentId}
      sections={sections}
      completedLimit={1}
      withAgentNames={false}
      onChange={report}
    />
  );
}
