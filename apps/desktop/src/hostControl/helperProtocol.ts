import * as Schema from "effect/Schema";

/**
 * The newline-delimited JSON spoken by the host control helpers: `native/host-control-mac`
 * (Swift) and `native/host-control-win` (Rust). Both implement this one contract; the examples
 * in `native/host-control-protocol/fixtures.jsonl` are checked by the tests of all three.
 *
 * The app writes one request per line on the helper's stdin, `{"id":1,"op":"hello"}`, and the
 * helper answers each with `{"id":1,"ok":true,"result":{...}}` or
 * `{"id":1,"ok":false,"error":{"code":"...","message":"..."}}`, in any order. Unprompted lines
 * carry `event` instead of `id`: `ready` once at start, then `input` for the owner's own mouse
 * and keyboard while `watch` is on. The helper never reports input it posted itself (it tags its
 * events), so `input` is always a person.
 *
 * Coordinates are screen units of the main display: points on a Mac, physical pixels on Windows
 * (the helper is per-monitor DPI aware). The helper decides nothing: the block list, the
 * session and the kill rules live in the app.
 */
export const HOST_HELPER_PROTOCOL_VERSION = 1;

const Coordinate = Schema.Int.check(Schema.isBetween({ minimum: -100_000, maximum: 100_000 }));
const Size = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }));

export const HelperModifier = Schema.Literals(["shift", "control", "alt", "meta"]);
export type HelperModifier = typeof HelperModifier.Type;

export const HelperInputEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("move"), x: Coordinate, y: Coordinate }),
  Schema.Struct({
    type: Schema.Literal("button"),
    button: Schema.Literals(["left", "right", "middle"]),
    action: Schema.Literals(["click", "down", "up"]),
    /** Clicks in a row for a double or triple click. */
    count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
    /** Omitted: press or release where the cursor already is. */
    x: Schema.optionalKey(Coordinate),
    y: Schema.optionalKey(Coordinate),
  }),
  /** Wheel notches; positive dy scrolls down, positive dx scrolls right. */
  Schema.Struct({
    type: Schema.Literal("scroll"),
    x: Coordinate,
    y: Coordinate,
    dx: Schema.Int,
    dy: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    /** A name from `HELPER_KEY_NAMES`, or one printable character. */
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    modifiers: Schema.Array(HelperModifier),
    action: Schema.Literals(["press", "down", "up"]),
  }),
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
]);
export type HelperInputEvent = typeof HelperInputEvent.Type;

/** Named keys every helper maps; anything else must be a single printable character. */
export const HELPER_KEY_NAMES = [
  "shift",
  "control",
  "alt",
  "meta",
  "return",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
] as const;

export const HelperRegion = Schema.Struct({
  x: Coordinate,
  y: Coordinate,
  width: Size,
  height: Size,
});
export type HelperRegion = typeof HelperRegion.Type;

export const HelperRequest = Schema.Union([
  Schema.Struct({ op: Schema.Literal("hello") }),
  /**
   * `windowAt` looks through windows of these processes that are excluded from capture: the
   * app's own banner and border. Their other windows (the CodeWrench window) are reported.
   */
  Schema.Struct({ op: Schema.Literal("configure"), ignorePids: Schema.Array(Schema.Int) }),
  Schema.Struct({ op: Schema.Literal("permissions") }),
  Schema.Struct({ op: Schema.Literal("apps") }),
  Schema.Struct({ op: Schema.Literal("frontmost") }),
  Schema.Struct({ op: Schema.Literal("windowAt"), x: Coordinate, y: Coordinate }),
  Schema.Struct({ op: Schema.Literal("cursor") }),
  /**
   * The main display with only these apps' windows drawn, everything else black. `region`
   * crops first (for zoom); the image is then scaled down to fit maxWidth × maxHeight.
   */
  Schema.Struct({
    op: Schema.Literal("capture"),
    appIds: Schema.Array(Schema.String),
    maxWidth: Size,
    maxHeight: Size,
    region: Schema.optionalKey(HelperRegion),
  }),
  Schema.Struct({ op: Schema.Literal("input"), event: HelperInputEvent }),
  Schema.Struct({ op: Schema.Literal("watch"), on: Schema.Boolean }),
]);
export type HelperRequest = typeof HelperRequest.Type;
export type HelperOp = HelperRequest["op"];

