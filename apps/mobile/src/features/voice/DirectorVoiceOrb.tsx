import {
  createVoiceMeter,
  type VoiceMeter,
} from "@t3tools/client-runtime/voice-conversation/meter";
import { Image } from "expo-image";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  useReducedMotion,
  withTiming,
} from "react-native-reanimated";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { directorOrb, skyDirectorOrb } from "./directorOrbAssets";
import type { MobileDirectorCallPhase } from "./mobileDirectorCallContext";

type DirectorVoiceOrbSize = "mini" | "compact" | "hero";

export type OrbStatus = "attention" | "delegating" | "completed" | "offline" | "ready";
interface DirectorVoiceOrbProps {
  readonly status?: OrbStatus;
  readonly phase: MobileDirectorCallPhase;
  readonly size?: DirectorVoiceOrbSize;
  /** Points across. The orb keeps this size in every phase. */
  readonly dimension?: number;
  readonly onPress?: () => void;
  readonly onPressIn?: () => void;
  readonly onPressOut?: () => void;
  readonly accessibilityLabel?: string;
  /** Says a tap does nothing right now. The press still ends normally, so a hold can finish. */
  readonly accessibilityDisabled?: boolean;
}

const silentMeter = createVoiceMeter();

const SIZE_PX: Record<DirectorVoiceOrbSize, number> = {
  mini: 32,
  compact: 62,
  hero: 184,
};

const GOLD = {
  idle: "#ffc15c",
  connecting: "#ff9b40",
  listening: "#ffe9a8",
  thinking: "#ff9845",
  transcribing: "#ff9845",
  speaking: "#ffcd63",
} satisfies Record<MobileDirectorCallPhase, string>;

const FAST_FADE_MS = 420;

/**
 * Director's orb. It never changes size: talking and listening show in `DirectorCallGlow`,
 * and thinking plays the same drawings faster.
 */
export function DirectorVoiceOrb({
  phase,
  status = "ready",
  size = "hero",
  dimension = SIZE_PX[size],
  onPress,
  onPressIn,
  onPressOut,
  accessibilityLabel,
  accessibilityDisabled = false,
}: DirectorVoiceOrbProps) {
  const mini = size === "mini";
  const { themeAppearance } = useAppearancePreferences();
  const sky = themeAppearance === "light";
  const artwork = sky ? skyDirectorOrb : directorOrb;
  const still = useReducedMotion();
  const [failedSource, setFailedSource] = useState<number | null>(null);
  const [failedFast, setFailedFast] = useState<number | null>(null);
  const source = artwork[size];
  const animate = status !== "offline" && !mini && !still && source !== failedSource;
  const busy = phase === "thinking" || phase === "connecting" || phase === "transcribing";
  const wantsFast = busy && animate && artwork.fast !== failedFast;

  // Load the fast copy only when it is needed, and keep it until it has faded out.
  const [fastMounted, setFastMounted] = useState(wantsFast);
  const [fastLoaded, setFastLoaded] = useState(false);
  if (wantsFast && !fastMounted) setFastMounted(true);
  const showFast = wantsFast && fastLoaded;
  const fast = useSharedValue(0);
  useEffect(() => {
    fast.set(withTiming(showFast ? 1 : 0, { duration: FAST_FADE_MS }));
  }, [fast, showFast]);
  useEffect(() => {
    if (wantsFast || !fastMounted) return;
    const timer = setTimeout(() => {
      setFastMounted(false);
      setFastLoaded(false);
    }, FAST_FADE_MS);
    return () => clearTimeout(timer);
  }, [wantsFast, fastMounted]);
  // One copy is always solid during the change, so the orb never turns see-through.
  const slowStyle = useAnimatedStyle(() => ({ opacity: Math.min(1, 2 - fast.value * 2) }));
  const fastStyle = useAnimatedStyle(() => ({ opacity: Math.min(1, fast.value * 2) }));

  const wave = useSharedValue(0);
  useEffect(() => {
    wave.set(0);
    if (still || mini) return;
    if (status === "completed") {
      wave.set(withTiming(1, { duration: 680, easing: Easing.out(Easing.cubic) }));
    } else if (status === "delegating" || status === "attention") {
      wave.set(
        withRepeat(
          withTiming(1, { duration: 1900, easing: Easing.inOut(Easing.sin) }),
          -1,
          status === "attention",
        ),
      );
    }
    return () => cancelAnimation(wave);
  }, [still, mini, status, wave]);
  const rim = useAnimatedStyle(() => ({
    opacity: status === "attention" ? 0.18 + wave.value * 0.6 : (1 - wave.value) * 0.8,
    transform: [
      { rotate: (status === "delegating" ? wave.value * 360 : 0) + "deg" },
      { scale: status === "attention" ? 0.91 + wave.value * 0.09 : 0.72 + wave.value * 0.38 },
    ],
  }));

  const fill = { width: dimension, height: dimension };
  const content = (
    <View
      pointerEvents="none"
      style={{
        ...fill,
        alignItems: "center",
        justifyContent: "center",
        opacity: status === "offline" ? 0.42 : 1,
      }}
    >
      <Animated.View style={[slowStyle, fill]}>
        <Image
          key={themeAppearance}
          placeholder={artwork.mini}
          placeholderContentFit="contain"
          source={animate || mini ? source : artwork.still}
          style={fill}
          contentFit="contain"
          useAppleWebpCodec={false}
          autoplay={animate}
          accessible={false}
          onError={animate ? () => setFailedSource(source) : undefined}
        />
      </Animated.View>
      {fastMounted ? (
        <Animated.View style={[fastStyle, { position: "absolute" }, fill]}>
          <Image
            key={themeAppearance}
            source={artwork.fast}
            style={fill}
            contentFit="contain"
            useAppleWebpCodec={false}
            autoplay
            accessible={false}
            onLoad={() => setFastLoaded(true)}
            onError={() => setFailedFast(artwork.fast)}
          />
        </Animated.View>
      ) : null}
      {!still && !mini && status !== "offline" && status !== "ready" ? (
        <Animated.View
          style={[
            rim,
            {
              position: "absolute",
              ...fill,
              borderRadius: dimension / 2,
              borderWidth: 1.5,
              borderColor: status === "delegating" ? "transparent" : sky ? "#429cf6" : "#ffbf5e",
              borderTopColor: sky ? "#63caff" : "#ffd996",
              borderBottomColor: sky ? "#358cea" : "#ffb23c",
            },
          ]}
        />
      ) : null}
    </View>
  );

  if (!onPress && !onPressIn && !onPressOut) {
    return content;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? "Voice orb"}
      accessibilityState={{ disabled: accessibilityDisabled }}
      hitSlop={mini ? 6 : 0}
      onPress={onPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      style={{ ...fill, alignItems: "center", justifyContent: "center" }}
    >
      {content}
    </Pressable>
  );
}

