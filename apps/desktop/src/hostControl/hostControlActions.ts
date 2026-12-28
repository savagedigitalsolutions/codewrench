import type { ComputerAction, ComputerPoint, HostComputerOs } from "@t3tools/contracts";

import type { PressedKeys } from "./handsPolicy.ts";
import {
  HELPER_KEY_NAMES,
  type HelperInputEvent,
  type HelperModifier,
  type HelperRegion,
} from "./helperProtocol.ts";

/** The latest full screenshot: agent coordinates are its pixels, the helper's are screen units. */
export interface ScreenFrame {
  readonly width: number;
  readonly height: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  /** Where the picture's display starts. Absent for the main one, which starts at 0,0. */
  readonly displayId?: string;
  readonly screenX?: number;
  readonly screenY?: number;
}

/** Screenshots are scaled to fit this, the size computer use models read best. */
export const SCREENSHOT_MAX_WIDTH = 1280;
export const SCREENSHOT_MAX_HEIGHT = 800;

const toScreen = (point: ComputerPoint, frame: ScreenFrame): ComputerPoint => ({
  x: Math.round((point.x * frame.screenWidth) / frame.width) + (frame.screenX ?? 0),
  y: Math.round((point.y * frame.screenHeight) / frame.height) + (frame.screenY ?? 0),
});

export const toImage = (point: ComputerPoint, frame: ScreenFrame): ComputerPoint => ({
  x: Math.round(((point.x - (frame.screenX ?? 0)) * frame.width) / frame.screenWidth),
  y: Math.round(((point.y - (frame.screenY ?? 0)) * frame.height) / frame.screenHeight),
});

export const MODIFIER_ALIASES: Readonly<Record<string, HelperModifier>> = {
  shift: "shift",
  ctrl: "control",
  control: "control",
  alt: "alt",
  option: "alt",
  opt: "alt",
  cmd: "meta",
  command: "meta",
  super: "meta",
  meta: "meta",
  win: "meta",
  windows: "meta",
};

export const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "return",
  return: "return",
  kp_enter: "return",
  esc: "escape",
  escape: "escape",
  tab: "tab",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  del: "delete",
  up: "up",
  arrowup: "up",
  down: "down",
  arrowdown: "down",
  left: "left",
  arrowleft: "left",
  right: "right",
  arrowright: "right",
  home: "home",
  end: "end",
  pageup: "pageup",
  page_up: "pageup",
  prior: "pageup",
  pagedown: "pagedown",
  page_down: "pagedown",
  next: "pagedown",
  minus: "-",
  plus: "+",
  equal: "=",
  comma: ",",
  period: ".",
  slash: "/",
  backslash: "\\",
  semicolon: ";",
  apostrophe: "'",
  grave: "`",
  bracketleft: "[",
  bracketright: "]",
};

const NAMED_KEYS: ReadonlySet<string> = new Set(HELPER_KEY_NAMES);

export interface KeyChord {
  readonly key: string;
  readonly modifiers: ReadonlyArray<HelperModifier>;
}

/**
 * Reads an xdotool-style combo such as "ctrl+shift+t", "Return" or "cmd+l". Null when a part is
 * not a key this app knows. Modifiers come back in a fixed order, without repeats.
 */
export function parseKeyCombo(combo: string): KeyChord | null {
  // "ctrl++" means ctrl and the plus key.
  const parts = combo.trim().endsWith("++")
    ? [...combo.trim().slice(0, -2).split("+"), "+"]
    : combo.trim().split("+");
  const modifiers = new Set<HelperModifier>();
  let key: string | null = null;
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) return null;
    const lower = part.toLowerCase();
    const modifier = MODIFIER_ALIASES[lower];
    if (modifier !== undefined) {
      modifiers.add(modifier);
      continue;
    }
    if (key !== null) return null;
    const alias = KEY_ALIASES[lower];
    if (alias !== undefined) key = alias;
    else if (NAMED_KEYS.has(lower)) key = lower;
    else if ([...part].length === 1) key = part.length === 1 ? part.toLowerCase() : part;
    else return null;
  }
  if (key === null) {
    // A lone modifier is a key of its own: "shift" taps shift.
    const [only, ...rest] = modifiers;
    return only !== undefined && rest.length === 0 ? { key: only, modifiers: [] } : null;
  }
  const order: ReadonlyArray<HelperModifier> = ["control", "alt", "shift", "meta"];
  return { key, modifiers: order.filter((modifier) => modifiers.has(modifier)) };
}

