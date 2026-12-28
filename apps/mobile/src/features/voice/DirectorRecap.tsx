import { Pressable, View } from "react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { useMobileDirectorCall } from "./mobileDirectorCallContext";

export function DirectorRecap({
  targets,
}: {
  targets: readonly { environmentId: EnvironmentId }[];
}) {
  const { active, lastRecap: recap, startCall, dismissRecap } = useMobileDirectorCall();
  if (active || !recap || !targets.some((t) => t.environmentId === recap.environmentId))
    return null;
  const { environmentId, label, durationSec, highlights, unconfirmed, actionsTaken, followUps } =
    recap;
  const topics = (highlights?.length ? highlights : unconfirmed ? [] : [recap.lastSummary]).filter(
    (topic) => !followUps?.includes(topic),
  );
  return (
    <View className="mb-2 gap-2 rounded-3xl border border-border bg-grouped-card px-4 pb-3 pt-1">
      <View className="flex-row items-center gap-2">
        <View className="min-w-0 flex-1">
          <Text className="font-t3-bold text-base text-foreground">Last Briefing Recap</Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {label} ·{" "}
            {durationSec >= 60
              ? `${Math.floor(durationSec / 60)}m ${durationSec % 60}s`
              : `${durationSec}s`}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss call recap"
          onPress={dismissRecap}
          className="h-[44px] w-[44px] items-center justify-center rounded-full active:opacity-60"
        >
          <SymbolView name="xmark" size={15} tintColorClassName="accent-icon" type="monochrome" />
        </Pressable>
      </View>
      {topics.map((topic) => (
        <Text key={topic} className="text-base leading-6 text-foreground">
          {topic}
        </Text>
      ))}
      {actionsTaken.length ? (
        <Text className="text-sm leading-5 text-foreground-muted">
          Opened · {actionsTaken.join(" · ")}
        </Text>
      ) : null}
      {unconfirmed ? (
        <View className="gap-1">
          <Text className="font-t3-bold text-sm text-foreground">Left Unconfirmed</Text>
          <Text className="text-sm leading-5 text-foreground">{unconfirmed}</Text>
        </View>
      ) : null}
      {followUps?.length ? (
        <View className="gap-1">
          <Text className="font-t3-bold text-sm text-foreground">Open at Last Check</Text>
          <Text className="text-sm leading-5 text-foreground">{followUps.join(" · ")}</Text>
        </View>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Review current agenda with Director"
        onPress={() =>
          void startCall({ environmentId, label, initialPrompt: "Walk me through what's open" })
        }
        className="min-h-[44px] flex-row items-center justify-center gap-2 rounded-full border border-border bg-card px-3 active:opacity-70"
      >
        <SymbolView name="mic" size={17} tintColorClassName="accent-foreground" />
        <Text className="shrink text-center font-t3-medium text-base text-foreground">
          Review Current Agenda
        </Text>
      </Pressable>
    </View>
  );
}
