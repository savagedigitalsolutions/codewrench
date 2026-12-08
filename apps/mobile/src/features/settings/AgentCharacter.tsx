import { useId, type ReactNode } from "react";
import Svg, {
  Circle,
  Defs,
  Ellipse,
  G,
  Line,
  LinearGradient,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";
import {
  AGENT_CHARACTER_ART,
  AGENT_CHARACTER_PALETTES,
  agentAvatarLabel,
  type AgentAvatarState,
  type AgentCharacterKey,
  type AgentCharacterShape,
} from "@t3tools/shared/agentCharacter";

const ELEMENTS = { rect: Rect, circle: Circle, ellipse: Ellipse, path: Path, line: Line } as const;
const RING_ARC = 78;
const RING_RADIUS = 54;

/**
 * The same Character as the web, as a still frame of its state: the ring, pulse, beacon,
 * waveform or clock shows what the agent is doing without animating.
 */
export function AgentCharacter({
  character,
  name,
  state,
  size,
}: {
  character: AgentCharacterKey;
  name: string;
  state: AgentAvatarState | undefined;
  size: number;
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const palette = AGENT_CHARACTER_PALETTES[character];
  const art = AGENT_CHARACTER_ART[character];
  const shown = state ?? "idle";
  const tokens: Record<string, string> = {
    $c1: palette.c1,
    $c2: palette.c2,
    $c3: palette.c3,
    $body: `url(#${id}-body)`,
    $eyeglow: `url(#${id}-eyeglow)`,
  };
  const draw = (shapes: ReadonlyArray<AgentCharacterShape>, key: string): ReactNode[] =>
    shapes.map((shape) => {
      const props: Record<string, string | number> = {};
      for (const [name, value] of Object.entries(shape.a))
        props[name] = typeof value === "string" && value.startsWith("$") ? tokens[value]! : value;
      const Element = ELEMENTS[shape.el];
      return <Element key={`${key}${shape.el}${Object.values(shape.a).join(",")}`} {...props} />;
    });
  const [vx, vy, vw, vh, vr] = art.visor;
  const m = art.mouthY;
  const mw = art.mouthHalf;
  const blocked = shown === "blocked";
  const eyeShift =
    shown === "working" ? "translate(0 2.4)" : shown === "thinking" ? "translate(3.2 -3.6)" : "";
  return (
    <Svg
      width={size}
      height={size}
      viewBox="-6 -6 112 112"
      accessible={state !== undefined}
      accessibilityRole={state !== undefined ? "image" : undefined}
      accessibilityLabel={state !== undefined ? agentAvatarLabel(name, state) : undefined}
    >
      <Defs>
        <LinearGradient id={`${id}-body`} x1=".1" y1="0" x2=".9" y2="1">
          <Stop offset="0" stopColor={palette.c2} />
          <Stop offset=".45" stopColor={palette.c1} />
          <Stop offset="1" stopColor={palette.c3} />
        </LinearGradient>
        <RadialGradient id={`${id}-eyeglow`}>
          <Stop offset="0" stopColor={palette.c2} stopOpacity=".75" />
          <Stop offset="1" stopColor={palette.c2} stopOpacity="0" />
        </RadialGradient>
        <LinearGradient id={`${id}-visor`} x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor="#23283D" />
          <Stop offset="1" stopColor="#0A0C16" />
        </LinearGradient>
      </Defs>
      {shown === "thinking" && (
        <Circle
          cx="50"
          cy="51"
          r="47"
          fill="none"
          stroke={palette.c1}
          strokeWidth="3"
          opacity=".5"
        />
      )}
      {shown === "needsYou" && (
        <Circle cx="50" cy="51" r="49" fill="none" stroke="#F5A524" strokeWidth="3" opacity=".55" />
      )}
      <G opacity={blocked ? 0.5 : 1}>
        {draw(art.back, "b")}
        {draw(art.head, "h")}
        {draw(art.front, "f")}
        <Rect x={vx} y={vy} width={vw} height={vh} rx={vr} fill={`url(#${id}-visor)`} />
        {art.rim && (
          <Rect
            x={vx - 2.6}
            y={vy - 2.6}
            width={vw + 5.2}
            height={vh + 5.2}
            rx={vr + 2.6}
            fill="none"
            stroke={palette.c2}
            strokeWidth="2.4"
            opacity=".85"
          />
        )}
        <G transform={eyeShift}>{draw(art.eyes, "e")}</G>
        {draw(art.over, "o")}
        {shown === "speaking" ? (
          <Ellipse cx="50" cy={m + 1.6} rx={mw - 1} ry="3" fill={palette.c2} />
        ) : (
          <Path
            d={`M${50 - mw} ${m} Q50 ${m + (mw > 5 ? 5.4 : 4.4)} ${50 + mw} ${m}`}
            fill="none"
            stroke={palette.c2}
            strokeWidth="3.2"
            strokeLinecap="round"
          />
        )}
      </G>
      {shown === "working" && (
        <G>
          <Circle
            cx="50"
            cy="50"
            r={RING_RADIUS}
            fill="none"
            stroke={palette.c1}
            strokeWidth="3.4"
            opacity=".16"
          />
          <Circle
            cx="50"
            cy="50"
            r={RING_RADIUS}
            fill="none"
            stroke={palette.c1}
            strokeWidth="3.4"
            strokeLinecap="round"
            strokeDasharray={`${RING_ARC} 261.3`}
          />
        </G>
      )}
      {shown === "speaking" && (
        <G>
          <Circle cx="84" cy="84" r="12" fill={palette.c3} />
          {[
            [78.5, 7],
            [84, 12],
            [89.5, 8],
          ].map(([x, h]) => (
            <Rect
              key={x}
              x={x! - 1.6}
              y={84 - h! / 2}
              width="3.2"
              height={h}
              rx="1.6"
              fill="#fff"
            />
          ))}
        </G>
      )}
      {shown === "needsYou" && (
        <G>
          <Circle cx="85" cy="13" r="9" fill="#F5A524" />
          <Rect x="83.65" y="7.8" width="2.7" height="6.4" rx="1.35" fill="#4A2C00" />
          <Circle cx="85" cy="16.6" r="1.45" fill="#4A2C00" />
        </G>
      )}
      {blocked && (
        <G>
          <Circle cx="84" cy="84" r="12" fill="#687287" />
          <Circle cx="84" cy="84" r="7" fill="none" stroke="#fff" strokeWidth="2" />
          <Path
            d="M84 84 L87.4 85.6 M84 84 L84 79"
            stroke="#fff"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </G>
      )}
    </Svg>
  );
}