/** The owner's stop shortcuts, which an agent must not press for them. */
export function isReservedChord(chord: KeyChord): boolean {
  if (
    ["f9", "f10"].includes(chord.key) &&
    chord.modifiers.includes("shift") &&
    chord.modifiers.includes("alt")
  )
    return true;
  if (chord.key === "escape" && chord.modifiers.includes("shift")) return true;
  return (
    chord.key === "delete" && chord.modifiers.includes("control") && chord.modifiers.includes("alt")
  );
}

/**
 * Shortcuts that open a launcher, search or app switcher. They would put an app the owner never
 * approved in front, or start one, without going through the approved list. The Windows key
 * always belongs to Windows, so on a PC any chord with it is refused; on a Mac only the launcher,
 * switcher, screenshot, lock and log-out chords are, because Cmd chords are ordinary app shortcuts.
 */
export function isLauncherChord(chord: KeyChord, os: HostComputerOs): boolean {
  const has = (modifier: HelperModifier) => chord.modifiers.includes(modifier);
  if (chord.key === "meta") return true;
  if (chord.key === "space" && (has("meta") || has("alt"))) return true;
  if (chord.key === "tab" && (has("meta") || has("alt"))) return true;
  if (chord.key === "escape" && (has("control") || has("alt") || (has("meta") && has("alt")))) {
    return true;
  }
  // Mac Mission Control, Spaces, Dock and menu-bar focus.
  if (os === "mac") {
    if (has("meta") && has("alt") && chord.key === "d") return true;
    if (has("control") && ["up", "down", "left", "right", "f2", "f3"].includes(chord.key)) {
      return true;
    }
    // With other modifiers they are the app's own. F3 with Command, and F11 with Shift, show the
    // desktop as the bare key does.
    const { key, modifiers } = chord;
    if (key === "f3" && modifiers.join() !== "shift") return true;
    if (key === "f4" && (modifiers.length === 0 || has("control"))) return true;
    if (key === "f11" && (modifiers.length === 0 || has("control") || modifiers.join() === "shift"))
      return true;
    // Locks the screen, or logs the owner out.
    if (has("meta") && (has("control") || has("shift")) && chord.key === "q") return true;
  }
  if (os === "windows") return has("meta");
  return has("meta") && has("shift") && ["3", "4", "5"].includes(chord.key);
}

export type ActionStep =
  | { readonly type: "input"; readonly event: HelperInputEvent }
  | { readonly type: "wait"; readonly ms: number };

// Match textChunks in the Mac helper. One event per request lets its main run loop
// process owner input between chunks, without splitting a composed character.
const MAC_TEXT_UNITS = 20;
/** Text in parts small enough to look at the screen between them. */
export function textParts(text: string): string[] {
  if (text.length <= MAC_TEXT_UNITS) return [text];
  const parts: string[] = [];
  let part = "";
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (part && part.length + segment.length > MAC_TEXT_UNITS) {
      parts.push(part);
      part = "";
    }
    part += segment;
  }
  parts.push(part);
  return parts;
}
const textSteps = (text: string, os: HostComputerOs): ActionStep[] =>
  (os === "mac" ? textParts(text) : [text]).map((part) => ({
    type: "input",
    event: { type: "text", text: part },
  }));

/** Which keys and text these steps send, for judging what they could press. */
export function keysPressed(steps: ReadonlyArray<ActionStep>, os: HostComputerOs): PressedKeys {
  let text = "";
  let deletes: PressedKeys["deletes"];
  let menuBar = false;
  let opens = false;
  const keys = new Set<string>();
  for (const step of steps) {
    if (step.type === "wait") continue;
    const { event } = step;
    if (event.type === "text") text += event.text;
    if (event.type !== "key" || event.action === "up") continue;
    const command = event.modifiers.includes("control") || event.modifiers.includes("meta");
    if (!command || [...event.key].length > 1) keys.add(event.key);
    // Control and Alt together write a character on many keyboards.
    if (!command && event.modifiers.includes("alt")) menuBar = true;
    if (event.key === "delete" || event.key === "backspace") {
      const isShortcut = command || (event.key === "delete" && event.modifiers.includes("shift"));
      deletes = isShortcut ? "always" : (deletes ?? "bare");
    }
    // Windows deletes a selected file with it too. Elsewhere it is a bookmark or a copy.
    if (event.key === "d" && event.modifiers.join() === "control") deletes ??= "bare";
    if (event.modifiers.includes("meta") && !event.modifiers.includes("shift")) {
      opens ||= os === "mac" && (event.key === "o" || event.key === "down");
    }
  }
  const typed = [...[...keys].filter((key) => [...key].length === 1), ...text.replace(/\s/gu, "")];
  const characters = typed.length;
  return {
    return: keys.has("return") || /[\r\n]/u.test(text),
    space: keys.has("space") || /[^\S\t\r\n]/u.test(text),
    letters: keys.has("delete") || keys.has("backspace") || characters > 0,
    afterTab: text.includes("\t") ? text.slice(text.indexOf("\t") + 1) : "",
    ...(deletes ? { deletes } : {}),
    ...(os === "windows" && characters > 0 ? { menuLetters: characters, typed } : {}),
    ...(os === "windows" && characters > 0 && menuBar ? { menuBar } : {}),
    ...(opens ? { opens } : {}),
  };
}

