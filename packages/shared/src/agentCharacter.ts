/**
 * The Character avatars: one original robot head per organisation agent, drawn on a 100 x 100
 * grid (rings and badges reach slightly past it, so renderers use the viewBox -6 -6 112 112).
 * Web (`AgentAvatar.tsx`) and mobile (`settings/AgentAvatar.tsx`) render the same shapes.
 *
 * A fill or stroke starting with `$` is a token the renderer resolves: `$c1`, `$c2`, `$c3` are the
 * character's palette, `$body` and `$eyeglow` are its gradients.
 */

const AGENT_AVATAR_STATES = [
  "idle",
  "working",
  "thinking",
  "speaking",
  "needsYou",
  "blocked",
] as const;
export type AgentAvatarState = (typeof AGENT_AVATAR_STATES)[number];

const AGENT_AVATAR_STATE_LABELS: Readonly<Record<AgentAvatarState, string>> = {
  idle: "Idle",
  working: "Working",
  thinking: "Thinking",
  speaking: "Speaking",
  needsYou: "Needs You",
  blocked: "Blocked",
};

const AGENT_CHARACTERS = [
  "director",
  "platform-engineering",
  "finance-admin",
  "research-improvement",
  "brand-marketing",
  "brand-sales",
  "delivery-client-care",
  "growth-marketing",
  "growth-sales",
  "client-services",
  "career-apply",
] as const;
export type AgentCharacterKey = (typeof AGENT_CHARACTERS)[number];

export interface AgentCharacterPalette {
  /** Main colour, also the working ring. */
  readonly c1: string;
  /** Light accent. */
  readonly c2: string;
  /** Deep shade. */
  readonly c3: string;
}

export const AGENT_CHARACTER_PALETTES: Readonly<Record<AgentCharacterKey, AgentCharacterPalette>> =
  {
    director: { c1: "#5B5BF7", c2: "#AEB0FF", c3: "#2C299A" },
    "brand-marketing": { c1: "#FF5B4A", c2: "#FFAE9C", c3: "#B4241A" },
    "brand-sales": { c1: "#E0459B", c2: "#F8A7D3", c3: "#931662" },
    "delivery-client-care": { c1: "#F2771C", c2: "#FFC49A", c3: "#A4460B" },
    "growth-marketing": { c1: "#1E8BFF", c2: "#97CEFF", c3: "#0A52B0" },
    "growth-sales": { c1: "#0AAFCB", c2: "#8DE6F4", c3: "#056C80" },
    "client-services": { c1: "#6DAE1E", c2: "#C2EB8C", c3: "#3F6E0B" },
    "platform-engineering": { c1: "#11B3A3", c2: "#8BE9DD", c3: "#07716A" },
    "finance-admin": { c1: "#2DB463", c2: "#9EE7B7", c3: "#12703A" },
    "research-improvement": { c1: "#9356F0", c2: "#CDB4FF", c3: "#5525A8" },
    "career-apply": { c1: "#E8457A", c2: "#F9AEC6", c3: "#9A1A47" },
  };

/** A part the renderer animates: the antenna glint, a recording light, status LEDs, signal arcs. */
export type AgentCharacterPart = "glint" | "rec" | "led" | "led2" | "led3" | "sig" | "sig2";

export interface AgentCharacterShape {
  readonly el: "rect" | "circle" | "ellipse" | "path" | "line";
  /** SVG attributes in React spelling (`strokeWidth`), shared by react-dom and react-native-svg. */
  readonly a: Readonly<Record<string, string | number>>;
  readonly part?: AgentCharacterPart;
}

