import {
  HOST_ELEMENTS_MAX,
  HOST_WINDOWS_MAX,
  HostDisplayId,
  HostDisplays,
  HostElement,
  HostElementAction,
  HostElementRef,
  HostElementRole,
  HostElementSnapshot,
  HostInstalledApp,
  HostInstalledApps,
  HostSnapshotId,
  HostWindow,
  HostWindowId,
} from "@t3tools/contracts";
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
 *
 * A helper that can work by name says `"hands":true` in its `hello` answer. The app sends the
 * operations in `HelperHandsRequest` only to such a helper, so protocol 1 still covers both.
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

const processFields = {
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
  appId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
};
const target = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
const text = Schema.String.check(Schema.isMaxLength(16000));
const field = Schema.Struct({ target, text });

const onElement = { ...processFields, snapshot: HostSnapshotId, ref: HostElementRef };
/**
 * What the element was when the app decided this may run. The helper compares it with the live
 * element right before acting and answers `stale_element` when either differs, so a Save button
 * that has become Delete is not pressed.
 */
const expect = Schema.Struct({ role: HostElementRole, name: HostElement.members[0].fields.name });
const query = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256)));

/**
 * Working by name. Every operation names the process it may touch, and the helper refuses when
 * the element, window or snapshot belongs to another one, so a window that changes between the
 * app's check and the action cannot receive it.
 *
 * Order of checks for one element: kept snapshot and live element (`stale_element`), then password
 * field (`secure_field`), then `expect`, then the text. So no answer tells what a password field
 * holds. Reading one with `element` is not refused: it answers `secure` with no value. While a
 * password field has focus, `input` of type `text` or `key` is refused as `secure_field`.
 * An error's `message` never contains a name, value, title, address or path from the screen.
 */
export const HelperHandsRequest = Schema.Union([
  /**
   * The visible elements of `windowId`, or of the app's front window. Never reads the value of a
   * password field. A helper keeps at least the last four snapshots of each process. `query` keeps elements whose
   * name or value contains every one of its words, ignoring case.
   */
  Schema.Struct({
    op: Schema.Literal("elements"),
    ...processFields,
    windowId: Schema.optionalKey(HostWindowId),
    query,
    max: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: HOST_ELEMENTS_MAX })),
  }),
  /** One element as it is now, for reading back an action. */
  Schema.Struct({ op: Schema.Literal("element"), ...onElement }),
  /** Text goes through `setText` only. */
  Schema.Struct({
    op: Schema.Literal("act"),
    ...onElement,
    expect,
    action: HostElementAction.pick([
      "press",
      "focus",
      "show_menu",
      "expand",
      "select",
      "scroll_into_view",
    ]),
  }),
  /**
   * Sets a field through the accessibility interface and reads it back. `unsupported` when the
   * app does not take text that way: the app then focuses the field and types.
   *
   * `expected` is what the field must hold now, and "" means it must be empty. Both sides are
   * compared in Unicode NFC with every line ending as "\n", ignoring one final line break that
   * only the field has. Anything else, or a field longer than 16,000 UTF-16 units, is
   * `text_changed` and nothing is written.
   */
  Schema.Struct({
    op: Schema.Literal("setText"),
    ...onElement,
    expect,
    expected: text,
    text,
  }),
  Schema.Struct({
    op: Schema.Literal("menu"),
    ...processFields,
    path: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(6),
    ),
  }),
  /** Asks a browser-based app to expose its page elements, or lets it stop. */
  Schema.Struct({ op: Schema.Literal("assist"), ...processFields, on: Schema.Boolean }),
  /**
   * The address of the page in `windowId`, or in the app's front window. It comes from the browser
   * and not from the page. `not_found` when that window is gone, never another window's address.
   * `unsupported` when it cannot tell which page the window shows: the search was not complete, two
   * pages are in it, or page and window disagree. `address: null` only when the search was complete
   * and found no page.
   */
  Schema.Struct({
    op: Schema.Literal("pageAddress"),
    ...processFields,
    windowId: Schema.optionalKey(HostWindowId),
  }),
  /** `query` matches the name, as in `elements`. */
  Schema.Struct({ op: Schema.Literal("installedApps"), query }),
  /** Answers once the app is running, whether or not it was before. */
  Schema.Struct({ op: Schema.Literal("launchApp"), launchId: HostInstalledApp.fields.launchId }),
  /** An absolute path or an http(s) address. The app has already checked it. */
  Schema.Struct({
    op: Schema.Literal("openTarget"),
    target: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    appId: Schema.optionalKey(processFields.appId),
  }),
  /** Only these apps' windows. The titles of others are never read. */
  Schema.Struct({
    op: Schema.Literal("windows"),
    appIds: Schema.Array(processFields.appId).check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    op: Schema.Literal("focusWindow"),
    ...processFields,
    windowId: HostWindowId,
  }),
  Schema.Struct({ op: Schema.Literal("displays") }),
]);
export type HelperHandsRequest = typeof HelperHandsRequest.Type;

