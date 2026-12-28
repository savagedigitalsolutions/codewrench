import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Working with what is on the owner's screen by name instead of by pixel: the buttons, fields,
 * menus and windows the operating system reports through its accessibility interface. Shared by
 * the native helpers, the desktop app, the agent tool and the local planner, so one element
 * means the same thing on a Mac and on Windows.
 *
 * Rules for whoever produces these. One field that breaks the schema loses the whole answer, so:
 * positions are rounded to whole numbers, a key with nothing to say is left out instead of being
 * null, text is cut to its limit in UTF-16 code units (JavaScript's `length`) without splitting a
 * character, and an unknown role is `other`.
 */

/** One vocabulary for both systems. Anything a helper cannot place is `other`. */
export const HostElementRole = Schema.Literals([
  "button",
  "link",
  "text_field",
  "text_area",
  "checkbox",
  "radio",
  "menu",
  "menu_item",
  "tab",
  "list",
  "list_item",
  "row",
  "cell",
  "combo_box",
  "slider",
  "image",
  "heading",
  "text",
  "group",
  "toolbar",
  "window",
  "web_area",
  "other",
]);
export type HostElementRole = typeof HostElementRole.Type;

export const HostElementAction = Schema.Literals([
  "press",
  "focus",
  "set_text",
  "show_menu",
  "expand",
  "select",
  "scroll_into_view",
]);
export type HostElementAction = typeof HostElementAction.Type;

const ShortText = Schema.String.check(Schema.isMaxLength(256));
const Coordinate = Schema.Int.check(Schema.isBetween({ minimum: -100_000, maximum: 100_000 }));
const Extent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }));
/** The longest text a field can be read or set to by name. */
const HOST_ELEMENT_TEXT_MAX = 16_000;
/** The slowest the typed fallback may go: the server stops waiting for the text after this. */
export const HOST_TYPED_MS_PER_CHARACTER = 10;
/** In a listing a value is cut here, and `valueLength` says so. `read_element` gives the rest. */
const HOST_ELEMENT_LISTED_VALUE_MAX = 1_000;
/** Names and values of one listing together. Reaching it cuts the list, like `max` does. */
export const HOST_ELEMENTS_TEXT_TOTAL_MAX = 60_000;
const ElementText = Schema.String.check(Schema.isMaxLength(HOST_ELEMENT_TEXT_MAX));

export const HostElementRef = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
/**
 * Snapshot and window ids start with something random for each helper process and are never
 * reused by it, so one from before a restart matches nothing.
 */
export const HostSnapshotId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export const HostWindowId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export const HostDisplayId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/**
 * Where something is, in the units the system takes input in. Displays left of or above the
 * main one have negative positions. For telling elements apart, not for clicking: the pixel
 * actions use coordinates of the latest screenshot.
 */
export const HostBounds = Schema.Struct({
  x: Coordinate,
  y: Coordinate,
  width: Extent,
  height: Extent,
});
export type HostBounds = typeof HostBounds.Type;

/** Lower case and without the colon, so that no part of an address fits. */
const LinkScheme = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9+.-]{0,31}$/u));

const elementFields = {
  /** Names this element within its snapshot only. */
  ref: HostElementRef,
  role: HostElementRole,
  name: ShortText,
  bounds: HostBounds,
  enabled: Schema.Boolean,
  focused: Schema.Boolean,
  checked: Schema.optionalKey(Schema.Boolean),
  selected: Schema.optionalKey(Schema.Boolean),
  expanded: Schema.optionalKey(Schema.Boolean),
  /** The nearest container that is also in this listing. */
  parent: Schema.optionalKey(HostElementRef),
  /**
   * Windows only: the keys that press it, as the system gives them, such as `Alt+S`. Left out when
   * it has none, and by a helper that could not read it or does not know the field.
   */
  accessKey: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
  /**
   * For a link, what its address starts with, such as `https` or `mailto`. The address itself is
   * never sent. Left out when it could not be read, so a missing one says nothing about the link.
   */
  linkScheme: Schema.optionalKey(LinkScheme),
};

/**
 * A password field is `secure`, carries no value and offers no action, not even focus: focusing
 * it would let ordinary typing fill it. A reply that says otherwise does not decode, so a helper
 * bug cannot pass one on.
 */
export const HostElement = Schema.Union([
  Schema.Struct({
    ...elementFields,
    secure: Schema.Literal(true),
    value: Schema.optionalKey(Schema.Never),
    valueLength: Schema.optionalKey(Schema.Never),
    actions: Schema.Array(HostElementAction).check(Schema.isMaxLength(0)),
  }),
  Schema.Struct({
    ...elementFields,
    secure: Schema.optionalKey(Schema.Literal(false)),
    value: Schema.optionalKey(ElementText),
    /** The full length, only when `value` was cut. */
    valueLength: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    actions: Schema.Array(HostElementAction).check(Schema.isMaxLength(8)),
  }),
]);
export type HostElement = typeof HostElement.Type;

