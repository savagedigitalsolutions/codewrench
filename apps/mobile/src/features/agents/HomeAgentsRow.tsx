import { summarizeAgentBoard } from "@t3tools/client-runtime/state/agent-board";
import { useNavigation } from "@react-navigation/native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useAgentBoard } from "../../state/agent-board";

/**
 * The way into Agents from the top of the thread list. Agent conversations are kept out of that
 * list, so this row is where they are found, with what each needs at a glance.
 */
export function HomeAgentsRow() {
  const navigation = useNavigation();
  const { entries, loaded } = useAgentBoard();
  if (!loaded || entries.length === 0) return null;
  const { counts, label } = summarizeAgentBoard(entries);
  const checkIns = entries.reduce((sum, entry) => sum + entry.pendingCheckIns, 0);
  const urgent = counts["needs-you"] > 0 || counts.failed > 0 || checkIns > 0;
  const detail = checkIns > 0 ? `${label} · ${checkIns} Check-Ins` : label;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Agents, ${detail}`}
      className="mx-4 mb-2 mt-1 min-h-14 flex-row items-center gap-3 rounded-2xl bg-grouped-card px-4 py-3 active:opacity-70"
      onPress={() => navigation.navigate("Agents")}
    >
      <SymbolView
        name="person.2"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-medium text-foreground">Agents</Text>
        <Text
          className={
            urgent ? "text-sm font-t3-medium text-primary-text" : "text-sm text-foreground-muted"
          }
          numberOfLines={1}
        >
          {detail}
        </Text>
      </View>
      <SymbolView
        name="chevron.right"
        size={16}
        tintColorClassName="accent-chevron"
        type="monochrome"
        weight="semibold"
      />
    </Pressable>
  );
}