export const HelperRequest = Schema.Union([
  HelperHandsRequest,
  Schema.Struct({ op: Schema.Literal("activateApp"), ...processFields }),
  Schema.Struct({ op: Schema.Literal("focusedText"), ...processFields }),
  Schema.Struct({
    op: Schema.Literal("replaceText"),
    ...processFields,
    target,
    expected: text,
    text,
  }),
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
    /** Another display than the main one. `region` stays in input coordinates. Hands only. */
    displayId: Schema.optionalKey(HostDisplayId),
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
  executable: Schema.optionalKey(Schema.String),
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
  elements: HostElementSnapshot,
  element: HostElement,
  /** The element after the action, or null when it is gone, as a closed dialog's button is. */
  act: Schema.Struct({ element: Schema.NullOr(HostElement) }),
  setText: HostElement,
  menu: Schema.Struct({}),
  /** `on: false` when the app has no such switch or refused it. */
  assist: Schema.Struct({ on: Schema.Boolean }),
  pageAddress: Schema.Struct({
    address: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  }),
  installedApps: Schema.Struct({
    apps: HostInstalledApps,
    truncated: Schema.Boolean,
  }),
  launchApp: HelperApp,
  /** The app that opened it, when the system says. */
  openTarget: Schema.Struct({ app: Schema.NullOr(HelperApp) }),
  windows: Schema.Struct({
    windows: Schema.Array(Schema.Struct({ ...HostWindow.fields, pid: Schema.Int })).check(
      Schema.isMaxLength(HOST_WINDOWS_MAX),
    ),
  }),
  focusWindow: HelperWindowInfo,
  displays: Schema.Struct({ displays: HostDisplays }),
  hello: Schema.Struct({
    protocol: Schema.Int,
    os: Schema.Literals(["mac", "windows"]),
    version: Schema.String,
    semantic: Schema.optionalKey(Schema.Boolean),
    hands: Schema.optionalKey(Schema.Boolean),
  }),
  configure: Schema.Struct({}),
  permissions: Schema.Struct({ accessibility: Schema.Boolean, screenRecording: Schema.Boolean }),
  apps: Schema.Struct({ apps: Schema.Array(HelperApp) }),
  frontmost: HelperWindowInfo,
  activateApp: HelperWindowInfo,
  focusedText: field,
  replaceText: field,
  windowAt: HelperWindowInfo,
  cursor: Schema.Struct({ x: Coordinate, y: Coordinate }),
  capture: Schema.Struct({
    mimeType: Schema.Literals(["image/png", "image/jpeg"]),
    dataBase64: Schema.String,
    width: Size,
    height: Size,
    /** The whole captured display in input coordinates, so image pixels can be mapped back. */
    screenWidth: Size,
    screenHeight: Size,
    /** Where that display starts, when it is not the main one. */
    screenX: Schema.optionalKey(Coordinate),
    screenY: Schema.optionalKey(Coordinate),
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
  /** The snapshot is no longer kept, or its element is gone or changed identity. */
  "stale_element",
  /** Nothing on screen or installed matches the name or id. */
  "not_found",
  /** The field does not hold `expected`: nothing was written. */
  "text_changed",
  /** A password field: never read or written. */
  "secure_field",
  /**
   * The action was sent, but the app did not answer in time or went away, so it may have happened.
   * Never repeated automatically: look at the screen first. Every other code means nothing was done,
   * except `input_failed`, which may stop partway through typing or a drag and is not repeated either.
   */
  "outcome_unknown",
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