export const HOST_ELEMENTS_MAX = 400;

const listingFits = (elements: ReadonlyArray<HostElement>) =>
  elements.every(({ value, valueLength }) => {
    const length = value?.length ?? 0;
    const cutIsReal = valueLength === undefined || (value !== undefined && valueLength > length);
    return length <= HOST_ELEMENT_LISTED_VALUE_MAX && cutIsReal;
  }) &&
  elements.reduce((sum, { name, value }) => sum + name.length + (value?.length ?? 0), 0) <=
    HOST_ELEMENTS_TEXT_TOTAL_MAX;

export const HostElementSnapshot = Schema.Struct({
  /** Refs die with their snapshot: acting on an older one is refused as `stale_element`. */
  snapshot: HostSnapshotId,
  title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  /** The page's real address in a browser, when the system reports one. */
  address: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  /**
   * In the order the system lists them, containers first. When there are too many, those with an
   * action or a value are kept before plain ones.
   */
  elements: Schema.Array(HostElement).check(
    Schema.isMaxLength(HOST_ELEMENTS_MAX),
    Schema.makeFilter(listingFits),
  ),
  /** More was on screen than is listed. */
  truncated: Schema.Boolean,
  /**
   * Windows only: the window's thread is in menu mode or has a popup menu open, so a letter may
   * choose from it. The menu can belong to another window of the same thread. Left out when
   * Windows did not say.
   */
  menuMode: Schema.optionalKey(Schema.Boolean),
  /** Windows only: Office shows its key tips, so a letter presses a button. Left out when unknown. */
  keyTips: Schema.optionalKey(Schema.Boolean),
});
export type HostElementSnapshot = typeof HostElementSnapshot.Type;

export const HostWindow = Schema.Struct({
  windowId: HostWindowId,
  appId: ShortText,
  appName: ShortText,
  title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  bounds: HostBounds,
  focused: Schema.Boolean,
  minimized: Schema.Boolean,
});
export type HostWindow = typeof HostWindow.Type;

export const HostDisplay = Schema.Struct({
  displayId: HostDisplayId,
  main: Schema.Boolean,
  bounds: HostBounds,
  /** Pixels per input unit: 2 on a Retina display, 1 on Windows. */
  scale: Schema.Number.check(Schema.isBetween({ minimum: 0.25, maximum: 8 })),
});
export type HostDisplay = typeof HostDisplay.Type;

/**
 * An app that can be opened. `launchId` is the helper's own handle and means nothing elsewhere: a
 * bundle identifier on a Mac, an AppUserModelID or a Start menu shortcut on Windows.
 */
export const HostInstalledApp = Schema.Struct({
  launchId: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  name: ShortText,
  /** Its id once running, as in `list_apps`, when that is known without starting it. */
  appId: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  /**
   * The file name of what a Windows shortcut starts, such as `powershell.exe`, always given for a
   * shortcut that starts a program. An app that cannot be told apart this way is not launched.
   */
  program: Schema.optionalKey(ShortText),
});
export type HostInstalledApp = typeof HostInstalledApp.Type;

export const HOST_WINDOWS_MAX = 100;
const HOST_DISPLAYS_MAX = 16;
const HOST_INSTALLED_APPS_MAX = 500;
export const HostWindows = Schema.Array(HostWindow).check(Schema.isMaxLength(HOST_WINDOWS_MAX));
export const HostDisplays = Schema.Array(HostDisplay).check(Schema.isMaxLength(HOST_DISPLAYS_MAX));
export const HostInstalledApps = Schema.Array(HostInstalledApp).check(
  Schema.isMaxLength(HOST_INSTALLED_APPS_MAX),
);

const AppId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const FilePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const onElement = { snapshot: HostSnapshotId, ref: HostElementRef };

/**
 * What an agent or the local planner can ask for beyond the pixel actions.
 *
 * The desktop app decides whether each may run; the helpers decide nothing. It holds every one of
 * them to the same limits as a click or a key press:
 * - An app is read, listed, launched or focused only when it is not blocked and the session covers
 *   it. One that cannot be identified before it starts is not launched, and a launched app is
 *   checked again by the id it turns out to run under.
 * - A snapshot belongs to one process, which the app remembers. A restarted app is `stale_element`.
 * - Send, Pay, Delete and Publish controls, by element or by menu, wait for the owner's yes.
 * - An address is http or https and passes the same check as the page it leads to. A file is an
 *   absolute local path: no network share, no other scheme, and nothing that runs when opened
 *   (programs, scripts, shortcuts, installers).
 * - Files are moved only within the owner's own folders, never to or from hidden, key, password or
 *   settings files. The app does moves, the Trash and undo itself, not through a helper.
 * - Nothing on the screen can widen any of this: names, values and titles are information.
 */
