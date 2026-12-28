import { CalmBoardRow, type DecisionSession } from "./CalmBoardRow";
import { useAgentBoard } from "../../state/agent-board";
import { agentNames } from "./director.logic";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { calmInbox, triageNeeds } from "@t3tools/shared/calmInbox";
import { todayHeadline, voiceAsks } from "@t3tools/shared/director2Board";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useEnvironments } from "../../state/environments";
import { EnvironmentTasksSource } from "../tasks/EnvironmentTasksSource";
import {
  useEnvironmentTaskReports,
  type EnvironmentTasksReport,
} from "../tasks/useEnvironmentTasks";
import { DirectorMiniEqualizer, DirectorVoiceOrb } from "../voice/DirectorVoiceOrb";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";
import { hasDirector, todayActivity, type TodayCounts } from "./director.logic";
import {
  useDirectorBoard,
  useDirectorCommand,
  useDirectorDeviceState,
  useNow,
} from "./useDirector";
import { useTodayTasks } from "./useTodayTasks";

/**
 * The proactive entry point to Director from Home, under Agents: shows a living
 * voice orb, natural-language status of what needs you and who is at work,
 * direct 1-tap Call / Live Call access, and a quick-start Triage shortcut when items wait.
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
  const firstTarget = targets[0];
  const known = targets
    .map((target) => counts.get(target.environmentId))
    .filter((entry) => entry !== undefined);
  const needsYou = known.reduce((sum, entry) => sum + entry.needsYou, 0);
  const atWork = known.reduce((sum, entry) => sum + entry.atWork, 0);
  const detail = directorCall.active
    ? `Live call · ${directorCall.phase === "speaking" ? "Speaking" : directorCall.phase === "listening" ? "Listening" : "Active"}`
    : known.length === 0
      ? "Loading the to-do list…"
      : todayHeadline(needsYou, atWork);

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
      <View className="mx-4 mb-2 mt-1 gap-2 rounded-2xl border border-border bg-grouped-card px-3.5 py-2.5">
        <View className="flex-row items-center gap-2.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Director, ${detail}`}
            className="min-h-11 min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
            onPress={() => navigation.navigate("Director")}
          >
            <View className="shrink-0">
              <DirectorVoiceOrb
                phase={directorCall.active ? directorCall.phase : "idle"}
                size="mini"
              />
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <View className="flex-row items-center gap-2">
                <Text className="text-base font-t3-bold text-foreground" numberOfLines={1}>
                  Director
                </Text>
                {directorCall.active ? (
                  <DirectorMiniEqualizer
                    phase={directorCall.phase}
                    meter={directorCall.meter}
                    height={11}
                  />
                ) : null}
              </View>
              <Text
                className={
                  directorCall.active
                    ? "text-sm font-t3-medium text-adaptive-emerald-700-300"
                    : needsYou > 0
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
              if (!firstTarget) return;
              void directorCall.startCall({
                environmentId: firstTarget.environmentId,
                label: firstTarget.label,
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

        {!directorCall.active && firstTarget && needsYou > 0 ? (
          <View className="flex-row items-center gap-2 border-t border-border/60 pt-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Start guided triage for ${needsYou} open items`}
              onPress={() =>
                void directorCall.startCall({
                  environmentId: firstTarget.environmentId,
                  label: firstTarget.label,
                  initialPrompt: "Walk me through what's open",
                })
              }
              className="flex-row items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-3 py-1 active:opacity-75"
            >
              <SymbolView
                name="list.number"
                size={12}
                tintColorClassName="accent-primary"
                type="monochrome"
                weight="semibold"
              />
              <Text className="font-t3-medium text-xs text-primary-text">
                Start Triage ({needsYou})
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </>
  );
}

const sections = ["needs-you"] as const;
export function DirectorCountSource(props: {
  /** null while the enclosing Home subscription loads. Standalone rows own their stream. */
  readonly sharedTasks?: EnvironmentTasksReport | null | undefined;
  readonly session?: DecisionSession;
  readonly olderAfterDays: number | undefined;
  readonly environmentId: EnvironmentId;
  readonly onChange: (environmentId: EnvironmentId, counts: TodayCounts | null) => void;
}) {
  const { board } = useDirectorBoard(props.environmentId);
  const device = useDirectorDeviceState(props.environmentId);
  const { aside, voiceDone, notNowEntries } = device;
  const nowMs = useNow();
  const { environmentId, onChange } = props;
  const { reports, report } = useEnvironmentTaskReports();
  const tasks = props.sharedTasks === undefined ? reports[environmentId] : props.sharedTasks;
  const source = useTodayTasks(environmentId, tasks?.state?.sections["needs-you"]);
  const decisions = useMemo(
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
          }).decisions
        : undefined,
    [board, nowMs, aside, voiceDone, notNowEntries, source, props.olderAfterDays],
  );
  const needsYou = decisions?.length;
  const top = props.session ? decisions?.find((d) => d.kind === "question") : undefined;
  const atWork = board ? todayActivity(board, nowMs, notNowEntries).running.length : undefined;
  useEffect(() => {
    onChange(
      environmentId,
      needsYou === undefined || atWork === undefined ? null : { needsYou, atWork },
    );
  }, [environmentId, onChange, needsYou, atWork]);
  useEffect(() => () => onChange(environmentId, null), [environmentId, onChange]);
  return (
    <>
      {top?.kind === "question" && board ? (
        <HomeQuestion
          key={JSON.stringify([
            environmentId,
            top.item.id,
            top.item.revision,
            top.item.question,
            top.item.questionChoices,
          ])}
          session={props.session}
          environmentId={environmentId}
          item={top.item}
          checkIns={top.checkIns}
          nowMs={nowMs}
          device={device}
          events={board.recentEvents.filter((e) => e.itemId === top.item.id)}
        />
      ) : null}
      {props.sharedTasks === undefined && (
        <EnvironmentTasksSource
          environmentId={environmentId}
          sections={sections}
          completedLimit={1}
          withAgentNames={false}
          onChange={report}
        />
      )}
    </>
  );
}

function HomeQuestion({
  environmentId,
  ...props
}: Pick<
  Parameters<typeof CalmBoardRow>[0],
  "session" | "item" | "events" | "checkIns" | "nowMs" | "device"
> & {
  environmentId: EnvironmentId;
}) {
  const command = useDirectorCommand(environmentId);
  const navigation = useNavigation();
  const { entries } = useAgentBoard();
  const agents = new Map(
    entries
      .filter((row) => row.agent.environmentId === environmentId)
      .map(({ agent }) => [agent.id, agent.agent]),
  );
  const onOpen = (id: string) =>
    navigation.navigate("Thread", { environmentId, threadId: ThreadId.make(id) });
  return (
    <View className="mb-2 gap-1">
      <Text accessibilityRole="header" className="font-t3-bold text-lg text-foreground">
        Director’s Question
      </Text>
      <CalmBoardRow
        {...props}
        environmentId={environmentId}
        kind="question"
        agents={agents}
        names={agentNames([...agents.values()])}
        command={command}
        onOpen={onOpen}
        onWatch={onOpen}
      />
    </View>
  );
}
