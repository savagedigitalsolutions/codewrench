import { CompanyFilter, useDirectorCompany } from "./CompanyFilter";
import { DirectorRecap } from "../voice/DirectorRecap";
import { ItemTranscript } from "./ItemTranscript";
import type { DirectorInitiative, WorkspaceAgent } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import {
  companyBoard,
  type DirectorCompany,
  boardHoldLabel,
  formatUsd,
  groupByInitiative,
  outcomeFromText,
  suggestionKey,
  type InitiativeGroup,
} from "@t3tools/shared/director2Board";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView as RNScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { DirectorMiniEqualizer, DirectorVoiceOrb } from "../voice/DirectorVoiceOrb";
import { useMobileDirectorCall } from "../voice/mobileDirectorCallContext";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { SegmentedControl } from "../../components/SegmentedControl";
import { cn } from "../../lib/cn";
import { useAgentBoard } from "../../state/agent-board";
import { ActionButton } from "../settings/components/ActionButton";
import {
  AndroidSettingsEnvironmentFilter,
  SettingsEnvironmentFilterHeader,
} from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  useSettingsEnvironmentFilter,
  type SettingsTarget,
} from "../settings/settings-environment-filter";
import { SessionsView } from "./SessionsView";
import { CalmBoardRow, type DecisionSession } from "./CalmBoardRow";
import { TodaySection, type SectionProps } from "./TodaySection";
import { DirectorItemCard } from "./DirectorItemCard";
import { agentNames, hasDirector, suggestionState } from "./director.logic";
import {
  useDirectorBoard,
  useDirectorCommand,
  useDirectorDeviceState,
  useNow,
  type DirectorCommandRunner,
} from "./useDirector";

type DirectorView = "today" | "work" | "sessions";