export const HelperApp = Schema.Struct({
  /** Bundle identifier on a Mac, lower-case executable name on Windows. */
  id: Schema.String,
  name: Schema.String,
  pid: Schema.Int,
});
export type HelperApp = typeof HelperApp.Type;

export const HelperWindowInfo = Schema.Struct({
  app: Schema.NullOr(HelperApp),
  /** Null when the title cannot be read (a Mac without Screen Recording). */
  title: Schema.NullOr(Schema.String),
  /** Windows only: the window runs elevated, so input to it would be dropped. */
  elevated: Schema.optionalKey(Schema.Boolean),
});
export type HelperWindowInfo = typeof HelperWindowInfo.Type;

export const HelperResults = {
  hello: Schema.Struct({
    protocol: Schema.Int,
    os: Schema.Literals(["mac", "windows"]),
    version: Schema.String,
  }),
  configure: Schema.Struct({}),
  permissions: Schema.Struct({ accessibility: Schema.Boolean, screenRecording: Schema.Boolean }),
  apps: Schema.Struct({ apps: Schema.Array(HelperApp) }),
  frontmost: HelperWindowInfo,
  windowAt: HelperWindowInfo,
  cursor: Schema.Struct({ x: Coordinate, y: Coordinate }),
  capture: Schema.Struct({
    mimeType: Schema.Literals(["image/png", "image/jpeg"]),
    dataBase64: Schema.String,
    width: Size,
    height: Size,
    /** The whole main display in input coordinates, so image pixels can be mapped back. */
    screenWidth: Size,
    screenHeight: Size,
  }),
  input: Schema.Struct({}),
  watch: Schema.Struct({}),
} satisfies Record<HelperOp, Schema.Top>;
export type HelperResult<Op extends HelperOp> = (typeof HelperResults)[Op]["Type"];

const HELPER_ERROR_CODES = [
  "permission_denied",
  "elevated_target",
  "invalid_request",
  "capture_failed",
  "input_failed",
  "unsupported",
] as const;
export const HelperErrorCode = Schema.Literals(HELPER_ERROR_CODES);
export type HelperErrorCode = typeof HelperErrorCode.Type;

export const HelperInput = Schema.Union([
  /**
   * The owner moved the mouse by this much. Deltas, not positions: the agent's own moves change
   * the cursor position in between, and must not count as the owner's movement.
   */
  Schema.Struct({ kind: Schema.Literal("mouse"), dx: Schema.Int, dy: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("button") }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    /** "escape" for Esc, "other" for any other key: the app never needs to know which. */
    key: Schema.Literals(["escape", "other"]),
    modifiers: Schema.Array(HelperModifier),
  }),
]);
export type HelperInput = typeof HelperInput.Type;

export const HelperLine = Schema.Union([
  Schema.Struct({ id: Schema.Int, ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({
    id: Schema.Int,
    ok: Schema.Literal(false),
    error: Schema.Struct({ code: Schema.String, message: Schema.String }),
  }),
  Schema.Struct({
    event: Schema.Literal("ready"),
    protocol: Schema.Int,
    os: Schema.Literals(["mac", "windows"]),
  }),
  Schema.Struct({ event: Schema.Literal("input"), input: HelperInput }),
]);
export type HelperLine = typeof HelperLine.Type;

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(HelperLine));

/** One line of helper output, or null when it is blank or not part of the protocol. */
export function parseHelperLine(line: string): HelperLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const decoded = decodeLine(trimmed);
  return decoded._tag === "Some" ? decoded.value : null;
}

export const encodeHelperRequest = (id: number, request: HelperRequest): string =>
  JSON.stringify({ id, ...request });

/** Joins stdout chunks into lines: a line split across chunks is held until it is complete. */
export function createHelperLineParser() {
  let pending = "";
  return (chunk: string): HelperLine[] => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    return lines.flatMap((line) => {
      const parsed = parseHelperLine(line);
      return parsed ? [parsed] : [];
    });
  };
}
