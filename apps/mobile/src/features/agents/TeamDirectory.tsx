import {
  AGENT_BOARD_NEED_LABEL,
  AGENT_BOARD_STATUS_LABEL,
} from "@t3tools/client-runtime/state/agent-board";
import { AGENT_TOOL_GROUP_LABELS, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { outcomeFromText } from "@t3tools/shared/director2Board";
import { useNavigation } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { useThreadShells } from "../../state/entities";
import { teamActivity, teamContext, dependencyThread } from "./team-activity";
import { useAgentBoard } from "../../state/agent-board";
import type { MobileAgentBoardEntry as Entry } from "../../state/agent-board-entries";
import { useDirectorBoard, useDirectorCommand, useNow } from "../director/useDirector";
import { itemWhen } from "../director/director.logic";
import { WorkspaceLink } from "../home/WorkspaceBrief";
import { AgentAvatar } from "../settings/AgentAvatar";
import { AgentConversationList } from "./AgentConversationList";
import { departments, formats, teamPlan, type Format } from "./team-plan";

function WorkHistory({ entry }: { entry: Entry }) {
  const navigation = useNavigation();
  const now = useNow();
  const { board, error } = useDirectorBoard(entry.agent.environmentId);
  if (!board) return <Text>{error ? "Work history unavailable." : "Loading work history…"}</Text>;
  const items = board.items
    .filter((item) => item.laneAgentId === entry.agent.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const lane = board.lanes.find((row) => row.agentId === entry.agent.id);
  const held = items.filter((item) => item.state === "queued" && item.holdReason);
  const recent = items.filter((item) => item.state !== "cancelled");
  return (
    <View className="gap-2">
      <Text className="text-lg font-t3-bold text-foreground">Recent Work</Text>
      <Text className="text-sm text-foreground-muted">
        {board.paused || lane?.paused ? "Paused · " : ""}
        {items.filter((item) => item.state === "done").length} completed ·{" "}
        {items.filter((item) => item.state === "failed").length} failed · {held.length} on hold
      </Text>
      {recent.slice(0, 6).map((item) => {
        const dependencies = item.dependsOn
          .map((id) => board.items.find((other) => other.id === id))
          .filter((other) => other && other.state !== "done");
        const threadId = item.threadId;
        const reason =
          item.state === "failed"
            ? item.lastError
            : item.state === "needs_owner"
              ? item.question
              : item.state === "done"
                ? item.directorChecked || item.latestAssistantPreview
                : item.liveRun?.step;
        return (
          <View key={item.id} className="py-1">
            <Text numberOfLines={2}>{item.title}</Text>
            <Text className="text-sm text-foreground-muted">{itemWhen(item, now)}</Text>
            {reason ? (
              <Text className="text-sm leading-5 text-foreground" numberOfLines={4}>
                {reason}
              </Text>
            ) : null}
            {item.state === "queued" &&
              dependencies.map((other) =>
                other ? (
                  <Text key={other.id} className="text-sm text-foreground-muted">
                    Waiting on {other.title} · {itemWhen(other, now)}
                  </Text>
                ) : null,
              )}
            {threadId ? (
              <WorkspaceLink
                title={item.state === "done" ? "Review Result" : "Open Conversation"}
                onPress={() =>
                  navigation.navigate("Thread", {
                    environmentId: entry.agent.environmentId,
                    threadId,
                  })
                }
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function Collaboration({ entry, entries }: { entry: Entry; entries: readonly Entry[] }) {
  const command = useDirectorCommand(entry.agent.environmentId);
  const [format, setFormat] = useState<Format>("Team Meeting");
  const [members, setMembers] = useState<string[]>([]);
  const [objective, setObjective] = useState("");
  const [review, setReview] = useState(false);
  const others = entries.filter(
    (row) =>
      row.agent.environmentId === entry.agent.environmentId && row.agent.id !== entry.agent.id,
  );
  const plan = teamPlan(
    format,
    [entry, ...others.filter((row) => members.includes(row.agent.id))],
    objective,
  );
  const submit = async () => {
    if (!plan || !review) return;
    const added = await command.run(outcomeFromText(plan), {
      key: "collaborate",
      success: "Sent to the Director for planning.",
      failure: "Could not create the request",
    });
    if (added) {
      setObjective("");
      setMembers([]);
      setReview(false);
    }
  };
  return (
    <View className="gap-3 py-3">
      <Text className="text-lg font-t3-bold text-foreground">Work With the Director</Text>
      {review && plan ? (
        <>
          <Text selectable>{plan}</Text>
          <WorkspaceLink title="Edit Request" onPress={() => setReview(false)} />
        </>
      ) : (
        <>
          <View className="flex-row flex-wrap gap-2">
            {(Object.keys(formats) as Format[]).map((value) => (
              <Pressable
                key={value}
                accessibilityRole="radio"
                accessibilityState={{ checked: value === format }}
                className="min-h-[44px] justify-center rounded-full bg-grouped-card px-3"
                onPress={() => {
                  setFormat(value);
                  setMembers([]);
                  setReview(false);
                }}
              >
                <Text
                  className={
                    value === format ? "font-t3-bold text-foreground" : "text-foreground-muted"
                  }
                >
                  {value === format ? "✓ " : ""}
                  {value}
                </Text>
              </Pressable>
            ))}
          </View>
          <Text className="text-sm text-foreground-muted">{formats[format]}</Text>
          <TextInput
            accessibilityLabel="Objective and Evidence"
            multiline
            maxLength={3000}
            value={objective}
            onChangeText={setObjective}
            placeholder="Objective and supporting evidence"
            placeholderTextColorClassName="accent-placeholder"
            className="min-h-24 rounded-2xl bg-grouped-card p-3 text-base text-foreground"
          />
          {format !== "Agent Improvement" && format !== "What-If Analysis" ? (
            <>
              <Text className="font-t3-medium text-foreground">
                {format === "Handoff" || format === "Independent Review"
                  ? "Choose One Agent"
                  : "Choose Participants"}
              </Text>
              {others.length === 0 ? <Text>No other agents in this environment.</Text> : null}
              {others.map(({ agent }) => {
                const checked = members.includes(agent.id);
                return (
                  <Pressable
                    key={agent.id}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    className="min-h-[44px] flex-row items-center gap-3"
                    onPress={() =>
                      setMembers(
                        checked
                          ? members.filter((id) => id !== agent.id)
                          : format === "Handoff" || format === "Independent Review"
                            ? [agent.id]
                            : [...members, agent.id],
                      )
                    }
                  >
                    <SymbolView
                      name={checked ? "checkmark.circle" : "plus"}
                      size={18}
                      tintColorClassName="accent-icon"
                    />
                    <Text className="shrink">{agent.name}</Text>
                  </Pressable>
                );
              })}
            </>
          ) : null}
        </>
      )}
      {command.notice ? <Text accessibilityLiveRegion="polite">{command.notice.text}</Text> : null}
      <Pressable
        accessibilityRole="button"
        disabled={!plan || !!command.pending}
        className="min-h-[44px] items-center justify-center rounded-full bg-primary px-4 disabled:opacity-50"
        onPress={() => (review ? void submit() : setReview(true))}
      >
        <Text className="text-primary-foreground">
          {command.pending ? "Submitting…" : review ? "Create Director Request" : "Review Request"}
        </Text>
      </Pressable>
    </View>
  );
}

function TeamActivity({
  entries,
  connected,
}: {
  entries: readonly Entry[];
  connected: readonly EnvironmentId[];
}) {
  const navigation = useNavigation();
  const threads = useThreadShells();
  const { attention, working } = useMemo(
    () => teamActivity(entries, connected, threads),
    [entries, connected, threads],
  );
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const row = ({ entry, thread }: (typeof attention)[number]) => {
    const { agent, need } = entry;
    const status =
      need === "plan"
        ? "Plan to Review"
        : need
          ? AGENT_BOARD_NEED_LABEL[need]
          : AGENT_BOARD_STATUS_LABEL[entry.status];
    const context = teamContext(entry, status);
    return (
      <View key={agent.environmentId + ":" + agent.id}>
        <WorkspaceLink
          title={agent.name}
          detail={[context, thread.title].filter(Boolean).join(" · ")}
          onPress={() =>
            navigation.navigate("Thread", {
              environmentId: agent.environmentId,
              threadId: thread.id,
            })
          }
        />
        {Array.from(new Set(entry.waitingOn)).map((name) => {
          const id = dependencyThread(entry, name, entries);
          const target =
            id &&
            working
              .concat(attention)
              .find((r) => r.thread.environmentId === agent.environmentId && r.thread.id === id);
          if (!target) return null;
          return (
            <WorkspaceLink
              key={name}
              icon="text.bubble"
              title={"Open " + name + "’s Work"}
              onPress={() =>
                navigation.navigate("Thread", {
                  environmentId: agent.environmentId,
                  threadId: target.thread.id,
                })
              }
            />
          );
        })}
      </View>
    );
  };
  return (
    <>
      {attention.length ? (
        <View>
          <Text accessibilityRole="header" className="text-xl font-t3-bold text-foreground">
            Needs Attention · {attention.length}
          </Text>
          {(showAll ? attention : attention.slice(0, 3)).map(row)}
          {attention.length > 3 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showAll }}
              className="min-h-[44px] justify-center"
              onPress={() => setShowAll(!showAll)}
            >
              <Text className="font-t3-medium text-foreground">
                {showAll ? "Show Less" : "Show All " + attention.length}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {working.length ? (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="min-h-[44px] flex-row items-center gap-2 active:opacity-60"
          >
            <View className="min-w-0 flex-1 gap-1">
              <Text className="text-lg font-t3-bold text-foreground">
                Working · {working.length}
              </Text>
              {!expanded ? (
                <Text numberOfLines={1} className="text-sm text-foreground-muted">
                  {working.map(({ entry }) => entry.agent.name).join(", ")}
                </Text>
              ) : null}
            </View>
            <SymbolView
              name={expanded ? "chevron.down" : "chevron.right"}
              size={15}
              tintColorClassName="accent-icon"
            />
          </Pressable>
          {expanded ? working.map(row) : null}
        </View>
      ) : null}
    </>
  );
}

export function TeamDirectory(props: {
  environmentId: EnvironmentId | null;
  directorIds: readonly EnvironmentId[];
  connectedIds: readonly EnvironmentId[];
  query: string;
}) {
  const navigation = useNavigation();
  const now = useNow();
  const board = useAgentBoard(now);
  const entries = useMemo(
    () =>
      board.entries.filter(
        (row) => !props.environmentId || row.agent.environmentId === props.environmentId,
      ),
    [board.entries, props.environmentId],
  );
  const [open, setOpen] = useState<string | null>(null);
  const [selected, setSelected] = useState<Entry["agent"] | null>(null);
  const [showMemory, setShowMemory] = useState(false);
  const [selectedQuery, setSelectedQuery] = useState("");
  const [collaborating, setCollaborating] = useState(false);
  const entry = entries.find(
    (row) => row.agent.environmentId === selected?.environmentId && row.agent.id === selected.id,
  );
  const groups = departments(entries, props.query);
  const manage = () => navigation.navigate("Agents");
  if (entry && selectedQuery === props.query) {
    const { agent } = entry;
    const profile = agent.agent.profile;
    const connected = props.connectedIds.includes(agent.environmentId);
    const director = props.directorIds.includes(agent.environmentId);
    const manager = entries.find(
      (row) =>
        row.agent.id === profile.org?.reportsTo && row.agent.environmentId === agent.environmentId,
    );
    const blocked = profile.blockedToolGroups?.map((group) => AGENT_TOOL_GROUP_LABELS[group]) ?? [];
    return (
      <ScrollView
        key={agent.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 20, gap: 14 }}
      >
        <WorkspaceLink
          title="All Agents"
          onPress={() => {
            setSelected(null);
            setCollaborating(false);
          }}
        />
        <AgentAvatar profile={profile} />
        <Text className="text-2xl font-t3-bold text-foreground">{agent.name}</Text>
        <Text>
          {[
            profile.org?.company,
            profile.org?.department,
            connected ? AGENT_BOARD_STATUS_LABEL[entry.status] : "Offline",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        {profile.description ? <Text>{profile.description}</Text> : null}
        {manager ? <Text>Reports to {manager.agent.name}</Text> : null}
        {entry.waitingOn.length ? <Text>Waiting on {entry.waitingOn.join(", ")}</Text> : null}
        <Text className="text-sm text-foreground-muted">
          {profile.modelSelection?.model ?? "Environment Default"} · {profile.runtimeMode} ·{" "}
          {agent.agent.memories.length} memory entries
        </Text>
        {blocked.length ? <Text>Disabled Tools · {blocked.join(", ")}</Text> : null}
        {agent.agent.memories.length && connected ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showMemory }}
              className="min-h-[44px] justify-center"
              onPress={() => setShowMemory(!showMemory)}
            >
              <Text className="font-t3-medium">{showMemory ? "Hide Memory" : "View Memory"}</Text>
            </Pressable>
            {showMemory
              ? agent.agent.memories.map((m) => (
                  <View key={m.id} className="gap-1">
                    <Text selectable>{m.text}</Text>
                    <Text className="text-sm text-foreground-muted">
                      {[m.origin, ...m.sources].join(" · ")}
                    </Text>
                  </View>
                ))
              : null}
          </>
        ) : null}
        <AgentConversationList
          entry={agent}
          onOpen={(id) =>
            navigation.navigate("Thread", {
              environmentId: agent.environmentId,
              threadId: ThreadId.make(id),
            })
          }
        />
        {!agent.primaryThreadId ? (
          <WorkspaceLink
            title="Open Agent Settings"
            detail="Start the first conversation from Agents."
            onPress={manage}
          />
        ) : null}
        {director ? (
          <>
            <WorkHistory entry={entry} />
            <Pressable
              onPress={() => setCollaborating(!collaborating)}
              accessibilityRole="button"
              accessibilityState={{ expanded: collaborating }}
              className="min-h-[44px] items-center justify-center rounded-full bg-grouped-card"
            >
              <Text className="font-t3-medium">
                {collaborating ? "Close Collaboration" : "Collaborate"}
              </Text>
            </Pressable>
            {collaborating ? <Collaboration entry={entry} entries={entries} /> : null}
          </>
        ) : null}
      </ScrollView>
    );
  }
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 20, gap: 12 }}
    >
      <WorkspaceLink
        title="Director"
        icon="sparkles"
        onPress={() => navigation.navigate("Director")}
      />
      {!props.query.trim() ? (
        <TeamActivity entries={entries} connected={props.connectedIds} />
      ) : null}
      {!groups.size ? (
        <Text>
          {!props.connectedIds.length && !board.loaded
            ? "Connect an environment to load your team."
            : !board.loaded
              ? "Loading your team…"
              : props.query.trim()
                ? "No matching agents."
                : "No agents yet."}
        </Text>
      ) : null}
      {Array.from(groups, ([company, teams]) => (
        <View key={company} className="gap-1">
          <Text accessibilityRole="header" className="mb-1 text-xl font-t3-bold text-foreground">
            {company}
          </Text>
          {Array.from(teams, ([department, members]) => {
            const key = JSON.stringify([company, department]);
            const searching = !!props.query.trim();
            const shown = open === key || searching;
            return (
              <View key={department}>
                <Pressable
                  accessibilityRole={searching ? "header" : "button"}
                  disabled={searching}
                  accessibilityState={searching ? undefined : { expanded: shown }}
                  onPress={() => setOpen(shown ? null : key)}
                  className="min-h-[44px] flex-row items-center gap-2"
                >
                  {!searching ? (
                    <SymbolView
                      name={shown ? "chevron.down" : "chevron.right"}
                      size={15}
                      tintColorClassName="accent-icon"
                    />
                  ) : null}
                  <Text className="flex-1 text-base font-t3-medium text-foreground">
                    {department}
                  </Text>
                  <Text className="text-foreground-muted">{members.length}</Text>
                </Pressable>
                {shown
                  ? members.map((row) => (
                      <Pressable
                        key={row.agent.environmentId + ":" + row.agent.id}
                        accessibilityRole="button"
                        className="min-h-16 flex-row items-center gap-3 py-2 pl-3"
                        onPress={() => {
                          setShowMemory(false);
                          setCollaborating(false);
                          setSelectedQuery(props.query);
                          setSelected(row.agent);
                        }}
                      >
                        <AgentAvatar profile={row.agent.agent.profile} size={38} />
                        <View className="min-w-0 flex-1">
                          <Text className="font-t3-medium text-foreground">{row.agent.name}</Text>
                          <Text className="text-sm text-foreground-muted">
                            {props.connectedIds.includes(row.agent.environmentId)
                              ? AGENT_BOARD_STATUS_LABEL[row.status]
                              : "Offline"}
                          </Text>
                        </View>
                      </Pressable>
                    ))
                  : null}
              </View>
            );
          })}
        </View>
      ))}
      <WorkspaceLink title="Manage Agents" onPress={manage} />
    </ScrollView>
  );
}