export function DirectorRouteScreen(
  props: {
    readonly focusEnvironmentId?: string | undefined;
    readonly focusDecisionKey?: string | undefined;
    readonly focusNonce?: number | undefined;
  } = {},
) {
  const navigation = useNavigation();
  const directorCall = useMobileDirectorCall();
  const { selectedTargets, availableTargets } = useSettingsEnvironmentFilter();
  const insets = useSafeAreaInsets();
  const [view, setView] = useState<DirectorView>("today");
  const company = useDirectorCompany();
  // Keep drafts above the connected-target list. Disconnecting unmounts the board.
  const [session] = useState<DecisionSession>(() => ({ drafts: new Map(), submitted: new Set() }));
  const [pendingFocus, setPendingFocus] = useState<{ key: string; nonce: number } | null>(null);
  useEffect(() => {
    setPendingFocus(
      props.focusDecisionKey ? { key: props.focusDecisionKey, nonce: props.focusNonce || 1 } : null,
    );
    if (props.focusDecisionKey) setView("today");
  }, [props.focusDecisionKey, props.focusNonce]);
  const targets = selectedTargets.filter(hasDirector);
  const visibleTargets = pendingFocus
    ? targets.filter((target) => target.environmentId === props.focusEnvironmentId)
    : targets;
  const originalTarget = selectedTargets.find(
    (target) => target.environmentId === props.focusEnvironmentId,
  );
  return (
    <>
      <SettingsEnvironmentFilterHeader />
      <SettingsScreen title="Director" trailing={<AndroidSettingsEnvironmentFilter />}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-5 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {!pendingFocus && targets.length > 0 ? (
            <View className="gap-3">
              <View
                className={cn(
                  "gap-3 rounded-3xl border p-4",
                  directorCall.active
                    ? "border-emerald-600/40 bg-emerald-600/10"
                    : "border-border bg-card",
                )}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    directorCall.active ? "Return to live Director call" : "Call Director"
                  }
                  onPress={() => {
                    const first = targets[0];
                    if (!first) return;
                    void directorCall.startCall({
                      environmentId: first.environmentId,
                      label: first.label,
                    });
                  }}
                  className="flex-row items-center justify-between gap-3 active:opacity-80"
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-3">
                    <View className="shrink-0">
                      <DirectorVoiceOrb
                        phase={directorCall.active ? directorCall.phase : "idle"}
                        size="compact"
                      />
                    </View>
                    <View className="min-w-0 flex-1 gap-0.5">
                      <View className="flex-row items-center gap-2">
                        <Text numberOfLines={1} className="font-t3-bold text-base text-foreground">
                          {directorCall.active ? "Return to Director Call" : "Call Director"}
                        </Text>
                        {directorCall.active ? (
                          <DirectorMiniEqualizer
                            phase={directorCall.phase}
                            meter={directorCall.meter}
                            height={12}
                          />
                        ) : null}
                      </View>
                      <Text numberOfLines={2} className="text-xs leading-4 text-foreground-muted">
                        {directorCall.active
                          ? "Tap to jump back into your live briefing"
                          : "Talk or type with your chief of staff · Triage, sign-ins & visuals"}
                      </Text>
                    </View>
                  </View>
                  <View
                    className={cn(
                      "h-9 w-9 shrink-0 items-center justify-center rounded-full",
                      directorCall.active ? "bg-emerald-600" : "bg-primary",
                    )}
                  >
                    <SymbolView
                      name={directorCall.active ? "chevron.right" : "mic"}
                      size={16}
                      tintColor={directorCall.active ? "#ffffff" : undefined}
                      tintColorClassName={
                        directorCall.active ? undefined : "accent-primary-foreground"
                      }
                      type="monochrome"
                      weight="semibold"
                    />
                  </View>
                </Pressable>

                {!directorCall.active ? (
                  <View className="flex-row flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Start guided triage with Director"
                      onPress={() => {
                        const first = targets[0];
                        if (!first) return;
                        void directorCall.startCall({
                          environmentId: first.environmentId,
                          label: first.label,
                          initialPrompt: "Walk me through what's open",
                        });
                      }}
                      className="flex-row items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 active:opacity-80"
                    >
                      <SymbolView
                        name="list.number"
                        size={13}
                        tintColorClassName="accent-primary-foreground"
                        type="monochrome"
                        weight="semibold"
                      />
                      <Text className="font-t3-bold text-xs text-primary-foreground">
                        Start Triage
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Quick board briefing"
                      onPress={() => {
                        const first = targets[0];
                        if (!first) return;
                        void directorCall.startCall({
                          environmentId: first.environmentId,
                          label: first.label,
                          initialPrompt: "Board status",
                        });
                      }}
                      className="flex-row items-center gap-1.5 rounded-full border border-border bg-grouped-card px-3.5 py-1.5 active:opacity-75"
                    >
                      <SymbolView
                        name="bolt.circle"
                        size={13}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                        weight="semibold"
                      />
                      <Text className="font-t3-medium text-xs text-foreground">Quick Brief</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>

              <DirectorRecap targets={targets} />
            </View>
          ) : null}
          {!pendingFocus && <CompanyFilter company={company} />}
          <SegmentedControl
            role="tab"
            options={[
              { value: "today" as const, label: "Today" },
              { value: "work" as const, label: "Work" },
              { value: "sessions" as const, label: "Sessions" },
            ]}
            selected={view}
            onSelect={(next) => {
              if (next !== "today") setPendingFocus(null);
              setView(next);
            }}
          />
          {pendingFocus && visibleTargets.length === 0 ? (
            <View className="gap-2">
              <Text accessibilityRole="alert" className="text-base text-foreground">
                {!props.focusEnvironmentId
                  ? "This link has no server. Open the decision from Notifications."
                  : originalTarget
                    ? "The Director is off on the original server. Open Agents to check its settings."
                    : "Reconnect or sign in to the original server and select it to open this decision."}
              </Text>
              <ActionButton label="Dismiss" onPress={() => setPendingFocus(null)} />
            </View>
          ) : null}
          {targets.length === 0 && !pendingFocus ? (
            <View className="gap-3">
              <Text accessibilityRole="alert" className="px-2 text-base text-foreground-muted">
                {availableTargets.length === 0
                  ? "Connect to your agent workspace to see the Director."
                  : selectedTargets.length === 0
                    ? "No environments match these filters. Change the filter above."
                    : "The Director is off on this server. Open Agents to set up the Director."}
              </Text>
              {selectedTargets.length > 0 && (
                <ActionButton label="Open Agents" onPress={() => navigation.navigate("Agents")} />
              )}
            </View>
          ) : (
            visibleTargets.map((target) => (
              <EnvironmentDirector
                key={target.environmentId}
                target={target}
                company={pendingFocus ? "All" : company}
                session={session}
                view={view}
                showLabel={targets.length > 1 || !!pendingFocus}
                focusDecisionKey={pendingFocus?.key}
                focusNonce={pendingFocus?.nonce}
                onFocusConsumed={() =>
                  setPendingFocus((current) => (current === pendingFocus ? null : current))
                }
              />
            ))
          )}
        </ScrollView>
      </SettingsScreen>
    </>
  );
}

function EnvironmentDirector(props: {
  readonly target: SettingsTarget;
  readonly company: DirectorCompany;
  readonly session: DecisionSession;
  readonly view: DirectorView;
  readonly showLabel: boolean;
  readonly focusDecisionKey?: string | null | undefined;
  readonly focusNonce?: number | undefined;
  readonly onFocusConsumed?: (() => void) | undefined;
}) {
  const environmentId = props.target.environmentId;
  const navigation = useNavigation();
  const { board: fullBoard, loading, error, retry } = useDirectorBoard(environmentId);
  const command = useDirectorCommand(environmentId);
  const device = useDirectorDeviceState(environmentId);
  const nowMs = useNow();
  const { entries } = useAgentBoard();
  const agents = useMemo(
    () =>
      new Map<string, WorkspaceAgent>(
        entries
          .filter(
            (entry) =>
              entry.agent.environmentId === environmentId &&
              (props.company === "All" || entry.agent.agent.profile.org?.company === props.company),
          )
          .map((entry) => [entry.agent.agent.profile.id, entry.agent.agent]),
      ),
    [entries, environmentId, props.company],
  );
  const board = useMemo(
    () => companyBoard(fullBoard, props.company === "All" ? null : new Set(agents.keys())),
    [fullBoard, agents, props.company],
  );
  const [watched, onWatch] = useState<string | null>(null);

  const [answerId, setAnswerId] = useState<string | null>(null);
  const question = board?.items.find(
    (item) => item.id === answerId && item.state === "needs_owner" && !item.handlingReason,
  );
  const names = useMemo(() => agentNames([...agents.values()]), [agents]);
  const onOpen = (threadId: string) =>
    navigation.navigate("Thread", { environmentId, threadId: ThreadId.make(threadId) });
  const itemIds = new Set(board?.items.map((item) => item.id) ?? []);
  // Item errors show on their card; everything else shows here, where it stays in view.
  const notice =
    command.notice &&
    (command.notice.tone === "success" ||
      ![...itemIds].some((id) => command.notice!.key.endsWith(`:${id}`)))
      ? command.notice
      : null;
  const shared = {
    environmentId,
    board,
    command,
    agents,
    names,
    nowMs,
    device,
    onOpen,
    onWatch,
    company: props.company,
  };
  return (
    <View className="gap-4">
      {props.showLabel ? (
        <Text accessibilityRole="header" className="px-2 text-lg font-t3-medium text-foreground">
          {props.target.label}
        </Text>
      ) : null}
      {props.target.connection.phase !== "connected" ? (
        <Text className="px-2 text-sm text-foreground-muted">
          Disconnected. The list catches up when the phone reconnects.
        </Text>
      ) : null}
      {notice ? (
        <Text
          accessibilityRole={notice.tone === "error" ? "alert" : "text"}
          accessibilityLiveRegion="polite"
          className={cn(
            "px-2 text-sm font-t3-medium",
            notice.tone === "error" ? "text-danger-foreground" : "text-primary-text",
          )}
        >
          {notice.text}
        </Text>
      ) : null}
      {props.view === "sessions" ? (
        <>
          <SessionsView
            {...shared}
            onAnswerBoardItem={(id) => {
              if (
                !board?.items.some(
                  (item) => item.id === id && item.state === "needs_owner" && !item.handlingReason,
                )
              )
                return false;
              setAnswerId(id);
              return true;
            }}
          />
          {question && board && (
            <CalmBoardRow
              key={question.id}
              {...shared}
              item={question}
              kind="question"
              events={board.recentEvents.filter((event) => event.itemId === question.id)}
              onSheetClose={() => setAnswerId(null)}
            />
          )}
        </>
      ) : !props.focusDecisionKey &&
        watched &&
        board?.items.some((item) => item.threadId === watched) ? (
        <ItemTranscript
          environmentId={environmentId}
          threadId={ThreadId.make(watched)}
          onClose={() => onWatch(null)}
          onOpen={() => onOpen(watched)}
        />
      ) : board === null ? (
        <View className="gap-2 rounded-2xl bg-grouped-card p-4">
          {loading ? (
            <Text accessibilityLiveRegion="polite" className="text-base text-foreground-muted">
              Loading the Director's list…
            </Text>
          ) : (
            <>
              <Text accessibilityRole="alert" className="text-base text-danger-foreground">
                Could not load the Director's list. {error}
              </Text>
              <View className="flex-row">
                <ActionButton label="Try Again" onPress={retry} />
                {props.focusDecisionKey && (
                  <ActionButton label="Dismiss" onPress={() => props.onFocusConsumed?.()} />
                )}
              </View>
            </>
          )}
        </View>
      ) : props.view === "today" ? (
        <TodaySection
          {...shared}
          board={board}
          focusDecisionKey={props.focusDecisionKey}
          focusNonce={props.focusNonce}
          session={props.session}
          retryBoard={retry}
          onFocusConsumed={props.onFocusConsumed}
          olderAfterDays={props.target.serverConfig.settings.staleRequestOlderAfterDays}
          composer={
            <Composer
              chatThreadId={
                entries.find(
                  (entry) =>
                    entry.agent.environmentId === environmentId &&
                    entry.agent.id === board.directorAgentId,
                )?.agent.primaryThreadId ?? null
              }
              environmentId={environmentId}
              directorName={
                board.directorAgentId ? (names.get(board.directorAgentId) ?? "the Director") : null
              }
              command={command}
            />
          }
        />
      ) : (
        <WorkSection key={props.company} {...shared} board={board} />
      )}
    </View>
  );
}

function Banner(props: { readonly text: string }) {
  return (
    <View accessibilityRole="summary" className="rounded-2xl bg-subtle p-4">
      <Text className="text-sm text-foreground">{props.text}</Text>
    </View>
  );
}

/** The box for telling the Director what you want done; it becomes an outcome to plan. */
function Composer(props: {
  readonly chatThreadId: string | null;
  readonly environmentId: import("@t3tools/contracts").EnvironmentId;
  readonly directorName: string | null;
  readonly command: DirectorCommandRunner;
}) {
  const navigation = useNavigation();
  const [text, setText] = useState("");
  const sending = props.command.pending === "today-outcome";
  const disabled = props.directorName === null;
  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || props.command.pending !== null) return;
    const added = await props.command.run(outcomeFromText(trimmed), {
      key: "today-outcome",
      success: "Added. The Director is planning it.",
      failure: "Could not add it",
    });
    if (added) setText("");
  };
  return (
    <View className="gap-2">
      {props.chatThreadId ? (
        <Pressable
          className="min-h-11 flex-row items-center gap-2 px-2"
          accessibilityRole="button"
          onPress={() =>
            navigation.navigate("Thread", {
              environmentId: props.environmentId,
              threadId: ThreadId.make(props.chatThreadId!),
            })
          }
        >
          <SymbolView name="text.bubble" size={18} tintColorClassName="accent-icon" />
          <Text className="text-base font-t3-medium text-foreground">Chat With the Director</Text>
        </Pressable>
      ) : null}
      <View className="flex-row items-center gap-2">
        <TextInput
          accessibilityLabel={`Tell ${props.directorName ?? "the Director"} What You Want Done`}
          placeholder={
            disabled
              ? "Finish setup first so the Director has an agent to plan with."
              : "Tell the Director What You Want Done"
          }
          value={text}
          editable={!disabled && !sending}
          multiline
          onChangeText={setText}
          className="min-h-11 min-w-0 flex-1 rounded-2xl bg-grouped-card px-4 py-3 text-base text-foreground"
        />
        <View className="flex-row">
          <ActionButton
            accessibilityLabel="Add to the List"
            label={sending ? "Adding…" : "Add Work"}
            tone="primary"
            disabled={disabled || props.command.pending !== null || !text.trim()}
            onPress={() => void submit()}
          />
        </View>
      </View>
    </View>
  );
}

