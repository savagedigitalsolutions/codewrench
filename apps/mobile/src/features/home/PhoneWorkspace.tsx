import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { MenuView } from "@react-native-menu/menu";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useEffect, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Modal,
  ScrollView,
  Keyboard,
  Pressable,
  View,
  useWindowDimensions,
  type TextInputInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { MaterialIconButton } from "../../components/MaterialIconButton";
import { MaterialSearchField } from "../../components/MaterialSearchField";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironments } from "../../state/environments";
import { hasDirector, type TodayCounts } from "../director/director.logic";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { DirectorVoiceOrb } from "../voice/DirectorVoiceOrb";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";
import { TeamDirectory } from "../agents/TeamDirectory";
import { WorkspaceSearch } from "./WorkspaceSearch";
import { WorkspaceBrief } from "./WorkspaceBrief";
import { WorkspaceDrawer } from "./WorkspaceDrawer";
import { WorkspaceConnectionTitle } from "./WorkspaceConnectionTitle";
import { useWorkspaceMenu } from "./useWorkspaceMenu";
import { needsYouTargets } from "./home-needs-you";
import type { HomeEnvironmentOption } from "./homeThreadList";
import type { HomeHeaderProps } from "./HomeHeader.types";
import type { WorkspaceTab } from "./workspace-brief";

const destinations = [
  ["Home", "house"],
  ["Conversations", "text.bubble"],
  ["Team", "person.2"],
  ["Activity", "clock"],
] as const;

export function WorkspaceDock(props: {
  tab: WorkspaceTab;
  onSelect: (tab: WorkspaceTab) => void;
  orb: ReactNode;
}) {
  const { width, fontScale } = useWindowDimensions();
  const compact = width / fontScale < 370;
  return (
    <View className="flex-row items-center justify-around bg-screen px-1">
      {destinations
        .map(([label, icon], i) => {
          const selected = label === props.tab;
          return (
            <View
              key={label}
              className="min-w-0 flex-1 flex-row items-center justify-center"
              style={{ flexGrow: compact ? 1 : i === 1 ? 1.29 : i === 0 ? 0.71 : 1 }}
            >
              <Pressable
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                className="min-h-14 flex-1 items-center justify-center gap-1 active:opacity-60"
                onPress={() => props.onSelect(label)}
              >
                <SymbolView
                  name={icon}
                  size={23}
                  weight={selected ? "bold" : "regular"}
                  tintColorClassName={selected ? "accent-foreground" : "accent-foreground-muted"}
                />
                {compact ? (
                  <View className={selected ? "size-1.5 rounded-full bg-foreground" : "size-1.5"} />
                ) : (
                  <Text
                    numberOfLines={1}
                    className={
                      selected
                        ? "text-xs font-t3-bold text-foreground"
                        : "text-xs text-foreground-muted"
                    }
                  >
                    {label}
                  </Text>
                )}
              </Pressable>
            </View>
          );
        })
        .flatMap((node, index) =>
          index === 2 && props.orb
            ? [
                <View key="director" className="mx-1">
                  {props.orb}
                </View>,
                node,
              ]
            : [node],
        )}
    </View>
  );
}