export interface AgentCharacterArt {
  /** Behind the head: ears, antennae, hats. */
  readonly back: ReadonlyArray<AgentCharacterShape>;
  readonly head: ReadonlyArray<AgentCharacterShape>;
  /** On the head, under the visor. */
  readonly front: ReadonlyArray<AgentCharacterShape>;
  /** x, y, width, height, corner radius. */
  readonly visor: readonly [number, number, number, number, number];
  /** A light rim around the visor. */
  readonly rim?: boolean;
  /** Both eyes; they blink and move together. */
  readonly eyes: ReadonlyArray<AgentCharacterShape>;
  readonly eyeCenters: readonly [readonly [number, number], readonly [number, number]];
  /** Over the eyes: glasses, goggles. */
  readonly over: ReadonlyArray<AgentCharacterShape>;
  readonly mouthY: number;
  /** Half the mouth's width. */
  readonly mouthHalf: number;
}

const EYE = "#F5F7FF";
const rect = (
  x: number,
  y: number,
  width: number,
  height: number,
  rx: number,
  fill: string,
  part?: AgentCharacterPart,
): AgentCharacterShape => ({
  el: "rect",
  a: { x, y, width, height, rx, fill },
  ...(part && { part }),
});
const circle = (
  cx: number,
  cy: number,
  r: number,
  fill: string,
  extra: Record<string, string | number> = {},
  part?: AgentCharacterPart,
): AgentCharacterShape => ({
  el: "circle",
  a: { cx, cy, r, fill, ...extra },
  ...(part && { part }),
});
const line = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  stroke: string,
  strokeWidth: number,
): AgentCharacterShape => ({
  el: "line",
  a: { x1, y1, x2, y2, stroke, strokeWidth, strokeLinecap: "round" },
});
const path = (
  d: string,
  a: Record<string, string | number>,
  part?: AgentCharacterPart,
): AgentCharacterShape => ({ el: "path", a: { d, ...a }, ...(part && { part }) });
const stroked = (stroke: string, strokeWidth: number) => ({
  fill: "none",
  stroke,
  strokeWidth,
  strokeLinecap: "round",
});
const pair = (
  make: (x: number, y: number) => ReadonlyArray<AgentCharacterShape>,
  [l, r]: readonly [readonly [number, number], readonly [number, number]],
) => [...make(l[0], l[1]), ...make(r[0], r[1])];

function art(
  value: Omit<AgentCharacterArt, "eyes" | "front" | "over" | "back"> & {
    back?: ReadonlyArray<AgentCharacterShape>;
    front?: ReadonlyArray<AgentCharacterShape>;
    over?: ReadonlyArray<AgentCharacterShape>;
    eye: (x: number, y: number) => ReadonlyArray<AgentCharacterShape>;
  },
): AgentCharacterArt {
  const { eye, ...rest } = value;
  return {
    ...rest,
    back: value.back ?? [],
    front: value.front ?? [],
    over: value.over ?? [],
    eyes: pair(eye, value.eyeCenters),
  };
}

const HEADSET = "#4A5070";
const CAP = "#2A2F45";

