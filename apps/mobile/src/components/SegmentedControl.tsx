import { Platform, Pressable, View } from "react-native";
import Animated, { Easing, LinearTransition, ReduceMotion } from "react-native-reanimated";
import { AppText as Text } from "./AppText";
import { cn } from "../lib/cn";
import { MaterialSegmentedControl } from "./MaterialSegmentedControl";
import type { SegmentedControlProps } from "./SegmentedControl.types";

export type { SegmentedControlProps } from "./SegmentedControl.types";

export function SegmentedControl<Value extends number | string>(
  props: SegmentedControlProps<Value>,
) {
  const compact = props.size === "compact";
  if (Platform.OS === "android") {
    return <MaterialSegmentedControl {...props} />;
  }
  const activeIndex = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.selected),
  );
  return (
    <View
      accessible={false}
      className={cn(
        "flex-row overflow-hidden p-0.5",
        "rounded-full border border-border/80 border-continuous bg-grouped-card",
        props.className,
      )}
    >
      <View className="flex-1 flex-row relative">
        <Animated.View
          pointerEvents="none"
          layout={LinearTransition.duration(200)
            .easing(Easing.out(Easing.cubic))
            .reduceMotion(ReduceMotion.System)}
          className="absolute inset-y-0 rounded-full border border-border/70 bg-card shadow-xs"
          style={{
            width: `${100 / props.options.length}%`,
            start: `${(activeIndex * 100) / props.options.length}%`,
          }}
        />
        {props.options.map((option) => {
          const active = option.value === props.selected;
          return (
            <Pressable
              key={String(option.value)}
              accessibilityRole={Platform.OS === "ios" ? "button" : (props.role ?? "button")}
              accessibilityLabel={option.accessibilityLabel ?? option.label}
              accessibilityState={{ selected: active }}
              onPress={() => props.onSelect(option.value)}
              className={cn(
                "flex-1 items-center justify-center rounded-full",
                compact ? "h-8" : "h-10",
              )}
            >
              <Text
                className={cn(
                  compact ? "text-xs" : "text-sm",
                  active ? "font-t3-bold text-foreground" : "font-t3-medium text-foreground-muted",
                )}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
