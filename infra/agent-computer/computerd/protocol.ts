/**
 * The wire shape of one screen action, the same tagged objects as `ComputerAction` in
 * packages/contracts/src/computerActions.ts. computerd runs inside the container with no
 * node_modules, so it checks the shape by hand instead of importing the Effect schema; the
 * server has already decoded the action with that schema before it gets here.
 */
export interface Point {
  readonly x: number;
  readonly y: number;
}

export type ComputerAction =
  | { readonly _tag: "screenshot" }
  | { readonly _tag: "cursor_position" }
  | { readonly _tag: "mouse_move"; readonly at: Point }
  | { readonly _tag: "left_click"; readonly at: Point; readonly modifiers?: string }
  | { readonly _tag: "right_click"; readonly at: Point }
  | { readonly _tag: "middle_click"; readonly at: Point }
  | { readonly _tag: "double_click"; readonly at: Point }
  | { readonly _tag: "triple_click"; readonly at: Point }
  | { readonly _tag: "left_mouse_down" }
  | { readonly _tag: "left_mouse_up" }
  | { readonly _tag: "left_click_drag"; readonly from: Point; readonly to: Point }
  | {
      readonly _tag: "scroll";
      readonly at: Point;
      readonly direction: "up" | "down" | "left" | "right";
      readonly amount: number;
    }
  | { readonly _tag: "type"; readonly text: string }
  | { readonly _tag: "key"; readonly combo: string }
  | { readonly _tag: "hold_key"; readonly combo: string; readonly seconds: number }
  | { readonly _tag: "wait"; readonly seconds: number }
  | { readonly _tag: "zoom"; readonly from: Point; readonly to: Point };

export interface Screenshot {
  readonly mimeType: "image/png";
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
}

export type ActionResult =
  | {
      readonly _tag: "done";
      readonly screenshot?: Screenshot;
      readonly cursor?: Point;
      readonly frontmostApp?: string;
    }
  | {
      readonly _tag: "refused";
      readonly reason: "invalid_action" | "not_available";
      readonly message: string;
    };

export interface DisplaySize {
  readonly width: number;
  readonly height: number;
}

type Parsed =
  | { readonly ok: true; readonly action: ComputerAction }
  | { readonly ok: false; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const isSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 60;

/**
 * xdotool key names joined by "+", optionally several separated by spaces ("ctrl+a Delete").
 * Only names and "+": nothing xdotool could read as an option or a command.
 */
const KEY_COMBO = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*( [A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*)*$/u;
const isCombo = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= 64 && KEY_COMBO.test(value);

const pointIn = (value: unknown, display: DisplaySize): value is Point =>
  isRecord(value) && isInt(value.x, 0, display.width - 1) && isInt(value.y, 0, display.height - 1);

const POINT_ACTIONS = new Set([
  "mouse_move",
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
]);
const BARE_ACTIONS = new Set(["screenshot", "cursor_position", "left_mouse_down", "left_mouse_up"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

/** Checks an action and that its coordinates fall on this display. */
export const parseAction = (input: unknown, display: DisplaySize): Parsed => {
  if (!isRecord(input) || typeof input._tag !== "string") {
    return { ok: false, message: "An action needs a _tag." };
  }
  const tag = input._tag;
  const outside = `Coordinates must be whole pixels inside ${display.width}x${display.height}.`;
  if (BARE_ACTIONS.has(tag)) return { ok: true, action: { _tag: tag } as ComputerAction };
  if (POINT_ACTIONS.has(tag)) {
    if (!pointIn(input.at, display)) return { ok: false, message: outside };
    if (tag === "left_click" && input.modifiers !== undefined) {
      if (!isCombo(input.modifiers)) return { ok: false, message: "modifiers is not a key combo." };
      return { ok: true, action: { _tag: "left_click", at: input.at, modifiers: input.modifiers } };
    }
    return { ok: true, action: { _tag: tag, at: input.at } as ComputerAction };
  }
  switch (tag) {
    case "left_click_drag":
    case "zoom": {
      if (!pointIn(input.from, display) || !pointIn(input.to, display)) {
        return { ok: false, message: outside };
      }
      if (tag === "zoom" && (input.from.x >= input.to.x || input.from.y >= input.to.y)) {
        return { ok: false, message: "zoom needs from above and left of to." };
      }
      return { ok: true, action: { _tag: tag, from: input.from, to: input.to } };
    }
    case "scroll": {
      if (!pointIn(input.at, display)) return { ok: false, message: outside };
      if (typeof input.direction !== "string" || !SCROLL_DIRECTIONS.has(input.direction)) {
        return { ok: false, message: "direction must be up, down, left or right." };
      }
      if (!isInt(input.amount, 1, 50)) return { ok: false, message: "amount must be 1 to 50." };
      return {
        ok: true,
        action: {
          _tag: "scroll",
          at: input.at,
          direction: input.direction as "up" | "down" | "left" | "right",
          amount: input.amount,
        },
      };
    }
    case "type":
      if (typeof input.text !== "string" || input.text.length > 10_000) {
        return { ok: false, message: "text must be a string of at most 10000 characters." };
      }
      return { ok: true, action: { _tag: "type", text: input.text } };
    case "key":
      if (!isCombo(input.combo)) return { ok: false, message: "combo is not a key combo." };
      return { ok: true, action: { _tag: "key", combo: input.combo } };
    case "hold_key":
      if (!isCombo(input.combo)) return { ok: false, message: "combo is not a key combo." };
      if (!isSeconds(input.seconds)) return { ok: false, message: "seconds must be 0 to 60." };
      return { ok: true, action: { _tag: "hold_key", combo: input.combo, seconds: input.seconds } };
    case "wait":
      if (!isSeconds(input.seconds)) return { ok: false, message: "seconds must be 0 to 60." };
      return { ok: true, action: { _tag: "wait", seconds: input.seconds } };
    default:
      return { ok: false, message: `Unknown action ${JSON.stringify(tag).slice(0, 64)}.` };
  }
};
