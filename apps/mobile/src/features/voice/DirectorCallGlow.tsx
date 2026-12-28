import type { VoiceMeter } from "@t3tools/client-runtime/voice-conversation/meter";
import { useEffect } from "react";
import { View, useWindowDimensions } from "react-native";
import Animated, {
  Easing,
  cancelAnimation,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Defs, Ellipse, RadialGradient, Stop } from "react-native-svg";

import { type CallLight, useDirectorCallColors } from "./directorCallColors";
import type { MobileDirectorCallPhase } from "./mobileDirectorCallContext";

// Every wave repeats a whole number of times in one loop, so the loop has no visible seam.
const LOOP_MS = 15_000;
const SPEAKING_BREATHS = 4;
const LISTENING_BREATHS = 3;
// Draw each light small and enlarge it: it is only a soft gradient, and a full-size one would
// cost several screens of memory.
const DRAWN_AT = 0.25;
const FADE = [0, 0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1].map((offset) => ({
  offset,
  opacity: (1 + Math.cos(Math.PI * offset)) / 2,
}));

interface DirectorCallGlowProps {
  readonly phase: MobileDirectorCallPhase;
  readonly meter: VoiceMeter;
  /** Muted, on hold or interrupted: no light, because nobody is being heard. */
  readonly quiet: boolean;
}

/**
 * The light behind the call. It breathes from the top while Director talks and from the bottom
 * while it listens. The voice makes it swell, and it fades as a pause gets close to sending.
 */
export function DirectorCallGlow({ phase, meter, quiet }: DirectorCallGlowProps) {
  const colors = useDirectorCallColors();
  const still = useReducedMotion();
  const listening = phase === "listening" && !quiet;
  const speaking = phase === "speaking" && !quiet;

  const clock = useSharedValue(0);
  useEffect(() => {
    if (still || quiet) return;
    clock.set(0);
    clock.set(withRepeat(withTiming(1, { duration: LOOP_MS, easing: Easing.linear }), -1, false));
    return () => cancelAnimation(clock);
  }, [clock, quiet, still]);

  const top = useSharedValue(0);
  const bottom = useSharedValue(0);
  useEffect(() => {
    top.set(withTiming(quiet ? 0 : speaking ? 1 : listening ? 0.12 : 0.4, { duration: 700 }));
    bottom.set(withTiming(listening ? 1 : 0, { duration: 700 }));
  }, [bottom, listening, quiet, speaking, top]);

  // Read the meter outside React, so a voice level never redraws the screen.
  const level = useSharedValue(0);
  const pause = useSharedValue(0);
  useEffect(() => {
    const read = () => {
      const sample = meter.getSnapshot();
      const loud = still ? 0 : Math.max(0, Math.min(1, sample.audioLevel));
      level.set(withTiming(loud, { duration: 220 }));
      pause.set(withTiming(Math.max(0, Math.min(1, sample.silenceProgress)), { duration: 160 }));
    };
    read();
    return meter.subscribe(read);
  }, [level, meter, pause, still]);

  const topStyle = useAnimatedStyle(() => ({ opacity: top.value }));
  const bottomStyle = useAnimatedStyle(() => ({ opacity: bottom.value * (1 - pause.value * 0.6) }));

  return (
    <View pointerEvents="none" accessible={false} className="absolute inset-0 overflow-hidden">
      <Animated.View className="absolute inset-0" style={topStyle}>
        {colors.speaking.map((light, index) => (
          <Light
            key={light.color}
            light={light}
            index={index}
            breaths={SPEAKING_BREATHS}
            clock={clock}
            level={level}
          />
        ))}
      </Animated.View>
      <Animated.View className="absolute inset-0" style={bottomStyle}>
        {colors.listening.map((light, index) => (
          <Light
            key={light.color}
            light={light}
            index={index}
            breaths={LISTENING_BREATHS}
            clock={clock}
            level={level}
          />
        ))}
      </Animated.View>
    </View>
  );
}

function Light({
  light,
  index,
  breaths,
  clock,
  level,
}: {
  readonly light: CallLight;
  readonly index: number;
  readonly breaths: number;
  readonly clock: SharedValue<number>;
  readonly level: SharedValue<number>;
}) {
  const screen = useWindowDimensions();
  const x = screen.width / 390;
  const y = screen.height / 844;
  const width = light.rx * 2 * x * DRAWN_AT;
  const height = light.ry * 2 * y * DRAWN_AT;
  // Each light runs a third of a breath behind the last one, which reads as a wave.
  const offset = index / 3;
  const drift = index === 0 ? 24 * x : 70 * x;
  const motion = useAnimatedStyle(() => {
    const breath = Math.sin(2 * Math.PI * (clock.value * breaths - offset));
    const sway = Math.sin(2 * Math.PI * (clock.value * (breaths - 1) + offset));
    return {
      opacity: 0.76 + breath * 0.24,
      transform: [
        { translateX: sway * drift },
        { scaleX: (1 + breath * 0.1) / DRAWN_AT },
        { scaleY: (1.08 + breath * 0.28 + level.value * 0.24) / DRAWN_AT },
      ],
    };
  });
  const id = `call-light-${light.color.slice(1)}`;

  return (
    <Animated.View
      style={[
        {
          position: "absolute",
          left: light.cx * x - width / 2,
          top: light.cy * y - height / 2,
          width,
          height,
        },
        motion,
      ]}
    >
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          <RadialGradient id={id} cx="50%" cy="50%" r="50%">
            {FADE.map((stop) => (
              <Stop
                key={stop.offset}
                offset={stop.offset}
                stopColor={light.color}
                stopOpacity={stop.opacity * light.alpha}
              />
            ))}
          </RadialGradient>
        </Defs>
        <Ellipse cx={50} cy={50} rx={50} ry={50} fill={`url(#${id})`} />
      </Svg>
    </Animated.View>
  );
}