export function PhoneWorkspace({
  header,
  environments,
  threads,
  onSelectThread,
  children,
}: {
  header: HomeHeaderProps;
  environments: readonly HomeEnvironmentOption[];
  threads: readonly EnvironmentThreadShell[];
  onSelectThread: (thread: EnvironmentThreadShell) => void;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const [tab, setTab] = useState<WorkspaceTab>("Home");
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<TextInputInstance>(null);
  const { onSearchQueryChange, selectedEnvironmentId, searchQuery } = header;
  const { handleWorkspaceAction, menuActions, handleMenuAction, hasCustomListOptions } =
    useWorkspaceMenu(header);
  const { environments: presentations } = useEnvironments();
  const targets = useMemo(
    () => needsYouTargets(environments, selectedEnvironmentId),
    [environments, selectedEnvironmentId],
  );
  const directors = targets.flatMap((target) => {
    const config = presentations.find(
      (p) => p.environmentId === target.environmentId,
    )?.serverConfig;
    return config && hasDirector({ serverConfig: config })
      ? [
          {
            ...target,
            voice: config.settings.director2?.voiceDirectorCall === true,
            olderAfterDays: config.settings.staleRequestOlderAfterDays,
          },
        ]
      : [];
  });
  const voices = directors.filter((target) => target.voice);
  const director = directors.length === 1 ? directors[0] : undefined;
  const [report, setReport] = useState<{ id: EnvironmentId; counts: TodayCounts } | null>(null);
  const onCounts = useCallback((id: EnvironmentId, counts: TodayCounts | null) => {
    setReport((old) =>
      counts
        ? old?.id === id &&
          old.counts.atWork === counts.atWork &&
          old.counts.needsYou === counts.needsYou
          ? old
          : { id, counts }
        : null,
    );
  }, []);
  const counts = director && director.environmentId === report?.id ? report.counts : null;
  const call = useMobileDirectorCall();
  const [completed, setCompleted] = useState(false);
  const [delegating, setDelegating] = useState(false);
  const prior = useRef<TodayCounts | null>(null);
  useEffect(() => {
    const last = prior.current;
    prior.current = counts;
    if (!last || !counts) {
      setDelegating(false);
      return;
    }
    setDelegating(counts.atWork > last.atWork);
    const timer = setTimeout(() => setDelegating(false), 2000);
    return () => clearTimeout(timer);
  }, [counts]);
  const onComplete = useCallback(() => setCompleted(true), []);
  useEffect(() => {
    if (!completed) return;
    const timer = setTimeout(() => setCompleted(false), 750);
    return () => clearTimeout(timer);
  }, [completed]);
  const openDirector = () => navigation.navigate("Director");
  const [voiceChoice, setVoiceChoice] = useState<{ prompt?: string } | null>(null);
  const startVoice = (target: HomeEnvironmentOption, prompt?: string) => {
    setVoiceChoice(null);
    if (call.active) {
      call.setMinimized(false);
      return;
    }
    void call.startCall({
      environmentId: target.environmentId,
      label: target.label,
      ...(prompt ? { initialPrompt: prompt } : {}),
    });
  };
  const speak = (prompt?: string) => {
    if (call.active) call.setMinimized(false);
    else if (voices.length === 1 && voices[0]) startVoice(voices[0], prompt);
    else if (voices.length) setVoiceChoice(prompt ? { prompt } : {});
    else openDirector();
  };
  const close = () => {
    setSearching(false);
    onSearchQueryChange("");
    Keyboard.dismiss();
  };
  const choose = (next: WorkspaceTab) => {
    close();
    if (next !== tab) {
      void Haptics.selectionAsync();
      setTab(next);
    }
  };
  const search = useCallback(() => {
    if (!focused) return false;

    setSearching(true);
    searchRef.current?.focus();
    return true;
  }, [focused]);
  useHardwareKeyboardCommand("focusSearch", search);
  return (
    <View
      className="flex-1 bg-screen"
      style={{ paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }}
    >
      {voiceChoice ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setVoiceChoice(null)}>
          <View className="flex-1 justify-end bg-black/40">
            <View
              className="max-h-[75%] rounded-t-3xl bg-screen px-5 pt-5"
              style={{ paddingBottom: Math.max(12, insets.bottom) }}
            >
              <Text className="text-xl font-t3-bold text-foreground">Choose a Director</Text>
              <ScrollView>
                {voices.map((target) => (
                  <Pressable
                    accessibilityRole="button"
                    className="min-h-14 justify-center"
                    key={target.environmentId}
                    onPress={() => startVoice(target, voiceChoice.prompt)}
                  >
                    <Text className="text-base text-foreground">{target.label}</Text>
                  </Pressable>
                ))}
              </ScrollView>
              <Pressable
                accessibilityRole="button"
                className="min-h-12 items-center justify-center rounded-full bg-grouped-card"
                onPress={() => setVoiceChoice(null)}
              >
                <Text>Cancel</Text>
              </Pressable>
            </View>
          </View>
        </Modal>
      ) : null}
      <NativeStackScreenOptions options={{ headerShown: false }} />
      <View className="min-h-14 flex-row items-center px-2">
        {searching ? (
          <>
            <MaterialIconButton
              accessibilityLabel="Close Search"
              icon="arrow.left"
              onPress={close}
            />
            <MaterialSearchField
              inputRef={searchRef}
              accessibilityLabel="Search Workspace"
              clearAccessibilityLabel="Clear Search"
              placeholder={
                tab === "Home"
                  ? "Search Workspace"
                  : tab === "Activity"
                    ? "Search Activity"
                    : tab === "Team"
                      ? "Search Team"
                      : "Search Conversations"
              }
              value={searchQuery}
              onChangeText={onSearchQueryChange}
            />
          </>
        ) : (
          <>
            <WorkspaceDrawer onSelect={handleWorkspaceAction} />
            <View className="min-w-0 flex-1 items-start px-1">
              <WorkspaceConnectionTitle
                compact
                onPress={header.onOpenEnvironments}
                brand={
                  <Text numberOfLines={1} className="font-t3-bold text-lg text-foreground">
                    {tab === "Home" ? "CodeWrench" : tab}
                  </Text>
                }
              />
            </View>
            {tab === "Conversations" ||
            environments.length > 1 ||
            selectedEnvironmentId !== null ? (
              <MenuView
                actions={
                  tab === "Conversations"
                    ? menuActions
                    : menuActions.filter((action) => action.id === "environment")
                }
                onPressAction={handleMenuAction}
              >
                <View
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel="Filter Workspace"
                  className="size-12 items-center justify-center"
                >
                  <SymbolView
                    name={
                      hasCustomListOptions
                        ? "line.3.horizontal.decrease.circle.fill"
                        : "line.3.horizontal.decrease.circle"
                    }
                    size={23}
                    tintColorClassName="accent-foreground"
                  />
                </View>
              </MenuView>
            ) : null}
            <MaterialIconButton
              accessibilityLabel="Search Workspace"
              icon="magnifyingglass"
              onPress={search}
            />
            <MaterialIconButton
              accessibilityLabel="New Conversation"
              icon="square.and.pencil"
              onPress={header.onStartNewTask}
            />
          </>
        )}
      </View>
      {tab === "Home" && searching ? (
        <WorkspaceSearch
          targets={targets}
          directors={directors}
          environmentId={selectedEnvironmentId}
          query={searchQuery}
          threads={threads}
          onSelectThread={onSelectThread}
          onQuery={onSearchQueryChange}
          onTeam={() => choose("Team")}
        />
      ) : tab === "Conversations" ? (
        children
      ) : tab === "Team" ? (
        <TeamDirectory
          environmentId={selectedEnvironmentId}
          directorIds={directors.map((t) => t.environmentId)}
          connectedIds={targets.map((t) => t.environmentId)}
          query={searchQuery}
        />
      ) : (
        <WorkspaceBrief
          key={tab}
          activity={tab === "Activity"}
          targets={targets}
          partial={selectedEnvironmentId === null && targets.length < environments.length}
          query={searchQuery}
          threads={threads}
          onSelectThread={onSelectThread}
          onEnvironments={header.onOpenEnvironments}
          director={director}
          counts={counts}
          onCounts={onCounts}
          onComplete={onComplete}
          onActivity={() => choose("Activity")}
          {...(voices.length > 0 && !call.active ? { onBrief: speak } : {})}
        />
      )}
      <View style={{ paddingBottom: Math.max(6, insets.bottom) }}>
        <WorkspaceDock
          tab={tab}
          onSelect={choose}
          orb={
            directors.length || call.active || !targets.length ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  call.active
                    ? "Return to Director Call"
                    : !targets.length
                      ? "Reconnect Environment"
                      : voices.length
                        ? "Call Director"
                        : "Open Director"
                }
                accessibilityHint="Hold to open the Director workspace"
                onPress={
                  !targets.length && !call.active ? header.onOpenEnvironments : () => speak()
                }
                onLongPress={openDirector}
                className="size-16 items-center justify-center rounded-full active:opacity-80"
              >
                <DirectorVoiceOrb
                  status={
                    call.active
                      ? "ready"
                      : !targets.length
                        ? "offline"
                        : completed
                          ? "completed"
                          : delegating
                            ? "delegating"
                            : counts?.needsYou
                              ? "attention"
                              : "ready"
                  }
                  size={focused ? "compact" : "mini"}
                  phase={call.active ? call.phase : "idle"}
                />
              </Pressable>
            ) : null
          }
        />
      </View>
    </View>
  );
}
