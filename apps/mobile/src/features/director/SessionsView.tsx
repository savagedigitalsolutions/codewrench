import type { EnvironmentId, ThreadId, WorkspaceAgent } from "@t3tools/contracts";
import { calmText, titleCaseLabel } from "@t3tools/shared/calmInbox";
import type { DirectorCompany } from "@t3tools/shared/director2Board";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";
import { SegmentedControl } from "../../components/SegmentedControl";
import { AgentAvatar } from "../settings/AgentAvatar";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { CalmButton } from "./CalmRow";
import { ItemTranscript } from "./ItemTranscript";
import { useDirectorSessions } from "./useDirectorSessions";

const groups = [
  ["stopped", "Stopped Mid-Work"],
  ["waiting", "Waiting on You"],
  ["running", "Running"],
  ["finished", "Finished Today"],
] as const;
const starters = [
  { value: "agents", label: "Agents", accessibilityLabel: "Started by Agents" },
  { value: "all", label: "All", accessibilityLabel: "All Sessions" },
] as const;

type SessionsViewProps = {
  environmentId: EnvironmentId;
  company: DirectorCompany;
  /** The current environment's roster, filtered by the Director company picker. */
  agents: ReadonlyMap<string, WorkspaceAgent>;
  onOpen: (threadId: ThreadId) => void;
  onAnswerBoardItem?: (itemId: string) => boolean;
};

export function SessionsView(props: SessionsViewProps) {
  return <EnvironmentSessions key={props.environmentId} {...props} />;
}

function EnvironmentSessions({
  environmentId,
  company,
  agents,
  onOpen,
  onAnswerBoardItem,
}: SessionsViewProps) {
  const [scope, setScope] = useState<(typeof starters)[number]["value"]>("agents");
  const [watching, setWatching] = useState<ThreadId | null>(null);
  const { themeAppearance } = useAppearancePreferences();
  const dark = themeAppearance === "dark";
  const { sessions, loading, error, refresh, act, pending, notice } = useDirectorSessions(
    environmentId,
    scope,
  );
  const visible = sessions.filter(
    (row) =>
      (scope === "all" || row.startedBy === "agent") &&
      (company === "All" || (row.agentId !== null && agents.has(row.agentId))),
  );
  if (watching && visible.some((row) => row.threadId === watching)) {
    return (
      <ItemTranscript
        environmentId={environmentId}
        threadId={watching}
        onClose={() => setWatching(null)}
        onOpen={() => onOpen(watching)}
      />
    );
  }
  return (
    <View className="gap-4">
      <Text accessibilityRole="header" className="text-2xl font-t3-medium">
        Sessions
      </Text>
      <SegmentedControl options={starters} selected={scope} onSelect={setScope} />
      {loading && <Text accessibilityLiveRegion="polite">Loading Sessions…</Text>}
      {error && (
        <View className="items-start gap-1">
          <Text accessibilityRole="alert">Could Not Load Sessions</Text>
          <CalmButton label="Try Again" onPress={refresh} />
          <TechnicalDetails key={error} text={error} />
        </View>
      )}
      {notice && (
        <View className="items-start gap-1">
          <Text
            accessibilityLiveRegion="polite"
            accessibilityRole={notice.technical ? "alert" : "text"}
          >
            {notice.text}
          </Text>
          {notice.technical && <TechnicalDetails key={notice.technical} text={notice.technical} />}
        </View>
      )}
      {!loading && !error && visible.length === 0 && <Text>No Matching Sessions</Text>}
      {groups.map(([group, label]) => {
        const rows = visible.filter((row) => row.group === group);
        if (!rows.length) return null;
        return (
          <GlassSurface
            key={group}
            chrome="none"
            tintColor={dark ? "#244E8552" : "#96C7FF42"}
            fallbackColor={dark ? "#152A45EB" : "#E9F3FFEB"}
            className="border border-blue-400/25"
          >
            <View className="flex-row flex-wrap items-center justify-between gap-2 p-4">
              <Text accessibilityRole="header" className="text-lg font-t3-medium">
                {label} · {rows.length}
              </Text>
              {group === "finished" && (
                <CalmButton
                  label={pending?.action === "archive-all" ? "Archiving…" : "Archive All"}
                  accessibilityLabel="Archive All Finished Sessions"
                  disabled={pending !== null}
                  onPress={() =>
                    void act({ action: "archive-all", threadIds: rows.map((row) => row.threadId) })
                  }
                />
              )}
            </View>
            {rows.map((row) => {
              const { threadId } = row;
              const agent = row.agentId ? agents.get(row.agentId) : undefined;
              const title = titleCaseLabel(calmText(row.title, "Untitled Session"));
              const owner = calmText(
                agent?.profile.name,
                row.startedBy === "you" ? "Your Session" : "Agent Session",
              );
              const description = [
                owner,
                agent && row.startedBy === "you" ? "Yours" : "",
                calmText(row.modelLabel, ""),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <View key={threadId} className="gap-2 border-t border-blue-400/20 p-4">
                  <View className="flex-row items-center gap-3">
                    {agent && <AgentAvatar profile={agent.profile} size={32} />}
                    <View className="min-w-0 flex-1 gap-1">
                      <Text className="text-base font-t3-medium">{title}</Text>
                      <Text className="text-sm text-foreground-muted">{description}</Text>
                    </View>
                  </View>
                  <View className="flex-row flex-wrap gap-2">
                    {group === "stopped" && (
                      <>
                        <CalmButton
                          label="Resume"
                          accessibilityLabel={`Resume ${title}`}
                          disabled={pending !== null}
                          primary
                          onPress={() => void act({ action: "resume", threadId })}
                        />
                        <CalmButton
                          label="Archive"
                          accessibilityLabel={`Archive ${title}`}
                          disabled={pending !== null}
                          onPress={() => void act({ action: "archive", threadId })}
                        />
                      </>
                    )}
                    {group === "waiting" && (
                      <CalmButton
                        label="Answer"
                        accessibilityLabel={`Answer ${title}`}
                        primary
                        onPress={() => {
                          if (
                            row.itemId &&
                            !row.pendingRequests.length &&
                            onAnswerBoardItem?.(row.itemId)
                          )
                            return;
                          onOpen(threadId);
                        }}
                      />
                    )}
                    {group === "running" && (
                      <>
                        <CalmButton
                          label="Watch"
                          accessibilityLabel={`Watch ${title}`}
                          onPress={() => setWatching(threadId)}
                        />
                        <CalmButton
                          label="Stop"
                          accessibilityLabel={`Stop ${title}`}
                          disabled={pending !== null}
                          onPress={() => void act({ action: "stop", threadId })}
                        />
                      </>
                    )}
                    {group === "finished" && (
                      <>
                        <CalmButton
                          label="Settle"
                          accessibilityLabel={`Settle ${title}`}
                          disabled={pending !== null}
                          onPress={() => void act({ action: "settle", threadId })}
                        />
                        <CalmButton
                          label="Archive"
                          accessibilityLabel={`Archive ${title}`}
                          disabled={pending !== null}
                          onPress={() => void act({ action: "archive", threadId })}
                        />
                        <CalmButton
                          label="Open"
                          accessibilityLabel={`Open ${title}`}
                          onPress={() => onOpen(threadId)}
                        />
                      </>
                    )}
                  </View>
                </View>
              );
            })}
          </GlassSurface>
        );
      })}
    </View>
  );
}

function TechnicalDetails({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="min-h-11 justify-center"
      >
        <Text className="text-primary-text">Technical Details</Text>
      </Pressable>
      {open && <Text selectable>{text}</Text>}
    </View>
  );
}
