import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { Alert, Pressable, View } from "react-native";
import Svg, { Circle } from "react-native-svg";

import { AppText as Text } from "../../components/AppText";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { contextWindowDetail, contextWindowLabel } from "./contextWindowPresentation";

const SIZE = 18;
const STROKE = 2.5;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * How full the thread's context window is, as a small ring beside the model control, the same
 * reading as the web composer's meter. Red above 90%.
 */
export function ContextWindowRing(props: { readonly usage: ContextWindowSnapshot }) {
  const theme = useUniwindTheme();
  const percentage = Math.max(0, Math.min(100, props.usage.usedPercentage ?? 0));
  const overloaded = percentage > 90;
  const label = contextWindowLabel(props.usage);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Context window ${label} used`}
      hitSlop={8}
      className="flex-row items-center gap-1 px-1.5 active:opacity-60"
      onPress={() => Alert.alert("Context window", contextWindowDetail(props.usage))}
    >
      <View style={{ width: SIZE, height: SIZE, transform: [{ rotate: "-90deg" }] }}>
        <Svg width={SIZE} height={SIZE}>
          <Circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke={theme["--color-border"]}
            strokeWidth={STROKE}
          />
          <Circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke={overloaded ? theme["--color-danger-foreground"] : theme["--color-icon-muted"]}
            strokeWidth={STROKE}
            strokeLinecap="round"
            strokeDasharray={`${CIRCUMFERENCE} ${CIRCUMFERENCE}`}
            strokeDashoffset={CIRCUMFERENCE * (1 - percentage / 100)}
          />
        </Svg>
      </View>
      <Text
        className={overloaded ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"}
      >
        {label}
      </Text>
    </Pressable>
  );
}