function WorkSection(props: SectionProps) {
  const { board, command } = props;
  const [agentFilter, setAgentFilter] = useState<string | null>(null);
  const groups = groupByInitiative(board, agentFilter);
  const hold = boardHoldLabel(board);
  const filters = [
    { id: null, label: "Everyone" },
    ...[...props.agents.values()].map((agent) => ({
      id: agent.profile.id,
      label: props.names.get(agent.profile.id) ?? "An agent",
    })),
  ];
  return (
    <>
      <Text className="px-2 text-base text-foreground-muted">
        What the Director owns, and who is doing each part.
      </Text>
      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityLabel="Show Work From"
        contentContainerClassName="gap-2 px-1"
      >
        {filters.map((filter) => {
          const chosen = agentFilter === filter.id;
          return (
            <Pressable
              key={filter.id ?? "everyone"}
              accessibilityRole="radio"
              accessibilityLabel={`Show Work From ${filter.label}`}
              accessibilityState={{ checked: chosen }}
              onPress={() => setAgentFilter(filter.id)}
              className={cn(
                "min-h-11 justify-center rounded-full px-4 active:opacity-70",
                chosen ? "bg-primary" : "bg-subtle",
              )}
            >
              <Text
                className={cn(
                  "text-sm font-t3-medium",
                  chosen ? "text-primary-foreground" : "text-foreground",
                )}
              >
                {filter.label}
              </Text>
            </Pressable>
          );
        })}
      </RNScrollView>
      {hold ? <Banner text={hold} /> : null}
      {agentFilter === null ? <NewOutcome command={command} /> : null}
      {groups.length === 0 ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {agentFilter === null
            ? "The Director owns no outcomes yet. Add one above, or tell it what you want from Today."
            : "This agent has no work from the Director."}
        </Text>
      ) : (
        groups.map((group) => (
          <OutcomeSection key={group.initiative?.id ?? "loose"} {...props} group={group} />
        ))
      )}
    </>
  );
}

