import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

/** One soft light behind the call, drawn on a 390 x 844 screen. */
export interface CallLight {
  readonly color: string;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly alpha: number;
}

interface DirectorCallColors {
  /** Text and icons that say what the call is doing. */
  readonly tint: string;
  readonly onTint: string;
  readonly bubble: string;
  /** The typing hint, which has to stay readable while the light glows behind it. */
  readonly hint: string;
  readonly speaking: ReadonlyArray<CallLight>;
  readonly listening: ReadonlyArray<CallLight>;
}

// The lights take the orb's own color: blue in light mode, gold in dark mode.
const LIGHT: DirectorCallColors = {
  tint: "#1668e3",
  onTint: "#ffffff",
  bubble: "rgba(22,104,227,0.09)",
  hint: "rgba(18,28,48,0.66)",
  speaking: [
    { color: "#6fb6ff", cx: 195, cy: -30, rx: 430, ry: 225, alpha: 0.95 },
    { color: "#5aa2ff", cx: 300, cy: -20, rx: 250, ry: 190, alpha: 0.5 },
    { color: "#8fdcf5", cx: 60, cy: 0, rx: 250, ry: 200, alpha: 0.55 },
  ],
  listening: [
    { color: "#6db6ff", cx: 195, cy: 850, rx: 420, ry: 300, alpha: 0.72 },
    { color: "#9adcf5", cx: 60, cy: 800, rx: 260, ry: 230, alpha: 0.55 },
    { color: "#5aa2ff", cx: 330, cy: 850, rx: 240, ry: 220, alpha: 0.45 },
  ],
};

const DARK: DirectorCallColors = {
  tint: "#ffc46b",
  onTint: "#1d1206",
  bubble: "rgba(255,235,205,0.11)",
  hint: "rgba(255,255,255,0.72)",
  speaking: [
    { color: "#c06a10", cx: 195, cy: 200, rx: 320, ry: 300, alpha: 0.5 },
    { color: "#a35410", cx: 310, cy: 20, rx: 260, ry: 210, alpha: 0.5 },
    { color: "#7a3c06", cx: 70, cy: 30, rx: 270, ry: 220, alpha: 0.55 },
  ],
  listening: [
    { color: "#c9761a", cx: 195, cy: 870, rx: 420, ry: 300, alpha: 0.62 },
    { color: "#8a3f10", cx: 50, cy: 820, rx: 260, ry: 230, alpha: 0.5 },
    { color: "#b5640f", cx: 340, cy: 860, rx: 240, ry: 215, alpha: 0.42 },
  ],
};

export function useDirectorCallColors(): DirectorCallColors {
  return useAppearancePreferences().themeAppearance === "light" ? LIGHT : DARK;
}