export const AGENT_CHARACTER_ART: Readonly<Record<AgentCharacterKey, AgentCharacterArt>> = {
  // Antenna with a glowing tip and side ear bars.
  director: art({
    back: [
      rect(7, 40, 10, 21, 5, "$c3"),
      rect(83, 40, 10, 21, 5, "$c3"),
      line(50, 20, 50, 8, "$c3", 4),
      circle(50, 6.5, 9, "$eyeglow", {}, "glint"),
      circle(50, 6.5, 5, "$c2"),
      circle(48.6, 5.1, 1.6, "#fff"),
    ],
    head: [rect(14, 18, 72, 66, 26, "$body")],
    visor: [22, 34, 56, 34, 15],
    eyeCenters: [
      [39, 50],
      [61, 50],
    ],
    eye: (cx, cy) => [{ el: "ellipse", a: { cx, cy, rx: 5.2, ry: 7, fill: EYE } }],
    mouthY: 60.5,
    mouthHalf: 5,
  }),
  // A camera on its head with a recording light.
  "brand-marketing": art({
    back: [rect(35, 12, 30, 18, 6, "$c3"), rect(18, 16, 14, 11, 3.5, "$c2")],
    head: [rect(11, 23, 78, 61, 19, "$body")],
    front: [circle(78, 31, 3, "#fff", {}, "rec")],
    visor: [21, 36, 58, 34, 17],
    rim: true,
    eyeCenters: [
      [38.5, 52],
      [61.5, 52],
    ],
    eye: (x, y) => [
      circle(x, y, 7, EYE),
      circle(x, y, 3.4, "$c3"),
      circle(x + 1.4, y - 1.5, 1.3, EYE),
    ],
    mouthY: 63.5,
    mouthHalf: 5,
  }),
  // A round head with a headset and microphone.
  "brand-sales": art({
    back: [path("M11.5 53 A38.5 38.5 0 0 1 88.5 53", stroked(HEADSET, 5))],
    head: [circle(50, 52, 34, "$body")],
    front: [
      rect(5, 42, 13, 23, 6.5, HEADSET),
      rect(8.5, 47, 6, 13, 3, "$c2"),
      rect(82, 42, 13, 23, 6.5, HEADSET),
      rect(85.5, 47, 6, 13, 3, "$c2"),
      path("M12 63 Q13 79 31 80", stroked(HEADSET, 3.6)),
      circle(33.5, 80, 4, "$c2", { stroke: HEADSET, strokeWidth: 2 }),
    ],
    visor: [24, 36, 52, 32, 16],
    eyeCenters: [
      [40, 51],
      [60, 51],
    ],
    eye: (x, y) => [circle(x, y, 6.3, EYE)],
    mouthY: 60.5,
    mouthHalf: 7,
  }),
  // A parcel bow on top and film-reel ears.
  "delivery-client-care": art({
    back: [
      path("M50 21 C44 9 33 10 36 18 C38 22 45 22 50 21Z", { fill: "$c3" }),
      path("M50 21 C56 9 67 10 64 18 C62 22 55 22 50 21Z", { fill: "$c3" }),
      circle(50, 20, 3.6, "$c2"),
      circle(11, 52, 7, "$c3"),
      circle(11, 52, 2.6, "$c2"),
      circle(89, 52, 7, "$c3"),
      circle(89, 52, 2.6, "$c2"),
    ],
    head: [rect(13, 21, 74, 63, 16, "$body")],
    visor: [21, 35, 58, 34, 16],
    eyeCenters: [
      [39, 52],
      [61, 52],
    ],
    eye: (cx, cy) => [
      { el: "ellipse", a: { cx, cy, rx: 5.8, ry: 6.4, fill: EYE } },
      circle(cx, cy + 0.6, 3, "$c3"),
      circle(cx + 1.2, cy - 1, 1.1, "#fff"),
    ],
    mouthY: 62,
    mouthHalf: 5,
  }),
  // An antenna sending signal arcs.
  "growth-marketing": art({
    back: [
      line(62, 22, 69.5, 9, "$c3", 4),
      path("M76 2.6 A8 8 0 0 1 76 15.4", stroked("$c1", 2.8), "sig"),
      path("M80.6 -1.6 A13.5 13.5 0 0 1 80.6 19.6", stroked("$c1", 2.8), "sig2"),
      circle(70.5, 8, 4.6, "$c2"),
      circle(69.3, 6.8, 1.4, "#fff"),
    ],
    head: [rect(15, 20, 70, 64, 22, "$body")],
    visor: [22, 35, 56, 33, 15],
    eyeCenters: [
      [39, 50],
      [61, 50],
    ],
    eye: (x, y) => [
      path(
        `M${x - 6.4} ${y - 4} H${x + 6.4} Q${x + 6.4} ${y + 5.4} ${x} ${y + 5.4} Q${x - 6.4} ${y + 5.4} ${x - 6.4} ${y - 4}Z`,
        { fill: EYE },
      ),
    ],
    mouthY: 61.5,
    mouthHalf: 5,
  }),
  // Twin antennae and a necktie.
  "growth-sales": art({
    back: [
      line(40, 21, 33, 9, "$c3", 3.6),
      line(60, 21, 67, 9, "$c3", 3.6),
      circle(33, 8, 3.8, "$c2"),
      circle(67, 8, 3.8, "$c2"),
      circle(32, 7, 1.2, "#fff"),
      circle(66, 7, 1.2, "#fff"),
    ],
    head: [rect(15, 19, 70, 65, 30, "$body")],
    front: [
      path("M46 82 H54 L52.5 86 L56 95 L50 100 L44 95 L47.5 86 Z", {
        fill: "$c3",
        stroke: "$c3",
        strokeWidth: 1.5,
        strokeLinejoin: "round",
      }),
      rect(46.5, 82, 7, 4.5, 1.5, "$c2"),
    ],
    visor: [22, 35, 56, 32, 16],
    eyeCenters: [
      [39, 51],
      [61, 51],
    ],
    eye: (cx, cy) => [{ el: "ellipse", a: { cx, cy, rx: 6.4, ry: 5.4, fill: EYE } }],
    mouthY: 61,
    mouthHalf: 7,
  }),
  // A speech bubble overhead and ear knobs.
  "client-services": art({
    back: [
      line(56, 21, 60, 17, "$c3", 3.4),
      rect(55, 2, 28, 16, 6, "$c2"),
      path("M59 17 L56 23 L66 17Z", { fill: "$c2" }),
      circle(63, 10, 1.9, "$c3"),
      circle(69, 10, 1.9, "$c3"),
      circle(75, 10, 1.9, "$c3"),
      rect(7, 44, 9, 18, 4.5, "$c3"),
      rect(84, 44, 9, 18, 4.5, "$c3"),
    ],
    head: [rect(14, 20, 72, 64, 20, "$body")],
    front: [circle(11.5, 53, 1.8, "$c2"), circle(88.5, 53, 1.8, "$c2")],
    visor: [22, 35, 56, 33, 14],
    eyeCenters: [
      [39, 51],
      [61, 51],
    ],
    eye: (x, y) => [circle(x, y, 6.6, EYE), circle(x, y, 2.8, "$c3")],
    mouthY: 62,
    mouthHalf: 5,
  }),
  // Three status LEDs and side bolts.
  "platform-engineering": art({
    back: [
      rect(37, 11, 6, 12, 3, "$c3"),
      rect(47, 8, 6, 15, 3, "$c3"),
      rect(57, 11, 6, 12, 3, "$c3"),
    ],
    head: [rect(14, 19, 72, 65, 15, "$body")],
    front: [
      circle(13, 54, 6.2, "$c3"),
      circle(13, 54, 2.4, "$c2"),
      circle(87, 54, 6.2, "$c3"),
      circle(87, 54, 2.4, "$c2"),
      circle(43, 27, 2, "#fff", {}, "led"),
      circle(50, 27, 2, "#fff", {}, "led2"),
      circle(57, 27, 2, "#fff", {}, "led3"),
    ],
    visor: [22, 34, 56, 33, 10],
    eyeCenters: [
      [38.5, 49.5],
      [61.5, 49.5],
    ],
    eye: (x, y) => [rect(x - 5.6, y - 5.8, 11.2, 11.6, 3.2, EYE)],
    mouthY: 61,
    mouthHalf: 5,
  }),
  // A monocle and a bow tie.
  "finance-admin": art({
    head: [
      rect(15, 18, 70, 66, 30, "$body"),
      rect(41, 23.5, 18, 4.4, 2.2, "$c3"),
      path("M41.5 83 L50 88.2 L41.5 93.4 Z M58.5 83 L50 88.2 L58.5 93.4 Z", {
        fill: "$c3",
        stroke: "$c3",
        strokeWidth: 2,
        strokeLinejoin: "round",
      }),
      circle(50, 88.2, 2.6, "$c2"),
    ],
    visor: [22, 34, 56, 34, 16],
    eyeCenters: [
      [39, 51],
      [61, 51],
    ],
    eye: (x, y) => [circle(x, y, 6, EYE)],
    over: [
      circle(61, 51, 10.6, "#fff", { fillOpacity: 0.07, stroke: "#EEF1F8", strokeWidth: 2.5 }),
      path("M70.6 55.5 Q78 66 74 79", { ...stroked("#EEF1F8", 1.7), opacity: 0.85 }),
    ],
    mouthY: 61.5,
    mouthHalf: 5,
  }),
  // A light-bulb antenna and goggles.
  "research-improvement": art({
    back: [
      line(50, 20, 50, 12, "$c3", 4),
      circle(50, 7, 9, "$eyeglow", {}, "glint"),
      circle(50, 7, 5.6, "$c2"),
      rect(46.5, 11, 7, 4, 1.5, "$c3"),
      circle(48.4, 5.4, 1.6, "#fff"),
    ],
    head: [rect(14, 19, 72, 65, 22, "$body")],
    visor: [22, 34, 56, 34, 15],
    eyeCenters: [
      [39, 51],
      [61, 51],
    ],
    eye: (x, y) => [circle(x, y, 6.2, EYE), circle(x, y, 2.8, "$c3")],
    over: [
      circle(39, 51, 10, "none", { stroke: "$c2", strokeWidth: 2.4 }),
      circle(61, 51, 10, "none", { stroke: "$c2", strokeWidth: 2.4 }),
      line(49, 51, 51, 51, "$c2", 2.4),
    ],
    mouthY: 62,
    mouthHalf: 5,
  }),
  // A graduation cap with a tassel.
  "career-apply": art({
    head: [rect(15, 23, 70, 61, 24, "$body")],
    front: [
      rect(36, 18, 28, 9, 2.5, CAP),
      path("M20 18 L50 7 L80 18 L50 29 Z", { fill: CAP, strokeLinejoin: "round" }),
      line(78, 18, 80, 31, "$c2", 2),
      circle(80, 32.5, 2.6, "$c2"),
    ],
    visor: [22, 36, 56, 33, 15],
    eyeCenters: [
      [39, 52],
      [61, 52],
    ],
    eye: (cx, cy) => [{ el: "ellipse", a: { cx, cy, rx: 5.4, ry: 6.6, fill: EYE } }],
    mouthY: 63,
    mouthHalf: 5,
  }),
};

