import type { EnvironmentId, ThreadId, WorkspaceAgent } from "@t3tools/contracts";
import { calmText, sessionAge, titleCaseLabel } from "@t3tools/shared/calmInbox";
import type { DirectorCompany } from "@t3tools/shared/director2Board";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { SegmentedControl } from "../../components/SegmentedControl";
import { startSessionOpen } from "../diagnostics/session-open";
import { AgentAvatar } from "../settings/AgentAvatar";
import { CalmButton } from "./CalmRow";
import { ItemTranscript } from "./ItemTranscript";
import { useDirectorSessions } from "./useDirectorSessions";

const groups = [
  ["waiting", "Waiting on You"],
  ["running", "Running"],
  ["stopped", "Stopped Mid-Work"],
  ["finished", "Recently Finished"],
] as const;
const starters = [
  { value: "agents", label: "Agents", accessibilityLabel: "Started by Agents" },
  { value: "all", label: "All", accessibilityLabel: "All Sessions" },
] as const;

type SessionsViewProps = {
  environmentId: EnvironmentId;
  company: DirectorCompany;
  nowMs: number;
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
  nowMs,
  agents,
  onOpen: openThread,
  onAnswerBoardItem,
}: SessionsViewProps) {
  function onOpen(threadId: ThreadId) {
    startSessionOpen(environmentId, threadId);
    openThread(threadId);
  }
  const [finishedLimit, setFinishedLimit] = useState(12);
  const [scope, setScope] = useState<(typeof starters)[number]["value"]>("agents");
  const [watching, setWatching] = useState<ThreadId | null>(null);
  const [expanded, setExpanded] = useState<ThreadId | null>(null);
  const { sessions, loading, error, refresh, act, pending, notice } = useDirectorSessions(
    environmentId,
    scope,
  );
  const visible = sessions.filter(
    (row) =>
      (scope === "all" || row.startedBy === "agent") &&
      (company === "All" || (row.agentId !== null && agents.has(row.agentId))),
  );
  const watched = visible.find((row) => row.threadId === watching);
  if (watching && watched) {
    return (
      <ItemTranscript
        environmentId={environmentId}
        threadId={watching}
        title={titleCaseLabel(calmText(watched.title, "Untitled Session"))}
        onStop={
          watched.group === "running" && !error
            ? () => void act({ action: "stop", threadId: watching })
            : undefined
        }
        stopping={pending !== null}
        feedback={notice?.text}
        onClose={() => setWatching(null)}
        onOpen={() => onOpen(watching)}
      />
    );
  }
  return (
    <View className="gap-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text accessibilityRole="header" className="text-3xl font-t3-bold">
          Sessions
        </Text>
        <View className="min-w-[176px] grow max-w-56">
          <SegmentedControl options={starters} selected={scope} onSelect={setScope} />
        </View>
      </View>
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
        const more = group === "finished" && rows.length > finishedLimit;
        const page = more ? rows.slice(0, finishedLimit) : rows;
        return (
          <View key={group} className="pt-2">
            <View className="min-h-[44px] flex-row flex-wrap items-center gap-x-2 border-b border-border">
              {group === "waiting" && <View className="h-2 w-2 rounded-full bg-amber-500" />}
              <Text accessibilityRole="header" className="text-lg font-t3-medium">
                {label}
              </Text>
              <Text className="grow text-sm text-foreground-muted">{rows.length}</Text>
              {group === "finished" && (
                <CalmButton
                  label={
                    pending?.action === "archive-all"
                      ? "Archiving…"
                      : more
                        ? `Archive All ${rows.length}`
                        : "Archive All"
                  }
                  accessibilityLabel={
                    more
                      ? `Archive All ${rows.length} Finished Sessions`
                      : "Archive All Finished Sessions"
                  }
                  disabled={pending !== null}
                  onPress={() =>
                    void act({ action: "archive-all", threadIds: rows.map((row) => row.threadId) })
                  }
                />
              )}
            </View>
            {page.map((row, index) => {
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
                sessionAge(row.lastActivity, nowMs),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <View key={threadId} className={index ? "border-t border-border" : ""}>
                  <View className="flex-row flex-wrap items-center gap-x-1 py-2">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Open Thread for ${title}, ${description}`}
                      onPress={() => onOpen(threadId)}
                      className="min-h-[44px] min-w-36 flex-1 flex-row items-center gap-3 py-2 active:opacity-60"
                    >
                      {agent && <AgentAvatar profile={agent.profile} size={32} />}
                      <View className="min-w-0 flex-1 gap-1">
                        <Text className="text-base font-t3-medium">{title}</Text>
                        <Text className="text-sm text-foreground/75">{description}</Text>
                      </View>
                    </Pressable>
                    <View className="ml-auto flex-row flex-wrap items-center">
                      {group === "stopped" && (
                        <>
                          <CalmButton
                            label="Resume"
                            accessibilityLabel={`Resume ${title}`}
                            disabled={pending !== null}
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
                            label="Open"
                            accessibilityLabel={`Open ${title}`}
                            onPress={() => onOpen(threadId)}
                          />
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`More Actions for ${title}`}
                            accessibilityState={{ expanded: expanded === threadId }}
                            className="min-h-[44px] min-w-[44px] items-center justify-center active:opacity-60"
                            onPress={() => setExpanded(expanded === threadId ? null : threadId)}
                          >
                            <Text className="text-base font-t3-medium">•••</Text>
                          </Pressable>
                        </>
                      )}
                    </View>
                  </View>
                  {group === "finished" && expanded === threadId && (
                    <View className="flex-row flex-wrap justify-end pb-2">
                      <CalmButton
                        label="Mark Handled"
                        accessibilityLabel={`Mark Handled ${title}`}
                        disabled={pending !== null}
                        onPress={() => void act({ action: "settle", threadId })}
                      />
                      <CalmButton
                        label="Archive"
                        accessibilityLabel={`Archive ${title}`}
                        disabled={pending !== null}
                        onPress={() => void act({ action: "archive", threadId })}
                      />
                    </View>
                  )}
                </View>
              );
            })}
            {more && (
              <CalmButton
                label="Show More Finished Sessions"
                onPress={() => setFinishedLimit((n) => n + 12)}
              />
            )}
          </View>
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
        className="min-h-[44px] justify-center"
      >
        <Text className="text-primary-text">Technical Details</Text>
      </Pressable>
      {open && <Text selectable>{text}</Text>}
    </View>
  );
}