const LEAVE_PAGE: Readonly<Record<HostComputerOs, ReadonlySet<string>>> = {
  windows: new Set([
    "control+w",
    "control+shift+w",
    "control+f4",
    "alt+f4",
    "control+r",
    "control+shift+r",
    "f5",
    "control+f5",
    "shift+f5",
    "alt+left",
    "alt+right",
    "alt+home",
  ]),
  mac: new Set([
    "meta+w",
    "shift+meta+w",
    "meta+q",
    "meta+r",
    "shift+meta+r",
    "meta+[",
    "meta+]",
    "meta+left",
    "meta+right",
  ]),
};

/**
 * Whether these keys close, reload or leave a browser's page. `outside_text`: only when no text
 * field has the keyboard, where they move the cursor instead.
 */
export function leavesPage(
  steps: ReadonlyArray<ActionStep>,
  os: HostComputerOs,
): boolean | "outside_text" {
  for (const step of steps) {
    if (step.type !== "input" || step.event.type !== "key" || step.event.action === "up") continue;
    const combo = [...step.event.modifiers, step.event.key].join("+");
    if (!LEAVE_PAGE[os].has(combo)) continue;
    return os === "mac" && /(?:left|right)$/u.test(combo) ? "outside_text" : true;
  }
  return false;
}

/** Whether this step writes in a field: `maybe` for a lone key, which can also be a shortcut. */
export function changesText(step: ActionStep, os: HostComputerOs): boolean | "maybe" {
  if (step.type !== "input") return false;
  const { event } = step;
  if (event.type === "text") return /\S/u.test(event.text);
  if (event.type !== "key" || event.action === "up") return false;
  const command = os === "mac" ? "meta" : "control";
  if (event.modifiers.includes(command)) return ["v", "x"].includes(event.key);
  if (event.modifiers.some((modifier) => modifier !== "shift")) return false;
  return [...event.key].length === 1 || ["backspace", "delete"].includes(event.key)
    ? "maybe"
    : false;
}

/** What an action does, so it can be checked against the session before anything is sent. */
export type ActionPlan =
  | { readonly kind: "screenshot"; readonly region?: HelperRegion }
  | { readonly kind: "cursor" }
  | { readonly kind: "wait"; readonly ms: number }
  /** Pointer actions: every target must be on an approved app's window. */
  | {
      readonly kind: "pointer";
      readonly targets: ReadonlyArray<ComputerPoint | "cursor">;
      readonly steps: ReadonlyArray<ActionStep>;
    }
  /** Keyboard actions go to the app in front, which must be approved. */
  | { readonly kind: "keyboard"; readonly steps: ReadonlyArray<ActionStep> }
  | { readonly kind: "invalid"; readonly message: string };

const button = (
  name: "left" | "right" | "middle",
  action: "click" | "down" | "up",
  at: ComputerPoint | null,
  count?: 1 | 2 | 3,
): ActionStep => ({
  type: "input",
  event: {
    type: "button",
    button: name,
    action,
    ...(at ? { x: at.x, y: at.y } : {}),
    ...(count && count > 1 ? { count } : {}),
  },
});
const move = (at: ComputerPoint): ActionStep => ({
  type: "input",
  event: { type: "move", x: at.x, y: at.y },
});
const keyStep = (
  key: string,
  modifiers: ReadonlyArray<HelperModifier>,
  action: "press" | "down" | "up",
): ActionStep => ({
  type: "input",
  event: { type: "key", key, modifiers: [...modifiers], action },
});

const SCROLL_DIRECTIONS = {
  up: [0, -1],
  down: [0, 1],
  left: [-1, 0],
  right: [1, 0],
} as const;

/**
 * Turns one shared screen action into checked helper steps, in screen units. Pointer actions
 * need the latest screenshot's frame; without one the agent is told to look first.
 */