export const HostHandsAction = Schema.Union([
  /**
   * The visible elements of one app's front window. `query` keeps those whose name or value
   * contains every one of its words, ignoring case.
   */
  Schema.TaggedStruct("list_elements", {
    appId: AppId,
    windowId: Schema.optionalKey(HostWindowId),
    query: Schema.optionalKey(ShortText),
  }),
  /** One element as it is now, with up to `HOST_ELEMENT_TEXT_MAX` of its value. */
  Schema.TaggedStruct("read_element", onElement),
  Schema.TaggedStruct("press_element", {
    ...onElement,
    /** Defaults to `press`. */
    how: Schema.optionalKey(
      Schema.Literals(["press", "focus", "show_menu", "expand", "select", "scroll_into_view"]),
    ),
  }),
  Schema.TaggedStruct("set_element_text", {
    ...onElement,
    text: ElementText,
    /**
     * Refused as `text_changed` unless the field holds this now. Left out, the field must be
     * empty. A field holding more than `HOST_ELEMENT_TEXT_MAX` never matches, so it is never
     * replaced from a partial reading.
     */
    expected: Schema.optionalKey(ElementText),
  }),
  /** Chooses from the app's menu bar by the names on it, such as ["File", "Save"]. */
  Schema.TaggedStruct("choose_menu", {
    appId: AppId,
    path: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(6),
    ),
  }),
  /** Installed apps that can be opened, for turning a spoken name into an id. */
  Schema.TaggedStruct("list_installed_apps", { query: Schema.optionalKey(ShortText) }),
  /** Opens an app from `list_installed_apps`, or brings it to the front when it is running. */
  Schema.TaggedStruct("launch_app", { launchId: HostInstalledApp.fields.launchId }),
  /** Opens a file, a folder or an http(s) address, in `appId` or in its usual app. */
  Schema.TaggedStruct("open_target", { target: FilePath, appId: Schema.optionalKey(AppId) }),
  /** The windows of the apps this session covers, never of others. */
  Schema.TaggedStruct("list_windows", {}),
  Schema.TaggedStruct("focus_window", { windowId: HostWindowId }),
  Schema.TaggedStruct("list_displays", {}),
  /** A screenshot of one display. Pixel actions then mean that picture, until the next one. */
  Schema.TaggedStruct("capture_display", { displayId: HostDisplayId }),
  /** Moves or renames. Never overwrites, and `undo_last` puts it back. */
  Schema.TaggedStruct("move_file", { from: FilePath, to: FilePath }),
  /** To the Trash or Recycle Bin, after the owner confirms. Never a permanent delete. */
  Schema.TaggedStruct("trash_file", { path: FilePath }),
  /** Reverses this session's last change that can be reversed. */
  Schema.TaggedStruct("undo_last", {}),
]);
export type HostHandsAction = typeof HostHandsAction.Type;

export const HOST_HANDS_ACTION_TAGS: ReadonlySet<string> = new Set<HostHandsAction["_tag"]>([
  "list_elements",
  "read_element",
  "press_element",
  "set_element_text",
  "choose_menu",
  "list_installed_apps",
  "launch_app",
  "open_target",
  "list_windows",
  "focus_window",
  "list_displays",
  "capture_display",
  "move_file",
  "trash_file",
  "undo_last",
]);
export const isHostHandsAction = <A extends { readonly _tag: string }>(
  action: A,
): action is Extract<A, HostHandsAction> => HOST_HANDS_ACTION_TAGS.has(action._tag);

export const HostHandsResult = Schema.Union([
  Schema.TaggedStruct("elements", { appId: AppId, ...HostElementSnapshot.fields }),
  Schema.TaggedStruct("element", { element: HostElement }),
  Schema.TaggedStruct("installed_apps", { apps: HostInstalledApps, truncated: Schema.Boolean }),
  Schema.TaggedStruct("windows", { windows: HostWindows }),
  Schema.TaggedStruct("displays", { displays: HostDisplays }),
  /** The action ran and was read back. `verified: false` means check before going on. */
  Schema.TaggedStruct("acted", {
    verified: Schema.Boolean,
    /** How text went in: through the field itself, or as ordinary typing. */
    method: Schema.optionalKey(Schema.Literals(["direct", "typed"])),
    /** The element as it is now, when it still exists. */
    element: Schema.optionalKey(HostElement),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
]);
export type HostHandsResult = typeof HostHandsResult.Type;
