import { useId, type CSSProperties, type ReactNode } from "react";
import {
  AGENT_CHARACTER_ART,
  AGENT_CHARACTER_PALETTES,
  type AgentAvatarState,
  type AgentCharacterKey,
  type AgentCharacterShape,
} from "@t3tools/shared/agentCharacter";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import "./characterAvatar.css";

/** The working ring's arc: 78 of the 339 units around a circle of radius 54. */
const RING_ARC = 78;
const RING_RADIUS = 54;
/** Fixed colours from the reference design; the same in light and dark mode. */
const INK = {
  black: "#000",
  white: "#fff",
  visorTop: "#23283D",
  visorBottom: "#0A0C16",
  amber: "#F5A524",
  amberInk: "#4A2C00",
  slate: "#687287",
} as const;

/**
 * One Character avatar. Only the active state's overlay is drawn, so there is at most one
 * animated ring. Animations pause off screen, in a hidden tab, and with reduced motion
 * (`observeVisibleAnimation`); they move only transforms and opacity.
 */
export function AgentCharacter({
  character,
  state,
  size,
  label,
}: {
  character: AgentCharacterKey;
  state: AgentAvatarState;
  size: number;
  /** Accessible name; the avatar is decorative when absent. */
  label: string | null;
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const palette = AGENT_CHARACTER_PALETTES[character];
  const art = AGENT_CHARACTER_ART[character];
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
      const Element = shape.el;
      return (
        <Element
          key={`${key}${shape.el}${Object.values(shape.a).join(",")}`}
          {...props}
          data-wbc={shape.part}
        />
      );
    });
  const [vx, vy, vw, vh, vr] = art.visor;
  const m = art.mouthY;
  const mw = art.mouthHalf;
  const wide = mw > 5;
  const dot = RING_ARC / RING_RADIUS;
  return (
    <span
      data-wb-avatar=""
      data-wb-character={character}
      data-state={state}
      ref={observeVisibleAnimation}
      style={{ width: size, height: size, "--wbc-c1": palette.c1 } as CSSProperties}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <svg viewBox="-6 -6 112 112" focusable="false" aria-hidden="true">
        <defs>
          <linearGradient id={`${id}-body`} x1=".1" y1="0" x2=".9" y2="1">
            <stop offset="0" stopColor={palette.c2} />
            <stop offset=".45" stopColor={palette.c1} />
            <stop offset="1" stopColor={palette.c3} />
          </linearGradient>
          <radialGradient id={`${id}-eyeglow`}>
            <stop offset="0" stopColor={palette.c2} stopOpacity=".75" />
            <stop offset="1" stopColor={palette.c2} stopOpacity="0" />
          </radialGradient>
          <radialGradient id={`${id}-shadow`}>
            <stop offset="0" stopColor={INK.black} stopOpacity=".16" />
            <stop offset="1" stopColor={INK.black} stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`${id}-visor`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={INK.visorTop} />
            <stop offset="1" stopColor={INK.visorBottom} />
          </linearGradient>
          <linearGradient id={`${id}-gloss`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={INK.white} stopOpacity=".6" />
            <stop offset="1" stopColor={INK.white} stopOpacity="0" />
          </linearGradient>
        </defs>
        {state === "thinking" && (
          <g>
            <circle data-wbc="ripple" cx="50" cy="51" r="44" />
            <circle data-wbc="ripple2" cx="50" cy="51" r="44" />
          </g>
        )}
        {state === "needsYou" && <circle data-wbc="halo" cx="50" cy="51" r="49" />}
        <g data-wbc="body">
          <ellipse data-wbc="shadow" cx="50" cy="95" rx="24" ry="4" fill={`url(#${id}-shadow)`} />
          <g data-wbc="bob">
            {draw(art.back, "b")}
            {draw(art.head, "h")}
            <ellipse
              cx="40"
              cy={vy - 9}
              rx="17"
              ry="5.4"
              fill={`url(#${id}-gloss)`}
              transform={`rotate(-9 40 ${vy - 9})`}
            />
            {draw(art.front, "f")}
            <rect x={vx} y={vy} width={vw} height={vh} rx={vr} fill={`url(#${id}-visor)`} />
            {art.rim && (
              <rect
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
            <path
              d={`M${vx + vw - 17} ${vy + 2.5} h7 l-11 ${vh * 0.45} h-7 z`}
              fill={INK.white}
              opacity=".07"
            />
            <g data-wbc="pose">
              <g data-wbc="wander">
                <g data-wbc="blink">
                  {art.eyeCenters.map(([x, y]) => (
                    <ellipse
                      key={x}
                      data-wbc="eyeglow"
                      cx={x}
                      cy={y}
                      rx="11"
                      ry="11"
                      fill={`url(#${id}-eyeglow)`}
                      opacity=".6"
                    />
                  ))}
                  {draw(art.eyes, "e")}
                </g>
              </g>
            </g>
            {draw(art.over, "o")}
            {state === "speaking" ? (
              <ellipse
                data-wbc="talk"
                cx="50"
                cy={m + 1.6}
                rx={mw - 1}
                ry="3.8"
                fill={palette.c2}
              />
            ) : (
              <path
                d={`M${50 - mw} ${m} Q50 ${m + (wide ? 5.4 : 4.4)} ${50 + mw} ${m}`}
                fill="none"
                stroke={palette.c2}
                strokeWidth="3.2"
                strokeLinecap="round"
              />
            )}
          </g>
        </g>
        {state === "working" && (
          <g>
            <circle data-wbc="track" cx="50" cy="50" r={RING_RADIUS} />
            <g data-wbc="spin">
              <circle
                data-wbc="arc"
                cx="50"
                cy="50"
                r={RING_RADIUS}
                strokeDasharray={`${RING_ARC} 261.3`}
              />
              <circle
                cx={50 + RING_RADIUS * Math.cos(dot)}
                cy={50 + RING_RADIUS * Math.sin(dot)}
                r="4"
                fill={palette.c2}
              />
            </g>
          </g>
        )}
        {state === "speaking" && (
          <g>
            <circle data-wbc="badge" cx="84" cy="84" r="12" fill={palette.c3} />
            {[78.5, 84, 89.5].map((x, index) => (
              <rect
                key={x}
                data-wbc="bar"
                x={x - 1.6}
                y="78"
                width="3.2"
                height="12"
                rx="1.6"
                fill={INK.white}
                style={{ animationDelay: `${-index * 0.22}s` }}
              />
            ))}
          </g>
        )}
        {state === "needsYou" && (
          <g>
            <circle data-wbc="beacon" cx="85" cy="13" r="8.5" />
            <circle data-wbc="badge" cx="85" cy="13" r="9" fill={INK.amber} />
            <rect x="83.65" y="7.8" width="2.7" height="6.4" rx="1.35" fill={INK.amberInk} />
            <circle cx="85" cy="16.6" r="1.45" fill={INK.amberInk} />
          </g>
        )}
        {state === "blocked" && (
          <g>
            <circle data-wbc="badge" cx="84" cy="84" r="12" fill={INK.slate} />
            <circle cx="84" cy="84" r="7" fill="none" stroke={INK.white} strokeWidth="2" />
            <path
              d="M84 84 L87.4 85.6 M84 84 L84 79"
              stroke={INK.white}
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          </g>
        )}
      </svg>
    </span>
  );
}
