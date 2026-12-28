import * as Schema from "effect/Schema";

/**
 * One action on a screen. Shared by an agent's own computer (`computer`) and the owner's Mac or
 * Windows PC (`host_computer`), so an agent learns one vocabulary. The names follow the computer
 * use action set that Claude models are trained on. Coordinates are screen pixels of the latest
 * screenshot, origin top left.
 */
const Pixel = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16_384 }));
export const ComputerPoint = Schema.Struct({ x: Pixel, y: Pixel });
export type ComputerPoint = typeof ComputerPoint.Type;

/** xdotool-style key names joined with "+", for example "ctrl+l" or "Return". */
const KeyCombo = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Seconds = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 60 }));

export const ComputerAction = Schema.Union([
  Schema.TaggedStruct("screenshot", {}),
  Schema.TaggedStruct("cursor_position", {}),
  Schema.TaggedStruct("mouse_move", { at: ComputerPoint }),
  Schema.TaggedStruct("left_click", {
    at: ComputerPoint,
    /** Keys held during the click, for example "shift". */
    modifiers: Schema.optionalKey(KeyCombo),
  }),
  Schema.TaggedStruct("right_click", { at: ComputerPoint }),
  Schema.TaggedStruct("middle_click", { at: ComputerPoint }),
  Schema.TaggedStruct("double_click", { at: ComputerPoint }),
  Schema.TaggedStruct("triple_click", { at: ComputerPoint }),
  Schema.TaggedStruct("left_mouse_down", {}),
  Schema.TaggedStruct("left_mouse_up", {}),
  Schema.TaggedStruct("left_click_drag", { from: ComputerPoint, to: ComputerPoint }),
  Schema.TaggedStruct("scroll", {
    at: ComputerPoint,
    direction: Schema.Literals(["up", "down", "left", "right"]),
    amount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  }),
  /** Types text as keystrokes. Never a password: those go through the vault fill instead. */
  Schema.TaggedStruct("type", { text: Schema.String.check(Schema.isMaxLength(10_000)) }),
  Schema.TaggedStruct("key", { combo: KeyCombo }),
  Schema.TaggedStruct("hold_key", { combo: KeyCombo, seconds: Seconds }),
  Schema.TaggedStruct("wait", { seconds: Seconds }),
  /** A closer screenshot of one region, for reading small text. */
  Schema.TaggedStruct("zoom", { from: ComputerPoint, to: ComputerPoint }),
]);
export type ComputerAction = typeof ComputerAction.Type;

export const ComputerScreenshot = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg"]),
  dataBase64: Schema.String,
  width: Pixel,
  height: Pixel,
});
export type ComputerScreenshot = typeof ComputerScreenshot.Type;

/**
 * Why an action was refused. `human_in_control`: the owner took control and has not handed it
 * back. `blocked_app`: the window in front is on the block list (mail, password managers,
 * banking, terminals unless allowed). `session_required`: control of the owner's PC needs an
 * approved session. `denied`: the owner declined that approval. `busy`: another agent is using
 * this computer or device. `not_available`: the computer or device is not running or connected.
 * `stale_element`: the named element is gone or its snapshot is old, so list the elements again.
 * `not_found`: nothing has that name or id. `text_changed`: the field holds something else than
 * expected, and nothing was written. `secure_field`: a password field, never read or filled.
 */
export const ComputerActionRefusal = Schema.Literals([
  "human_in_control",
  "blocked_app",
  "session_required",
  "session_paused",
  "denied",
  "busy",
  "not_available",
  "invalid_action",
  "stale_element",
  "not_found",
  "text_changed",
  "secure_field",
]);
export type ComputerActionRefusal = typeof ComputerActionRefusal.Type;

export const ComputerActionResult = Schema.Union([
  Schema.TaggedStruct("done", {
    screenshot: Schema.optionalKey(ComputerScreenshot),
    cursor: Schema.optionalKey(ComputerPoint),
    /** The app in front after the action, for the audit log and the block list. */
    frontmostApp: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
    /** Something the agent should know, such as the owner handing control back after a pause. */
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
  Schema.TaggedStruct("refused", {
    reason: ComputerActionRefusal,
    message: Schema.String.check(Schema.isMaxLength(2_000)),
    /** With `not_available`: nothing was touched. Missing means it may have been. */
    nothingDone: Schema.optionalKey(Schema.Literal(true)),
    /** With `human_in_control`: it had begun, so it may have partly happened. Never repeat it. */
    uncertain: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
export type ComputerActionResult = typeof ComputerActionResult.Type;