const DEPARTMENT_CHARACTERS: Readonly<Record<string, AgentCharacterKey>> = {
  office: "director",
  director: "director",
  "platform engineering": "platform-engineering",
  "finance and admin": "finance-admin",
  "research and improvement": "research-improvement",
  "delivery and client care": "delivery-client-care",
  "client services": "client-services",
  personal: "career-apply",
  "career apply": "career-apply",
};

/**
 * The character an organisation agent wears, from the department and company the organisation
 * file gives it. Null for agents outside the organisation, which keep their own avatar style.
 * An organisation agent the table does not know gets a stable character from its id.
 */
export function agentCharacterFor(agent: {
  readonly id?: string | undefined;
  readonly name: string;
  readonly org?: { readonly company: string; readonly department: string } | undefined;
}): AgentCharacterKey | null {
  const org = agent.org;
  if (!org) return null;
  const department = org.department.trim().toLowerCase();
  const company = org.company.trim().toLowerCase();
  const known = DEPARTMENT_CHARACTERS[department];
  if (known) return known;
  let companyHash = 0;
  for (let i = 0; i < company.length; i++)
    companyHash = (companyHash * 31 + company.charCodeAt(i)) >>> 0;
  const secondary = companyHash % 2 === 1;
  if (department === "marketing") return secondary ? "growth-marketing" : "brand-marketing";
  if (department === "sales") return secondary ? "growth-sales" : "brand-sales";
  const seed = agent.id ?? agent.name;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return AGENT_CHARACTERS[hash % AGENT_CHARACTERS.length]!;
}

/** "Director: Working", for the avatar's accessible name. */
export const agentAvatarLabel = (name: string, state: AgentAvatarState) =>
  `${name}: ${AGENT_AVATAR_STATE_LABELS[state]}`;
