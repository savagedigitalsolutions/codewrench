import { useSyncExternalStore } from "react";
import { Alert, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "./AppText";

type Notice = {
  label: string;
  undo?: (() => Promise<void>) | undefined;
  detail?: string | undefined;
};
let notice: Notice | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const publish = () => listeners.forEach((listener) => listener());
/** A short notice above the bottom edge; with `undo` it offers Undo for six seconds. */
export function showUndoNotice(label: string, undo?: () => Promise<void>, detail?: string) {
  clearTimeout(timer);
  notice = { label, undo, detail };
  publish();
  timer = setTimeout(() => {
    notice = null;
    publish();
  }, 6000);
}
export function UndoNotice() {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => notice,
  );
  const insets = useSafeAreaInsets();
  if (!current) return null;
  const undo = current.undo;
  return (
    <View
      accessibilityLiveRegion="polite"
      className="absolute left-4 right-4 flex-row items-center justify-between rounded-xl border border-border-subtle bg-sheet p-4"
      style={{ bottom: insets.bottom + 16 }}
    >
      <View className="flex-1">
        <Text className="text-foreground">{current.label}</Text>
        {current.detail ? (
          <Text className="mt-0.5 text-xs text-foreground-muted">{current.detail}</Text>
        ) : null}
      </View>
      {undo ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Undo ${current.label}`}
          hitSlop={12}
          onPress={() => {
            notice = null;
            clearTimeout(timer);
            publish();
            void undo().catch((error: unknown) =>
              Alert.alert(
                "Could Not Undo",
                error instanceof Error
                  ? error.message
                  : "Please try the action from the session menu.",
              ),
            );
          }}
        >
          <Text className="font-t3-semibold text-foreground">Undo</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
