import {
  AGENT_BOARD_NEED_LABEL,
  AGENT_BOARD_STATUS_LABEL,
  type AgentBoardStatus,
} from "@t3tools/client-runtime/state/agent-board";
import { checkInsWaitingLabel } from "@t3tools/client-runtime/operations/agent-check-ins";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { AgentAvatar } from "../settings/AgentAvatar";
import type { MobileAgentBoardEntry } from "../../state/agent-board-entries";

const STATUS_TEXT: Record<AgentBoardStatus, string> = {
  "needs-you": "text-primary-text font-t3-medium",
  failed: "text-danger-foreground font-t3-medium",
  limited: "text-danger-foreground",
  working: "text-foreground",
  idle: "text-foreground-muted",
  "not-started": "text-foreground-muted",
};

/** What the row says under the name: why it needs you, who it is helping, or what it does. */
function detailLine(entry: MobileAgentBoardEntry): string {
  if (entry.need) return AGENT_BOARD_NEED_LABEL[entry.need];
  if (entry.askedBy) return `Answering ${entry.askedBy}`;
  if (entry.waitingOn.length > 0) return `Waiting On ${entry.waitingOn.join(", ")}`;
  return entry.agent.agent.profile.description || "Ready For Your Next Task";
}

/** One agent on the board: tap to talk to it, or open its details. */
export function AgentBoardRow(props: {
  readonly entry: MobileAgentBoardEntry;
  readonly disabled: boolean;
  readonly onOpen: () => void;
  readonly onDetails: () => void;
}) {
  const { entry } = props;
  const name = entry.agent.name;
  const status = AGENT_BOARD_STATUS_LABEL[entry.status];
  const detail = detailLine(entry);
  return (
    <View className="flex-row items-center gap-3 rounded-2xl bg-grouped-card px-3 py-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Talk to ${name}, ${status}, ${detail}`}
        className="flex-1 flex-row items-center gap-3 active:opacity-70"
        disabled={props.disabled}
        onPress={props.onOpen}
      >
        <AgentAvatar profile={entry.agent.agent.profile} size={44} />
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center gap-2">
            <Text
              className="min-w-0 shrink text-base font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {name}
            </Text>
            <Text className={`text-sm ${STATUS_TEXT[entry.status]}`} numberOfLines={1}>
              {status}
            </Text>
          </View>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {detail}
          </Text>
          {entry.pendingCheckIns > 0 ? (
            <Text className="text-sm font-t3-medium text-primary-text" numberOfLines={1}>
              {checkInsWaitingLabel(entry.pendingCheckIns)}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${name} details`}
        className="rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
        onPress={props.onDetails}
      >
        <Text className="text-sm text-foreground-muted">Details</Text>
      </Pressable>
    </View>
  );
}