const EQ_BARS = [
  { id: "eq-0", weight: 0.55, index: 0 },
  { id: "eq-1", weight: 0.9, index: 1 },
  { id: "eq-2", weight: 1.0, index: 2 },
  { id: "eq-3", weight: 0.78, index: 3 },
  { id: "eq-4", weight: 0.48, index: 4 },
] as const;

export function DirectorMiniEqualizer({
  phase,
  audioLevel: fixedLevel,
  meter = silentMeter,
  height = 16,
  color,
}: {
  readonly color?: string;
  readonly phase: MobileDirectorCallPhase;
  readonly meter?: VoiceMeter;
  readonly audioLevel?: number;
  readonly height?: number;
}) {
  const sample = useSyncExternalStore(meter.subscribe, meter.getSnapshot);
  const audioLevel = fixedLevel ?? sample.audioLevel;
  const isSpeaking = phase === "speaking";
  const isListening = phase === "listening";
  const isBusy = phase === "thinking" || phase === "transcribing" || phase === "connecting";
  const pulse = useSharedValue(0.35);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    if (reducedMotion || (!isSpeaking && !isBusy)) {
      pulse.set(0.22);
      return;
    }
    pulse.set(
      withRepeat(
        withTiming(isSpeaking ? 1 : 0.65, {
          duration: isSpeaking ? 360 : 540,
          easing: Easing.inOut(Easing.sin),
        }),
        -1,
        true,
      ),
    );
    return () => cancelAnimation(pulse);
  }, [isBusy, isSpeaking, pulse, reducedMotion]);

  const clampedLevel = reducedMotion ? 0.5 : Math.max(0.15, Math.min(1, audioLevel));
  const { themeAppearance } = useAppearancePreferences();
  const barColor =
    themeAppearance === "light"
      ? isListening
        ? "#1674bc"
        : "#2463ac"
      : phase === "idle"
        ? "#94a3b8"
        : GOLD[phase];

  return (
    <View
      className="flex-row items-center gap-[2.5px]"
      style={{ height }}
      accessibilityElementsHidden
    >
      {EQ_BARS.map((bar) => (
        <EqualizerBar
          key={bar.id}
          weight={bar.weight}
          index={bar.index}
          height={height}
          color={color ?? barColor}
          isListening={isListening}
          level={clampedLevel}
          pulse={pulse}
        />
      ))}
    </View>
  );
}

function EqualizerBar({
  weight,
  index,
  height,
  color,
  isListening,
  level,
  pulse,
}: {
  readonly weight: number;
  readonly index: number;
  readonly height: number;
  readonly color: string;
  readonly isListening: boolean;
  readonly level: number;
  readonly pulse: ReturnType<typeof useSharedValue<number>>;
}) {
  const animatedStyle = useAnimatedStyle(() => {
    const dynamic = isListening
      ? Math.max(0.22, Math.min(1, level * weight * 1.15))
      : Math.max(0.2, Math.min(1, (index % 2 === 0 ? pulse.value : 1.15 - pulse.value) * weight));
    return {
      height: Math.max(3, Math.round(height * dynamic)),
    };
  });

  return (
    <Animated.View
      style={[
        {
          width: 3,
          borderRadius: 99,
          backgroundColor: color,
        },
        animatedStyle,
      ]}
    />
  );
}
