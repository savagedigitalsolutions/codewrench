import { useEffect, useId, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import * as Speech from "expo-speech";
import { createPlanSpeechController } from "@t3tools/shared/planSpeech";

const reader = createPlanSpeechController({
  stop: () => Speech.stop(),
  speak: (text, callbacks) =>
    Speech.speak(text, {
      useApplicationAudioSession: false,
      onDone: callbacks.onDone,
      onError: (error) => callbacks.onError(error),
      onStopped: () => callbacks.onError(new Error("Reading was interrupted.")),
    }),
});

export function PlanSpeakButton({ markdown }: { readonly markdown: string }) {
  const ownerId = useId();
  const state = useSyncExternalStore(
    reader.subscribe,
    reader.getSnapshot,
    reader.getServerSnapshot,
  );
  const speaking = state.ownerId === ownerId && state.status === "speaking";
  const error = state.ownerId === ownerId ? state.error : null;
  const disabled = !markdown.trim();
  useEffect(() => {
    if (!markdown.trim()) return;
    return () => reader.stop(ownerId);
  }, [markdown, ownerId]);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={speaking ? "Stop reading plan" : "Read plan aloud"}
        accessibilityState={{ selected: speaking, disabled }}
        disabled={disabled}
        hitSlop={8}
        className="p-2"
        onPress={() => (speaking ? reader.stop(ownerId) : reader.start(ownerId, markdown))}
      >
        <Text className="font-t3-medium text-foreground">{speaking ? "Stop" : "Speak"}</Text>
      </Pressable>
      {error ? (
        <Text accessibilityRole="alert" className="text-xs text-foreground-muted">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