export function planAction(
  action: ComputerAction,
  frame: ScreenFrame | null,
  os: HostComputerOs,
): ActionPlan {
  const needFrame = (): ScreenFrame | null => frame;
  const noFrame: ActionPlan = {
    kind: "invalid",
    message: "Take a screenshot first: coordinates are pixels of the latest screenshot.",
  };
  switch (action._tag) {
    case "screenshot":
      return { kind: "screenshot" };
    case "cursor_position":
      return frame ? { kind: "cursor" } : noFrame;
    case "wait":
      return { kind: "wait", ms: Math.round(action.seconds * 1000) };
    case "zoom": {
      const current = needFrame();
      if (!current) return noFrame;
      const from = toScreen(action.from, current);
      const to = toScreen(action.to, current);
      const x = Math.min(from.x, to.x);
      const y = Math.min(from.y, to.y);
      const width = Math.abs(to.x - from.x);
      const height = Math.abs(to.y - from.y);
      if (width < 1 || height < 1) {
        return { kind: "invalid", message: "Zoom needs two different corners." };
      }
      return { kind: "screenshot", region: { x, y, width, height } };
    }
    case "mouse_move": {
      const current = needFrame();
      if (!current) return noFrame;
      const at = toScreen(action.at, current);
      return { kind: "pointer", targets: [at], steps: [move(at)] };
    }
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click": {
      const current = needFrame();
      if (!current) return noFrame;
      const at = toScreen(action.at, current);
      const name =
        action._tag === "right_click"
          ? "right"
          : action._tag === "middle_click"
            ? "middle"
            : "left";
      const count = action._tag === "double_click" ? 2 : action._tag === "triple_click" ? 3 : 1;
      let held: ReadonlyArray<HelperModifier> = [];
      if (action._tag === "left_click" && action.modifiers !== undefined) {
        const chord = parseKeyCombo(`${action.modifiers}+a`);
        if (!chord) return { kind: "invalid", message: `Unknown modifiers "${action.modifiers}".` };
        held = chord.modifiers;
      }
      const steps: ActionStep[] = [move(at)];
      for (const modifier of held) steps.push(keyStep(modifier, [], "down"));
      steps.push(button(name, "click", at, count));
      for (const modifier of held.toReversed()) steps.push(keyStep(modifier, [], "up"));
      return { kind: "pointer", targets: [at], steps };
    }
    case "left_mouse_down":
    case "left_mouse_up":
      // Pressed where the cursor already is, which is checked like any other target.
      return {
        kind: "pointer",
        targets: ["cursor"],
        steps: [button("left", action._tag === "left_mouse_down" ? "down" : "up", null)],
      };
    case "left_click_drag": {
      const current = needFrame();
      if (!current) return noFrame;
      const from = toScreen(action.from, current);
      const to = toScreen(action.to, current);
      return {
        kind: "pointer",
        targets: [from, to],
        steps: [
          move(from),
          button("left", "down", from),
          { type: "wait", ms: 50 },
          move(to),
          { type: "wait", ms: 50 },
          button("left", "up", to),
        ],
      };
    }
    case "scroll": {
      const current = needFrame();
      if (!current) return noFrame;
      const at = toScreen(action.at, current);
      const [dx, dy] = SCROLL_DIRECTIONS[action.direction];
      return {
        kind: "pointer",
        targets: [at],
        steps: [
          move(at),
          {
            type: "input",
            event: {
              type: "scroll",
              x: at.x,
              y: at.y,
              dx: dx * action.amount,
              dy: dy * action.amount,
            },
          },
        ],
      };
    }
    case "type":
      return {
        kind: "keyboard",
        steps: textSteps(action.text, os),
      };
    case "key":
    case "hold_key": {
      const chord = parseKeyCombo(action.combo);
      if (!chord) return { kind: "invalid", message: `Unknown key combo "${action.combo}".` };
      if (isReservedChord(chord)) {
        return {
          kind: "invalid",
          message: "That shortcut is reserved for the owner to stop or block control.",
        };
      }
      if (isLauncherChord(chord, os)) {
        return {
          kind: "invalid",
          message:
            "That shortcut opens a launcher, search or app switcher, which agents may not use. Click an approved app's window instead.",
        };
      }
      if (action._tag === "key") {
        return { kind: "keyboard", steps: [keyStep(chord.key, chord.modifiers, "press")] };
      }
      return {
        kind: "keyboard",
        steps: [
          keyStep(chord.key, chord.modifiers, "down"),
          { type: "wait", ms: Math.round(action.seconds * 1000) },
          keyStep(chord.key, chord.modifiers, "up"),
        ],
      };
    }
  }
}
