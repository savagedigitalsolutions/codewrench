import type { EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { relativeTime } from "../../lib/time";
import { useThreadShells } from "../../state/entities";
import { agentConversations } from "./agentConversations";

/** The agent's conversations on its environment, so an earlier one can be reopened. */
export function AgentConversationList(props: {
  readonly entry: { readonly agent: WorkspaceAgent; readonly environmentId: EnvironmentId };
  readonly onOpen: (threadId: string) => void;
}) {
  const threads = useThreadShells();
  const { agent, environmentId } = props.entry;
  const rows = useMemo(
    () => agentConversations(agent, environmentId, threads),
    [agent, environmentId, threads],
  );
  if (rows.length === 0) return null;
  return (
    <View className="gap-2">
      <Text className="px-1 text-sm font-t3-medium text-foreground-muted">Conversations</Text>
      {rows.map((row) => (
        <Pressable
          key={row.threadId}
          accessibilityRole="button"
          accessibilityLabel={`Open ${row.title}${row.main ? ", main conversation" : ""}`}
          className="flex-row items-center gap-3 rounded-2xl bg-grouped-card px-4 py-3 active:opacity-70"
          onPress={() => props.onOpen(row.threadId)}
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-base text-foreground" numberOfLines={1}>
              {row.title}
            </Text>
            <Text className="text-sm text-foreground-muted" numberOfLines={1}>
              {row.main
                ? `Main Conversation · ${relativeTime(row.updatedAt)}`
                : relativeTime(row.updatedAt)}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}