function NewOutcome(props: { readonly command: DirectorCommandRunner }) {
  const [title, setTitle] = useState("");
  const saving = props.command.pending === "initiative-create";
  return (
    <View className="flex-row items-center gap-2">
      <TextInput
        accessibilityLabel="New Outcome"
        placeholder="Add an outcome, for example: clear the email backlog"
        value={title}
        maxLength={200}
        editable={!saving}
        onChangeText={setTitle}
        returnKeyType="done"
        className="min-h-11 min-w-0 flex-1 rounded-2xl bg-grouped-card px-4 py-3 text-base text-foreground"
      />
      <ActionButton
        label={saving ? "Adding…" : "Add"}
        accessibilityLabel="Add Outcome"
        tone="primary"
        disabled={props.command.pending !== null || title.trim().length === 0}
        onPress={async () => {
          const done = await props.command.run(
            { _tag: "initiative.create", title: title.trim().slice(0, 200) },
            {
              key: "initiative-create",
              success: "Outcome added",
              failure: "Could not add the outcome",
            },
          );
          if (done) setTitle("");
        }}
      />
    </View>
  );
}

function OutcomeSection(props: SectionProps & { readonly group: InitiativeGroup }) {
  const { group, board, device } = props;
  const initiative = group.initiative;
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2 px-2">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text accessibilityRole="header" className="text-base font-t3-medium text-foreground">
            {initiative ? initiative.title : "Not Part of an Outcome"}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {[
              `${group.open} open${group.done > 0 ? ` · ${group.done} done` : ""}`,
              initiative ? outcomeMeta(initiative) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {initiative ? <OutcomeToggle initiative={initiative} command={props.command} /> : null}
      </View>
      {group.items.length === 0 ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {initiative?.status === "paused"
            ? "Paused. Resume it to let the Director plan it."
            : board.mode === "shadow"
              ? "The Director will suggest how to split this."
              : "The Director will break this into work for the team."}
        </Text>
      ) : (
        <SettingsSection>
          {group.items.map((item, index) => {
            const key = suggestionKey(item);
            const suggestion = suggestionState(item, board, device.aside, key);
            return (
              <DirectorItemCard
                key={item.id}
                {...props}
                item={item}
                first={index === 0}
                suggestion={
                  suggestion
                    ? {
                        aside: suggestion.aside,
                        onNotNow: () => device.putAside(key),
                        onBringBack: () => device.bringBack(key),
                      }
                    : null
                }
              />
            );
          })}
        </SettingsSection>
      )}
    </View>
  );
}

