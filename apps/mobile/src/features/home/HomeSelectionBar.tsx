import { resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import type { MenuAction } from "@react-native-menu/menu";
import { useMemo } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { cn } from "../../lib/cn";
import type { HomeBulkAction } from "./bulk-thread-selection";

const ACTIONS: ReadonlyArray<{
  readonly action: HomeBulkAction;
  readonly label: string;
  readonly icon: AppSymbolName;
}> = [
  { action: "read", label: "Read", icon: "envelope.open" },
  { action: "settle", label: "Settle", icon: "checkmark.circle" },
  { action: "snooze", label: "Snooze", icon: "clock" },
  { action: "archive", label: "Archive", icon: "archivebox" },
  { action: "stop", label: "Stop", icon: "stop.fill" },
];

/**
 * Home's selection bar: Cancel, how many are selected, Select all, and the bulk actions. Each
 * action shows how many of the selected threads it would change and is disabled at zero.
 */
export function HomeSelectionBar(props: {
  readonly selectedCount: number;
  readonly allSelected: boolean;
  readonly busy: boolean;
  /** Per action, how many selected threads it would change. */
  readonly targetCounts: Readonly<Record<HomeBulkAction, number>>;
  readonly onCancel: () => void;
  readonly onToggleAll: () => void;
  readonly onAction: (action: Exclude<HomeBulkAction, "snooze">) => void;
  readonly onSnooze: (snoozedUntil: string) => void;
}) {
  const insets = useSafeAreaInsets();
  // Presets are resolved when the bar renders; the menu re-resolves on every selection change.
  const snoozePresets = useMemo(
    () => resolveSnoozePresets(new Date()),
    [props.selectedCount, props.targetCounts.snooze],
  );
  const snoozeActions = useMemo<MenuAction[]>(
    () =>
      snoozePresets.map((preset) => ({
        id: preset.id,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
    [snoozePresets],
  );
  return (
    <View
      className="absolute left-3 right-3 rounded-2xl border border-border-subtle bg-sheet px-2 pt-2 shadow-lg"
      style={{ bottom: Math.max(insets.bottom, 12) + 8, paddingBottom: 8 }}
    >
      <View className="flex-row items-center justify-between px-2 pb-2">
        <Pressable accessibilityRole="button" hitSlop={12} onPress={props.onCancel}>
          <Text className="font-t3-medium text-foreground">Cancel</Text>
        </Pressable>
        <Text className="font-t3-semibold text-foreground" accessibilityLiveRegion="polite">
          {props.selectedCount === 0 ? "Select sessions" : `${props.selectedCount} selected`}
        </Text>
        <Pressable accessibilityRole="button" hitSlop={12} onPress={props.onToggleAll}>
          <Text className="font-t3-medium text-foreground">
            {props.allSelected ? "Select none" : "Select all"}
          </Text>
        </Pressable>
      </View>
      <View className="flex-row">
        {ACTIONS.map(({ action, label, icon }) => {
          const count = props.targetCounts[action];
          const disabled = props.busy || count === 0;
          const button = (
            <View className={cn("items-center gap-1 rounded-xl py-1.5", disabled && "opacity-40")}>
              <SymbolView name={icon} size={20} tintColorClassName="accent-icon" />
              <Text className="text-xs text-foreground">
                {count > 0 && count < props.selectedCount ? `${label} ${count}` : label}
              </Text>
            </View>
          );
          const accessibilityLabel = `${label} ${count} of ${props.selectedCount} selected`;
          if (action === "snooze") {
            return (
              <View key={action} className="flex-1">
                {disabled ? (
                  button
                ) : (
                  <ControlPillMenu
                    accessibilityLabel={accessibilityLabel}
                    actions={snoozeActions}
                    title="Snooze until"
                    onPressAction={({ nativeEvent }) => {
                      const preset = snoozePresets.find((item) => item.id === nativeEvent.event);
                      if (preset) props.onSnooze(preset.snoozedUntil);
                    }}
                  >
                    {button}
                  </ControlPillMenu>
                )}
              </View>
            );
          }
          return (
            <Pressable
              key={action}
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={{ disabled }}
              className="flex-1"
              disabled={disabled}
              onPress={() => props.onAction(action)}
            >
              {button}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
