import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { CallTextButton } from "./DirectorCallParts";
import { useDirectorCallColors } from "./directorCallColors";
import { useMobileDirectorCall } from "./mobileDirectorCallContext";
import { DIRECTOR_SPEECH_SPEEDS, DIRECTOR_VOICE_PRESETS } from "./speechChunks";

export function DirectorVoiceSettings({ onClose }: { readonly onClose: () => void }) {
  const call = useMobileDirectorCall();
  const colors = useDirectorCallColors();
  // The Director has one voice. Only a live work call can still use another.
  const picksVoice = Boolean(call.workStatus);
  return (
    <>
      <View className="min-h-[56px] flex-row items-center justify-between gap-3 px-5 pt-1">
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-base text-foreground">
            {picksVoice ? "Voice and Speed" : "Speed"}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {call.usingLocalVoice ? "Using the server’s voice" : "Using this phone’s voice"}
          </Text>
        </View>
        <CallTextButton label="Done" accessibilityLabel="Close voice settings" onPress={onClose} />
      </View>

      <View className={cn("flex-row gap-2 px-5 pt-3", picksVoice ? "pb-1" : "pb-3")}>
        {DIRECTOR_SPEECH_SPEEDS.map((speed) => {
          const selected = Math.abs(call.speechSpeed - speed) < 0.01;
          return (
            <Pressable
              key={speed}
              accessibilityRole="button"
              accessibilityLabel={`Speech speed ${speed}x`}
              accessibilityState={{ selected }}
              onPress={() => call.setSpeechSpeed(speed)}
              className="min-h-[44px] flex-1 items-center justify-center rounded-full active:opacity-70"
              style={{ backgroundColor: selected ? colors.tint : colors.bubble }}
            >
              <Text
                className={cn("font-t3-medium text-base", !selected && "text-foreground")}
                style={selected ? { color: colors.onTint } : undefined}
              >
                {speed}x
              </Text>
            </Pressable>
          );
        })}
      </View>

      {picksVoice ? (
        <ScrollView className="shrink" contentContainerClassName="px-5 pb-3 pt-1">
          {DIRECTOR_VOICE_PRESETS.map((preset, index) => {
            const selected = call.voiceId === preset.id;
            return (
              <Pressable
                key={preset.id}
                accessibilityRole="button"
                accessibilityLabel={`Use ${preset.label} voice`}
                accessibilityState={{ selected }}
                onPress={() => {
                  call.setVoiceId(preset.id);
                  void call.previewVoice(preset.id, call.speechSpeed);
                }}
                className={cn(
                  "min-h-[48px] flex-row items-center gap-3 active:opacity-60",
                  index > 0 && "border-t border-border",
                )}
              >
                <Text className="font-t3-medium text-base text-foreground">{preset.label}</Text>
                <Text className="min-w-0 flex-1 text-sm text-foreground-muted" numberOfLines={1}>
                  {preset.vibe}
                </Text>
                {selected ? (
                  <SymbolView
                    name="checkmark"
                    size={16}
                    tintColor={colors.tint}
                    type="monochrome"
                    weight="semibold"
                  />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </>
  );
}