function outcomeMeta(initiative: DirectorInitiative): string | null {
  const parts = [
    initiative.status === "paused" ? "Paused" : initiative.status === "done" ? "Done" : null,
    initiative.priority === "urgent"
      ? "Urgent"
      : initiative.priority === "high"
        ? "High priority"
        : null,
    initiative.budgetCapUsd !== null
      ? `${formatUsd(initiative.spentUsd)} of ${formatUsd(initiative.budgetCapUsd)} spent`
      : initiative.spentUsd > 0
        ? `${formatUsd(initiative.spentUsd)} spent`
        : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function OutcomeToggle(props: {
  readonly initiative: DirectorInitiative;
  readonly command: DirectorCommandRunner;
}) {
  const { initiative, command } = props;
  if (initiative.status !== "active" && initiative.status !== "paused") return null;
  const pausing = initiative.status === "active";
  const key = `initiative-status:${initiative.id}`;
  return (
    <ActionButton
      label={command.pending === key ? "Saving…" : pausing ? "Pause" : "Resume"}
      accessibilityLabel={`${pausing ? "Pause" : "Resume"} ${initiative.title}`}
      disabled={command.pending !== null}
      onPress={() =>
        void command.run(
          {
            _tag: "initiative.update",
            initiativeId: initiative.id,
            status: pausing ? "paused" : "active",
          },
          {
            key,
            success: pausing ? "Outcome paused" : "Outcome resumed",
            failure: pausing ? "Could not pause it" : "Could not resume it",
          },
        )
      }
    />
  );
}
