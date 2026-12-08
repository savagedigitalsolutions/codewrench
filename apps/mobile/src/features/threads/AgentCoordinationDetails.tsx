import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

/** Keep coordination inspectable without presenting it as a human chat bubble. */
export function AgentCoordinationDetails({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <View className="mb-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Agent coordination"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-11 flex-row items-center gap-2"
      >
        <Text className="text-xs text-foreground-muted">
          {expanded ? "▾" : "▸"} Agent coordination
        </Text>
      </Pressable>
      {expanded ? <View className="border-l border-border-subtle pl-3">{children}</View> : null}
    </View>
  );
}
