import { useState } from "react";
import { useTheme } from "../hooks/useTheme";
import goldMini from "../../../mobile/assets/director/director-mini.png";
import goldStill from "../../../mobile/assets/director/director-still.webp";
import goldCompact from "../../../mobile/assets/director/director-compact.webp";
import goldHero from "../../../mobile/assets/director/director-call.webp";
import goldFast from "../../../mobile/assets/director/director-call-fast.webp";
import skyMini from "../../../mobile/assets/director/director-sky-mini.png";
import skyStill from "../../../mobile/assets/director/director-sky-still.webp";
import skyCompact from "../../../mobile/assets/director/director-sky-compact.webp";
import skyHero from "../../../mobile/assets/director/director-sky-call.webp";
import skyFast from "../../../mobile/assets/director/director-sky-call-fast.webp";

export type DirectorOrbPhase =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "muted"
  | "error";

type DirectorOrbSize = "mini" | "compact" | "hero";

const SIZE_PX: Record<DirectorOrbSize, number> = {
  mini: 24,
  compact: 40,
  hero: 152,
};

const artwork = {
  light: { mini: skyMini, compact: skyCompact, hero: skyHero, fast: skyFast, still: skyStill },
  dark: { mini: goldMini, compact: goldCompact, hero: goldHero, fast: goldFast, still: goldStill },
};

/** The orb keeps one size. While it works something out, the same animation runs faster. */
export function DirectorVoiceOrb({
  phase,
  size = "compact",
  silenceProgress = 0,
}: {
  phase: DirectorOrbPhase;
  size?: DirectorOrbSize;
  /** Normalized 0..1 silence-commit countdown progress after user stops talking. */
  silenceProgress?: number;
}) {
  const { resolvedTheme } = useTheme();
  const art = artwork[resolvedTheme];
  const [failed, setFailed] = useState<string | null>(null);
  const source = art[size];
  const still = size === "mini" ? art.mini : art.still;
  const animate = size !== "mini" && phase !== "muted" && phase !== "error" && failed !== source;
  const px = SIZE_PX[size];
  // The faster copy is a large file, so it loads the first time it is needed and then stays.
  const hurrying = phase === "thinking" || phase === "connecting";
  const [hurried, setHurried] = useState(hurrying);
  if (hurrying && !hurried) setHurried(true);
  const progress = Math.max(0, Math.min(1, silenceProgress));
  const layer = (src: string, name: "normal" | "fast") => (
    <picture data-voice-orb-layer={name}>
      {animate && <source media="(prefers-reduced-motion: no-preference)" srcSet={src} />}
      <img
        alt=""
        draggable={false}
        src={still}
        width={px}
        height={px}
        onError={animate ? () => setFailed(source) : undefined}
      />
    </picture>
  );

  return (
    <span
      data-voice-orb=""
      data-voice-orb-phase={phase}
      data-voice-orb-size={size}
      aria-hidden="true"
      style={{ width: px, height: px }}
    >
      {layer(source, "normal")}
      {/* Kept underneath once loaded, so speeding up fades over instead of blinking. */}
      {size === "hero" && hurried && layer(art.fast, "fast")}
      {phase === "listening" && progress > 0.02 && (
        <svg viewBox="0 0 100 100" focusable="false">
          <circle
            cx="50"
            cy="50"
            r="47"
            pathLength="100"
            fill="none"
            stroke="currentColor"
            strokeWidth={size === "hero" ? 2 : 4}
            strokeLinecap="round"
            strokeDasharray="100"
            strokeDashoffset={100 * (1 - progress)}
            transform="rotate(-90 50 50)"
          />
        </svg>
      )}
    </span>
  );
}

const EQ_BAR_IDS = ["b1", "b2", "b3", "b4", "b5"] as const;

export function DirectorMiniEqualizer({
  active = true,
  phase = "speaking",
}: {
  active?: boolean;
  phase?: DirectorOrbPhase;
}) {
  return (
    <span
      data-voice-eq=""
      data-voice-eq-active={active ? "true" : "false"}
      data-voice-eq-phase={phase}
      aria-hidden="true"
    >
      {EQ_BAR_IDS.map((barId, index) => (
        <span key={barId} data-voice-eq-bar="" style={{ animationDelay: `${index * 95}ms` }} />
      ))}
    </span>
  );
}
