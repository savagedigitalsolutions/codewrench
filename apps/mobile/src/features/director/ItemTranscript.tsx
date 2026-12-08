import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { View } from "react-native";
import { AppText } from "../../components/AppText";
import { useEnvironmentThread } from "../../state/threads";
import { ActionButton } from "../settings/components/ActionButton";

export function ItemTranscript(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onClose: () => void;
  onOpen: () => void;
}) {
  const state = useEnvironmentThread(props.environmentId, props.threadId);
  const thread = Option.getOrNull(state.data);
  const error = Option.getOrNull(state.error);
  return (
    <View className="gap-3">
      <AppText accessibilityRole="header">Live Transcript</AppText>
      <ActionButton label="Open Full Thread" onPress={props.onOpen} />
      <ActionButton label="Close" onPress={props.onClose} />
      {error && <AppText accessibilityRole="alert">{error}</AppText>}
      {!thread && !error && (
        <AppText>
          {state.status === "deleted" ? "Session Unavailable" : "Loading Transcript…"}
        </AppText>
      )}
      {thread && !thread.messages.length && <AppText>No Messages Yet</AppText>}
      {thread?.messages
        .slice(-100)
        .reverse()
        .map((message) => (
          <View key={message.id}>
            <AppText className="capitalize font-t3-medium">{message.role}</AppText>
            <AppText selectable>{message.text}</AppText>
          </View>
        ))}
    </View>
  );
}
